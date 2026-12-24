const crypto = require("node:crypto");
const mongoose = require("mongoose");
const { performance } = require("node:perf_hooks");
const AlbumCatalog = require("../../models/AlbumCatalog");
const {
  Connection, AuthAttempt, Scrobble, MappingCase, AlbumMapping, Job, CatalogScan, Detection, DetectionEvidence, DiscoveryAttempt,
} = require("../../models/Listening");
const { normalize, mappingKey, baselineAvailable, flags, pilotAllowed, catalogRevisionOf, catalogRevisionFilter } = require("./common");
const { activeMappingStates } = require("./mappingRevisions");
const { createDiscoveryService, simplifiedTitle } = require("./discovery");
const { createLastfmProvider } = require("./provider");
const {
  enqueueJob,
  WorkerError,
  JOB_TYPES,
  JOB_PRIORITY_TIERS,
  CATALOG_REDISCOVERY_RETRY_MS,
  enabledWorkerJobTypes,
  jobIdHash,
  defaultWorkerId,
  pilotUserIds,
  sanitizeWorkerId,
  sanitizeErrorCode,
  jobRetryDelayMs,
  parseDate,
} = require("./jobs");
const {
  enqueueDetectionForExpiry,
  enqueueDetectionForMapping,
  reconcileConnection,
  discoverDetectionAlbums,
  MAX_DETECT_ALBUMS_PER_TRANSACTION,
  MAX_DETECT_ALBUMS_PER_RUN,
  DETECT_RUN_BUDGET_MS,
  DETECT_CONTINUE_DELAY_MS,
} = require("./reconciliation");

const date = parseDate;

const RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const OVERLAP_MS = 48 * 60 * 60 * 1_000;
const POLL_MS = 5 * 60 * 1_000;
const DEFAULT_LEASE_MS = 2 * 60 * 1_000;
const MAX_SYNC_PAGES = 1_000;
const MAX_SYNC_PAGES_PER_RUN = 10;
const MAX_SYNC_ROWS_PER_TRANSACTION = 10;
// Cooperative budget: yield after a committed batch, never abandon an in-flight write.
const SYNC_RUN_BUDGET_MS = 20_000;
const MAX_REPROCESS_EVENTS_PER_RUN = 200;
const MAX_REPROCESS_CONNECTIONS_PER_RUN = 100;
const MAX_REPROCESS_DETECT_FANOUT_PER_TX = 50;
const SYNC_CONTINUE_DELAY_MS = 1_000;
// The deep sweep refetches recently completed history for late, back-dated scrobbles.
const SWEEP_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1_000;
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1_000;
// Recent scans overlap; a separate daily sweep catches late commits and preallocated old IDs.
const CATALOG_SCAN_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1_000;
const CATALOG_SCAN_OVERLAP_MS = 15 * 60 * 1_000;
const CATALOG_CASE_PAGE_SIZE = 25;
const MAX_CATALOG_ALBUMS_PER_PASS = 10;
const MAX_CATALOG_CASES_PER_PASS = 200;
const MAX_CATALOG_JOBS_PER_PASS = 25;
const MAX_CATALOG_OUTSTANDING_JOBS = 100;
const CATALOG_QUEUE_HORIZON_MS = 5 * 60 * 1_000;
const CATALOG_REDISCOVERY_STAGGER_MS = 15 * 1_000;
// A name the providers never recognize stays incomplete; each observed album has a bounded retry.
const MAX_CATALOG_REDISCOVERY_RETRIES = 3;
// Discovery attempt records support the deterministic mapping measurement and then expire.
const DISCOVERY_ATTEMPT_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;
const PAIR_OBSERVATION_VERSION = 1;
const IDENTITY_FIELDS = ["artistMbid", "albumMbid", "trackMbid"];
// Albums come from the reviewed text mapping, so only a disagreeing track ID
// makes an event ambiguous. Last.fm routinely swaps album IDs between releases.
const BLOCKING_IDENTITY_FIELDS = new Set(["trackMbid"]);

function identityKey(row) {
  return crypto.createHash("sha256").update(JSON.stringify([
    date(row.playedAt).toISOString(), normalize(row.artist), normalize(row.album), normalize(row.track),
  ])).digest("hex");
}

function inActivationWindow(connection, playedAt) {
  const at = date(playedAt).getTime();
  return (connection.windows || []).some((window) => {
    const start = date(window.start).getTime();
    const end = window.end ? date(window.end).getTime() : Infinity;
    return at >= start && at < end;
  });
}

async function reclaimExpiredLeases({ clock, types, workerId, diagnostics, shouldStop = () => false, limit = 25 }) {
  if (shouldStop()) return;
  const now = clock();
  const query = { status: "running", leaseUntil: { $lte: now }, ...(types?.length ? { type: { $in: types } } : {}) };
  const expired = await Job.find(query).sort({ leaseUntil: 1 }).limit(limit).lean();
  for (const job of expired) {
    if (shouldStop()) return;
    const nextFailures = Number(job.consecutiveFailures || 0) + 1;
    const retryAt = new Date(now.getTime() + jobRetryDelayMs({ ...job, consecutiveFailures: nextFailures }));
    const errorCode = sanitizeErrorCode(job.error || "job_lease_expired", "job_lease_expired");
    const res = await Job.updateOne(
      { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $lte: now } },
      {
        $set: { status: "pending", runAt: retryAt, leaseToken: "", leaseUntil: null, leaseOwner: "", error: errorCode, terminalError: false },
        $inc: { consecutiveFailures: 1, requestGeneration: 1 },
      },
    );
    if (res.modifiedCount === 1) {
      reportDiagnostic({ diagnostics, jobId: jobIdHash(job.key), attempt: job.attempts || 0, workerId }, { type: job.type, stage: "reclaim", status: "pending", errorCode, leaseLost: true });
    }
  }
}

async function acquireJob({ clock, leaseMs, types, workerId }) {
  const now = clock();
  const token = crypto.randomUUID();
  const query = { status: "pending", runAt: { $lte: now }, ...(types?.length ? { type: { $in: types } } : {}) };
  return Job.findOneAndUpdate(query, {
    $set: { status: "running", leaseToken: token, leaseUntil: new Date(now.getTime() + leaseMs), leaseOwner: workerId, error: "" },
    $inc: { attempts: 1 },
  }, { sort: { runAt: 1, createdAt: 1 }, returnDocument: "after" }).lean();
}

async function fencedUpdate(job, update, { clock, leaseMs }) {
  const current = clock();
  const document = await Job.findOneAndUpdate(
    { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: current } },
    { ...update, $set: { ...(update.$set || {}), leaseUntil: new Date(current.getTime() + leaseMs) } },
    { returnDocument: "after" },
  ).lean();
  if (!document) throw new WorkerError("job_lease_lost");
  Object.assign(job, document);
  return document;
}

/**
 * Wraps worker state writes inside a MongoDB transaction fenced at both entry and commit by the job lease token.
 */
async function runFencedTransaction(job, context, work) {
  const session = await context.sessionFactory();
  let updatedJob = null;
  try {
    await session.withTransaction(async () => {
      const startNow = context.clock();
      const startFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: startNow } },
        { $set: { leaseUntil: new Date(startNow.getTime() + context.leaseMs) } },
        { session },
      );
      if (startFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
      const extraSet = (await work(session)) || {};
      const commitNow = context.clock();
      updatedJob = await Job.findOneAndUpdate(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: commitNow } },
        { $set: { ...extraSet, leaseUntil: new Date(commitNow.getTime() + context.leaseMs) } },
        { returnDocument: "after", session },
      ).lean();
      if (!updatedJob) throw new WorkerError("job_lease_lost");
    });
  } finally {
    await session.endSession();
  }
  if (updatedJob) Object.assign(job, updatedJob);
  return updatedJob;
}

async function defaultOwnerExists(userId) {
  const { clerkClient } = require("@clerk/express");
  try { await clerkClient.users.getUser(userId); return true; }
  catch (error) {
    if (error?.status === 404 || error?.statusCode === 404) return false;
    throw new WorkerError("owner_check_unavailable");
  }
}

const LISTENING_ALBUM_FIELDS = "_id albumId catalogRevision";

async function resolveRow(row, session) {
  const artistKey = normalize(row.artist);
  const albumKey = normalize(row.album);
  if (!artistKey || !albumKey || !normalize(row.track)) return { resolution: "unavailable", artistKey, albumKey };
  const key = mappingKey(row.artist, row.album);
  const mapping = await AlbumMapping.findOne({ key, status: "active" }).session(session).lean();
  if (!mapping) return { resolution: "unresolved", artistKey, albumKey, key };
  const fenced = await AlbumMapping.updateOne(
    { _id: mapping._id, revision: mapping.revision, status: "active" },
    { $set: { workerFence: crypto.randomUUID() } },
    { session, timestamps: false },
  );
  if (fenced.matchedCount !== 1) throw new WorkerError("mapping_revision_changed");
  const album = await AlbumCatalog.findOne(
    { albumId: mapping.albumId, catalogRevision: catalogRevisionFilter(mapping.catalogRevision) },
    LISTENING_ALBUM_FIELDS,
  ).session(session).lean();
  if (!album) return { resolution: "unavailable", artistKey, albumKey, key, mappingId: mapping.mappingId, mappingRevision: mapping.revision };
  return {
    resolution: "matched", artistKey, albumKey, key, albumId: album.albumId,
    mappingId: mapping.mappingId, mappingRevision: mapping.revision,
    catalogRevision: catalogRevisionOf(album), baselineAvailable: baselineAvailable(album, await require("../baselines/service").baselineForAlbum(album, { session })),
  };
}

// Duplicate delivery must still compare populated IDs, but must not resolve the
// mapping/baseline again or replace first-delivery metadata. Reprocessing owns
// mapping changes. The connection fence serializes ingestion for this owner.
async function recordIdentityConflicts(stored, row, session) {
  const conflicting = IDENTITY_FIELDS.filter((field) => row[field] && stored[field] && stored[field] !== row[field]);
  const added = conflicting.filter((field) => !(stored.identityConflictFields || []).includes(field));
  const blocks = conflicting.some((field) => BLOCKING_IDENTITY_FIELDS.has(field));
  if (added.length || (blocks && !stored.identityConflict)) {
    await Scrobble.updateOne({ _id: stored._id }, {
      ...(added.length ? { $addToSet: { identityConflictFields: { $each: added } } } : {}),
      ...(blocks ? { $set: { identityConflict: true } } : {}),
    }, { session });
    stored.identityConflictFields = [...new Set([...(stored.identityConflictFields || []), ...added])];
    if (blocks) stored.identityConflict = true;
  }
  return conflicting.length > 0;
}

