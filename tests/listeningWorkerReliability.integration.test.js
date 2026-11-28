const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const AlbumCatalog = require("../models/AlbumCatalog");
const Listen = require("../models/Listen");
const Listening = require("../models/Listening");
const Baselines = require("../models/AlbumBaseline");
const Automatic = require("../models/AutomaticListen");
const { mappingKey, normalize, pilotAllowed } = require("../lib/listening/common");
const { setTimeZone } = require("../lib/listening/detectionView");
const { enqueueJob, jobIdHash, jobRetryDelayMs, WorkerError } = require("../lib/listening/jobs");
const { setAutoDiary } = require("../lib/listening/publication");
const { DETECT_RUN_BUDGET_MS, enqueueDetectionForMapping, reconcileConnection } = require("../lib/listening/reconciliation");
const { RETENTION_MS, runWorkerOnce } = require("../lib/listening/worker");
const { collectMetrics } = require("../scripts/listeningMetrics");
const { main: workerMain } = require("../scripts/listeningWorker");

const { Connection, Scrobble, AlbumMapping, Job, Detection, DetectionEvidence } = Listening;
const { AutomaticListenReceipt } = Automatic;

const enabled = String(process.env.RUN_MONGO_INTEGRATION || "").toLowerCase() === "true";
const ROOT = path.resolve(__dirname, "..");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BASE_START = new Date("2026-11-20T00:00:00Z");

const FULL_ENV = {
  LASTFM_SYNC_ENABLED: "true",
  LASTFM_DISCOVERY_ENABLED: "true",
  LISTENING_DETECTION_ENABLED: "true",
  LASTFM_DEEP_SWEEP_ENABLED: "true",
  LISTENING_AUTO_DIARY_ENABLED: "true",
  LASTFM_PILOT_USER_IDS: "user-1",
};

const ALL_JOB_TYPES = ["sync", "detect", "reprocess", "discovery", "cleanup", "sweep"];

let replSet;
let replSetUriWithDb;

const hex = () => crypto.randomBytes(32).toString("hex");
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTrack(name, playedAt, album = "Album", artist = "Album Artist") {
  return { artist, album, track: name, playedAt: new Date(playedAt), nowPlaying: false };
}

function emptyProvider() {
  return {
    async recentTracks({ page = 1 }) {
      return { page, totalPages: 1, tracks: [] };
    },
  };
}

function workerOptions(overrides = {}) {
  return {
    provider: emptyProvider(),
    clock: () => new Date("2026-11-27T10:00:00Z"),
    env: FULL_ENV,
    ownerExists: async () => true,
    discovery: { async discover() { return { candidates: [], evidence: [], evidenceHash: "hash" }; } },
    types: ALL_JOB_TYPES,
    ...overrides,
  };
}

async function setup() {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = new URL(replSet.getUri());
  uri.pathname = "/rescened_listening_worker_reliability";
  replSetUriWithDb = uri.toString();
  await mongoose.connect(replSetUriWithDb);
  await Promise.all(Object.values(mongoose.models).map((Model) => Model.init()));
}

async function teardown() {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
  if (replSet) await replSet.stop();
}

async function reset() {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(replSetUriWithDb);
  }
  await Promise.all(Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})));
}

async function seedAlbumWithBaseline({
  albumId = crypto.randomUUID(),
  title = "Album",
  artist = "Album Artist",
  trackCount = 10,
  reviewedAt = BASE_START,
  active = true,
} = {}) {
  const album = await AlbumCatalog.create({
    albumId,
    title,
    artistDisplayName: artist,
    releaseType: "album",
    catalogRevision: 1,
  });
  const releaseMbid = crypto.randomUUID();
  const baseline = await Baselines.Baseline.create({
    albumId,
    version: 1,
    catalogRevision: 1,
    reviewedByUserId: "moderator",
    reviewedAt,
    reason: "Reviewed standard",
    candidate: {
      releaseMbid,
      releaseGroupMbid: crypto.randomUUID(),
      title,
      artistDisplayName: artist,
      tracks: range(1, trackCount).map((number) => ({
        discNumber: 1,
        trackNumber: number,
        title: `Track ${number}`,
        durationMs: 200_000,
        artistDisplayName: artist,
        releaseTrackMbid: crypto.randomUUID(),
        recordingMbid: crypto.randomUUID(),
      })),
      retrievedAt: reviewedAt,
      sourceUrl: `https://musicbrainz.org/release/${releaseMbid}`,
      license: "CC0",
      tracklistHash: hex(),
    },
  });
  await Baselines.Head.create({
    targetKind: "albums",
    targetId: albumId,
    status: "reviewed",
    targetRevision: 1,
    activeBaselineId: baseline._id,
  });
  const mapping = await AlbumMapping.create({
    key: mappingKey(artist, title),
    artist,
    album: title,
    artistKey: normalize(artist),
    albumKey: normalize(title),
    albumId,
    catalogRevision: 1,
    revision: 1,
    status: active ? "active" : "revoked",
    reviewer: "moderator",
    reason: "Reviewed name pair",
  });
  return { album, baseline, mapping };
}

async function seedMatchedScrobbles({
  conn,
  album,
  mapping,
  artist = "Album Artist",
  title = "Album",
  trackCount = 10,
  startAt,
  expiresAt = new Date(startAt.getTime() + RETENTION_MS),
}) {
  const docs = range(1, trackCount).map((number, index) => {
    const playedAt = new Date(startAt.getTime() + index * 3 * MINUTE);
    return {
      eventId: crypto.randomUUID(),
      connectionId: conn._id,
      connectionRevision: conn.revision,
      identityKey: crypto.createHash("sha256").update(`${album.albumId}:${number}:${playedAt.toISOString()}`).digest("hex"),
      artist,
      album: title,
      track: `Track ${number}`,
      artistKey: normalize(artist),
      albumKey: normalize(title),
      trackKey: normalize(`Track ${number}`),
      playedAt,
      expiresAt,
      resolution: "matched",
      albumId: album.albumId,
      mappingId: mapping.mappingId,
      mappingRevision: mapping.revision,
      catalogRevision: 1,
      baselineAvailable: true,
    };
  });
  await Scrobble.insertMany(docs);
  return docs;
}

