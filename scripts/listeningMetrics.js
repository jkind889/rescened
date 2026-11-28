#!/usr/bin/env node
const mongoose = require("mongoose");
const { catalogRevisionOf } = require("../lib/listening/common");
const { collectSyncFreshness } = require("../lib/listening/freshness");
const { Connection, Scrobble, MappingCase, AlbumMapping, Job } = require("../models/Listening");

const USAGE = "Usage: listeningMetrics.js --environment NAME [--check-freshness] [--max-sync-age-seconds N] [--max-cursor-lag-seconds N] [--max-expired-lease-seconds N] [--high-attempt-threshold N]";
const THRESHOLD_FLAGS = Object.freeze({
  "--max-sync-age-seconds": "maxSyncAgeSeconds",
  "--max-cursor-lag-seconds": "maxCursorLagSeconds",
  "--max-expired-lease-seconds": "maxExpiredLeaseSeconds",
  "--high-attempt-threshold": "highAttemptThreshold",
});

function parsePositiveInt(value) {
  if (typeof value !== "string" || !/^\d+$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

function parseArgs(argv = process.argv.slice(2)) {
  const args = { environment: "", checkFreshness: false, thresholds: {} };
  const seen = new Set();
  const rest = [...argv];
  while (rest.length) {
    const flag = rest.shift();
    if (seen.has(flag)) throw new Error(USAGE);
    seen.add(flag);
    if (flag === "--check-freshness") {
      args.checkFreshness = true;
    } else if (flag === "--environment") {
      const value = rest.shift();
      if (!value || value.startsWith("--") || !/^[\w-]{1,80}$/u.test(value)) throw new Error(USAGE);
      args.environment = value;
    } else if (Object.hasOwn(THRESHOLD_FLAGS, flag)) {
      const value = rest.shift();
      const parsed = parsePositiveInt(value);
      if (parsed === null) throw new Error(USAGE);
      args.thresholds[THRESHOLD_FLAGS[flag]] = parsed;
    } else {
      throw new Error(USAGE);
    }
  }
  if (!args.environment) throw new Error(USAGE);
  return args;
}

async function collectMetrics(now = new Date(), options = {}) {
  const active = await Connection.find({ state: "active" }).select("_id connectedAt completedThrough lastSuccessfulSync").lean();
  const names = await Scrobble.aggregate([
    { $match: { connectionId: { $in: active.map((connection) => connection._id) }, expiresAt: { $gt: now }, artistKey: { $ne: "" }, albumKey: { $ne: "" } } },
    { $group: { _id: { artist: "$artistKey", album: "$albumKey" } } },
  ]);
  const mappings = await AlbumMapping.find({ status: "active", key: { $in: names.map(({ _id }) => JSON.stringify(["lastfm", _id.artist, _id.album])) } }).select("albumId catalogRevision").lean();
  const AlbumCatalog = require("../models/AlbumCatalog");
  const albums = await AlbumCatalog.find({ albumId: { $in: mappings.map((mapping) => mapping.albumId) } }).select("albumId catalogRevision").lean();
  const revisions = new Map(albums.map((album) => [album.albumId, catalogRevisionOf(album)]));
  const covered = mappings.filter((mapping) => revisions.get(mapping.albumId) === mapping.catalogRevision).length;
  const baselineService = require("../lib/baselines/service");
  const readyAlbums = new Set();
  for (const album of albums) if (await baselineService.baselineForAlbum(album)) readyAlbums.add(album.albumId);
  const baselineReady = mappings.filter((mapping) => revisions.get(mapping.albumId) === mapping.catalogRevision && readyAlbums.has(mapping.albumId)).length;
  const oldest = await MappingCase.findOne({ status: "pending" }).sort({ createdAt: 1 }).select("createdAt").lean();
  return {
    observedAt: now.toISOString(), activeConnections: active.length,
    maximumSyncLagSeconds: active.length ? Math.max(...active.map((connection) => Math.max(0, (now - new Date(connection.completedThrough || connection.lastSuccessfulSync || connection.connectedAt)) / 1000))) : 0,
    incompleteWindows: await Job.countDocuments({ type: "sync", status: { $in: ["pending", "running"] }, "progress.window": { $exists: true }, "payload.connectionId": { $in: active.map((connection) => String(connection._id)) } }),
    eligibleObservedNames: names.length, approvedObservedNames: covered,
    approvedNameCoverage: names.length ? covered / names.length : null,
    unresolvedObservedNames: names.length - covered,
    baselineUnavailableNames: covered - baselineReady,
    baselineReadyNames: baselineReady,
    baselineReviews: await baselineService.reviewStatusCounts(),
    pendingCases: await MappingCase.countDocuments({ status: "pending" }),
    oldestQueueAgeSeconds: oldest ? Math.max(0, (now - oldest.createdAt) / 1000) : 0,
    revokedMappings: await AlbumMapping.countDocuments({ status: "revoked" }),
    deferredJobs: await Job.countDocuments({ status: "pending", runAt: { $gt: now } }),
    expiredLeases: await Job.countDocuments({ status: "running", leaseUntil: { $lt: now } }),
    providerErrors: await Connection.countDocuments({ "error.code": { $exists: true, $nin: [null, ""] } }),
    throttledJobs: await Job.countDocuments({ status: "pending", error: /budget|throttl|rate_limit/i }),
    syncFreshness: await collectSyncFreshness(now, { env: options?.env || process.env, thresholds: options?.thresholds }),
  };
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI_REQUIRED");
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
  try {
    const metrics = await collectMetrics(new Date(), { thresholds: parsed.thresholds });
    console.log(JSON.stringify({ environment: parsed.environment, ...metrics }, null, 2));
    if (parsed.checkFreshness && !metrics.syncFreshness.healthy) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}
if (require.main === module) {
  main().catch((error) => {
    const message = error?.message || "";
    console.error(message.startsWith("Usage:") || message === "MONGO_URI_REQUIRED" ? message : "LISTENING_METRICS_FAILED");
    process.exitCode = 1;
  });
}
module.exports = { collectMetrics, parseArgs, main };