// One bounded transaction. Its row checkpoint commits with the evidence, so a
// failed transaction cannot skip rows and a crash cannot lose committed progress.
async function persistPage({ connectionId, revision, rows, from, to, checkpoint, clock = () => new Date(), job, leaseMs, sessionFactory = () => mongoose.startSession() }) {
  if (rows.length > MAX_SYNC_ROWS_PER_TRANSACTION) throw new WorkerError("listening_batch_limit_exceeded", { retryable: false });
  let summary;
  const session = await sessionFactory();
  try {
    await session.withTransaction(async () => {
      // withTransaction may replay its callback. Never retain uncommitted caches,
      // discovery cases, or counters from an aborted attempt.
      const createdCases = new Map();
      const resolutions = new Map();
      const unresolvedCases = new Map();
      summary = { insertedCases: [], inserted: 0, existing: 0, conflicts: 0, skipped: 0 };
      const now = clock();
      const jobFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: now } },
        { $set: { leaseUntil: new Date(now.getTime() + leaseMs) } }, { session },
      );
      if (jobFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
      const connection = await Connection.findOne({ _id: connectionId, state: "active", revision }).session(session).lean();
      if (!connection) throw new WorkerError("connection_revision_changed", { retryable: false });
      const fenced = await Connection.updateOne(
        { _id: connectionId, state: "active", revision },
        { $set: { workerFence: crypto.randomUUID() } },
        { session },
      );
      if (fenced.matchedCount !== 1) throw new WorkerError("connection_revision_changed", { retryable: false });
      const eligible = [];
      for (const row of rows) {
        if (row.nowPlaying || !row.playedAt) continue;
        const playedAt = date(row.playedAt);
        const expiresAt = new Date(playedAt.getTime() + RETENTION_MS);
        if (playedAt < from || playedAt > to || expiresAt <= now || !inActivationWindow(connection, playedAt)) continue;
        eligible.push({ row, playedAt, expiresAt, key: identityKey(row) });
      }
      summary.skipped = rows.length - eligible.length;
      const storedRows = eligible.length ? await Scrobble.find({ connectionId: connection._id, identityKey: { $in: eligible.map(({ key }) => key) } })
        .select(`identityKey ${IDENTITY_FIELDS.join(" ")} identityConflictFields identityConflict`).session(session).lean() : [];
      const known = new Map(storedRows.map((row) => [row.identityKey, row]));
      for (const { row, playedAt, expiresAt, key } of eligible) {
        if (known.has(key)) {
          summary.existing += 1;
          if (await recordIdentityConflicts(known.get(key), row, session)) summary.conflicts += 1;
          continue;
        }
        const cacheKey = normalize(row.artist) && normalize(row.album) && normalize(row.track) ? mappingKey(row.artist, row.album) : null;
        let resolved = cacheKey && resolutions.get(cacheKey);
        if (!resolved) {
          resolved = await resolveRow(row, session);
          if (cacheKey) resolutions.set(cacheKey, resolved);
        }
        const result = await Scrobble.updateOne(
          { connectionId: connection._id, identityKey: key },
          { $setOnInsert: {
            eventId: crypto.randomUUID(), connectionId: connection._id, connectionRevision: revision,
            identityKey: key, artist: row.artist || "", album: row.album || "", track: row.track || "",
            artistKey: resolved.artistKey, albumKey: resolved.albumKey, trackKey: normalize(row.track),
            artistMbid: row.artistMbid || "", albumMbid: row.albumMbid || "", trackMbid: row.trackMbid || "",
            playedAt, expiresAt, resolution: resolved.resolution,
            albumId: resolved.albumId || "", mappingId: resolved.mappingId || "",
            mappingRevision: resolved.mappingRevision ?? null, catalogRevision: resolved.catalogRevision ?? null,
            baselineAvailable: Boolean(resolved.baselineAvailable),
          } },
          { upsert: true, session },
        );
        if (result.upsertedCount !== 1) {
          const stored = await Scrobble.findOne({ connectionId: connection._id, identityKey: key })
            .select(`${IDENTITY_FIELDS.join(" ")} identityConflictFields identityConflict`).session(session).lean();
          known.set(key, stored);
          summary.existing += 1;
          if (await recordIdentityConflicts(stored, row, session)) summary.conflicts += 1;
          continue;
        }
        known.set(key, { ...row, _id: result.upsertedId });
        summary.inserted += 1;
        if (resolved.resolution !== "unresolved" || !resolved.key) continue;
        const pendingCase = unresolvedCases.get(resolved.key);
        if (pendingCase) {
          pendingCase.count += 1;
        } else {
          unresolvedCases.set(resolved.key, {
            key: resolved.key,
            artist: row.artist,
            album: row.album,
            artistKey: resolved.artistKey,
            albumKey: resolved.albumKey,
            count: 1,
          });
        }
      }
      for (const entry of unresolvedCases.values()) {
        const mappingCase = await MappingCase.findOneAndUpdate(
          { key: entry.key },
          { $setOnInsert: {
            caseId: crypto.randomUUID(), key: entry.key, provider: "lastfm", artist: entry.artist,
            album: entry.album, artistKey: entry.artistKey, albumKey: entry.albumKey,
            normalizationVersion: 1, status: "pending", revision: 1,
          }, $inc: { encounterCount: entry.count } },
          { upsert: true, returnDocument: "after", session },
        ).lean();
        const listeners = await Scrobble.distinct("connectionId", { artistKey: entry.artistKey, albumKey: entry.albumKey, resolution: "unresolved", expiresAt: { $gt: now } }).session(session);
        if (listeners.length !== mappingCase.listenerCount) {
          await MappingCase.updateOne({ _id: mappingCase._id }, { $set: { listenerCount: listeners.length } }, { session, timestamps: false });
        }
        if (mappingCase.status === "pending") createdCases.set(mappingCase.key, mappingCase);
      }
      for (const mappingCase of createdCases.values()) {
        await enqueueJob("discovery", `discovery:${mappingCase.key}:${mappingCase.revision}`, { caseId: mappingCase.caseId, key: mappingCase.key }, { session });
      }
      const commitNow = clock();
      const commitFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: commitNow } },
        {
          $set: {
            leaseUntil: new Date(commitNow.getTime() + leaseMs),
            ...(checkpoint ? {
              "progress.window": checkpoint.window,
              "progress.nextPage": checkpoint.nextPage,
              "progress.totalPages": checkpoint.totalPages,
              ...(checkpoint.nextRow !== undefined ? { "progress.nextRow": checkpoint.nextRow, "progress.pageFingerprint": checkpoint.pageFingerprint } : {}),
            } : {}),
          },
          ...(checkpoint && checkpoint.nextRow === undefined ? { $unset: { "progress.nextRow": "", "progress.pageFingerprint": "" } } : {}),
        },
        { session },
      );
      if (commitFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
      summary.insertedCases = [...createdCases.keys()];
    });
    // Only update in-memory progress after commit; error recovery uses this copy.
    if (checkpoint) job.progress = { ...(job.progress?.rerun ? { rerun: true } : {}), ...checkpoint };
  } finally { await session.endSession(); }
  return summary;
}

function mergeRetentionGap(existing, from, to) {
  return {
    from: existing?.from ? new Date(Math.min(date(existing.from).getTime(), from.getTime())) : from,
    to: existing?.to ? new Date(Math.max(date(existing.to).getTime(), to.getTime())) : to,
  };
}

function syncWindow(connection, now) {
  const horizon = new Date(now.getTime() - RETENTION_MS);
  const connectedAt = date(connection.connectedAt);
  const desired = connection.completedThrough ? new Date(date(connection.completedThrough).getTime() - OVERLAP_MS) : connectedAt;
  const from = new Date(Math.max(desired.getTime(), connectedAt.getTime(), horizon.getTime()));
  const retentionGap = desired < horizon ? { from: desired, to: horizon } : null;
  return { from, to: now, retentionGap };
}

function detectionAllowed(connection, env) {
  return flags(env).detection && pilotAllowed(connection.userId, env);
}

// Fingerprint order and all persisted identity metadata, including differing
// MBIDs. If Last.fm changes a partly processed page, replay the fixed window
// instead of trusting an offset into a different response.
function pageFingerprint(rows) {
  return crypto.createHash("sha256").update(JSON.stringify(rows.map((row) => [
    Boolean(row.nowPlaying), row.playedAt ? date(row.playedAt).toISOString() : null,
    row.artist || "", row.album || "", row.track || "", ...IDENTITY_FIELDS.map((field) => row[field] || ""),
  ]))).digest("hex");
}

function reportDiagnostic(context, values) {
  // Logging is best-effort and must not affect evidence/checkpoint commits.
  try {
    if (!context?.diagnostics) return;
    const extra = {};
    if (context.jobId) extra.jobId = context.jobId;
    if (context.attempt !== undefined && context.attempt !== null) extra.attempt = context.attempt;
    if (context.workerId) extra.workerId = context.workerId;
    context.diagnostics({ ...extra, ...values });
  } catch { /* diagnostic sink unavailable */ }
}