function runNodeScript(scriptPath, args = [], env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      reject(new Error(`Timed out running ${scriptPath}`));
    }, 15_000);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test("listening worker reliability MongoDB integration", { skip: !enabled }, async (t) => {
  await setup();
  t.after(teardown);

  await t.test("Scenario A1: priority tiers run newer due sync before older failing detect (Nov 27 signature)", async () => {
    await reset();
    const prevSync = new Date("2026-11-27T09:51:46Z");
    const detectRunAt = new Date("2026-11-27T08:50:37Z");
    const syncRunAt = new Date("2026-11-27T09:58:24Z");
    const now = new Date("2026-11-27T10:00:00Z");

    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: BASE_START,
      windows: [{ start: BASE_START, end: null }],
      lastSuccessfulSync: prevSync,
      completedThrough: prevSync,
      nextSyncAt: new Date("2026-11-27T09:56:46Z"),
    });

    await Job.create([
      {
        key: `detect:${conn._id}`,
        type: "detect",
        payload: { connectionId: String(conn._id) },
        status: "pending",
        runAt: detectRunAt,
        attempts: 10,
      },
      {
        key: `sync:${conn._id}`,
        type: "sync",
        payload: { connectionId: String(conn._id), connectionRevision: 1 },
        status: "pending",
        runAt: syncRunAt,
        attempts: 0,
      },
    ]);

    const first = await runWorkerOnce(workerOptions({ clock: () => now }));
    assert.equal(first.type, "sync");
    assert.equal(first.status, "done");

    const afterSync = await Connection.findById(conn._id).lean();
    assert.equal(afterSync.lastSuccessfulSync.toISOString(), now.toISOString());
    assert.equal(afterSync.completedThrough.toISOString(), now.toISOString());

    const second = await runWorkerOnce(workerOptions({ clock: () => now }));
    assert.equal(second.type, "detect");
    assert.equal(second.status, "done");
  });

  await t.test("Scenario A2: poisoned detect backs off exponentially instead of hot-looping and never starves sync", async () => {
    await reset();
    const now = new Date("2026-11-27T10:00:00Z");
    const prevSync = new Date("2026-11-27T09:51:46Z");
    const detectRunAt = new Date("2026-11-27T08:50:37Z");

    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: BASE_START,
      windows: [{ start: BASE_START, end: null }],
      lastSuccessfulSync: prevSync,
      completedThrough: prevSync,
      nextSyncAt: now,
    });
    const { album, mapping } = await seedAlbumWithBaseline();
    await seedMatchedScrobbles({ conn, album, mapping, startAt: new Date("2026-11-27T09:00:00Z") });

    await Job.create({
      key: `detect:${conn._id}`,
      type: "detect",
      payload: { connectionId: String(conn._id) },
      status: "pending",
      runAt: detectRunAt,
      attempts: 10,
    });

    const failingDetect = await runWorkerOnce(workerOptions({
      clock: () => now,
      sessionFactory: async () => {
        throw Object.assign(new Error("transient db failure"), { code: "ECONNRESET" });
      },
    }));
    assert.equal(failingDetect.type, "detect");
    assert.equal(failingDetect.status, "error");
    assert.equal(failingDetect.error, "ECONNRESET");

    let detectJob = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(detectJob.status, "pending");
    assert.equal(detectJob.attempts, 11);
    assert.ok(detectJob.runAt.getTime() > now.getTime(), "detect must back off past now");
    assert.equal(detectJob.runAt.getTime(), now.getTime() + jobRetryDelayMs({ type: "detect", attempts: 11 }));

    const nextNow = new Date(detectJob.runAt.getTime() + 1_000);
    const leaseLostDetect = await runWorkerOnce(workerOptions({
      clock: () => nextNow,
      sessionFactory: async () => {
        throw new WorkerError("job_lease_lost");
      },
    }));
    assert.equal(leaseLostDetect.type, "detect");
    assert.equal(leaseLostDetect.status, "error");
    assert.equal(leaseLostDetect.error, "job_lease_lost");

    detectJob = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(detectJob.status, "pending");
    assert.ok(detectJob.runAt.getTime() > nextNow.getTime(), "lease-lost high-attempt detect must back off past nextNow");

    const syncAt = new Date(nextNow.getTime() + 1_000);
    await enqueueJob("sync", `sync:${conn._id}`, { connectionId: String(conn._id), connectionRevision: 1 }, { runAt: syncAt });
    const syncResult = await runWorkerOnce(workerOptions({ clock: () => syncAt }));
    assert.equal(syncResult.type, "sync");
    assert.equal(syncResult.status, "done");

    const updatedConn = await Connection.findById(conn._id).lean();
    assert.equal(updatedConn.lastSuccessfulSync.toISOString(), syncAt.toISOString());
    assert.equal(updatedConn.completedThrough.toISOString(), syncAt.toISOString());
  });

  await t.test("Scenario A3: crash-abandoned expired lease is reclaimed with exponential backoff while due sync proceeds", async () => {
    await reset();
    const now = new Date("2026-11-27T10:00:00Z");
    const prevSync = new Date("2026-11-27T09:51:46Z");
    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: BASE_START,
      windows: [{ start: BASE_START, end: null }],
      lastSuccessfulSync: prevSync,
      completedThrough: prevSync,
      nextSyncAt: now,
    });

    await Job.create([
      {
        key: `detect:${conn._id}`,
        type: "detect",
        payload: { connectionId: String(conn._id) },
        status: "running",
        runAt: new Date("2026-11-27T08:50:37Z"),
        leaseUntil: new Date(now.getTime() - 60_000),
        leaseToken: "crashed-token",
        leaseOwner: "dead-worker",
        attempts: 4,
      },
      {
        key: `sync:${conn._id}`,
        type: "sync",
        payload: { connectionId: String(conn._id), connectionRevision: 1 },
        status: "pending",
        runAt: now,
        attempts: 0,
      },
    ]);

    const diagnostics = [];
    const result = await runWorkerOnce(workerOptions({
      clock: () => now,
      diagnostics: (event) => diagnostics.push(event),
    }));
    assert.equal(result.type, "sync");
    assert.equal(result.status, "done");

    const reclaimed = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(reclaimed.status, "pending");
    assert.equal(reclaimed.leaseToken, "");
    assert.equal(reclaimed.leaseOwner, "");
    assert.equal(reclaimed.leaseUntil, null);
    assert.equal(reclaimed.error, "job_lease_expired");
    assert.equal(reclaimed.runAt.getTime(), now.getTime() + jobRetryDelayMs({ type: "detect", attempts: 4 }));

    const reclaimEvent = diagnostics.find((event) => event.stage === "reclaim" && event.type === "detect");
    assert.ok(reclaimEvent);
    assert.equal(reclaimEvent.status, "pending");
    assert.equal(reclaimEvent.leaseLost, true);
    assert.equal(reclaimEvent.jobId, jobIdHash(`detect:${conn._id}`));
  });

  await t.test("Scenario B1: stale detect lease token cannot mutate Job, Detection, DetectionEvidence, Listen, AutomaticListenReceipt, or Connection", async () => {
    await reset();
    const t0 = new Date("2026-11-27T10:00:00Z");
    const leaseMs = 1_000;
    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: BASE_START,
      windows: [{ start: BASE_START, end: null }],
      lastSuccessfulSync: t0,
      completedThrough: t0,
      timeZone: "UTC",
      autoDiaryEnabledAt: BASE_START,
    });
    const { album, mapping } = await seedAlbumWithBaseline();
    await seedMatchedScrobbles({ conn, album, mapping, startAt: new Date("2026-11-27T09:00:00Z") });
    await enqueueJob("detect", `detect:${conn._id}`, { connectionId: String(conn._id) }, { runAt: t0 });

    const enteredSessionFactory = deferred();
    const releaseWorkerA = deferred();

    const workerAPromise = runWorkerOnce(workerOptions({
      workerId: "worker-a",
      leaseMs,
      clock: () => t0,
      types: ["detect"],
      sessionFactory: async () => {
        enteredSessionFactory.resolve();
        await releaseWorkerA.promise;
        return mongoose.startSession();
      },
    }));

    await enteredSessionFactory.promise;
    const jobHeldByA = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(jobHeldByA.status, "running");
    assert.equal(jobHeldByA.leaseOwner, "worker-a");
    assert.ok(jobHeldByA.leaseToken);

    // Worker B reclaims expired lease T1, then acquires T2 after backoff and completes cleanly.
    const tReclaim = new Date(t0.getTime() + leaseMs + 1_000);
    const workerBReclaim = await runWorkerOnce(workerOptions({
      workerId: "worker-b",
      clock: () => tReclaim,
      types: ["detect"],
    }));
    assert.equal(workerBReclaim.processed, false);

    const reclaimedJob = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(reclaimedJob.status, "pending");

    const tWorkerBRun = new Date(reclaimedJob.runAt.getTime() + 1_000);
    const workerBResult = await runWorkerOnce(workerOptions({
      workerId: "worker-b",
      clock: () => tWorkerBRun,
      types: ["detect"],
    }));
    assert.equal(workerBResult.status, "done");

    const snapshotAfterB = {
      job: await Job.findOne({ key: `detect:${conn._id}` }).lean(),
      detections: await Detection.find().sort({ _id: 1 }).lean(),
      evidence: await DetectionEvidence.find().sort({ _id: 1 }).lean(),
      listens: await Listen.find().sort({ _id: 1 }).lean(),
      receipts: await AutomaticListenReceipt.find().sort({ _id: 1 }).lean(),
      connection: await Connection.findById(conn._id).lean(),
    };
    assert.equal(snapshotAfterB.job.status, "done");
    assert.equal(snapshotAfterB.detections.length, 1);
    assert.equal(snapshotAfterB.evidence.length, 10);
    assert.equal(snapshotAfterB.listens.length, 1);
    assert.equal(snapshotAfterB.receipts.length, 1);

    releaseWorkerA.resolve();
    const workerAResult = await workerAPromise;
    assert.equal(workerAResult.status, "error");
    assert.equal(workerAResult.error, "job_lease_lost");

    const snapshotAfterA = {
      job: await Job.findOne({ key: `detect:${conn._id}` }).lean(),
      detections: await Detection.find().sort({ _id: 1 }).lean(),
      evidence: await DetectionEvidence.find().sort({ _id: 1 }).lean(),
      listens: await Listen.find().sort({ _id: 1 }).lean(),
      receipts: await AutomaticListenReceipt.find().sort({ _id: 1 }).lean(),
      connection: await Connection.findById(conn._id).lean(),
    };
    assert.deepEqual(snapshotAfterA, snapshotAfterB);
  });

  await t.test("Scenario B2: stale detect lease expiring during discover or before commitFence rolls back and never mutates", async (t) => {
    await reset();
    const t0 = new Date("2026-11-27T10:00:00Z");
    const leaseMs = 1_000;
    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: BASE_START,
      windows: [{ start: BASE_START, end: null }],
      lastSuccessfulSync: t0,
      completedThrough: t0,
      timeZone: "UTC",
      autoDiaryEnabledAt: BASE_START,
    });
    const { album, mapping } = await seedAlbumWithBaseline();
    await seedMatchedScrobbles({ conn, album, mapping, startAt: new Date("2026-11-27T09:00:00Z") });
    await enqueueJob("detect", `detect:${conn._id}`, { connectionId: String(conn._id) }, { runAt: t0 });

    // Part 1: lease expires inside transaction between reconcileConnection writes and commitFence.
    let inTx = false;
    let txClockCalls = 0;
    const commitFenceResult = await runWorkerOnce(workerOptions({
      workerId: "worker-a",
      leaseMs,
      types: ["detect"],
      clock: () => {
        if (!inTx) return t0;
        txClockCalls += 1;
        return txClockCalls >= 3 ? new Date(t0.getTime() + leaseMs + 5_000) : t0;
      },
      sessionFactory: async () => {
        const session = await mongoose.startSession();
        const orig = session.withTransaction.bind(session);
        session.withTransaction = (fn) => orig(async () => {
          inTx = true;
          txClockCalls = 0;
          try {
            return await fn();
          } finally {
            inTx = false;
          }
        });
        return session;
      },
    }));
    assert.equal(commitFenceResult.status, "error");
    assert.equal(commitFenceResult.error, "job_lease_lost");
    assert.equal(await Detection.countDocuments(), 0);
    assert.equal(await DetectionEvidence.countDocuments(), 0);
    assert.equal(await Listen.countDocuments(), 0);
    assert.equal(await AutomaticListenReceipt.countDocuments(), 0);

    // Part 2: Worker A pauses during discover phase while Worker B completes; Worker A's fencedUpdate fails safely.
    await Job.updateOne({ key: `detect:${conn._id}` }, { $set: { runAt: t0, attempts: 0 } });
    const pausedInDiscover = deferred();
    const resumeDiscover = deferred();
    const originalAggregate = Scrobble.aggregate.bind(Scrobble);
    let intercepted = false;
    const aggregateMock = t.mock.method(Scrobble, "aggregate", async (...args) => {
      const rows = await originalAggregate(...args);
      if (!intercepted) {
        intercepted = true;
        pausedInDiscover.resolve();
        await resumeDiscover.promise;
      }
      return rows;
    });

    const workerADiscoverPromise = runWorkerOnce(workerOptions({
      workerId: "worker-a-discover",
      leaseMs,
      clock: () => t0,
      types: ["detect"],
    }));

    await pausedInDiscover.promise;
    aggregateMock.mock.restore();

    const tReclaim = new Date(t0.getTime() + leaseMs + 1_000);
    await runWorkerOnce(workerOptions({ workerId: "worker-b", clock: () => tReclaim, types: ["detect"] }));
    const reclaimed = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    const workerBDone = await runWorkerOnce(workerOptions({
      workerId: "worker-b",
      clock: () => new Date(reclaimed.runAt.getTime() + 1_000),
      types: ["detect"],
    }));
    assert.equal(workerBDone.status, "done");

    const afterB = {
      job: await Job.findOne({ key: `detect:${conn._id}` }).lean(),
      detections: await Detection.find().lean(),
      evidence: await DetectionEvidence.find().lean(),
      listens: await Listen.find().lean(),
      receipts: await AutomaticListenReceipt.find().lean(),
      connection: await Connection.findById(conn._id).lean(),
    };

    resumeDiscover.resolve();
    const discoverFail = await workerADiscoverPromise;
    assert.equal(discoverFail.status, "error");
    assert.equal(discoverFail.error, "job_lease_lost");

    assert.deepEqual(await Job.findOne({ key: `detect:${conn._id}` }).lean(), afterB.job);
    assert.deepEqual(await Detection.find().lean(), afterB.detections);
    assert.deepEqual(await DetectionEvidence.find().lean(), afterB.evidence);
    assert.deepEqual(await Listen.find().lean(), afterB.listens);
    assert.deepEqual(await AutomaticListenReceipt.find().lean(), afterB.receipts);
    assert.deepEqual(await Connection.findById(conn._id).lean(), afterB.connection);
  });

  await t.test("Scenario B3: stale sync lease tokens cannot mutate Job or Connection (completedThrough, ownerExists=false, pilot_access_removed, error)", async () => {
    await reset();
    const t0 = new Date("2026-11-27T10:00:00Z");
    const leaseMs = 1_000;
    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: BASE_START,
      windows: [{ start: BASE_START, end: null }],
      nextSyncAt: t0,
    });
    await enqueueJob("sync", `sync:${conn._id}`, { connectionId: String(conn._id), connectionRevision: 1 }, { runAt: t0 });

    // Subcase 1: stale sync fetch returning tracks vs Worker B completing first, and stale error not updating Connection.error
    const pausedFetch = deferred();
    const resumeFetch = deferred();
    const workerAPromise = runWorkerOnce(workerOptions({
      workerId: "sync-a",
      leaseMs,
      clock: () => t0,
      types: ["sync"],
      provider: {
        async recentTracks({ page }) {
          pausedFetch.resolve();
          await resumeFetch.promise;
          return { page, totalPages: 1, tracks: [makeTrack("Stale Track", "2026-11-27T09:00:00Z")] };
        },
      },
    }));

    await pausedFetch.promise;
    const tReclaim = new Date(t0.getTime() + leaseMs + 1_000);
    await runWorkerOnce(workerOptions({ workerId: "sync-b", clock: () => tReclaim, types: ["sync"] }));
    const reclaimed = await Job.findOne({ key: `sync:${conn._id}` }).lean();
    const tB = new Date(reclaimed.runAt.getTime() + 1_000);
    const bDone = await runWorkerOnce(workerOptions({
      workerId: "sync-b",
      clock: () => tB,
      types: ["sync"],
      provider: {
        async recentTracks({ page }) {
          return { page, totalPages: 1, tracks: [makeTrack("Valid Track", "2026-11-27T09:30:00Z")] };
        },
      },
    }));
    assert.equal(bDone.status, "done");

    const connAfterB = await Connection.findById(conn._id).lean();
    const jobAfterB = await Job.findOne({ key: `sync:${conn._id}` }).lean();
    resumeFetch.resolve();
    const aResult = await workerAPromise;
    assert.equal(aResult.status, "error");
    assert.equal(aResult.error, "job_lease_lost");
    assert.equal(await Scrobble.countDocuments({ track: "Stale Track" }), 0);
    assert.equal(await Scrobble.countDocuments({ track: "Valid Track" }), 1);
    assert.deepEqual(await Connection.findById(conn._id).lean(), connAfterB);
    assert.deepEqual(await Job.findOne({ key: `sync:${conn._id}` }).lean(), jobAfterB);

    // Subcase 2: stale sync provider throws error after Worker B acquires new lease -> Connection.error stays null
    await enqueueJob("sync", `sync:${conn._id}`, { connectionId: String(conn._id), connectionRevision: 1 }, { reopenDone: true, runAt: tB });
    const pausedErrFetch = deferred();
    const resumeErrFetch = deferred();
    const errAPromise = runWorkerOnce(workerOptions({
      workerId: "sync-err-a",
      leaseMs,
      clock: () => tB,
      types: ["sync"],
      provider: {
        async recentTracks() {
          pausedErrFetch.resolve();
          await resumeErrFetch.promise;
          throw Object.assign(new Error("upstream down"), { code: "lastfm_unavailable" });
        },
      },
    }));
    await pausedErrFetch.promise;
    await runWorkerOnce(workerOptions({ workerId: "sync-err-b", clock: () => new Date(tB.getTime() + leaseMs + 1_000), types: ["sync"] }));
    const errReclaimed = await Job.findOne({ key: `sync:${conn._id}` }).lean();
    const tB2 = new Date(errReclaimed.runAt.getTime() + 1_000);
    await runWorkerOnce(workerOptions({ workerId: "sync-err-b", clock: () => tB2, types: ["sync"] }));
    const connBeforeResume = await Connection.findById(conn._id).lean();
    const jobBeforeResume = await Job.findOne({ key: `sync:${conn._id}` }).lean();
    resumeErrFetch.resolve();
    const errAResult = await errAPromise;
    assert.equal(errAResult.error, "job_lease_lost");
    const connAfterErr = await Connection.findById(conn._id).lean();
    assert.equal(connAfterErr.error, null);
    assert.equal(connAfterErr.completedThrough.toISOString(), tB.toISOString());
    assert.equal(connAfterErr.lastSuccessfulSync.toISOString(), tB2.toISOString());
    assert.deepEqual(connAfterErr, connBeforeResume);
    assert.deepEqual(await Job.findOne({ key: `sync:${conn._id}` }).lean(), jobBeforeResume);

    // Subcase 3: stale ownerExists=false after Worker B takes over -> Connection remains active, no cleanup job
    await enqueueJob("sync", `sync:${conn._id}`, { connectionId: String(conn._id), connectionRevision: 1 }, { reopenDone: true, runAt: tB2 });
    const pausedOwner = deferred();
    const resumeOwner = deferred();
    const ownerAPromise = runWorkerOnce(workerOptions({
      workerId: "sync-owner-a",
      leaseMs,
      clock: () => tB2,
      types: ["sync"],
      ownerExists: async () => {
        pausedOwner.resolve();
        await resumeOwner.promise;
        return false;
      },
    }));
    await pausedOwner.promise;
    await runWorkerOnce(workerOptions({ workerId: "sync-owner-b", clock: () => new Date(tB2.getTime() + leaseMs + 1_000), types: ["sync"] }));
    const ownerReclaimed = await Job.findOne({ key: `sync:${conn._id}` }).lean();
    const tB3 = new Date(ownerReclaimed.runAt.getTime() + 1_000);
    assert.equal((await runWorkerOnce(workerOptions({ workerId: "sync-owner-b", clock: () => tB3, types: ["sync"] }))).status, "done");
    resumeOwner.resolve();
    const ownerAResult = await ownerAPromise;
    assert.equal(ownerAResult.error, "job_lease_lost");
    assert.equal((await Connection.findById(conn._id).lean()).state, "active");
    assert.equal(await Job.countDocuments({ type: "cleanup" }), 0);

    // Subcase 4: stale pilot_access_removed cannot pause Connection once lease expired before fencedUpdate
    await enqueueJob("sync", `sync:${conn._id}`, { connectionId: String(conn._id), connectionRevision: 1 }, { reopenDone: true, runAt: tB3 });
    let clockCalls = 0;
    const pilotFail = await runWorkerOnce(workerOptions({
      workerId: "sync-pilot-stale",
      leaseMs,
      types: ["sync"],
      env: { ...FULL_ENV, LASTFM_PILOT_USER_IDS: "other-user" },
      clock: () => {
        clockCalls += 1;
        // Calls 1..2: reclaimExpiredLeases + acquireJob; call 3+: fencedUpdate inside pilot_access_removed branch
        return clockCalls >= 3 ? new Date(tB3.getTime() + leaseMs + 5_000) : tB3;
      },
    }));
    assert.equal(pilotFail.error, "job_lease_lost");
    const connFinal = await Connection.findById(conn._id).lean();
    assert.equal(connFinal.state, "active");
    assert.equal(connFinal.error, null);
  });

  await t.test("Scenario C: bounded, checkpointed, idempotent 25-album detect catch-up, zero N+1, scoped hold, and concurrent rerun", async (t) => {
    await reset();
    const now = new Date("2026-11-27T10:00:00Z");
    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: BASE_START,
      windows: [{ start: BASE_START, end: null }],
      lastSuccessfulSync: now,
      completedThrough: now,
      timeZone: "UTC",
      autoDiaryEnabledAt: BASE_START,
    });

    const albums = [];
    for (let i = 0; i < 25; i += 1) {
      const title = `Album ${String(i).padStart(2, "0")}`;
      const seeded = await seedAlbumWithBaseline({ title, artist: "Bulk Artist", trackCount: 10 });
      await seedMatchedScrobbles({
        conn,
        album: seeded.album,
        mapping: seeded.mapping,
        artist: "Bulk Artist",
        title,
        trackCount: 10,
        startAt: new Date(now.getTime() - (26 - i) * HOUR),
      });
      albums.push(seeded);
    }
    const sortedAlbumIds = albums.map((item) => item.album.albumId).sort();
    await enqueueJob("detect", `detect:${conn._id}`, { connectionId: String(conn._id) }, { runAt: now });

    const catalogFindOneSpy = t.mock.method(AlbumCatalog, "findOne");
    const baselineHeadFindOneSpy = t.mock.method(Baselines.Head, "findOne");
    const baselineFindOneSpy = t.mock.method(Baselines.Baseline, "findOne");
    try {
      // Run 1: yield after 2 batches of 5 (10 albums) via elapsedClock budget
      let elapsed1 = 0;
      const run1 = await runWorkerOnce(workerOptions({
        clock: () => now,
        types: ["detect"],
        detectBatchSize: 5,
        elapsedClock: () => elapsed1,
        diagnostics: (event) => {
          if (event.stage === "reconcile") elapsed1 += DETECT_RUN_BUDGET_MS / 2;
        },
      }));
      assert.equal(run1.status, "pending");
      assert.equal(await Detection.countDocuments(), 10);
      assert.equal(await DetectionEvidence.countDocuments(), 100);
      assert.equal(await Listen.countDocuments(), 10);
      assert.equal(await AutomaticListenReceipt.countDocuments(), 10);
      let job = await Job.findOne({ key: `detect:${conn._id}` }).lean();
      assert.equal(job.progress.detect.albumCursor, sortedAlbumIds[9]);
      assert.equal(job.progress.detect.complete, false);

      // Run 2: batch 3 replays TransientTransactionError once and commits; batch 4 fails with job_lease_lost and rolls back
      let txCount = 0;
      let transientInjected = false;
      const run2Clock = new Date(job.runAt.getTime() + 100);
      const run2 = await runWorkerOnce(workerOptions({
        clock: () => run2Clock,
        types: ["detect"],
        detectBatchSize: 5,
        sessionFactory: async () => {
          const session = await mongoose.startSession();
          const orig = session.withTransaction.bind(session);
          txCount += 1;
          const currentBatch = txCount;
          session.withTransaction = (fn) => orig(async () => {
            const out = await fn();
            if (currentBatch === 1 && !transientInjected) {
              transientInjected = true;
              const err = new mongoose.mongo.MongoServerError({ message: "injected transient tx error", code: 112 });
              err.addErrorLabel("TransientTransactionError");
              throw err;
            }
            if (currentBatch === 2) {
              throw new WorkerError("job_lease_lost");
            }
            return out;
          });
          return session;
        },
      }));
      assert.equal(transientInjected, true);
      assert.equal(run2.status, "error");
      assert.equal(run2.error, "job_lease_lost");
      assert.equal(await Detection.countDocuments(), 15);
      assert.equal(await DetectionEvidence.countDocuments(), 150);
      assert.equal(await Listen.countDocuments(), 15);
      assert.equal(await AutomaticListenReceipt.countDocuments(), 15);
      job = await Job.findOne({ key: `detect:${conn._id}` }).lean();
      assert.equal(job.progress.detect.albumCursor, sortedAlbumIds[14]);

      // Run 3: resume after backoff and complete remaining 10 albums
      const run3Clock = new Date(job.runAt.getTime() + 1_000);
      const run3 = await runWorkerOnce(workerOptions({
        clock: () => run3Clock,
        types: ["detect"],
        detectBatchSize: 5,
      }));
      assert.equal(run3.status, "done");
      assert.equal(await Detection.countDocuments(), 25);
      assert.equal(await DetectionEvidence.countDocuments(), 250);
      assert.equal(await Listen.countDocuments(), 25);
      assert.equal(await AutomaticListenReceipt.countDocuments(), 25);
      job = await Job.findOne({ key: `detect:${conn._id}` }).lean();
      assert.equal(job.status, "done");
      assert.deepEqual(job.progress, {});

      assert.equal(catalogFindOneSpy.mock.callCount(), 0, "must not N+1 query AlbumCatalog.findOne during detect");
      assert.equal(baselineHeadFindOneSpy.mock.callCount(), 0, "must not N+1 query AlbumBaselineHead.findOne during detect");
      assert.equal(baselineFindOneSpy.mock.callCount(), 0, "must not N+1 query AlbumBaseline.findOne during detect");

      // Idempotent rerun produces 0 duplicates and unchanged processingRevision
      const revisionsBefore = new Map(
        (await Detection.find().lean()).map((doc) => [doc.sessionId, doc.processingRevision]),
      );
      await enqueueJob("detect", `detect:${conn._id}`, { connectionId: String(conn._id) }, { reopenDone: true, runAt: run3Clock });
      const rerunResult = await runWorkerOnce(workerOptions({
        clock: () => run3Clock,
        types: ["detect"],
        detectBatchSize: 5,
      }));
      assert.equal(rerunResult.status, "done");
      assert.equal(await Detection.countDocuments(), 25);
      assert.equal(await DetectionEvidence.countDocuments(), 250);
      assert.equal(await Listen.countDocuments(), 25);
      assert.equal(await AutomaticListenReceipt.countDocuments(), 25);
      for (const doc of await Detection.find().lean()) {
        assert.equal(doc.processingRevision, revisionsBefore.get(doc.sessionId));
      }
    } finally {
      catalogFindOneSpy.mock.restore();
      baselineHeadFindOneSpy.mock.restore();
      baselineFindOneSpy.mock.restore();
    }

    // Scoped reconcileConnection with revoked AlbumMapping sets holds: ["stale_mapping"] (NOT "evidence_expired")
    const targetEntry = albums.find((entry) => entry.album.albumId === sortedAlbumIds[0]);
    await AlbumMapping.updateOne({ _id: targetEntry.mapping._id }, { $set: { status: "revoked" }, $inc: { revision: 1 } });
    const scopedSession = await mongoose.startSession();
    try {
      await scopedSession.withTransaction(async () => {
        await reconcileConnection({
          connectionId: conn._id,
          clock: () => now,
          session: scopedSession,
          env: FULL_ENV,
          albumIds: [sortedAlbumIds[0]],
        });
      });
    } finally {
      await scopedSession.endSession();
    }
    const heldDetection = await Detection.findOne({ connectionId: conn._id, albumId: sortedAlbumIds[0] }).lean();
    assert.deepEqual(heldDetection.holds, ["stale_mapping"]);
    assert.equal(heldDetection.holds.includes("evidence_expired"), false);

    // Concurrent setTimeZone, setAutoDiary, and enqueueDetectionForMapping while yielded-pending and while running
    await Job.updateOne(
      { key: `detect:${conn._id}` },
      {
        $set: {
          status: "pending",
          leaseToken: "",
          leaseUntil: null,
          leaseOwner: "",
          runAt: now,
          progress: {
            detect: {
              connectionRevision: conn.revision,
              evaluatedThrough: now.toISOString(),
              timeZone: "UTC",
              autoDiaryEnabledAt: BASE_START.toISOString(),
              albumCursor: sortedAlbumIds[5],
              complete: false,
            },
          },
        },
      },
    );

    await setTimeZone({ userId: "user-1", body: { timeZone: "America/New_York" }, env: FULL_ENV, clock: () => now });
    let pendingJob = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(pendingJob.status, "pending");
    assert.equal(pendingJob.progress.detect.albumCursor, sortedAlbumIds[5]);
    assert.equal(pendingJob.progress.rerun, true);

    await Job.updateOne({ _id: pendingJob._id }, { $unset: { "progress.rerun": "" } });
    await setAutoDiary({ userId: "user-1", body: { enabled: true }, env: FULL_ENV, clock: () => now });
    pendingJob = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(pendingJob.status, "pending");
    assert.equal(pendingJob.progress.detect.albumCursor, sortedAlbumIds[5]);
    assert.equal(pendingJob.progress.rerun, true);

    await Job.updateOne({ _id: pendingJob._id }, { $unset: { "progress.rerun": "" } });
    await enqueueDetectionForMapping(albums[1].mapping, { enqueueJob, env: FULL_ENV, pilotAllowed, runAt: now });
    pendingJob = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(pendingJob.status, "pending");
    assert.equal(pendingJob.progress.detect.albumCursor, sortedAlbumIds[5]);
    assert.equal(pendingJob.progress.rerun, true);

    // Now test running detect receiving setTimeZone, setAutoDiary, and enqueueDetectionForMapping concurrently
    await Job.updateOne(
      { _id: pendingJob._id },
      { $set: { status: "pending", progress: {}, runAt: now, attempts: 0 } },
    );
    const pausedRunning = deferred();
    const resumeRunning = deferred();
    let pausedOnce = false;
    const runningDetectPromise = runWorkerOnce(workerOptions({
      clock: () => now,
      types: ["detect"],
      detectBatchSize: 25,
      sessionFactory: async () => {
        if (!pausedOnce) {
          pausedOnce = true;
          pausedRunning.resolve();
          await resumeRunning.promise;
        }
        return mongoose.startSession();
      },
    }));

    await pausedRunning.promise;
    const whileRunningBefore = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(whileRunningBefore.status, "running");
    assert.ok(whileRunningBefore.leaseToken);

    await setTimeZone({ userId: "user-1", body: { timeZone: "Europe/London" }, env: FULL_ENV, clock: () => now });
    await setAutoDiary({ userId: "user-1", body: { enabled: true }, env: FULL_ENV, clock: () => now });
    await enqueueDetectionForMapping(albums[2].mapping, { enqueueJob, env: FULL_ENV, pilotAllowed, runAt: now });

    const whileRunningAfter = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(whileRunningAfter.status, "running");
    assert.equal(whileRunningAfter.leaseToken, whileRunningBefore.leaseToken);
    assert.equal(whileRunningAfter.progress.rerun, true);

    resumeRunning.resolve();
    const pass1 = await runningDetectPromise;
    assert.equal(pass1.status, "pending", "rerun flag must requeue detect once after pass finishes");

    const queuedRerun = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(queuedRerun.status, "pending");
    assert.deepEqual(queuedRerun.progress, {});
    assert.equal(queuedRerun.attempts, 0);

    const pass2 = await runWorkerOnce(workerOptions({
      clock: () => now,
      types: ["detect"],
      detectBatchSize: 25,
    }));
    assert.equal(pass2.status, "done");
  });

  await t.test("Scenario D: sync freshness monitor end-to-end against MongoDB and spawned listeningMetrics CLI", async () => {
    await reset();
    const now = new Date();
    const conn = await Connection.create({
      userId: "user-secret-d",
      username: "secret-listener-name",
      usernameKey: "secret-listener-name",
      state: "active",
      revision: 1,
      connectedAt: new Date(now.getTime() - 2 * DAY),
      windows: [{ start: new Date(now.getTime() - 2 * DAY), end: null }],
      nextSyncAt: new Date(now.getTime() - 5 * MINUTE),
    });

    await enqueueJob("sync", `sync:${conn._id}`, { connectionId: String(conn._id), connectionRevision: 1 }, { runAt: now });
    const syncRes = await runWorkerOnce(workerOptions({
      clock: () => now,
      env: { ...FULL_ENV, LASTFM_PILOT_USER_IDS: "user-secret-d" },
      types: ["sync"],
    }));
    assert.equal(syncRes.status, "done");

    const updated = await Connection.findById(conn._id).lean();
    assert.equal(updated.lastSuccessfulSync.toISOString(), now.toISOString());
    assert.equal(updated.completedThrough.toISOString(), now.toISOString());

    const healthyMetrics = await collectMetrics(new Date());
    assert.equal(healthyMetrics.syncFreshness.healthy, true);
    assert.equal(healthyMetrics.syncFreshness.emptyScanHealthy, true);
    assert.deepEqual(healthyMetrics.syncFreshness.alertReasons, []);

    const metricsScript = path.join(ROOT, "scripts", "listeningMetrics.js");
    const healthyCli = await runNodeScript(
      metricsScript,
      ["--environment", "test-local", "--check-freshness"],
      { ...process.env, MONGO_URI: replSetUriWithDb },
    );
    assert.equal(healthyCli.code, 0, healthyCli.stderr);
    const healthyOut = JSON.parse(healthyCli.stdout);
    assert.equal(healthyOut.environment, "test-local");
    assert.equal(healthyOut.syncFreshness.healthy, true);
    assert.equal(healthyOut.syncFreshness.emptyScanHealthy, true);

    // Stalled sync: old lastSuccessfulSync & completedThrough despite future nextSyncAt
    const stalledAt = new Date(Date.now() - 2 * HOUR);
    const futureNextSyncAt = new Date(Date.now() + 10 * MINUTE);
    await Connection.updateOne(
      { _id: conn._id },
      { $set: { lastSuccessfulSync: stalledAt, completedThrough: stalledAt, nextSyncAt: futureNextSyncAt } },
    );

    const stalledMetrics = await collectMetrics(new Date());
    assert.equal(stalledMetrics.syncFreshness.healthy, false);
    assert.ok(stalledMetrics.syncFreshness.alertReasons.includes("stale_last_successful_sync"));
    assert.ok(stalledMetrics.syncFreshness.alertReasons.includes("stale_completed_through"));

    const stalledCli = await runNodeScript(
      metricsScript,
      ["--environment", "test-local", "--check-freshness"],
      { ...process.env, MONGO_URI: replSetUriWithDb },
    );
    assert.equal(stalledCli.code, 2);
    const stalledOut = JSON.parse(stalledCli.stdout);
    assert.equal(stalledOut.syncFreshness.healthy, false);
    assert.ok(stalledOut.syncFreshness.alertReasons.includes("stale_last_successful_sync"));
    assert.ok(stalledOut.syncFreshness.alertReasons.includes("stale_completed_through"));

    const combinedOutput = `${healthyCli.stdout}\n${healthyCli.stderr}\n${stalledCli.stdout}\n${stalledCli.stderr}`;
    for (const forbidden of [
      "secret-listener-name",
      "user-secret-d",
      `sync:${conn._id}`,
      replSetUriWithDb,
      "mongodb://",
    ]) {
      assert.equal(combinedOutput.includes(forbidden), false, `CLI output must not leak ${forbidden}`);
    }
  });

  await t.test("Scenario E1: spawned scripts/listeningWorker.js child processes detect job, logs safe structured JSON, and exits cleanly", async () => {
    await reset();
    const now = new Date();
    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(now.getTime() - 2 * HOUR),
      windows: [{ start: new Date(now.getTime() - 2 * HOUR), end: null }],
      lastSuccessfulSync: new Date(now.getTime() - MINUTE),
      completedThrough: new Date(now.getTime() - MINUTE),
      nextSyncAt: new Date(now.getTime() + 5 * MINUTE),
    });
    const { album, mapping } = await seedAlbumWithBaseline({ title: "Spawned Album", artist: "Spawned Artist", reviewedAt: new Date(now.getTime() - DAY) });
    await seedMatchedScrobbles({
      conn,
      album,
      mapping,
      artist: "Spawned Artist",
      title: "Spawned Album",
      startAt: new Date(now.getTime() - 45 * MINUTE),
      expiresAt: new Date(now.getTime() + 29 * DAY),
    });
    await enqueueJob("detect", `detect:${conn._id}`, { connectionId: String(conn._id) }, { runAt: new Date(now.getTime() - 10_000) });

    const workerScript = path.join(ROOT, "scripts", "listeningWorker.js");
    const child = spawn(process.execPath, [workerScript], {
      cwd: ROOT,
      env: {
        ...process.env,
        MONGO_URI: replSetUriWithDb,
        LASTFM_SYNC_ENABLED: "false",
        LISTENING_DETECTION_ENABLED: "true",
        LASTFM_DISCOVERY_ENABLED: "false",
        LASTFM_DEEP_SWEEP_ENABLED: "false",
        LISTENING_AUTO_DIARY_ENABLED: "false",
        LASTFM_PILOT_USER_IDS: "user-1",
        RAILWAY_REPLICA_ID: "test-replica-1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    const exitPromise = new Promise((resolve) => {
      child.on("close", (code, signal) => resolve({ code, signal }));
    });

    try {
      const deadline = Date.now() + 15_000;
      let done = false;
      while (Date.now() < deadline) {
        const job = await Job.findOne({ key: `detect:${conn._id}` }).lean();
        const count = await Detection.countDocuments({ connectionId: conn._id });
        if (job?.status === "done" && count === 1 && stderr.includes('"stage":"finalize"')) {
          done = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(done, true, `spawned worker did not finish detect job within 15s; stderr=${stderr}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
    }

    const exit = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        reject(new Error("worker child did not exit after SIGTERM"));
      }, 5_000)),
    ]);

    if (process.platform === "win32") {
      assert.ok((exit.code === 0 && exit.signal === null) || exit.signal === "SIGTERM", `unexpected exit: ${JSON.stringify(exit)}`);
    } else {
      assert.equal(exit.code, 0);
      assert.equal(exit.signal, null);
    }

    const progressEvents = stderr
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("Listening worker progress: "))
      .map((line) => JSON.parse(line.slice("Listening worker progress: ".length)));

    assert.ok(progressEvents.length >= 2, `expected progress logs, got ${stderr}`);
    assert.ok(progressEvents.some((ev) => ev.type === "detect" && ev.stage === "discover"));
    assert.ok(progressEvents.some((ev) => ev.type === "detect" && ev.stage === "finalize" && ev.status === "done"));
    for (const ev of progressEvents) {
      assert.equal(ev.type, "detect");
      assert.match(ev.jobId, /^[a-f0-9]{16}$/);
      assert.equal(ev.attempt, 1);
      assert.match(ev.workerId, /^test-replica-1-/);
    }

    const combined = `${stdout}\n${stderr}`;
    for (const forbidden of ["user-1", "listener", `detect:${conn._id}`, replSetUriWithDb, "mongodb://"]) {
      assert.equal(combined.includes(forbidden), false, `worker output must not leak ${forbidden}`);
    }
  });

  await t.test("Scenario E2: listeningWorker main() in-process against MongoMemoryReplSet backs off failing detect, runs sync, and stops on SIGTERM", async () => {
    await reset();
    const now = new Date();
    const oldSync = new Date(now.getTime() - 2 * HOUR);
    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(now.getTime() - DAY),
      windows: [{ start: new Date(now.getTime() - DAY), end: null }],
      lastSuccessfulSync: oldSync,
      completedThrough: oldSync,
      nextSyncAt: new Date(now.getTime() - 5 * MINUTE),
    });
    const { album, mapping } = await seedAlbumWithBaseline({ title: "Inproc Album", artist: "Inproc Artist", reviewedAt: new Date(now.getTime() - DAY) });
    await seedMatchedScrobbles({
      conn,
      album,
      mapping,
      artist: "Inproc Artist",
      title: "Inproc Album",
      startAt: new Date(now.getTime() - 3 * HOUR),
      expiresAt: new Date(now.getTime() + 29 * DAY),
    });
    await Job.create({
      key: `detect:${conn._id}`,
      type: "detect",
      payload: { connectionId: String(conn._id) },
      status: "pending",
      runAt: new Date(now.getTime() - 30 * MINUTE),
      attempts: 5,
    });

    await mongoose.disconnect();
    const signals = new EventEmitter();
    const logs = [];
    const runTimes = [];
    try {
      await workerMain({
        env: {
          ...FULL_ENV,
          LASTFM_DISCOVERY_ENABLED: "false",
          LASTFM_DEEP_SWEEP_ENABLED: "false",
          MONGO_URI: replSetUriWithDb,
          RAILWAY_REPLICA_ID: "inproc-replica",
        },
        signals,
        log: (line) => logs.push(line),
        runWorkerOnce: (args) => runWorkerOnce({
          ...args,
          provider: emptyProvider(),
          ownerExists: async () => true,
          sessionFactory: async () => {
            if (runTimes.at(-1) === "detect") {
              throw Object.assign(new Error("simulated detect db glitch"), { code: "ECONNRESET" });
            }
            return mongoose.startSession();
          },
          diagnostics: (event) => {
            if (event.type) runTimes.push(event.type);
            args.diagnostics(event);
          },
        }),
        sleep: async () => {
          signals.emit("SIGTERM");
        },
      });
    } finally {
      if (mongoose.connection.readyState !== 1) {
        await mongoose.connect(replSetUriWithDb);
      }
    }

    const finalConn = await Connection.findById(conn._id).lean();
    assert.ok(finalConn.lastSuccessfulSync.getTime() > oldSync.getTime());
    assert.ok(finalConn.completedThrough.getTime() > oldSync.getTime());

    const detectAfter = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(detectAfter.status, "pending");
    assert.equal(detectAfter.attempts, 6);
    assert.equal(detectAfter.error, "ECONNRESET");
    assert.ok(detectAfter.runAt.getTime() > now.getTime());

    const syncAfter = await Job.findOne({ key: `sync:${conn._id}` }).lean();
    assert.equal(syncAfter.status, "done");

    assert.ok(logs.some((line) => line.includes("Listening worker job failed: ECONNRESET")));
    const joined = logs.join("\n");
    for (const forbidden of ["user-1", "listener", `detect:${conn._id}`, `sync:${conn._id}`, replSetUriWithDb, "mongodb://"]) {
      assert.equal(joined.includes(forbidden), false, `in-process worker logs must not leak ${forbidden}`);
    }
  });
});