// Fetches a fixed window in bounded transactions. Both page and within-page
// progress are durable. The budget is checked only at safe batch boundaries.
async function fetchWindowPages(job, context, connection, initialProgress) {
  let progress = initialProgress;
  const from = date(progress.window.from);
  const to = date(progress.window.to);
  let page = Number(progress.nextPage || 1);
  let expectedPages = progress.totalPages === null || progress.totalPages === undefined ? null : Number(progress.totalPages);
  let processedPages = 0;
  const startedAt = context.elapsedClock();
  const pending = () => ({ pending: true, runAt: new Date(context.clock().getTime() + SYNC_CONTINUE_DELAY_MS) });
  // A crash after the last batch but before window finalization must not fetch
  // an extra page. Old page-only checkpoints remain valid.
  while (expectedPages === null || page <= Math.max(1, expectedPages)) {
    context.stage = "fetch";
    await fencedUpdate(job, { $set: {} }, context);
    const fetchStarted = context.elapsedClock();
    const response = await context.provider.recentTracks({ username: connection.username, from, to, page, limit: 200 });
    reportDiagnostic(context, { stage: "fetch", type: job.type, page, rows: response.tracks.length, durationMs: context.elapsedClock() - fetchStarted });
    if (response.totalPages > MAX_SYNC_PAGES) throw new WorkerError("lastfm_page_limit_exceeded", { retryable: false });
    const fingerprint = pageFingerprint(response.tracks);
    const offset = Number(progress.nextRow || 0);
    if ((expectedPages !== null && response.totalPages !== expectedPages)
      || (offset && (progress.pageFingerprint !== fingerprint || offset > response.tracks.length))) {
      progress = { window: progress.window, nextPage: 1, totalPages: null };
      await fencedUpdate(job, {
        $set: { "progress.window": progress.window, "progress.nextPage": 1, "progress.totalPages": null },
        $unset: { "progress.nextRow": "", "progress.pageFingerprint": "" },
      }, context);
      throw new WorkerError("lastfm_pagination_changed");
    }
    expectedPages = response.totalPages;
    // Empty pages still need a fenced transaction and a durable page checkpoint.
    let nextRow = offset;
    do {
      const end = Math.min(nextRow + MAX_SYNC_ROWS_PER_TRANSACTION, response.tracks.length);
      const pageDone = end === response.tracks.length;
      const checkpoint = {
        window: progress.window, nextPage: pageDone ? page + 1 : page, totalPages: expectedPages,
        ...(!pageDone ? { nextRow: end, pageFingerprint: fingerprint } : {}),
      };
      context.stage = "persist";
      const persistStarted = context.elapsedClock();
      const summary = await persistPage({ connectionId: connection._id, revision: connection.revision, rows: response.tracks.slice(nextRow, end),
        from, to, checkpoint, clock: context.clock, job, leaseMs: context.leaseMs, sessionFactory: context.sessionFactory });
      context.madeProgress = true;
      reportDiagnostic(context, { stage: "persist", type: job.type, page, rows: end - nextRow, inserted: summary.inserted,
        existing: summary.existing, conflicts: summary.conflicts, skipped: summary.skipped, durationMs: context.elapsedClock() - persistStarted });
      progress = checkpoint;
      nextRow = end;
      if (context.elapsedClock() - startedAt >= SYNC_RUN_BUDGET_MS && (!pageDone || page < Math.max(1, expectedPages))) return pending();
    } while (nextRow < response.tracks.length);
    page += 1;
    processedPages += 1;
    if (processedPages >= MAX_SYNC_PAGES_PER_RUN && page <= Math.max(1, expectedPages)) return pending();
  }
  context.stage = "finalize";
  return null;
}

// Late-scrobble window: the trailing lookback up to the last completed sync.
// It never extends past `completedThrough`, so regular sync keeps ownership of
// the cursor.
function sweepWindow(connection, now) {
  if (!connection.completedThrough) return null;
  const to = date(connection.completedThrough);
  const from = new Date(Math.max(now.getTime() - SWEEP_LOOKBACK_MS, date(connection.connectedAt).getTime(), now.getTime() - RETENTION_MS));
  return from < to ? { from, to } : null;
}

async function sweepJob(job, context) {
  const connection = await Connection.findOne({ _id: job.payload.connectionId, state: "active", revision: job.payload.connectionRevision }).lean();
  if (!connection || !pilotAllowed(connection.userId, context.env)) return;
  let progress = job.progress?.window ? job.progress : null;
  if (!progress) {
    const window = sweepWindow(connection, context.clock());
    if (!window) return;
    progress = { window: { from: window.from.toISOString(), to: window.to.toISOString() }, nextPage: 1, totalPages: null };
    await fencedUpdate(job, { $set: { "progress.window": progress.window, "progress.nextPage": 1, "progress.totalPages": null } }, context);
  }
  const pending = await fetchWindowPages(job, context, connection, progress);
  if (pending) return pending;
  const detect = detectionAllowed(connection, context.env);
  const session = await context.sessionFactory();
  try {
    await session.withTransaction(async () => {
      const finishedAt = context.clock();
      const jobFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: finishedAt } },
        { $set: { leaseUntil: new Date(finishedAt.getTime() + context.leaseMs) } }, { session },
      );
      if (jobFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
      const updated = await Connection.updateOne({ _id: connection._id, state: "active", revision: connection.revision }, { $set: { lastSweepAt: finishedAt } }, { session });
      if (updated.matchedCount !== 1) throw new WorkerError("connection_revision_changed", { retryable: false });
      if (detect) await enqueueJob("detect", `detect:${connection._id}`, { connectionId: String(connection._id) }, { reopenDone: true, rerunRunning: true, queueAfterCooldown: true, runAt: finishedAt, session });
      const commitNow = context.clock();
      const commitFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: commitNow } },
        { $set: { leaseUntil: new Date(commitNow.getTime() + context.leaseMs) } }, { session },
      );
      if (commitFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
    });
  } finally { await session.endSession(); }
}

async function detectJob(job, context) {
  const connection = await Connection.findOne({ _id: job.payload.connectionId, state: { $in: ["active", "paused"] } }).lean();
  if (!connection || !pilotAllowed(connection.userId, context.env) || !connection.completedThrough) return;
  const liveCompletedThrough = date(connection.completedThrough);
  const timeZone = connection.timeZone || null;
  const autoDiaryEnabledAt = connection.autoDiaryEnabledAt ? date(connection.autoDiaryEnabledAt).toISOString() : null;
  const saved = job.progress?.detect;
  const savedEvaluatedThrough = saved?.evaluatedThrough ? date(saved.evaluatedThrough) : null;
  const canContinuePinned = Boolean(
    saved
    && saved.complete !== true
    && saved.connectionRevision === connection.revision
    && (saved.timeZone || null) === timeZone
    && (saved.autoDiaryEnabledAt || null) === autoDiaryEnabledAt
    && savedEvaluatedThrough
    && savedEvaluatedThrough.getTime() <= liveCompletedThrough.getTime()
  );
  const evaluatedThrough = canContinuePinned ? savedEvaluatedThrough : liveCompletedThrough;
  const snapshot = {
    connectionRevision: connection.revision,
    evaluatedThrough: evaluatedThrough.toISOString(),
    timeZone,
    autoDiaryEnabledAt,
  };
  const sameSnapshot = Boolean(
    saved
    && saved.connectionRevision === snapshot.connectionRevision
    && saved.evaluatedThrough === snapshot.evaluatedThrough
    && (saved.timeZone || null) === snapshot.timeZone
    && (saved.autoDiaryEnabledAt || null) === snapshot.autoDiaryEnabledAt
  );
  if (sameSnapshot && saved.complete === true) {
    context.stage = "finalize";
    await fencedUpdate(job, { $set: {} }, context);
    const latestConn = await Connection.findOne({ _id: connection._id, state: { $in: ["active", "paused"] } }).select("completedThrough").lean();
    if (latestConn?.completedThrough && date(latestConn.completedThrough).getTime() > evaluatedThrough.getTime()) {
      return { rerun: true, runAt: context.clock() };
    }
    return;
  }
  const albumCursor = sameSnapshot ? (saved.albumCursor || null) : null;
  if (!sameSnapshot) {
    await fencedUpdate(job, { $set: { "progress.detect": { ...snapshot, albumCursor: null } } }, context);
  } else {
    await fencedUpdate(job, { $set: {} }, context);
  }

  context.stage = "discover";
  const discoverStarted = context.elapsedClock();
  const { albumIds, totalEvents } = await discoverDetectionAlbums({ connection, now: context.clock(), evaluatedThrough });
  const remaining = albumCursor ? albumIds.filter((id) => id > albumCursor) : albumIds;
  reportDiagnostic(context, {
    type: "detect",
    stage: "discover",
    rows: totalEvents,
    albums: albumIds.length,
    remainingAlbums: remaining.length,
    durationMs: context.elapsedClock() - discoverStarted,
  });
  if (!remaining.length) {
    context.stage = "finalize";
    await fencedUpdate(job, { $set: { "progress.detect": { ...snapshot, albumCursor, complete: true } } }, context);
    const latestConn = await Connection.findOne({ _id: connection._id, state: { $in: ["active", "paused"] } }).select("completedThrough").lean();
    if (latestConn?.completedThrough && date(latestConn.completedThrough).getTime() > evaluatedThrough.getTime()) {
      return { rerun: true, runAt: context.clock() };
    }
    return;
  }

  const requestedBatch = Number(context.detectBatchSize);
  const batchSize = Number.isInteger(requestedBatch) && requestedBatch >= 1
    ? Math.min(requestedBatch, MAX_DETECT_ALBUMS_PER_TRANSACTION)
    : MAX_DETECT_ALBUMS_PER_TRANSACTION;
  const startedAt = context.elapsedClock();
  let processedAlbums = 0;
  let offset = 0;
  while (offset < remaining.length) {
    const remainingAllowance = MAX_DETECT_ALBUMS_PER_RUN - processedAlbums;
    if (remainingAllowance <= 0) {
      context.stage = "checkpoint";
      return { pending: true, runAt: new Date(context.clock().getTime() + DETECT_CONTINUE_DELAY_MS) };
    }
    const chunk = remaining.slice(offset, offset + Math.min(batchSize, remainingAllowance));
    const nextOffset = offset + chunk.length;
    const nextCursor = chunk[chunk.length - 1];
    const nextDetectProgress = { ...snapshot, albumCursor: nextCursor, complete: nextOffset >= remaining.length };
    context.stage = "reconcile";
    await fencedUpdate(job, { $set: {} }, context);
    const batchStarted = context.elapsedClock();
    const retryBudgetMs = Math.min(Math.floor(context.leaseMs / 2), 45_000);
    let summary;
    const session = await context.sessionFactory();
    try {
      await session.withTransaction(async () => {
        if (context.elapsedClock() - batchStarted > retryBudgetMs) {
          throw new WorkerError("detect_transaction_retry_budget_exceeded");
        }
        const current = context.clock();
        const jobFence = await Job.updateOne(
          { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: current } },
          { $set: { leaseUntil: new Date(current.getTime() + context.leaseMs) } },
          { session },
        );
        if (jobFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
        summary = await reconcileConnection({
          connectionId: connection._id,
          clock: context.clock,
          session,
          env: context.env,
          albumIds: chunk,
          expectedRevision: connection.revision,
          expectedEvaluatedThrough: evaluatedThrough,
        });
        const commitNow = context.clock();
        const commitFence = await Job.updateOne(
          { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: commitNow } },
          { $set: { leaseUntil: new Date(commitNow.getTime() + context.leaseMs), "progress.detect": nextDetectProgress } },
          { session },
        );
        if (commitFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
      });
    } finally {
      await session.endSession();
    }
    context.madeProgress = true;
    job.progress = { ...(job.progress || {}), detect: nextDetectProgress };
    processedAlbums += chunk.length;
    offset = nextOffset;
    reportDiagnostic(context, {
      type: "detect",
      stage: "reconcile",
      albums: chunk.length,
      remainingAlbums: remaining.length - nextOffset,
      inserted: summary?.inserted || 0,
      updated: summary?.updated || 0,
      held: summary?.held || 0,
      removed: summary?.removed || 0,
      published: summary?.published || 0,
      durationMs: context.elapsedClock() - batchStarted,
    });
    if (offset < remaining.length && (processedAlbums >= MAX_DETECT_ALBUMS_PER_RUN || context.elapsedClock() - startedAt >= DETECT_RUN_BUDGET_MS)) {
      context.stage = "checkpoint";
      return { pending: true, runAt: new Date(context.clock().getTime() + DETECT_CONTINUE_DELAY_MS) };
    }
  }
  context.stage = "finalize";
  const latestConn = await Connection.findOne({ _id: connection._id, state: { $in: ["active", "paused"] } }).select("completedThrough").lean();
  if (latestConn?.completedThrough && date(latestConn.completedThrough).getTime() > evaluatedThrough.getTime()) {
    return { rerun: true, runAt: context.clock() };
  }
}

async function syncJob(job, context) {
  const connection = await Connection.findOne({ _id: job.payload.connectionId, state: "active", revision: job.payload.connectionRevision }).lean();
  if (!connection) return;
  if (!pilotAllowed(connection.userId, context.env)) {
    await runFencedTransaction(job, context, async (session) => {
      await Connection.updateOne(
        { _id: connection._id, state: "active", revision: connection.revision },
        { $set: { state: "paused", nextSyncAt: null, "windows.$[window].end": context.clock(), error: { code: "pilot_access_removed", at: context.clock() } }, $inc: { revision: 1 } },
        { arrayFilters: [{ "window.end": null }], session },
      );
    });
    return;
  }
  if (!(await context.ownerExists(connection.userId))) {
    await runFencedTransaction(job, context, async (session) => {
      const changed = await Connection.findOneAndUpdate(
        { _id: connection._id, state: "active", revision: connection.revision },
        { $set: { state: "disconnected", nextSyncAt: null, "windows.$[window].end": context.clock() }, $inc: { revision: 1 } },
        { arrayFilters: [{ "window.end": null }], returnDocument: "after", session },
      ).lean();
      if (changed) {
        await enqueueJob(
          "cleanup",
          `cleanup:${connection._id}:${changed.revision}`,
          { connectionId: String(connection._id), connectionRevision: changed.revision, userId: connection.userId },
          { session },
        );
      }
    });
    return;
  }
  let progress = job.progress?.window ? job.progress : null;
  if (!progress) {
    const window = syncWindow(connection, context.clock());
    progress = { window: { from: window.from.toISOString(), to: window.to.toISOString(), retentionBounded: true }, nextPage: 1, totalPages: null };
    const progressSet = { "progress.window": progress.window, "progress.nextPage": 1, "progress.totalPages": null };
    if (window.retentionGap) {
      const nextRetentionGap = mergeRetentionGap(connection.retentionGap, window.retentionGap.from, window.retentionGap.to);
      await runFencedTransaction(job, context, async (session) => {
        await Connection.updateOne(
          { _id: connection._id, state: "active", revision: connection.revision },
          { $set: { retentionGap: nextRetentionGap } },
          { session },
        );
        return progressSet;
      });
      connection.retentionGap = nextRetentionGap;
    } else {
      await fencedUpdate(job, { $set: progressSet }, context);
    }
  }
  const from = date(progress.window.from);
  const to = date(progress.window.to);
  const currentHorizon = new Date(context.clock().getTime() - RETENTION_MS);
  if (from < currentHorizon) {
    // Keep the earliest known gap. A moving horizon must not erase an older
    // catch-up gap or continuously reset a bounded window's page/row checkpoint.
    const retentionGap = mergeRetentionGap(connection.retentionGap, from, new Date(Math.min(currentHorizon.getTime(), to.getTime())));
    await runFencedTransaction(job, context, async (session) => {
      await Connection.updateOne(
        { _id: connection._id, state: "active", revision: connection.revision },
        { $set: { retentionGap } },
        { session },
      );
    });
    connection.retentionGap = retentionGap;
  }
  if (to <= currentHorizon) {
    // Nothing in this old fixed window can survive retention. Complete it with
    // the recorded gap, without fetching expired history or using a stale offset.
    progress = { window: progress.window, nextPage: 2, totalPages: 0 };
    await fencedUpdate(job, {
      $set: { "progress.window": progress.window, "progress.nextPage": 2, "progress.totalPages": 0 },
      $unset: { "progress.nextRow": "", "progress.pageFingerprint": "" },
    }, context);
  } else if (!progress.window.retentionBounded) {
    // Migrate a legacy checkpoint once. New windows were bounded when captured;
    // their provider bounds stay fixed, and persistence checks expiry per batch.
    progress = from < currentHorizon
      ? { window: { from: currentHorizon.toISOString(), to: to.toISOString(), retentionBounded: true }, nextPage: 1, totalPages: null }
      : { ...progress, window: { ...progress.window, retentionBounded: true } };
    await fencedUpdate(job, {
      $set: {
        "progress.window": progress.window,
        "progress.nextPage": progress.nextPage,
        "progress.totalPages": progress.totalPages,
        ...(progress.nextRow !== undefined ? { "progress.nextRow": progress.nextRow, "progress.pageFingerprint": progress.pageFingerprint } : {}),
      },
      ...(progress.nextRow === undefined ? { $unset: { "progress.nextRow": "", "progress.pageFingerprint": "" } } : {}),
    }, context);
  }
  const pending = await fetchWindowPages(job, context, connection, progress);
  if (pending) return pending;
  const detect = detectionAllowed(connection, context.env);
  const session = await context.sessionFactory();
  try {
    await session.withTransaction(async () => {
      const finishedAt = context.clock();
      const jobFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: finishedAt } },
        { $set: { leaseUntil: new Date(finishedAt.getTime() + context.leaseMs) } }, { session },
      );
      if (jobFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
      const updated = await Connection.updateOne({ _id: connection._id, state: "active", revision: connection.revision }, {
        $max: { completedThrough: to },
        $set: { lastSuccessfulSync: finishedAt, nextSyncAt: new Date(finishedAt.getTime() + POLL_MS), progress: {}, error: null },
        $pull: { windows: { end: { $lte: new Date(finishedAt.getTime() - RETENTION_MS) } } },
      }, { session });
      if (updated.matchedCount !== 1) throw new WorkerError("connection_revision_changed", { retryable: false });
      // Detection runs only over complete sync windows, never page by page.
      if (detect) await enqueueJob("detect", `detect:${connection._id}`, { connectionId: String(connection._id) }, { reopenDone: true, rerunRunning: true, queueAfterCooldown: true, runAt: finishedAt, session });
      const commitNow = context.clock();
      const commitFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: commitNow } },
        { $set: { leaseUntil: new Date(commitNow.getTime() + context.leaseMs) } }, { session },
      );
      if (commitFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
    });
  } finally { await session.endSession(); }
}

function discoveryTrigger(job) {
  if (job.payload.catalogAlbumId) return "catalog";
  return job.key === `discovery:${job.payload.caseId}` ? "moderator_refresh" : "case_revision";
}
const attemptCandidates = (candidates) => (candidates || []).filter((item) => typeof item?.albumId === "string" && item.albumId).map((item) => ({ albumId: item.albumId, catalogRevision: Number.isSafeInteger(item.catalogRevision) ? item.catalogRevision : null }));
const attemptJobKey = (key) => crypto.createHash("sha256").update(String(key)).digest("hex");

// Records what one discovery job execution did. A committed run's record is validated before its
// transaction, then written inside the discovery transaction stamped with the
// commit time, so a rolled-back run leaves no committed record and a record can never block
// discovery. Skips, failures and conflicts have no committed discovery; their records are best
// effort and never change the job's outcome. Upserts by attemptId are idempotent across retries.
function attemptRecorder(job, context) {
  const startedAt = context.clock();
  const attemptId = crypto.randomUUID();
  const pairAlbumId = job.payload.observation?.albumId || "";
  const base = { attemptId, caseId: job.payload.caseId, jobKeyHash: attemptJobKey(job.key), trigger: discoveryTrigger(job), pairAlbumId, leaseAttempt: job.attempts || 0, startedAt };
  const has = (candidates) => pairAlbumId ? candidates.some((item) => item.albumId === pairAlbumId) : null;
  // Returns validated fields, or null when they cannot form a valid record (an observation gap).
  const prepare = (fields) => {
    const candidatesBefore = fields.candidatesBefore || [];
    const candidatesAfter = fields.candidatesAfter || [];
    const value = { ...base, ...fields, candidatesBefore, candidatesAfter, pairCandidateBefore: fields.caseRevision == null ? null : has(candidatesBefore), pairCandidateAfter: fields.outcome === "committed" ? has(candidatesAfter) : null, completedAt: startedAt, expiresAt: startedAt };
    const model = new DiscoveryAttempt(value);
    if (model.validateSync()) return null;
    const { _id, ...prepared } = model.toObject({ depopulate: true });
    return prepared;
  };
  const write = (prepared, session) => {
    const completedAt = context.clock();
    return DiscoveryAttempt.updateOne({ attemptId }, { $setOnInsert: { ...prepared, completedAt, expiresAt: new Date(completedAt.getTime() + DISCOVERY_ATTEMPT_RETENTION_MS) } }, { upsert: true, session });
  };
  const fromCase = (mappingCase) => mappingCase ? { caseRevision: mappingCase.revision, statusBefore: mappingCase.status, candidatesBefore: attemptCandidates(mappingCase.candidates) } : {};
  return {
    prepare: (fields) => prepare({ outcome: "committed", ...fields }),
    async committed(prepared, session) { if (prepared) await write(prepared, session); },
    async bestEffort(fields, mappingCase) {
      try { const prepared = prepare({ ...fromCase(mappingCase), ...fields }); if (prepared) await write(prepared); }
      catch { /* observation gaps are visible as missing records */ }
    },
    fromCase,
  };
}

async function discoveryJob(job, context) {
  const record = attemptRecorder(job, context);
  const mappingCase = await MappingCase.findOne({ caseId: job.payload.caseId, key: job.payload.key }).lean();
  if (!mappingCase) return record.bestEffort({ outcome: "skipped", skipReason: "case_missing" });
  if (mappingCase.status === "approved" && job.payload.allowApproved !== true) return record.bestEffort({ outcome: "skipped", skipReason: "case_approved" }, mappingCase);
  // A queued catalog suggestion cannot undo a later moderator rejection. A rejection during
  // discovery is fenced by the case revision, as are other concurrent moderator commands.
  if (job.payload.catalogAlbumId && !["pending", "no_catalog_match"].includes(mappingCase.status)) return record.bestEffort({ outcome: "skipped", skipReason: "case_not_eligible" }, mappingCase);
  context.discoveryCaseRevision = mappingCase.revision;
  context.discoveryGeneration = mappingCase.discoveryGeneration;
  let result;
  try { result = await context.discovery.discover({ artist: mappingCase.artist, album: mappingCase.album }); }
  catch (error) {
    await record.bestEffort({ outcome: "failed", errorCode: sanitizeErrorCode(error?.code || (error?.name && error.name !== "Error" ? error.name : ""), "discovery_failed") }, mappingCase);
    throw error;
  }
  const changedEvidence = mappingCase.evidenceHash ? mappingCase.evidenceHash !== result.evidenceHash : Boolean(job.payload.catalogAlbumId && result.candidates.length);
  let nextStatus = mappingCase.status;
  if (!result.incomplete && mappingCase.status !== "approved") {
    if (["rejected", "no_catalog_match"].includes(mappingCase.status) && changedEvidence) nextStatus = "pending";
    else if (mappingCase.status === "pending" && !result.candidates.length) nextStatus = "no_catalog_match";
  }
  const nextCandidates = result.incomplete ? mappingCase.candidates : result.candidates;
  const nextEvidence = result.incomplete ? mappingCase.evidence : result.evidence;
  const nextEvidenceHash = result.incomplete ? mappingCase.evidenceHash : result.evidenceHash;
  const reviewContentChanged = nextStatus !== mappingCase.status
    || nextEvidenceHash !== mappingCase.evidenceHash
    || JSON.stringify(nextCandidates || []) !== JSON.stringify(mappingCase.candidates || [])
    || JSON.stringify(nextEvidence || []) !== JSON.stringify(mappingCase.evidence || []);
  const coverage = (result.evidence || []).find((entry) => entry?.source === "candidate_discovery") || {};
  const runFacts = {
    ...record.fromCase(mappingCase), statusAfter: nextStatus, providerComplete: !result.incomplete,
    queryCapReached: typeof coverage.candidateQueryLimitReached === "boolean" ? coverage.candidateQueryLimitReached : null,
    candidateCapReached: Number.isFinite(coverage.candidatesFound) && Number.isFinite(coverage.candidatesShown) ? coverage.candidatesFound > coverage.candidatesShown : null,
    candidatesAfter: attemptCandidates(result.candidates), storedCandidatesReplaced: !result.incomplete,
  };
  const prepared = record.prepare(runFacts);
  const caseGenFilter = mappingCase.discoveryGeneration === undefined
    ? { discoveryGeneration: { $exists: false } }
    : { discoveryGeneration: mappingCase.discoveryGeneration };
  const session = await context.sessionFactory();
  try {
    await session.withTransaction(async () => {
      const current = context.clock();
      const jobFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: current } },
        { $set: { leaseUntil: new Date(current.getTime() + context.leaseMs) } }, { session },
      );
      if (jobFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
      const incFields = {
        ...(!result.incomplete ? { discoveryGeneration: 1 } : {}),
        ...(reviewContentChanged ? { revision: 1 } : {}),
      };
      const caseUpdate = {
        $set: {
          candidates: nextCandidates,
          evidence: nextEvidence,
          evidenceHash: nextEvidenceHash,
          discoveryError: result.incomplete ? "provider_evidence_incomplete" : "",
          refreshedAt: current,
          status: nextStatus,
        },
        ...(Object.keys(incFields).length ? { $inc: incFields } : {}),
      };
      const update = await MappingCase.updateOne(
        { _id: mappingCase._id, revision: mappingCase.revision, ...caseGenFilter },
        caseUpdate,
        { session },
      );
      if (update.matchedCount !== 1) {
        const latestCase = await MappingCase.findOne({ _id: mappingCase._id })
          .select("revision discoveryGeneration")
          .session(session)
          .lean();
        const generationOnlyConflict = Boolean(latestCase && latestCase.revision === mappingCase.revision);
        const retryable = generationOnlyConflict && discoveryTrigger(job) === "moderator_refresh";
        throw new WorkerError("mapping_case_revision_changed", { retryable });
      }
      await record.committed(prepared, session);
      const commitNow = context.clock();
      const commitFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: commitNow } },
        { $set: { leaseUntil: new Date(commitNow.getTime() + context.leaseMs) } }, { session },
      );
      if (commitFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
    });
  } catch (error) {
    // Provider work ran but nothing was committed: a moderator command won the case revision, the
    // lease was lost, or the transaction failed.
    const conflict = error?.code === "mapping_case_revision_changed";
    await record.bestEffort({ ...runFacts, outcome: conflict ? "conflict" : "failed", errorCode: sanitizeErrorCode(error?.code || (error?.name && error.name !== "Error" ? error.name : ""), "discovery_transaction_failed"), statusAfter: "", storedCandidatesReplaced: false });
    throw error;
  } finally { await session.endSession(); }
  context.discoveryCaseRevision = mappingCase.revision + (reviewContentChanged ? 1 : 0);
  context.discoveryGeneration = result.incomplete
    ? mappingCase.discoveryGeneration
    : Number(mappingCase.discoveryGeneration || 0) + 1;
  if (result.incomplete) throw new WorkerError("discovery_incomplete");
}

async function reprocessJob(job, context) {
  const mapping = await AlbumMapping.findOne({ key: job.payload.key }).select("+workerFence").lean();
  if (!mapping || (job.payload.mappingRevision && mapping.revision !== job.payload.mappingRevision)) return;
  let progress = {
    connectionCursor: job.progress?.connectionCursor || null,
    currentConnectionId: job.progress?.currentConnectionId || null,
    eventCursor: job.progress?.eventCursor || null,
  };
  let processedEvents = 0;
  let scannedConnections = 0;
  while (true) {
    let connection = progress.currentConnectionId
      ? await Connection.findOne({ _id: progress.currentConnectionId, state: "active" }).select("_id revision").lean()
      : null;
    if (!connection) {
      const query = { state: "active", ...(progress.connectionCursor ? { _id: { $gt: progress.connectionCursor } } : {}) };
      connection = await Connection.findOne(query).sort({ _id: 1 }).select("_id revision").lean();
      progress.currentConnectionId = connection ? String(connection._id) : null;
      progress.eventCursor = null;
      if (connection) scannedConnections += 1;
    }
    if (!connection) {
      if (flags(context.env).detection) {
        const connectionIds = (await Scrobble.distinct("connectionId", { artistKey: mapping.artistKey, albumKey: mapping.albumKey }))
          .map((id) => String(id))
          .sort();
        if (connectionIds.length) {
          for (let i = 0; i < connectionIds.length; i += MAX_REPROCESS_DETECT_FANOUT_PER_TX) {
            const batch = connectionIds.slice(i, i + MAX_REPROCESS_DETECT_FANOUT_PER_TX);
            await runFencedTransaction(job, context, async (session) => {
              await enqueueDetectionForMapping(mapping, {
                connectionIds: batch, enqueueJob, env: context.env, pilotAllowed, runAt: context.clock(), session,
              });
            });
          }
        } else {
          await fencedUpdate(job, { $set: {} }, context);
        }
      } else {
        await fencedUpdate(job, { $set: {} }, context);
      }
      break;
    }
    const eventQuery = {
      connectionId: connection._id,
      artistKey: mapping.artistKey,
      albumKey: mapping.albumKey,
      // Reprocessing is allowed to re-evaluate retained events with a real
      // normalized track identity. Rows with missing/blank track metadata are
      // preserved as unavailable evidence and must never become matched just
      // because their album mapping was approved later.
      trackKey: { $exists: true, $ne: "" },
      expiresAt: { $gt: context.clock() },
      ...(progress.eventCursor ? { _id: { $gt: progress.eventCursor } } : {}),
    };
    const events = await Scrobble.find(eventQuery).sort({ _id: 1 }).select("_id").limit(200).lean();
    if (!events.length) {
      progress = { connectionCursor: String(connection._id), currentConnectionId: null, eventCursor: null };
      await fencedUpdate(job, {
        $set: {
          "progress.connectionCursor": progress.connectionCursor,
          "progress.currentConnectionId": null,
          "progress.eventCursor": null,
        },
      }, context);
      if (scannedConnections >= MAX_REPROCESS_CONNECTIONS_PER_RUN) {
        return { pending: true, runAt: new Date(context.clock().getTime() + SYNC_CONTINUE_DELAY_MS) };
      }
      continue;
    }
    await fencedUpdate(job, { $set: {} }, context);
    const session = await context.sessionFactory();
    let active = true;
    try {
      await session.withTransaction(async () => {
        const current = context.clock();
        const jobFence = await Job.updateOne(
          { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: current } },
          { $set: { leaseUntil: new Date(current.getTime() + context.leaseMs) } }, { session },
        );
        if (jobFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
        const currentMapping = await AlbumMapping.findOne({ key: job.payload.key, revision: mapping.revision }).select("+workerFence").session(session).lean();
        if (!currentMapping) throw new WorkerError("mapping_revision_changed");
        const mappingFence = await AlbumMapping.updateOne(
          { _id: currentMapping._id, revision: currentMapping.revision, status: currentMapping.status },
          { $set: { workerFence: crypto.randomUUID() } }, { session, timestamps: false },
        );
        const connectionFence = await Connection.updateOne(
          { _id: connection._id, state: "active", revision: connection.revision },
          { $set: { workerFence: crypto.randomUUID() } }, { session, timestamps: false },
        );
        if (mappingFence.matchedCount !== 1) throw new WorkerError("mapping_revision_changed");
        if (connectionFence.matchedCount !== 1) { active = false; return; }
        const catalog = currentMapping.status === "active"
          ? await AlbumCatalog.findOne(
            { albumId: currentMapping.albumId, catalogRevision: catalogRevisionFilter(currentMapping.catalogRevision) },
            LISTENING_ALBUM_FIELDS,
          ).session(session).lean() : null;
        const target = currentMapping.status === "active" && catalog ? {
          resolution: "matched", albumId: currentMapping.albumId, mappingId: currentMapping.mappingId, mappingRevision: currentMapping.revision,
          catalogRevision: currentMapping.catalogRevision, baselineAvailable: baselineAvailable(catalog, await require("../baselines/service").baselineForAlbum(catalog, { session })),
        } : currentMapping.status === "active" ? {
          resolution: "unavailable", albumId: "", mappingId: currentMapping.mappingId, mappingRevision: currentMapping.revision,
          catalogRevision: null, baselineAvailable: false,
        } : { resolution: "unresolved", albumId: "", mappingId: "", mappingRevision: null, catalogRevision: null, baselineAvailable: false };
        await Scrobble.updateMany({ _id: { $in: events.map((row) => row._id) } }, { $set: target }, { session });
        const commitNow = context.clock();
        const commitFence = await Job.updateOne(
          { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: commitNow } },
          { $set: { leaseUntil: new Date(commitNow.getTime() + context.leaseMs) } }, { session },
        );
        if (commitFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
      });
    } finally { await session.endSession(); }
    progress = active
      ? { connectionCursor: progress.connectionCursor, currentConnectionId: String(connection._id), eventCursor: String(events[events.length - 1]._id) }
      : { connectionCursor: String(connection._id), currentConnectionId: null, eventCursor: null };
    await fencedUpdate(job, {
      $set: {
        "progress.connectionCursor": progress.connectionCursor,
        "progress.currentConnectionId": progress.currentConnectionId,
        "progress.eventCursor": progress.eventCursor,
      },
    }, context);
    context.madeProgress = true;
    processedEvents += events.length;
    if (processedEvents >= MAX_REPROCESS_EVENTS_PER_RUN) {
      return { pending: true, runAt: new Date(context.clock().getTime() + SYNC_CONTINUE_DELAY_MS) };
    }
  }
}

async function cleanupJob(job, context) {
  const connectionId = job.payload.connectionId;
  const session = await context.sessionFactory();
  try {
    await session.withTransaction(async () => {
      const current = context.clock();
      const jobFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: current } },
        { $set: { leaseUntil: new Date(current.getTime() + context.leaseMs) } }, { session },
      );
      if (jobFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
      const connection = await Connection.findOne({ _id: connectionId, state: "disconnected", revision: job.payload.connectionRevision }).session(session).lean();
      if (!connection) return;
      await Scrobble.deleteMany({ connectionId }, { session });
      await Detection.deleteMany({ connectionId }, { session });
      await DetectionEvidence.deleteMany({ connectionId }, { session });
      await AuthAttempt.deleteMany({ userId: job.payload.userId }, { session });
      await Job.updateMany(
        { _id: { $ne: job._id }, "payload.connectionId": String(connectionId) },
        { $set: { payload: {}, progress: {}, error: "" } },
        { session },
      );
      await Connection.deleteOne({ _id: connectionId, state: "disconnected", revision: job.payload.connectionRevision }, { session });
      const commitNow = context.clock();
      const commitFence = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: commitNow } },
        { $set: { leaseUntil: new Date(commitNow.getTime() + context.leaseMs) } }, { session },
      );
      if (commitFence.matchedCount !== 1) throw new WorkerError("job_lease_lost");
    });
  } finally { await session.endSession(); }
  job.payload = {};
}

async function scheduleDueSyncJobs({ clock = () => new Date(), env = process.env } = {}) {
  if (!flags(env).sync) return 0;
  const now = clock();
  const allowedUsers = pilotUserIds(env);
  if (!allowedUsers.length) return 0;
  const connections = await Connection.find({ userId: { $in: allowedUsers }, state: "active", $or: [{ nextSyncAt: null }, { nextSyncAt: { $lte: now } }] }).select("_id revision").limit(1_000).lean();
  for (const connection of connections) await enqueueJob(
    "sync", `sync:${connection._id}`,
    { connectionId: String(connection._id), connectionRevision: connection.revision },
    { reopenDone: true, runAt: now },
  );
  return connections.length;
}

async function scheduleDueSweepJobs({ clock = () => new Date(), env = process.env } = {}) {
  const configured = flags(env);
  if (!configured.sync || !configured.deepSweep) return 0;
  const now = clock();
  const allowedUsers = pilotUserIds(env);
  if (!allowedUsers.length) return 0;
  const connections = await Connection.find({
    userId: { $in: allowedUsers }, state: "active", completedThrough: { $ne: null },
    $or: [{ lastSweepAt: null }, { lastSweepAt: { $lte: new Date(now.getTime() - SWEEP_INTERVAL_MS) } }],
  }).select("_id revision").limit(1_000).lean();
  for (const connection of connections) await enqueueJob(
    "sweep", `sweep:${connection._id}`,
    { connectionId: String(connection._id), connectionRevision: connection.revision },
    { reopenDone: true, runAt: now },
  );
  return connections.length;
}

async function scheduleDueDetectionJobs({ clock = () => new Date(), env = process.env } = {}) {
  if (!flags(env).detection) return 0;
  return enqueueDetectionForExpiry({ enqueueJob, env, pilotAllowed, now: clock() });
}

async function scheduleStaleMappingJobs({ clock = () => new Date() } = {}) {
  const stale = (await activeMappingStates()).filter((row) => row.stale);
  for (const mapping of stale) await enqueueJob("reprocess", `reprocess:stale:${mapping.key}:${mapping.revision}:${mapping.currentCatalogRevision || "missing"}`, { key: mapping.key, mappingId: mapping.mappingId, mappingRevision: mapping.revision }, { runAt: clock() });
  return stale.length;
}

// Versioned with the matching rules below so measurement cohorts can name the matcher they used.
const REDISCOVERY_MATCHER_VERSION = 1;

// Matches cases the way discovery's exact and edition-label lookups would, so a rerun can find the
// album. Artist names must match too: a title-only match would reopen cases a moderator closed for
// any new album sharing a common title. Returns every accepted case/album pair, at most `limit`
// cases per album, ranked by listeners.
function rediscoveryPairs(cases, albums, limit = Infinity) {
  const byName = new Map();
  const add = (title, row) => {
    if (!title) return;
    const key = `${row.artistKey}\u0000${title}`;
    const rows = byName.get(key) || [];
    if (!rows.includes(row)) rows.push(row);
    byName.set(key, rows);
  };
  for (const row of cases) { add(row.albumKey, row); add(normalize(simplifiedTitle(row.album)), row); }
  const pairs = [];
  for (const album of albums) {
    const title = normalize(album.title);
    const rows = [...new Set(album.artists.flatMap((artist) => byName.get(`${normalize(artist)}\u0000${title}`) || []))]
      .sort((a, b) => (b.listenerCount || 0) - (a.listenerCount || 0) || a.caseId.localeCompare(b.caseId))
      .slice(0, limit);
    for (const row of rows) pairs.push({ row, album });
  }
  return pairs;
}

// Returns each matched case with its newest matching album time.
function rediscoveryMatches(cases, albums, limit = CATALOG_CASE_PAGE_SIZE) {
  const matched = new Map();
  for (const { row, album } of rediscoveryPairs(cases, albums, limit)) {
    const current = matched.get(row.caseId);
    if (!current || current.albumCreatedAt < album.createdAt) matched.set(row.caseId, { row, albumCreatedAt: album.createdAt });
  }
  return [...matched.values()];
}

// Each case/album pair has one durable job. Its existence acknowledges an observed album,
// not an inferred publication time, and another discovery cannot consume that acknowledgement.
// Existing jobs are never touched by scans: failed jobs retry through the worker's lease fence.
async function scheduleCatalogRediscoveryJobs({ clock = () => new Date(), env = process.env, state } = {}) {
  if (!flags(env).discovery) return 0;
  // An explicit state is an isolated test harness. Production always uses the durable lease.
  if (state) return scheduleCatalogPass({ clock, state });
  const key = "catalog-rediscovery";
  try {
    await CatalogScan.updateOne({ key }, { $setOnInsert: { key, state: {}, leaseUntil: null, leaseToken: "" } }, { upsert: true, timestamps: false });
  } catch (error) {
    if (error?.code !== 11000 || !await CatalogScan.exists({ key })) throw error;
  }
  const token = crypto.randomUUID(); const now = clock();
  const checkpoint = await CatalogScan.findOneAndUpdate({ key, $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }] }, {
    $set: { leaseToken: token, leaseUntil: new Date(now.getTime() + DEFAULT_LEASE_MS) },
  }, { returnDocument: "after" }).lean();
  if (!checkpoint) return 0;
  try {
    const ensureLease = async () => {
      const at = clock();
      const held = await CatalogScan.updateOne({ _id: checkpoint._id, leaseToken: token, leaseUntil: { $gt: at } }, {
        $set: { leaseUntil: new Date(at.getTime() + DEFAULT_LEASE_MS) },
      });
      if (held.matchedCount !== 1) throw new WorkerError("catalog_scan_lease_lost");
    };
    return await scheduleCatalogPass({ clock, state: checkpoint.state, ensureLease });
  } finally {
    // Replayed inserts are idempotent if a process dies before this checkpoint. A stale scanner
    // cannot overwrite a successor's cursor. Persist partial progress even after a pass failure.
    await CatalogScan.updateOne({ _id: checkpoint._id, leaseToken: token, leaseUntil: { $gt: clock() } }, {
      $set: { state: checkpoint.state, leaseToken: "", leaseUntil: null },
    });
  }
}

// Measurement clocks for a newly observed pair. The pair has no earlier job, so the last full
// sweep to complete before this observation read the album's position without finding the pair
// eligible: eligibility followed that sweep's start. Before any full sweep has completed with this
// field, the entry time is unknown. Publication commit time is never inferred from IDs.
// Stored candidates are only replaced by provider-complete runs, so a stored candidate bound to the
// album's current revision is usable even when a later refresh failed. An album checkpointed by a
// scanner without these fields has no observation; its pairs stay outside measured cohorts.
function pairObservation(row, album, { now, mode, state }) {
  if (!album.albumId) return null;
  const candidate = (row.candidates || []).find((item) => item?.albumId === album.albumId);
  return {
    version: PAIR_OBSERVATION_VERSION, albumId: album.albumId, observedAt: now, scanMode: mode,
    eligibleAfter: state.lastFullSweepStartedAt || null,
    usableCandidateAtEntry: Boolean(candidate) && candidate.catalogRevision === catalogRevisionOf(album),
  };
}

async function scheduleCatalogPass({ clock, state, ensureLease = async () => {} }) {
  const now = clock();
  const outstanding = await Job.find({ type: "discovery", status: { $in: ["pending", "running"] }, "payload.catalogAlbumId": { $exists: true } })
    .select("runAt attempts status").limit(MAX_CATALOG_OUTSTANDING_JOBS).lean();
  const capacity = MAX_CATALOG_OUTSTANDING_JOBS - outstanding.length;
  if (!capacity) return 0;
  const tail = outstanding.filter((job) => job.status === "pending" && job.attempts === 0)
    .reduce((latest, job) => Math.max(latest, job.runAt.getTime()), 0);
  let runAt = new Date(Math.max(now.getTime(), tail ? tail + CATALOG_REDISCOVERY_STAGGER_MS : 0));
  const horizon = now.getTime() + CATALOG_QUEUE_HORIZON_MS;
  if (runAt.getTime() > horizon) return 0;

  // Alternate independent cursors so a large full sweep cannot hold up recent publications.
  const fullDue = state.full || !state.fullCompletedAt || now - state.fullCompletedAt >= SWEEP_INTERVAL_MS;
  const mode = state.nextScan === "full" && fullDue ? "full" : "recent";
  state.nextScan = mode === "recent" ? "full" : "recent";
  if (!state[mode]) {
    const from = new Date((state.from ? state.from.getTime() : now.getTime() - CATALOG_SCAN_LOOKBACK_MS) - CATALOG_SCAN_OVERLAP_MS);
    state[mode] = {
      lower: mode === "full" ? null : mongoose.Types.ObjectId.createFromTime(Math.floor(from.getTime() / 1_000)),
      upper: mongoose.Types.ObjectId.createFromTime(Math.floor(now.getTime() / 1_000) + 1),
      startedAt: now, cursor: null, album: null, caseCursor: null,
    };
  }
  const scan = state[mode];
  let casesRead = 0; let albumsRead = 0; let queued = 0;
  while (albumsRead < MAX_CATALOG_ALBUMS_PER_PASS && casesRead < MAX_CATALOG_CASES_PER_PASS && queued < Math.min(MAX_CATALOG_JOBS_PER_PASS, capacity)) {
    await ensureLease();
    if (!scan.album) {
      const rows = await AlbumCatalog.find({ _id: {
        ...(scan.cursor ? { $gt: scan.cursor } : scan.lower ? { $gte: scan.lower } : {}), $lt: scan.upper,
      } }).select("_id albumId title artistDisplayName artistCredits.name catalogRevision").sort({ _id: 1 }).limit(1).lean();
      if (!rows.length) {
        if (mode === "recent") state.from = scan.startedAt;
        else { state.fullCompletedAt = now; state.lastFullSweepStartedAt = scan.startedAt; }
        delete state[mode];
        break;
      }
      scan.album = rows[0]; scan.caseCursor = null; scan.artistIndex = 0;
    }
    albumsRead += 1;
    const album = { title: scan.album.title, artists: [scan.album.artistDisplayName, ...(scan.album.artistCredits || []).map((credit) => credit.name)] };
    const artistKeys = [...new Set(album.artists.map(normalize).filter(Boolean))];
    const pageSize = Math.min(CATALOG_CASE_PAGE_SIZE, MAX_CATALOG_CASES_PER_PASS - casesRead);
    const artistKey = artistKeys[scan.artistIndex];
    const cases = artistKey ? await MappingCase.find({
      status: { $in: ["pending", "no_catalog_match"] }, artistKey,
      ...(scan.caseCursor ? { _id: { $gt: scan.caseCursor } } : {}),
    }).select("_id caseId key artistKey album albumKey listenerCount candidates.albumId candidates.catalogRevision").sort({ _id: 1 }).limit(pageSize).lean() : [];
    casesRead += cases.length;
    const matches = new Set(rediscoveryMatches(cases, [album], pageSize).map(({ row }) => row.caseId));
    for (const row of cases) {
      if (matches.has(row.caseId)) {
        if (runAt.getTime() > horizon || queued >= Math.min(MAX_CATALOG_JOBS_PER_PASS, capacity)) return queued;
        const catalogAlbumId = String(scan.album._id);
        const key = `discovery:catalog:${row.caseId}:${catalogAlbumId}`;
        const observation = pairObservation(row, scan.album, { now, mode, state });
        let inserted;
        await ensureLease();
        try {
          inserted = await Job.updateOne({ key }, { $setOnInsert: {
            key, type: "discovery", payload: { caseId: row.caseId, key: row.key, catalogAlbumId, ...(observation ? { observation } : {}) },
            status: "pending", runAt, attempts: 0, consecutiveFailures: 0, terminalError: false, requestGeneration: 0,
            rerunRequested: false, rerunPayload: null, rerunRunAt: null, rerunResetBackoff: false,
            leaseToken: "", leaseUntil: null, leaseOwner: "", progress: {}, error: "", createdAt: now, updatedAt: now,
          } }, { upsert: true, timestamps: false });
        } catch (error) {
          // A concurrent scanner may have inserted this exact unique key first.
          if (error?.code !== 11000 || !await Job.exists({ key })) throw error;
          inserted = { upsertedCount: 0 };
        }
        if (inserted.upsertedCount === 1) {
          queued += 1;
          runAt = new Date(runAt.getTime() + CATALOG_REDISCOVERY_STAGGER_MS);
        }
      }
      // Advance only after the matching job is durable. A retry replays at most this row.
      scan.caseCursor = row._id;
    }
    if (cases.length < pageSize) {
      scan.artistIndex += 1; scan.caseCursor = null;
      if (scan.artistIndex >= artistKeys.length) { scan.cursor = scan.album._id; scan.album = null; }
    }
  }
  return queued;
}

const MAX_JOB_CAS_ATTEMPTS = 16;

async function finalizeCompletedJob(job, outcome, context) {
  const { clock, workerId } = context;
  for (let cas = 0; cas < MAX_JOB_CAS_ATTEMPTS; cas += 1) {
    const current = await Job.findOne({ _id: job._id }).lean();
    const checkNow = clock();
    if (!current || current.status !== "running" || current.leaseToken !== job.leaseToken || !current.leaseUntil || new Date(current.leaseUntil) <= checkNow) {
      throw new WorkerError("job_lease_lost");
    }
    const genFilter = current.requestGeneration === undefined
      ? { requestGeneration: { $exists: false } }
      : { requestGeneration: current.requestGeneration };
    const wantsRerun = Boolean(outcome?.rerun || current.rerunRequested || current.progress?.rerun);
    const now = clock();
    if (wantsRerun) {
      const nextRunAt = outcome?.rerun ? (outcome.runAt || now) : (current.rerunRunAt ? new Date(current.rerunRunAt) : now);
      const nextPayload = (current.rerunPayload !== null && current.rerunPayload !== undefined) ? current.rerunPayload : current.payload;
      const updated = await Job.findOneAndUpdate(
        { _id: current._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: now }, ...genFilter },
        {
          $set: {
            status: "pending",
            payload: nextPayload,
            runAt: nextRunAt,
            leaseToken: "",
            leaseUntil: null,
            leaseOwner: "",
            attempts: 0,
            consecutiveFailures: 0,
            terminalError: false,
            rerunRequested: false,
            rerunPayload: null,
            rerunRunAt: null,
            rerunResetBackoff: false,
            progress: {},
            error: "",
          },
          $inc: { requestGeneration: 1 },
        },
        { returnDocument: "after" },
      ).lean();
      if (!updated) continue;
      reportDiagnostic(context, { stage: "finalize", type: job.type, status: "pending" });
      return { processed: true, type: job.type, key: job.key, jobId: context.jobId, attempt: context.attempt, workerId, stage: context.stage, status: "pending" };
    }
    const completed = await Job.findOneAndUpdate(
      { _id: current._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: now }, rerunRequested: { $ne: true }, ...genFilter },
      {
        $set: {
          status: "done",
          leaseToken: "",
          leaseUntil: null,
          leaseOwner: "",
          consecutiveFailures: 0,
          terminalError: false,
          rerunRequested: false,
          rerunPayload: null,
          rerunRunAt: null,
          rerunResetBackoff: false,
          progress: {},
          payload: job.type === "cleanup" ? {} : current.payload,
          error: "",
        },
        $inc: { requestGeneration: 1 },
      },
      { returnDocument: "after" },
    ).lean();
    if (!completed) continue;
    reportDiagnostic(context, { stage: "finalize", type: job.type, status: "done" });
    return { processed: true, type: job.type, key: job.key, jobId: context.jobId, attempt: context.attempt, workerId, stage: context.stage, status: "done" };
  }
  throw new WorkerError("job_lease_lost");
}

async function finalizeFailedJob(job, error, context) {
  const { clock, workerId } = context;
  const rawCode = sanitizeErrorCode(error?.code || (error?.name && error.name !== "Error" ? error.name : ""), "listening_job_failed");
  const nextFailures = Number(job.consecutiveFailures || 0) + 1;
  const retryAt = new Date(clock().getTime() + jobRetryDelayMs({ ...job, consecutiveFailures: nextFailures }));
  if (rawCode !== "job_lease_lost") {
    const providerTransient = new Set([
      "lastfm_rate_limited", "lastfm_request_budget_exhausted", "lastfm_temporarily_unavailable",
      "lastfm_timeout", "lastfm_unavailable",
    ]).has(rawCode);
    const catalogDiscovery = job.type === "discovery" && Boolean(job.payload.catalogAlbumId);
    const retryable = (error?.retryable !== false || providerTransient || (catalogDiscovery && rawCode === "mapping_case_revision_changed")) && !(job.type === "discovery" && job.attempts >= (catalogDiscovery ? MAX_CATALOG_REDISCOVERY_RETRIES + 1 : 5));

    const applyFailureUpdate = async (session = null) => {
      const findOpts = session ? { session } : {};
      for (let cas = 0; cas < MAX_JOB_CAS_ATTEMPTS; cas += 1) {
        const current = await Job.findOne({ _id: job._id }, null, findOpts).lean();
        const now = clock();
        if (!current || current.status !== "running" || current.leaseToken !== job.leaseToken || !current.leaseUntil || new Date(current.leaseUntil) <= now) {
          return { leaseLost: true };
        }
        const genFilter = current.requestGeneration === undefined
          ? { requestGeneration: { $exists: false } }
          : { requestGeneration: current.requestGeneration };
        const hasRerun = Boolean(current.rerunRequested || current.progress?.rerun);
        const rerunPayload = (current.rerunPayload !== null && current.rerunPayload !== undefined) ? current.rerunPayload : current.payload;
        const rerunRunAt = current.rerunRunAt ? new Date(current.rerunRunAt) : now;

        let filter;
        let update;
        let skipCaseError = false;

        if (hasRerun && current.rerunResetBackoff) {
          skipCaseError = true;
          filter = { _id: current._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: now }, ...genFilter };
          update = {
            $set: {
              status: "pending",
              payload: rerunPayload,
              runAt: rerunRunAt,
              leaseToken: "",
              leaseUntil: null,
              leaseOwner: "",
              attempts: 0,
              consecutiveFailures: 0,
              terminalError: false,
              rerunRequested: false,
              rerunPayload: null,
              rerunRunAt: null,
              rerunResetBackoff: false,
              progress: {},
              error: "",
            },
            $inc: { requestGeneration: 1 },
          };
        } else if (!retryable && hasRerun) {
          filter = { _id: current._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: now }, ...genFilter };
          update = {
            $set: {
              status: "pending",
              payload: rerunPayload,
              runAt: new Date(Math.max(rerunRunAt.getTime(), retryAt.getTime())),
              leaseToken: "",
              leaseUntil: null,
              leaseOwner: "",
              consecutiveFailures: nextFailures,
              terminalError: false,
              rerunRequested: false,
              rerunPayload: null,
              rerunRunAt: null,
              rerunResetBackoff: false,
              progress: {},
              error: rawCode,
            },
            $inc: { requestGeneration: 1 },
          };
        } else if (!retryable && !hasRerun) {
          filter = { _id: current._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: now }, rerunRequested: { $ne: true }, ...genFilter };
          update = {
            $set: {
              status: "done",
              terminalError: true,
              runAt: retryAt,
              leaseToken: "",
              leaseUntil: null,
              leaseOwner: "",
              consecutiveFailures: nextFailures,
              rerunRequested: false,
              rerunPayload: null,
              rerunRunAt: null,
              rerunResetBackoff: false,
              progress: {},
              error: rawCode,
            },
            $inc: { requestGeneration: 1 },
          };
        } else {
          filter = { _id: current._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: now }, ...genFilter };
          update = {
            $set: {
              status: "pending",
              ...(current.rerunPayload !== null && current.rerunPayload !== undefined ? { payload: rerunPayload, rerunPayload: null } : {}),
              runAt: retryAt,
              leaseToken: "",
              leaseUntil: null,
              leaseOwner: "",
              consecutiveFailures: nextFailures,
              terminalError: false,
              error: rawCode,
            },
            $inc: { requestGeneration: 1 },
          };
        }

        const updated = await Job.findOneAndUpdate(filter, update, { returnDocument: "after", ...findOpts }).lean();
        if (updated) return { leaseLost: false, skipCaseError, updated };
      }
      return { leaseLost: true };
    };

    let result;
    if (job.type === "sync" || job.type === "discovery") {
      const session = await context.sessionFactory();
      try {
        await session.withTransaction(async () => {
          const current = await Job.findOne({ _id: job._id }, null, { session }).lean();
          if (!current || current.status !== "running" || current.leaseToken !== job.leaseToken || !current.leaseUntil || new Date(current.leaseUntil) <= clock()) {
            throw new WorkerError("job_lease_lost");
          }
          const skipCaseError = Boolean((current.rerunRequested || current.progress?.rerun) && current.rerunResetBackoff);
          const now = clock();
          if (job.type === "sync") {
            await Connection.updateOne(
              { _id: job.payload.connectionId, state: "active", revision: job.payload.connectionRevision },
              { $set: { error: { code: rawCode, at: now }, ...(retryable ? {} : { nextSyncAt: retryAt }) } },
              { session },
            );
          } else if (
            job.type === "discovery"
            && !skipCaseError
            && rawCode !== "mapping_case_revision_changed"
            && context.discoveryCaseRevision !== undefined
          ) {
            const caseFilter = {
              caseId: job.payload.caseId,
              revision: context.discoveryCaseRevision,
              ...(context.discoveryGeneration === undefined
                ? { discoveryGeneration: { $exists: false } }
                : { discoveryGeneration: context.discoveryGeneration }),
            };
            await MappingCase.updateOne(
              caseFilter,
              { $set: { discoveryError: rawCode, refreshedAt: now } },
              { session },
            );
          }
          result = await applyFailureUpdate(session);
          if (result.leaseLost) throw new WorkerError("job_lease_lost");
        });
      } catch (txError) {
        if (txError?.code === "job_lease_lost") result = { leaseLost: true };
        else throw txError;
      } finally {
        await session.endSession();
      }
    } else {
      result = await applyFailureUpdate(null);
    }

    if (!result.leaseLost) {
      reportDiagnostic(context, { stage: context.stage, type: job.type, status: "error", errorCode: rawCode, leaseLost: false });
      return { processed: true, type: job.type, key: job.key, jobId: context.jobId, attempt: context.attempt, workerId, stage: context.stage, status: "error", error: rawCode };
    }
  }

  const releaseRunAt = (context.madeProgress && Number(job.consecutiveFailures || 0) === 0 && job.attempts === 1) ? clock() : retryAt;
  await Job.updateOne(
    { _id: job._id, status: "running", leaseToken: job.leaseToken },
    {
      $set: { status: "pending", runAt: releaseRunAt, leaseToken: "", leaseUntil: null, leaseOwner: "", error: rawCode, terminalError: false },
      $inc: { consecutiveFailures: 1, requestGeneration: 1 },
    },
  );
  const causeCode = rawCode !== "job_lease_lost" ? rawCode : undefined;
  reportDiagnostic(context, {
    stage: context.stage, type: job.type, status: "error", errorCode: "job_lease_lost",
    ...(causeCode ? { causeCode } : {}), leaseLost: true,
  });
  return {
    processed: true, type: job.type, key: job.key, jobId: context.jobId, attempt: context.attempt, workerId,
    stage: context.stage, status: "error", error: "job_lease_lost", ...(causeCode ? { cause: causeCode } : {}),
  };
}

async function runWorkerOnce(options = {}) {
  const clock = options.clock || (() => new Date());
  const leaseMs = options.leaseMs || DEFAULT_LEASE_MS;
  const shouldStop = typeof options.shouldStop === "function" ? options.shouldStop : () => false;
  const workerId = sanitizeWorkerId(options.workerId || defaultWorkerId(options.env || process.env));
  const provider = options.provider || createLastfmProvider(options.providerOptions);
  const context = {
    clock,
    leaseMs,
    workerId,
    env: options.env || process.env,
    elapsedClock: options.elapsedClock || (() => performance.now()),
    diagnostics: options.diagnostics,
    stage: "job",
    detectBatchSize: options.detectBatchSize,
    madeProgress: false,
    jobId: "",
    attempt: 0,
    ownerExists: options.ownerExists || defaultOwnerExists,
    provider,
    discovery: options.discovery || createDiscoveryService({ provider }),
    sessionFactory: options.sessionFactory || (() => mongoose.startSession()),
  };
  const enabledTypes = enabledWorkerJobTypes(context.env);
  const requestedTypes = options.types?.length ? options.types : [...enabledTypes];
  const allowedTypes = requestedTypes.filter((type) => enabledTypes.has(type));
  if (!allowedTypes.length || shouldStop()) return { processed: false };

  await reclaimExpiredLeases({ clock, types: allowedTypes, workerId, diagnostics: context.diagnostics, shouldStop });
  if (shouldStop()) return { processed: false };

  let job = null;
  for (const tier of JOB_PRIORITY_TIERS) {
    if (shouldStop()) return { processed: false };
    const tierTypes = tier.filter((type) => allowedTypes.includes(type));
    if (!tierTypes.length) continue;
    job = await acquireJob({ clock, leaseMs, types: tierTypes, workerId });
    if (job) break;
  }
  if (!job) return { processed: false };

  context.jobId = jobIdHash(job.key);
  context.attempt = job.attempts || 1;

  try {
    let outcome;
    if (job.type === "sync") outcome = await syncJob(job, context);
    else if (job.type === "discovery") outcome = await discoveryJob(job, context);
    else if (job.type === "reprocess") outcome = await reprocessJob(job, context);
    else if (job.type === "cleanup") outcome = await cleanupJob(job, context);
    else if (job.type === "detect") outcome = await detectJob(job, context);
    else if (job.type === "sweep") outcome = await sweepJob(job, context);
    if (outcome?.pending) {
      const released = await Job.updateOne(
        { _id: job._id, status: "running", leaseToken: job.leaseToken, leaseUntil: { $gt: clock() } },
        {
          $set: { status: "pending", runAt: outcome.runAt || clock(), leaseToken: "", leaseUntil: null, leaseOwner: "", consecutiveFailures: 0, error: "", terminalError: false },
          $inc: { requestGeneration: 1 },
        },
      );
      if (released.modifiedCount !== 1) throw new WorkerError("job_lease_lost");
      reportDiagnostic(context, { stage: "checkpoint", type: job.type, status: "pending" });
      return { processed: true, type: job.type, key: job.key, jobId: context.jobId, attempt: context.attempt, workerId, stage: context.stage, status: "pending" };
    }
    return await finalizeCompletedJob(job, outcome, context);
  } catch (error) {
    return finalizeFailedJob(job, error, context);
  }
}

module.exports = {
  DEFAULT_LEASE_MS, DISCOVERY_ATTEMPT_RETENTION_MS, MAX_REPROCESS_EVENTS_PER_RUN, PAIR_OBSERVATION_VERSION, attemptJobKey, MAX_SYNC_PAGES, MAX_SYNC_PAGES_PER_RUN, MAX_SYNC_ROWS_PER_TRANSACTION, SYNC_RUN_BUDGET_MS, OVERLAP_MS, POLL_MS, RETENTION_MS, WorkerError,
  SWEEP_INTERVAL_MS, SWEEP_LOOKBACK_MS,
  JOB_PRIORITY_TIERS, MAX_DETECT_ALBUMS_PER_TRANSACTION, MAX_DETECT_ALBUMS_PER_RUN, DETECT_RUN_BUDGET_MS,
  enqueueJob, identityKey, inActivationWindow, jobIdHash, jobRetryDelayMs, persistPage, reclaimExpiredLeases, runWorkerOnce,
  REDISCOVERY_MATCHER_VERSION, rediscoveryMatches, rediscoveryPairs, scheduleCatalogRediscoveryJobs, scheduleDueDetectionJobs, scheduleDueSweepJobs, scheduleDueSyncJobs, scheduleStaleMappingJobs, sweepWindow, syncWindow,
};
