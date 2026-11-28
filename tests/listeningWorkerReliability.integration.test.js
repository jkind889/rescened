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
const { moderate } = require("../lib/listening/moderation");
const { setAutoDiary } = require("../lib/listening/publication");
const { DETECT_RUN_BUDGET_MS, MAX_DETECT_ALBUMS_PER_RUN, MAX_DETECT_ALBUMS_PER_TRANSACTION, enqueueDetectionForExpiry, enqueueDetectionForMapping, reconcileConnection } = require("../lib/listening/reconciliation");
const { RETENTION_MS, runWorkerOnce } = require("../lib/listening/worker");
const { collectMetrics } = require("../scripts/listeningMetrics");
const { main: workerMain } = require("../scripts/listeningWorker");

const { Connection, Scrobble, MappingCase, AlbumMapping, Job, Detection, DetectionEvidence } = Listening;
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

async function waitForBarrier(barrier, workerPromise, label, timeoutMs = 10_000) {
  let timer = null;
  try {
    await Promise.race([
      barrier.promise,
      workerPromise.then((res) => {
        throw new Error(`${label}: worker exited before reaching barrier: ${JSON.stringify(res)}`);
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}: timed out waiting for barrier`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function releaseAndSettle(resumes, workers) {
  for (const resume of resumes) resume?.resolve();
  await Promise.allSettled(workers.filter(Boolean));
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
      attempts: 5,
      consecutiveFailures: 2,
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
    assert.equal(detectJob.attempts, 6);
    assert.equal(detectJob.consecutiveFailures, 3);
    assert.ok(detectJob.runAt.getTime() > now.getTime(), "detect must back off past now");
    assert.equal(detectJob.runAt.getTime(), now.getTime() + jobRetryDelayMs({ type: "detect", consecutiveFailures: 3 }));
    assert.notEqual(
      detectJob.runAt.getTime(),
      now.getTime() + jobRetryDelayMs({ type: "detect", attempts: 6 }),
      "backoff must use consecutiveFailures rather than cumulative attempts",
    );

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
        consecutiveFailures: 4,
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
    assert.equal(reclaimed.consecutiveFailures, 5);
    assert.equal(reclaimed.runAt.getTime(), now.getTime() + jobRetryDelayMs({ type: "detect", attempts: 4, consecutiveFailures: 5 }));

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

    let snapshotAfterB;
    let workerAResult;
    try {
      await waitForBarrier(enteredSessionFactory, workerAPromise, "Scenario B1 sessionFactory");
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

      snapshotAfterB = {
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
      workerAResult = await workerAPromise;
      assert.equal(workerAResult.status, "error");
      assert.equal(workerAResult.error, "job_lease_lost");
    } finally {
      await releaseAndSettle([releaseWorkerA], [workerAPromise]);
    }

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

    let afterB;
    try {
      await waitForBarrier(pausedInDiscover, workerADiscoverPromise, "Scenario B2 discover");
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

      afterB = {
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
    } finally {
      aggregateMock.mock.restore();
      await releaseAndSettle([resumeDiscover], [workerADiscoverPromise]);
    }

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

    let tB;
    try {
      await waitForBarrier(pausedFetch, workerAPromise, "Scenario B3 subcase 1");
      const tReclaim = new Date(t0.getTime() + leaseMs + 1_000);
      await runWorkerOnce(workerOptions({ workerId: "sync-b", clock: () => tReclaim, types: ["sync"] }));
      const reclaimed = await Job.findOne({ key: `sync:${conn._id}` }).lean();
      tB = new Date(reclaimed.runAt.getTime() + 1_000);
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
    } finally {
      await releaseAndSettle([resumeFetch], [workerAPromise]);
    }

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
    let tB2;
    try {
      await waitForBarrier(pausedErrFetch, errAPromise, "Scenario B3 subcase 2");
      await runWorkerOnce(workerOptions({ workerId: "sync-err-b", clock: () => new Date(tB.getTime() + leaseMs + 1_000), types: ["sync"] }));
      const errReclaimed = await Job.findOne({ key: `sync:${conn._id}` }).lean();
      tB2 = new Date(errReclaimed.runAt.getTime() + 1_000);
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
    } finally {
      await releaseAndSettle([resumeErrFetch], [errAPromise]);
    }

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
    let tB3;
    try {
      await waitForBarrier(pausedOwner, ownerAPromise, "Scenario B3 subcase 3");
      await runWorkerOnce(workerOptions({ workerId: "sync-owner-b", clock: () => new Date(tB2.getTime() + leaseMs + 1_000), types: ["sync"] }));
      const ownerReclaimed = await Job.findOne({ key: `sync:${conn._id}` }).lean();
      tB3 = new Date(ownerReclaimed.runAt.getTime() + 1_000);
      assert.equal((await runWorkerOnce(workerOptions({ workerId: "sync-owner-b", clock: () => tB3, types: ["sync"] }))).status, "done");
      resumeOwner.resolve();
      const ownerAResult = await ownerAPromise;
      assert.equal(ownerAResult.error, "job_lease_lost");
      assert.equal((await Connection.findById(conn._id).lean()).state, "active");
      assert.equal(await Job.countDocuments({ type: "cleanup" }), 0);
    } finally {
      await releaseAndSettle([resumeOwner], [ownerAPromise]);
    }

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
    assert.equal(pendingJob.rerunRequested, true);
    assert.equal(pendingJob.progress.rerun, true);

    await Job.updateOne(
      { _id: pendingJob._id },
      { $unset: { "progress.rerun": "" }, $set: { rerunRequested: false, rerunRunAt: null, rerunPayload: null, rerunResetBackoff: false } },
    );
    await setAutoDiary({ userId: "user-1", body: { enabled: true }, env: FULL_ENV, clock: () => now });
    pendingJob = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(pendingJob.status, "pending");
    assert.equal(pendingJob.progress.detect.albumCursor, sortedAlbumIds[5]);
    assert.equal(pendingJob.rerunRequested, true);
    assert.equal(pendingJob.progress.rerun, true);

    await Job.updateOne(
      { _id: pendingJob._id },
      { $unset: { "progress.rerun": "" }, $set: { rerunRequested: false, rerunRunAt: null, rerunPayload: null, rerunResetBackoff: false } },
    );
    await enqueueDetectionForMapping(albums[1].mapping, { enqueueJob, env: FULL_ENV, pilotAllowed, runAt: now });
    pendingJob = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(pendingJob.status, "pending");
    assert.equal(pendingJob.progress.detect.albumCursor, sortedAlbumIds[5]);
    assert.equal(pendingJob.rerunRequested, true);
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
      sessionFactory: async () => {
        if (!pausedOnce) {
          pausedOnce = true;
          pausedRunning.resolve();
          await resumeRunning.promise;
        }
        return mongoose.startSession();
      },
    }));

    try {
      await waitForBarrier(pausedRunning, runningDetectPromise, "Scenario C running detect");
      const whileRunningBefore = await Job.findOne({ key: `detect:${conn._id}` }).lean();
      assert.equal(whileRunningBefore.status, "running");
      assert.ok(whileRunningBefore.leaseToken);

      await setTimeZone({ userId: "user-1", body: { timeZone: "Europe/London" }, env: FULL_ENV, clock: () => now });
      await setAutoDiary({ userId: "user-1", body: { enabled: true }, env: FULL_ENV, clock: () => now });
      await enqueueDetectionForMapping(albums[2].mapping, { enqueueJob, env: FULL_ENV, pilotAllowed, runAt: now });

      const whileRunningAfter = await Job.findOne({ key: `detect:${conn._id}` }).lean();
      assert.equal(whileRunningAfter.status, "running");
      assert.equal(whileRunningAfter.leaseToken, whileRunningBefore.leaseToken);
      assert.equal(whileRunningAfter.rerunRequested, true);
      assert.equal(whileRunningAfter.progress.rerun, true);

      resumeRunning.resolve();
      const pass1 = await runningDetectPromise;
      assert.equal(pass1.status, "pending", "rerun flag must requeue detect once after pass finishes");
    } finally {
      await releaseAndSettle([resumeRunning], [runningDetectPromise]);
    }

    const queuedRerun = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(queuedRerun.status, "pending");
    assert.deepEqual(queuedRerun.progress, {});
    assert.equal(queuedRerun.attempts, 0);

    const pass2 = await runWorkerOnce(workerOptions({
      clock: () => now,
      types: ["detect"],
    }));
    assert.equal(pass2.status, "done");
  });

  await t.test("Scenario D: sync freshness monitor end-to-end against MongoDB and spawned listeningMetrics CLI", async () => {
    await reset();
    const now = new Date();
    const secretEnv = { ...FULL_ENV, LASTFM_PILOT_USER_IDS: "user-secret-d" };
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
      env: secretEnv,
      types: ["sync"],
    }));
    assert.equal(syncRes.status, "done");

    const updated = await Connection.findById(conn._id).lean();
    assert.equal(updated.lastSuccessfulSync.toISOString(), now.toISOString());
    assert.equal(updated.completedThrough.toISOString(), now.toISOString());

    const healthyMetrics = await collectMetrics(new Date(), { env: secretEnv });
    assert.equal(healthyMetrics.syncFreshness.healthy, true);
    assert.equal(healthyMetrics.syncFreshness.emptyScanHealthy, true);
    assert.deepEqual(healthyMetrics.syncFreshness.alertReasons, []);

    const metricsScript = path.join(ROOT, "scripts", "listeningMetrics.js");
    const healthyCli = await runNodeScript(
      metricsScript,
      ["--environment", "test-local", "--check-freshness"],
      { ...process.env, ...secretEnv, MONGO_URI: replSetUriWithDb },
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

    // Non-pilot and sync-disabled scoping must not page for ineligible work or disabled job types.
    await Job.create({
      key: `detect:disabled-${conn._id}`,
      type: "detect",
      payload: { connectionId: String(conn._id) },
      status: "pending",
      runAt: stalledAt,
      attempts: 10,
      consecutiveFailures: 10,
      error: "ECONNRESET",
    });
    const syncDisabled = await collectMetrics(new Date(), {
      env: { LASTFM_SYNC_ENABLED: "false", LISTENING_DETECTION_ENABLED: "false", LASTFM_PILOT_USER_IDS: "user-secret-d" },
    });
    assert.equal(syncDisabled.syncFreshness.healthy, true);
    assert.equal(syncDisabled.syncFreshness.activeConnections, 0);
    assert.equal(syncDisabled.syncFreshness.jobs.total, 0);

    const otherPilot = await collectMetrics(new Date(), {
      env: { ...FULL_ENV, LISTENING_DETECTION_ENABLED: "false", LASTFM_PILOT_USER_IDS: "other-pilot-user" },
    });
    assert.equal(otherPilot.syncFreshness.healthy, true);
    assert.equal(otherPilot.syncFreshness.activeConnections, 0);
    assert.equal(otherPilot.syncFreshness.jobs.total, 0);

    // Former-pilot overdue sync/detect/sweep jobs and global discovery/paused-pilot detect scoping.
    const formerConn = await Connection.create({
      userId: "former-pilot",
      username: "former-listener",
      usernameKey: "former-listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(Date.now() - 2 * DAY),
      windows: [{ start: new Date(Date.now() - 2 * DAY), end: null }],
      lastSuccessfulSync: new Date(Date.now() - MINUTE),
      completedThrough: new Date(Date.now() - MINUTE),
    });
    const pausedPilotConn = await Connection.create({
      userId: "current-pilot",
      username: "paused-listener",
      usernameKey: "paused-listener",
      state: "paused",
      revision: 1,
      connectedAt: new Date(Date.now() - 2 * DAY),
      windows: [{ start: new Date(Date.now() - 2 * DAY), end: new Date(Date.now() - HOUR) }],
      lastSuccessfulSync: new Date(Date.now() - 2 * HOUR),
      completedThrough: new Date(Date.now() - 2 * HOUR),
    });
    const extraJobKeys = [
      `sync:${formerConn._id}`,
      `detect:${formerConn._id}`,
      `sweep:${formerConn._id}`,
      `sync:${pausedPilotConn._id}`,
      `detect:${pausedPilotConn._id}`,
      "discovery:global-check",
    ];
    await Job.create([
      {
        key: extraJobKeys[0],
        type: "sync",
        payload: { connectionId: String(formerConn._id) },
        status: "pending",
        runAt: stalledAt,
        attempts: 1,
      },
      {
        key: extraJobKeys[1],
        type: "detect",
        payload: { connectionId: String(formerConn._id) },
        status: "pending",
        runAt: stalledAt,
        attempts: 8,
        consecutiveFailures: 8,
        error: "ECONNRESET",
      },
      {
        key: extraJobKeys[2],
        type: "sweep",
        payload: { connectionId: String(formerConn._id) },
        status: "pending",
        runAt: stalledAt,
        attempts: 8,
        consecutiveFailures: 8,
        error: "ECONNRESET",
      },
      {
        key: extraJobKeys[3],
        type: "sync",
        payload: { connectionId: String(pausedPilotConn._id) },
        status: "pending",
        runAt: stalledAt,
        attempts: 1,
      },
      {
        key: extraJobKeys[4],
        type: "detect",
        payload: { connectionId: String(pausedPilotConn._id) },
        status: "pending",
        runAt: stalledAt,
        attempts: 8,
        consecutiveFailures: 8,
        error: "ECONNRESET",
      },
    ]);
    try {
      const zeroPilotWithFormerJobs = await collectMetrics(new Date(), {
        env: { ...FULL_ENV, LASTFM_PILOT_USER_IDS: "other-pilot-user" },
      });
      assert.equal(zeroPilotWithFormerJobs.syncFreshness.healthy, true);
      assert.deepEqual(zeroPilotWithFormerJobs.syncFreshness.alertReasons, []);
      assert.equal(zeroPilotWithFormerJobs.syncFreshness.jobs.total, 0);

      await Job.create({
        key: extraJobKeys[5],
        type: "discovery",
        payload: { caseId: crypto.randomUUID(), key: "global" },
        status: "pending",
        runAt: stalledAt,
        attempts: 8,
        consecutiveFailures: 8,
        error: "ECONNRESET",
      });
      const globalNoPilot = await collectMetrics(new Date(), {
        env: { ...FULL_ENV, LASTFM_PILOT_USER_IDS: "" },
      });
      assert.equal(globalNoPilot.syncFreshness.healthy, false);
      assert.deepEqual(globalNoPilot.syncFreshness.alertReasons, ["repeated_job_failures"]);
      assert.equal(globalNoPilot.syncFreshness.jobs.total, 1);

      await Job.deleteOne({ key: extraJobKeys[5] });
      const pausedOnlyPilot = await collectMetrics(new Date(), {
        env: { ...FULL_ENV, LASTFM_PILOT_USER_IDS: "current-pilot" },
      });
      assert.equal(pausedOnlyPilot.syncFreshness.healthy, false);
      assert.deepEqual(pausedOnlyPilot.syncFreshness.alertReasons, ["repeated_job_failures"]);
      assert.equal(pausedOnlyPilot.syncFreshness.jobs.starvedSync, 0);
      assert.equal(pausedOnlyPilot.syncFreshness.jobs.total, 1);
    } finally {
      await Job.deleteMany({ key: { $in: extraJobKeys } });
      await Connection.deleteMany({ _id: { $in: [formerConn._id, pausedPilotConn._id] } });
    }

    const stalledMetrics = await collectMetrics(new Date(), { env: secretEnv });
    assert.equal(stalledMetrics.syncFreshness.healthy, false);
    assert.ok(stalledMetrics.syncFreshness.alertReasons.includes("stale_last_successful_sync"));
    assert.ok(stalledMetrics.syncFreshness.alertReasons.includes("stale_completed_through"));

    const stalledCli = await runNodeScript(
      metricsScript,
      ["--environment", "test-local", "--check-freshness"],
      { ...process.env, ...secretEnv, MONGO_URI: replSetUriWithDb },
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

  await t.test("Scenario F: atomic enqueue/finalization barriers prevent lost reruns and preserve moderator refresh", async (t) => {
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
    });
    const key = `detect:${conn._id}`;

    // Interleaving A: finalizeCompletedJob reads running job with no rerun yet; concurrent enqueue sets rerunRequested; finalize retries CAS and transitions to pending.
    await enqueueJob("detect", key, { connectionId: String(conn._id) }, { runAt: now });
    const origFindOneAndUpdate = Job.findOneAndUpdate.bind(Job);
    let injectedBarrierA = false;
    const mockFauA = t.mock.method(Job, "findOneAndUpdate", function (filter, update, opts) {
      if (!injectedBarrierA && filter?.status === "running" && update?.$set?.status === "done") {
        injectedBarrierA = true;
        const q = {
          lean: async () => {
            await enqueueJob("detect", key, { connectionId: String(conn._id) }, {
              reopenDone: true,
              rerunRunning: true,
              queueAfterCooldown: true,
              runAt: now,
            });
            return origFindOneAndUpdate(filter, update, opts).lean();
          },
        };
        return q;
      }
      return origFindOneAndUpdate(filter, update, opts);
    });
    try {
      const resA = await runWorkerOnce(workerOptions({ clock: () => now, types: ["detect"] }));
      assert.equal(injectedBarrierA, true);
      assert.equal(resA.status, "pending");
      const jobA = await Job.findOne({ key }).lean();
      assert.equal(jobA.status, "pending");
      assert.equal(jobA.rerunRequested, false);
    } finally {
      mockFauA.mock.restore();
    }

    // Complete cleanly first for Interleaving B, and seed 1 album so detect opens a tx session.
    assert.equal((await runWorkerOnce(workerOptions({ clock: () => now, types: ["detect"] }))).status, "done");
    const barrierSeed = await seedAlbumWithBaseline({ title: "Barrier Album", artist: "Barrier Artist" });
    await seedMatchedScrobbles({ conn, album: barrierSeed.album, mapping: barrierSeed.mapping, artist: "Barrier Artist", title: "Barrier Album", startAt: new Date(now.getTime() - HOUR) });

    // Interleaving B: enqueueJob reads running job; worker finishes to done before enqueueJob updates; enqueueJob retries CAS and reopens done -> pending.
    await enqueueJob("detect", key, { connectionId: String(conn._id) }, { reopenDone: true, runAt: now });
    const pausedTx = deferred();
    const resumeTx = deferred();
    let txHooked = false;
    const workerPromiseB = runWorkerOnce(workerOptions({
      clock: () => now,
      types: ["detect"],
      sessionFactory: async () => {
        if (!txHooked) {
          txHooked = true;
          pausedTx.resolve();
          await resumeTx.promise;
        }
        return mongoose.startSession();
      },
    }));
    try {
      await waitForBarrier(pausedTx, workerPromiseB, "Scenario F interleaving B");

      let readRunningFirst = false;
      const wrappedJob = {
        findOne(...args) {
          const query = Job.findOne(...args);
          const origLean = query.lean.bind(query);
          query.lean = async () => {
            const doc = await origLean();
            if (!readRunningFirst && doc?.status === "running") {
              readRunningFirst = true;
              resumeTx.resolve();
              const workerDone = await workerPromiseB;
              assert.equal(workerDone.status, "done");
            }
            return doc;
          };
          return query;
        },
        findOneAndUpdate: (...args) => Job.findOneAndUpdate(...args),
        updateOne: (...args) => Job.updateOne(...args),
      };
      await enqueueJob("detect", key, { connectionId: String(conn._id) }, {
        reopenDone: true,
        rerunRunning: true,
        queueAfterCooldown: true,
        runAt: now,
        Job: wrappedJob,
      });
      assert.equal(readRunningFirst, true);
      const jobB = await Job.findOne({ key }).lean();
      assert.equal(jobB.status, "pending");
      assert.equal(jobB.rerunRequested, false);
    } finally {
      await releaseAndSettle([resumeTx], [workerPromiseB]);
    }

    // Moderator refresh (allowApproved: true) during a running discovery job AND during terminal failure preserves payload & clears failure state.
    const prevModerators = process.env.MODERATOR_USER_IDS;
    process.env.MODERATOR_USER_IDS = "moderator";
    const pausedDisc = deferred();
    const resumeDisc = deferred();
    const pausedFailDisc = deferred();
    const resumeFailDisc = deferred();
    let runningDisc;
    let failingDisc;
    try {
      const mCase = await MappingCase.create({
        caseId: crypto.randomUUID(),
        key: mappingKey("Artist Refresh", "Album Refresh"),
        artist: "Artist Refresh",
        album: "Album Refresh",
        artistKey: normalize("Artist Refresh"),
        albumKey: normalize("Album Refresh"),
        status: "pending",
        revision: 1,
        evidenceHash: "hash-v1",
      });
      const discKey = `discovery:${mCase.caseId}`;
      // Run 1 starts implicit (no allowApproved) while case is pending; concurrent enqueue asks for allowApproved: true.
      await enqueueJob("discovery", discKey, { caseId: mCase.caseId, key: mCase.key }, { runAt: now });
      let discoverCalls = 0;
      const runDiscWorker = () => runWorkerOnce(workerOptions({
        clock: () => now,
        types: ["discovery"],
        discovery: {
          async discover() {
            discoverCalls += 1;
            if (discoverCalls === 1) {
              pausedDisc.resolve();
              await resumeDisc.promise;
              return { incomplete: false, candidates: [], evidence: [], evidenceHash: "hash-v2" };
            }
            if (discoverCalls === 2) {
              pausedFailDisc.resolve();
              await resumeFailDisc.promise;
              return { incomplete: false, candidates: [], evidence: [], evidenceHash: "hash-v3" };
            }
            return { incomplete: false, candidates: [], evidence: [], evidenceHash: "hash-v3" };
          },
        },
      }));

      runningDisc = runDiscWorker();
      await waitForBarrier(pausedDisc, runningDisc, "Scenario F moderator refresh run 1");
      await enqueueJob("discovery", discKey, { caseId: mCase.caseId, key: mCase.key, allowApproved: true }, {
        reopenDone: true,
        reopenTerminal: true,
        rerunRunning: true,
        refreshPending: true,
        runAt: now,
      });
      resumeDisc.resolve();
      const firstDiscRes = await runningDisc;
      assert.equal(firstDiscRes.status, "pending");
      const queuedRefresh = await Job.findOne({ key: discKey }).lean();
      assert.equal(queuedRefresh.payload.allowApproved, true);
      assert.equal(queuedRefresh.attempts, 0);
      assert.equal(queuedRefresh.consecutiveFailures, 0);

      // Approve case before Run 2; allowApproved: true ensures discover() runs, then concurrent moderate refresh causes terminal mapping_case_revision_changed.
      await MappingCase.updateOne({ caseId: mCase.caseId }, { $set: { status: "approved" } });
      failingDisc = runDiscWorker();
      await waitForBarrier(pausedFailDisc, failingDisc, "Scenario F moderator refresh run 2");
      await moderate(mCase.caseId, "refresh", { expectedRevision: 2, reason: "Second refresh during run" }, "moderator", { clock: () => now });
      resumeFailDisc.resolve();
      const failDiscRes = await failingDisc;
      assert.equal(discoverCalls, 2, "Run 2 must have executed with upgraded allowApproved: true");
      assert.equal(failDiscRes.error, "mapping_case_revision_changed");

      const afterTerminalRefresh = await Job.findOne({ key: discKey }).lean();
      assert.equal(afterTerminalRefresh.status, "pending", "moderator refresh must not be discarded by terminal failure");
      assert.equal(afterTerminalRefresh.terminalError, false);
      assert.equal(afterTerminalRefresh.payload.allowApproved, true);
      assert.equal(afterTerminalRefresh.attempts, 0);
      assert.equal(afterTerminalRefresh.consecutiveFailures, 0);
      assert.equal((await MappingCase.findOne({ caseId: mCase.caseId }).lean()).discoveryError, "");

      const finalDiscRes = await runDiscWorker();
      assert.equal(finalDiscRes.status, "done");
      assert.equal(discoverCalls, 3);
      const finalCase = await MappingCase.findOne({ caseId: mCase.caseId }).lean();
      assert.equal(finalCase.status, "approved");
      assert.equal(finalCase.evidenceHash, "hash-v3");
    } finally {
      await releaseAndSettle([resumeDisc, resumeFailDisc], [runningDisc, failingDisc]);
      if (prevModerators === undefined) delete process.env.MODERATOR_USER_IDS;
      else process.env.MODERATOR_USER_IDS = prevModerators;
    }

    // Concurrent first-insert race: caller 2 reads null, caller 1 inserts & claims running, caller 2 sees upsertedCount=0 -> retries CAS & marks rerunRequested.
    const firstRaceKey = `reprocess:first-race:${conn._id}`;
    let racedFirstInsert = false;
    const raceWrappedJob = {
      findOne(...args) {
        const query = Job.findOne(...args);
        const origLean = query.lean.bind(query);
        query.lean = async () => origLean();
        return query;
      },
      async updateOne(filter, update, opts) {
        if (!racedFirstInsert && filter?.key === firstRaceKey && opts?.upsert) {
          racedFirstInsert = true;
          await enqueueJob("reprocess", firstRaceKey, { key: "k1", mappingId: "m1", mappingRevision: 1 }, { runAt: now });
          await Job.findOneAndUpdate(
            { key: firstRaceKey, status: "pending" },
            { $set: { status: "running", leaseToken: "first-race-tok", leaseUntil: new Date(now.getTime() + 60_000), leaseOwner: "worker-1" }, $inc: { attempts: 1 } },
          );
        }
        return Job.updateOne(filter, update, opts);
      },
      findOneAndUpdate: (...args) => Job.findOneAndUpdate(...args),
    };
    const raceResult = await enqueueJob("reprocess", firstRaceKey, { key: "k1", mappingId: "m1", mappingRevision: 2 }, {
      reopenDone: true,
      rerunRunning: true,
      refreshPending: true,
      runAt: now,
      Job: raceWrappedJob,
    });
    assert.equal(racedFirstInsert, true);
    assert.equal(raceResult.status, "running");
    assert.equal(raceResult.rerunRequested, true);
    assert.equal(raceResult.rerunPayload.mappingRevision, 2);
  });

  await t.test("Scenario G: transactional write fencing prevents stale failure errors, retention gaps, and reprocess fanout", async (t) => {
    await reset();
    const t0 = new Date("2026-11-27T10:00:00Z");
    const leaseMs = 1_000;
    const oldStart = new Date(t0.getTime() - RETENTION_MS - 2 * DAY);
    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: oldStart,
      windows: [{ start: oldStart, end: null }],
      lastSuccessfulSync: t0,
      completedThrough: t0,
      nextSyncAt: t0,
    });
    const syncKey = `sync:${conn._id}`;
    await enqueueJob("sync", syncKey, { connectionId: String(conn._id), connectionRevision: 1 }, { runAt: t0 });

    // Subcase 1: stale sync failure transaction aborts when lease is reclaimed before commit, preserving Worker B's cleared error: null.
    let sessionIdx = 0;
    const pausedErrFail = deferred();
    const resumeErrFail = deferred();
    sessionIdx = 0;
    const errPromiseA = runWorkerOnce(workerOptions({
      workerId: "sync-tx-a",
      leaseMs,
      clock: () => t0,
      types: ["sync"],
      provider: {
        async recentTracks() {
          throw Object.assign(new Error("upstream down"), { code: "lastfm_unavailable" });
        },
      },
      sessionFactory: async () => {
        sessionIdx += 1;
        if (sessionIdx === 1) {
          pausedErrFail.resolve();
          await resumeErrFail.promise;
        }
        return mongoose.startSession();
      },
    }));
    try {
      await waitForBarrier(pausedErrFail, errPromiseA, "Scenario G subcase 1");
      const tReclaim = new Date(t0.getTime() + leaseMs + 1_000);
      await runWorkerOnce(workerOptions({ workerId: "sync-tx-b", clock: () => tReclaim, types: ["sync"] }));
      const reclaimedJob = await Job.findOne({ key: syncKey }).lean();
      const bDone = await runWorkerOnce(workerOptions({
        workerId: "sync-tx-b",
        clock: () => new Date(reclaimedJob.runAt.getTime() + 1_000),
        types: ["sync"],
      }));
      assert.equal(bDone.status, "done");
      assert.equal((await Connection.findById(conn._id).lean()).error, null);
      resumeErrFail.resolve();
      const staleErrResult = await errPromiseA;
      assert.equal(staleErrResult.error, "job_lease_lost");
      assert.equal((await Connection.findById(conn._id).lean()).error, null);
    } finally {
      await releaseAndSettle([resumeErrFail], [errPromiseA]);
    }

    // Subcase 2: retentionGap write inside syncJob rolls back when lease expires inside runFencedTransaction.
    await Connection.updateOne({ _id: conn._id }, { $set: { retentionGap: null, completedThrough: null } });
    await enqueueJob("sync", syncKey, { connectionId: String(conn._id), connectionRevision: 1 }, { reopenDone: true, runAt: t0 });
    let gapTxCount = 0;
    let gapClockTime = t0;
    const origConnGapUpdate = Connection.updateOne.bind(Connection);
    const gapSpy = t.mock.method(Connection, "updateOne", async function (filter, update, opts) {
      const res = await origConnGapUpdate(filter, update, opts);
      if (update?.$set?.retentionGap && opts?.session) {
        gapClockTime = new Date(t0.getTime() + leaseMs + 5_000);
      }
      return res;
    });
    try {
      const gapFail = await runWorkerOnce(workerOptions({
        workerId: "sync-gap-stale",
        leaseMs,
        clock: () => gapClockTime,
        types: ["sync"],
        sessionFactory: async () => {
          gapTxCount += 1;
          return mongoose.startSession();
        },
      }));
      assert.ok(gapTxCount >= 1);
      assert.equal(gapFail.error, "job_lease_lost");
      assert.equal((await Connection.findById(conn._id).lean()).retentionGap, null);
    } finally {
      gapSpy.mock.restore();
    }

    // Subcase 3: reprocessJob detect fanout rolls back when lease expires before runFencedTransaction commit.
    const { album, mapping } = await seedAlbumWithBaseline({ title: "Fanout Album", artist: "Fanout Artist" });
    await seedMatchedScrobbles({ conn, album, mapping, artist: "Fanout Artist", title: "Fanout Album", startAt: new Date(t0.getTime() - HOUR) });
    await Job.deleteMany({ key: `detect:${conn._id}` });
    const reprocessKey = `reprocess:${mapping.key}:${mapping.revision}`;
    await enqueueJob("reprocess", reprocessKey, { key: mapping.key, mappingId: mapping.mappingId, mappingRevision: mapping.revision }, { runAt: t0 });
    let repClock = t0;
    const origJobUpdateOne = Job.updateOne.bind(Job);
    const repSpy = t.mock.method(Job, "updateOne", function (filter, update, opts) {
      if (filter?.key === `detect:${conn._id}` && opts?.session) {
        repClock = new Date(t0.getTime() + leaseMs + 5_000);
      }
      return origJobUpdateOne(filter, update, opts);
    });
    try {
      const repFail = await runWorkerOnce(workerOptions({
        workerId: "reprocess-stale",
        leaseMs,
        clock: () => repClock,
        types: ["reprocess"],
      }));
      assert.equal(repFail.error, "job_lease_lost");
      assert.equal(await Job.countDocuments({ key: `detect:${conn._id}` }), 0);
    } finally {
      repSpy.mock.restore();
    }

    // Subcase 1b: post-Connection.updateOne lease expiry on terminal sync failure rolls back BOTH Connection.error and Connection.nextSyncAt.
    await Connection.updateOne({ _id: conn._id }, { $set: { state: "active", revision: 1, error: null, nextSyncAt: t0, completedThrough: t0 } });
    await enqueueJob("sync", syncKey, { connectionId: String(conn._id), connectionRevision: 1 }, { reopenDone: true, reopenTerminal: true, runAt: t0 });
    let termClock = t0;
    const origTermConnUpdate = Connection.updateOne.bind(Connection);
    const termSpy = t.mock.method(Connection, "updateOne", async function (filter, update, opts) {
      const res = await origTermConnUpdate(filter, update, opts);
      if (update?.$set?.error?.code === "lastfm_page_limit_exceeded" && opts?.session) {
        termClock = new Date(t0.getTime() + leaseMs + 5_000);
      }
      return res;
    });
    try {
      const termFail = await runWorkerOnce(workerOptions({
        workerId: "sync-term-stale",
        leaseMs,
        clock: () => termClock,
        types: ["sync"],
        provider: {
          async recentTracks() {
            return { page: 1, totalPages: 1001, tracks: [] };
          },
        },
      }));
      assert.equal(termFail.error, "job_lease_lost");
      const connAfterTerm = await Connection.findById(conn._id).lean();
      assert.equal(connAfterTerm.error, null);
      assert.equal(connAfterTerm.nextSyncAt.toISOString(), t0.toISOString());
    } finally {
      termSpy.mock.restore();
    }

    // Subcase 4: older separate discovery job cannot overwrite a newer job's clean MappingCase state.
    const discCase = await MappingCase.create({
      caseId: crypto.randomUUID(),
      key: mappingKey("Concurrent Artist", "Concurrent Album"),
      artist: "Concurrent Artist",
      album: "Concurrent Album",
      artistKey: normalize("Concurrent Artist"),
      albumKey: normalize("Concurrent Album"),
      status: "pending",
      revision: 1,
      discoveryGeneration: 0,
      evidenceHash: "hash-0",
      discoveryError: "prior_error",
    });
    const job1Key = `discovery:${discCase.key}:1`;
    const job2Key = `discovery:${discCase.caseId}`;
    await enqueueJob("discovery", job1Key, { caseId: discCase.caseId, key: discCase.key }, { runAt: t0 });
    const pausedOldA = deferred();
    const resumeOldA = deferred();
    let job1Paused = false;
    const oldJobA = runWorkerOnce(workerOptions({
      workerId: "disc-old-a",
      clock: () => t0,
      types: ["discovery"],
      discovery: {
        async discover() {
          if (!job1Paused) {
            job1Paused = true;
            pausedOldA.resolve();
            await resumeOldA.promise;
          }
          return { incomplete: false, candidates: [], evidence: [], evidenceHash: "hash-stale-a" };
        },
      },
    }));
    let tNewer;
    let caseSnap;
    try {
      await waitForBarrier(pausedOldA, oldJobA, "Scenario G subcase 4a");

      tNewer = new Date(t0.getTime() + 5_000);
      await enqueueJob("discovery", job2Key, { caseId: discCase.caseId, key: discCase.key }, { runAt: tNewer });
      const newJobRes = await runWorkerOnce(workerOptions({
        workerId: "disc-new-a",
        clock: () => tNewer,
        types: ["discovery"],
        discovery: {
          async discover() {
            return { incomplete: false, candidates: [], evidence: [{ source: "candidate_discovery", candidatesFound: 0, candidatesShown: 0 }], evidenceHash: "hash-new-a" };
          },
        },
      }));
      assert.equal(newJobRes.status, "done");

      resumeOldA.resolve();
      const oldJobARes = await oldJobA;
      assert.equal(oldJobARes.error, "mapping_case_revision_changed");
      caseSnap = await MappingCase.findOne({ caseId: discCase.caseId }).lean();
      assert.equal(caseSnap.revision, 2);
      assert.equal(caseSnap.discoveryGeneration, 1);
      assert.equal(caseSnap.evidenceHash, "hash-new-a");
      assert.equal(caseSnap.discoveryError, "");
      assert.equal(caseSnap.refreshedAt.toISOString(), tNewer.toISOString());
    } finally {
      await releaseAndSettle([resumeOldA], [oldJobA]);
    }

    // Now test case (b): older job fails with lastfm_timeout after newer job succeeded with UNCHANGED evidence (revision stays 2, discoveryGeneration advances 1 -> 2).
    const job3Key = `discovery:${discCase.key}:2`;
    const tEvenNewer = new Date(tNewer.getTime() + 5_000);
    await enqueueJob("discovery", job3Key, { caseId: discCase.caseId, key: discCase.key }, { runAt: tNewer });
    const pausedOldB = deferred();
    const resumeOldB = deferred();
    const oldJobB = runWorkerOnce(workerOptions({
      workerId: "disc-old-b",
      clock: () => tNewer,
      types: ["discovery"],
      discovery: {
        async discover() {
          pausedOldB.resolve();
          await resumeOldB.promise;
          throw Object.assign(new Error("timed out"), { code: "lastfm_timeout" });
        },
      },
    }));
    try {
      await waitForBarrier(pausedOldB, oldJobB, "Scenario G subcase 4b");

      await enqueueJob("discovery", job2Key, { caseId: discCase.caseId, key: discCase.key }, { reopenDone: true, runAt: tEvenNewer });
      const unchangedNewRes = await runWorkerOnce(workerOptions({
        workerId: "disc-new-b",
        clock: () => tEvenNewer,
        types: ["discovery"],
        discovery: {
          async discover() {
            return { incomplete: false, candidates: caseSnap.candidates, evidence: caseSnap.evidence, evidenceHash: "hash-new-a" };
          },
        },
      }));
      assert.equal(unchangedNewRes.status, "done");

      resumeOldB.resolve();
      const oldJobBRes = await oldJobB;
      assert.equal(oldJobBRes.error, "lastfm_timeout");
      caseSnap = await MappingCase.findOne({ caseId: discCase.caseId }).lean();
      assert.equal(caseSnap.revision, 2);
      assert.equal(caseSnap.discoveryGeneration, 2);
      assert.equal(caseSnap.discoveryError, "");
      assert.equal(caseSnap.refreshedAt.toISOString(), tEvenNewer.toISOString());
    } finally {
      await releaseAndSettle([resumeOldB], [oldJobB]);
    }

    // Subcase 4c (Finding 1): failed MappingCase.findOne() before snapshot leaves case state untouched and records error only on Job.
    await Job.deleteMany({ type: "discovery" });
    const lookupCase = await MappingCase.create({
      caseId: crypto.randomUUID(),
      key: mappingKey("Lookup Fail Artist", "Lookup Fail Album"),
      artist: "Lookup Fail Artist",
      album: "Lookup Fail Album",
      artistKey: normalize("Lookup Fail Artist"),
      albumKey: normalize("Lookup Fail Album"),
      status: "pending",
      revision: 1,
      discoveryGeneration: 0,
      evidenceHash: "lookup-init",
      discoveryError: "old_err",
    });
    const lookupOldKey = `discovery:${lookupCase.key}:1`;
    const lookupNewKey = `discovery:${lookupCase.caseId}`;
    const tLookupOld = new Date("2026-11-27T10:10:00Z");
    const tLookupNew = new Date(tLookupOld.getTime() + 5_000);
    await enqueueJob("discovery", lookupOldKey, { caseId: lookupCase.caseId, key: lookupCase.key }, { runAt: tLookupOld });
    const pausedOldLookup = deferred();
    const resumeOldLookup = deferred();
    let interceptedLookup = false;
    const origCaseFindOne = MappingCase.findOne.bind(MappingCase);
    const lookupSpy = t.mock.method(MappingCase, "findOne", function (filter, ...rest) {
      const query = origCaseFindOne(filter, ...rest);
      if (!interceptedLookup && filter?.caseId === lookupCase.caseId && filter?.key === lookupCase.key && query && typeof query.exec === "function") {
        interceptedLookup = true;
        const origExec = query.exec.bind(query);
        query.exec = async function () {
          pausedOldLookup.resolve();
          await resumeOldLookup.promise;
          throw Object.assign(new Error("lookup unavailable"), { code: "lastfm_unavailable" });
        };
        void origExec;
      }
      return query;
    });
    let oldLookupPromise;
    try {
      oldLookupPromise = runWorkerOnce(workerOptions({
        workerId: "disc-lookup-old",
        clock: () => tLookupOld,
        types: ["discovery"],
        discovery: {
          async discover() {
            throw new Error("discover must not run when MappingCase.findOne fails");
          },
        },
      }));
      await waitForBarrier(pausedOldLookup, oldLookupPromise, "Scenario G subcase 4c");

      await enqueueJob("discovery", lookupNewKey, { caseId: lookupCase.caseId, key: lookupCase.key }, { runAt: tLookupNew });
      const newLookupRes = await runWorkerOnce(workerOptions({
        workerId: "disc-lookup-new",
        clock: () => tLookupNew,
        types: ["discovery"],
        discovery: {
          async discover() {
            return { incomplete: false, candidates: [], evidence: [{ source: "candidate_discovery", candidatesFound: 0, candidatesShown: 0 }], evidenceHash: "lookup-clean" };
          },
        },
      }));
      assert.equal(newLookupRes.status, "done");

      resumeOldLookup.resolve();
      const oldLookupRes = await oldLookupPromise;
      assert.equal(oldLookupRes.status, "error");
      assert.equal(oldLookupRes.error, "lastfm_unavailable");
      const oldLookupJob = await Job.findOne({ key: lookupOldKey }).lean();
      assert.equal(oldLookupJob.status, "pending");
      assert.equal(oldLookupJob.error, "lastfm_unavailable");
      const afterLookupCase = await MappingCase.findOne({ caseId: lookupCase.caseId }).lean();
      assert.equal(afterLookupCase.discoveryError, "");
      assert.equal(afterLookupCase.discoveryGeneration, 1);
      assert.equal(afterLookupCase.evidenceHash, "lookup-clean");
      assert.equal(afterLookupCase.refreshedAt.toISOString(), tLookupNew.toISOString());
    } finally {
      await releaseAndSettle([resumeOldLookup], [oldLookupPromise]);
      lookupSpy.mock.restore();
    }

    // Subcase 4d (Finding 2): older timeout captures same generation before newer moderator_refresh succeeds; newer refresh commits cleanly.
    await Job.deleteMany({ type: "discovery" });
    const timeoutRaceCase = await MappingCase.create({
      caseId: crypto.randomUUID(),
      key: mappingKey("Timeout Race Artist", "Timeout Race Album"),
      artist: "Timeout Race Artist",
      album: "Timeout Race Album",
      artistKey: normalize("Timeout Race Artist"),
      albumKey: normalize("Timeout Race Album"),
      status: "pending",
      revision: 1,
      discoveryGeneration: 0,
      evidenceHash: "hash-init",
      discoveryError: "",
    });
    const tTimeoutStart = new Date("2026-11-27T10:20:00Z");
    const tRefreshStart = new Date("2026-11-27T10:21:00Z");
    const timeoutOldKey = `discovery:${timeoutRaceCase.key}:1`;
    const refreshNewKey = `discovery:${timeoutRaceCase.caseId}`;
    await enqueueJob("discovery", timeoutOldKey, { caseId: timeoutRaceCase.caseId, key: timeoutRaceCase.key }, { runAt: tTimeoutStart });
    const pausedOldTimeout = deferred();
    const resumeOldTimeout = deferred();
    const pausedNewRefresh = deferred();
    const resumeNewRefresh = deferred();
    let oldTimeoutPromise;
    let newRefreshPromise;
    try {
      oldTimeoutPromise = runWorkerOnce(workerOptions({
        workerId: "disc-timeout-old",
        clock: () => tTimeoutStart,
        types: ["discovery"],
        discovery: {
          async discover() {
            pausedOldTimeout.resolve();
            await resumeOldTimeout.promise;
            throw Object.assign(new Error("timed out"), { code: "lastfm_timeout" });
          },
        },
      }));
      await waitForBarrier(pausedOldTimeout, oldTimeoutPromise, "Scenario G subcase 4d old");

      await enqueueJob("discovery", refreshNewKey, { caseId: timeoutRaceCase.caseId, key: timeoutRaceCase.key }, { runAt: tRefreshStart });
      newRefreshPromise = runWorkerOnce(workerOptions({
        workerId: "disc-refresh-new",
        clock: () => tRefreshStart,
        types: ["discovery"],
        discovery: {
          async discover() {
            pausedNewRefresh.resolve();
            await resumeNewRefresh.promise;
            return {
              incomplete: false,
              candidates: [],
              evidence: [{ source: "candidate_discovery", candidatesFound: 0, candidatesShown: 0 }],
              evidenceHash: "hash-fresh-after-timeout",
            };
          },
        },
      }));
      await waitForBarrier(pausedNewRefresh, newRefreshPromise, "Scenario G subcase 4d new");

      resumeOldTimeout.resolve();
      const timeoutOldRes = await oldTimeoutPromise;
      assert.equal(timeoutOldRes.error, "lastfm_timeout");
      const midTimeoutCase = await MappingCase.findOne({ caseId: timeoutRaceCase.caseId }).lean();
      assert.equal(midTimeoutCase.discoveryError, "lastfm_timeout");
      assert.equal(midTimeoutCase.discoveryGeneration, 0);

      resumeNewRefresh.resolve();
      const refreshNewRes = await newRefreshPromise;
      assert.equal(refreshNewRes.status, "done");
      const afterTimeoutRaceCase = await MappingCase.findOne({ caseId: timeoutRaceCase.caseId }).lean();
      assert.equal(afterTimeoutRaceCase.evidenceHash, "hash-fresh-after-timeout");
      assert.equal(afterTimeoutRaceCase.discoveryError, "");
      assert.equal(afterTimeoutRaceCase.discoveryGeneration, 1);
      assert.equal(afterTimeoutRaceCase.refreshedAt.toISOString(), tRefreshStart.toISOString());
    } finally {
      await releaseAndSettle([resumeOldTimeout, resumeNewRefresh], [oldTimeoutPromise, newRefreshPromise]);
    }

    // Subcase 4e: incomplete discovery capturing same generation does not block concurrent newer moderator_refresh.
    await Job.deleteMany({ type: "discovery" });
    const tIncOld = new Date("2026-11-27T10:25:00Z");
    const tIncNew = new Date("2026-11-27T10:26:00Z");
    const incOldKey = `discovery:${timeoutRaceCase.key}:2`;
    await enqueueJob("discovery", incOldKey, { caseId: timeoutRaceCase.caseId, key: timeoutRaceCase.key }, { runAt: tIncOld });
    const pausedOldInc = deferred();
    const resumeOldInc = deferred();
    const pausedNewIncRefresh = deferred();
    const resumeNewIncRefresh = deferred();
    let oldIncPromise;
    let newIncRefreshPromise;
    try {
      oldIncPromise = runWorkerOnce(workerOptions({
        workerId: "disc-inc-old",
        clock: () => tIncOld,
        types: ["discovery"],
        discovery: {
          async discover() {
            pausedOldInc.resolve();
            await resumeOldInc.promise;
            return { incomplete: true, candidates: [], evidence: [{ source: "candidate_discovery" }], evidenceHash: "hash-incomplete-ignore" };
          },
        },
      }));
      await waitForBarrier(pausedOldInc, oldIncPromise, "Scenario G subcase 4e old");

      await enqueueJob("discovery", refreshNewKey, { caseId: timeoutRaceCase.caseId, key: timeoutRaceCase.key }, { reopenDone: true, runAt: tIncNew });
      newIncRefreshPromise = runWorkerOnce(workerOptions({
        workerId: "disc-inc-refresh-new",
        clock: () => tIncNew,
        types: ["discovery"],
        discovery: {
          async discover() {
            pausedNewIncRefresh.resolve();
            await resumeNewIncRefresh.promise;
            return {
              incomplete: false,
              candidates: [],
              evidence: [{ source: "candidate_discovery", candidatesFound: 0, candidatesShown: 0 }],
              evidenceHash: "hash-fresh-after-incomplete",
            };
          },
        },
      }));
      await waitForBarrier(pausedNewIncRefresh, newIncRefreshPromise, "Scenario G subcase 4e new");

      resumeOldInc.resolve();
      const oldIncRes = await oldIncPromise;
      assert.equal(oldIncRes.error, "discovery_incomplete");
      const midIncCase = await MappingCase.findOne({ caseId: timeoutRaceCase.caseId }).lean();
      assert.equal(midIncCase.discoveryGeneration, 1);

      resumeNewIncRefresh.resolve();
      const newIncRefreshRes = await newIncRefreshPromise;
      assert.equal(newIncRefreshRes.status, "done");
      const afterIncRaceCase = await MappingCase.findOne({ caseId: timeoutRaceCase.caseId }).lean();
      assert.equal(afterIncRaceCase.evidenceHash, "hash-fresh-after-incomplete");
      assert.equal(afterIncRaceCase.discoveryError, "");
      assert.equal(afterIncRaceCase.discoveryGeneration, 2);
      assert.equal(afterIncRaceCase.refreshedAt.toISOString(), tIncNew.toISOString());
    } finally {
      await releaseAndSettle([resumeOldInc, resumeNewIncRefresh], [oldIncPromise, newIncRefreshPromise]);
    }

    // Subcase 4f: post-MappingCase.updateOne lease expiry inside finalizeFailedJob rolls back discoveryError and refreshedAt.
    await Job.deleteMany({ type: "discovery" });
    const tDiscExpire = new Date("2026-11-27T10:30:00Z");
    const discExpireBefore = tIncNew;
    await enqueueJob("discovery", refreshNewKey, { caseId: timeoutRaceCase.caseId, key: timeoutRaceCase.key }, { reopenDone: true, runAt: tDiscExpire });
    let discFailClock = tDiscExpire;
    const origCaseUpdateOne = MappingCase.updateOne.bind(MappingCase);
    const discFailExpirySpy = t.mock.method(MappingCase, "updateOne", async function (filter, update, opts) {
      const res = await origCaseUpdateOne(filter, update, opts);
      if (update?.$set?.discoveryError === "lastfm_timeout" && opts?.session) {
        discFailClock = new Date(tDiscExpire.getTime() + leaseMs + 5_000);
      }
      return res;
    });
    try {
      const discLeaseFail = await runWorkerOnce(workerOptions({
        workerId: "disc-fail-stale",
        leaseMs,
        clock: () => discFailClock,
        types: ["discovery"],
        discovery: {
          async discover() {
            throw Object.assign(new Error("timed out"), { code: "lastfm_timeout" });
          },
        },
      }));
      assert.equal(discLeaseFail.error, "job_lease_lost");
      const caseAfterLeaseFail = await MappingCase.findOne({ caseId: timeoutRaceCase.caseId }).lean();
      assert.equal(caseAfterLeaseFail.discoveryError, "");
      assert.equal(caseAfterLeaseFail.refreshedAt.toISOString(), discExpireBefore.toISOString());
    } finally {
      discFailExpirySpy.mock.restore();
    }

    // Subcase 4g: generation-only conflict on moderator_refresh retries with backoff and commits on attempt 2.
    await Job.deleteMany({ type: "discovery" });
    const genRetryCase = await MappingCase.create({
      caseId: crypto.randomUUID(),
      key: mappingKey("Gen Retry Artist", "Gen Retry Album"),
      artist: "Gen Retry Artist",
      album: "Gen Retry Album",
      artistKey: normalize("Gen Retry Artist"),
      albumKey: normalize("Gen Retry Album"),
      status: "no_catalog_match",
      revision: 1,
      discoveryGeneration: 0,
      candidates: [],
      evidence: [],
      evidenceHash: "hash-unchanged",
      discoveryError: "",
    });
    const genCaseRevKey = `discovery:${genRetryCase.key}:1`;
    const genRefreshKey = `discovery:${genRetryCase.caseId}`;
    const tGenStart = new Date("2026-11-27T10:35:00Z");
    const tGenCaseRev = new Date(tGenStart.getTime() + 2_000);
    const tGenRefresh = new Date(tGenStart.getTime() + 5_000);
    await enqueueJob("discovery", genRefreshKey, { caseId: genRetryCase.caseId, key: genRetryCase.key }, { runAt: tGenStart });
    const pausedModRefresh = deferred();
    const resumeModRefresh = deferred();
    let refreshAttempt = 0;
    let firstModRefreshPromise;
    try {
      firstModRefreshPromise = runWorkerOnce(workerOptions({
        workerId: "disc-mod-gen-retry-1",
        clock: () => tGenStart,
        types: ["discovery"],
        discovery: {
          async discover() {
            refreshAttempt += 1;
            if (refreshAttempt === 1) {
              pausedModRefresh.resolve();
              await resumeModRefresh.promise;
            }
            return {
              incomplete: false,
              candidates: [],
              evidence: [{ source: "candidate_discovery", candidatesFound: 0, candidatesShown: 0 }],
              evidenceHash: "hash-fresh-after-gen-retry",
            };
          },
        },
      }));
      await waitForBarrier(pausedModRefresh, firstModRefreshPromise, "Scenario G subcase 4g");

      await enqueueJob("discovery", genCaseRevKey, { caseId: genRetryCase.caseId, key: genRetryCase.key }, { runAt: tGenCaseRev });
      const unchangedCommitRes = await runWorkerOnce(workerOptions({
        workerId: "disc-case-rev-unchanged",
        clock: () => tGenCaseRev,
        types: ["discovery"],
        discovery: {
          async discover() {
            return {
              incomplete: false,
              candidates: genRetryCase.candidates,
              evidence: genRetryCase.evidence,
              evidenceHash: "hash-unchanged",
            };
          },
        },
      }));
      assert.equal(unchangedCommitRes.status, "done");

      resumeModRefresh.resolve();
      const firstRefreshRes = await firstModRefreshPromise;
      assert.equal(firstRefreshRes.error, "mapping_case_revision_changed");
      const retryScheduledJob = await Job.findOne({ key: genRefreshKey }).lean();
      assert.equal(retryScheduledJob.status, "pending");
      assert.equal(retryScheduledJob.terminalError, false);
      assert.equal(retryScheduledJob.consecutiveFailures, 1);
      assert.ok(retryScheduledJob.runAt.getTime() > tGenStart.getTime());
      assert.equal((await MappingCase.findOne({ caseId: genRetryCase.caseId }).lean()).discoveryError, "");

      const tRetryRun = new Date(Math.max(tGenRefresh.getTime(), retryScheduledJob.runAt.getTime()));
      const secondRefreshRes = await runWorkerOnce(workerOptions({
        workerId: "disc-mod-gen-retry-2",
        clock: () => tRetryRun,
        types: ["discovery"],
        discovery: {
          async discover() {
            return {
              incomplete: false,
              candidates: [],
              evidence: [{ source: "candidate_discovery", candidatesFound: 0, candidatesShown: 0 }],
              evidenceHash: "hash-fresh-after-gen-retry",
            };
          },
        },
      }));
      assert.equal(secondRefreshRes.status, "done");
      assert.equal(secondRefreshRes.attempt, 2);
      const completedRetryJob = await Job.findOne({ key: genRefreshKey }).lean();
      assert.equal(completedRetryJob.attempts, 2);
      const finalGenRetryCase = await MappingCase.findOne({ caseId: genRetryCase.caseId }).lean();
      assert.equal(finalGenRetryCase.evidenceHash, "hash-fresh-after-gen-retry");
      assert.equal(finalGenRetryCase.revision, 2);
      assert.equal(finalGenRetryCase.discoveryGeneration, 2);
      assert.equal(finalGenRetryCase.discoveryError, "");
    } finally {
      await releaseAndSettle([resumeModRefresh], [firstModRefreshPromise]);
    }
  });

  await t.test("Scenario H: 60-album detect backlog finishes all albums 00-59 even as 3 healthy syncs advance completedThrough", async () => {
    await reset();
    const t0 = new Date("2026-11-27T10:00:00Z");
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
    });
    const albums = [];
    for (let i = 0; i < 60; i += 1) {
      albums.push(await seedAlbumWithBaseline({
        title: `Sixty ${String(i).padStart(2, "0")}`,
        artist: "Sixty Artist",
        trackCount: 10,
        reviewedAt: new Date(t0.getTime() - DAY),
      }));
      await seedMatchedScrobbles({
        conn,
        album: albums[i].album,
        mapping: albums[i].mapping,
        artist: "Sixty Artist",
        title: `Sixty ${String(i).padStart(2, "0")}`,
        startAt: new Date(t0.getTime() - (65 - i) * HOUR),
        expiresAt: new Date(t0.getTime() + 29 * DAY),
      });
    }
    const sortedAlbumIds = albums.map((item) => item.album.albumId).sort();
    await enqueueJob("detect", `detect:${conn._id}`, { connectionId: String(conn._id) }, { runAt: t0 });

    // Detect run 1 processes first 50 albums (00..49) using pinned cutoff t0 and yields pending.
    const run1 = await runWorkerOnce(workerOptions({ clock: () => t0, types: ["detect"] }));
    assert.equal(run1.status, "pending");
    assert.equal(await Detection.countDocuments(), 50);
    let job = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(job.progress.detect.albumCursor, sortedAlbumIds[49]);
    assert.equal(job.progress.detect.evaluatedThrough, t0.toISOString());

    // Simulate 3 healthy sync cursor advances interleaved before detect resumes.
    let latestCursor = t0;
    for (let s = 1; s <= 3; s += 1) {
      latestCursor = new Date(t0.getTime() + s * 5 * MINUTE);
      await enqueueJob("sync", `sync:${conn._id}`, { connectionId: String(conn._id), connectionRevision: 1 }, { reopenDone: true, runAt: latestCursor });
      const syncOut = await runWorkerOnce(workerOptions({ clock: () => latestCursor, types: ["sync"] }));
      assert.equal(syncOut.status, "done");
      assert.equal((await Connection.findById(conn._id).lean()).completedThrough.toISOString(), latestCursor.toISOString());
    }

    // Detect run 2 MUST continue pinned t0 generation from index 50..59 (NOT reset to 00..09!), then trigger follow-up rerun for latestCursor!
    job = await Job.findOne({ key: `detect:${conn._id}` }).lean();
    assert.equal(job.progress.detect.albumCursor, sortedAlbumIds[49]);
    const run2 = await runWorkerOnce(workerOptions({ clock: () => new Date(Math.max(latestCursor.getTime(), job.runAt.getTime() + 1_000)), types: ["detect"] }));
    assert.equal(run2.status, "pending");
    assert.equal(await Detection.countDocuments(), 60, "all 60 albums 00-59 must be detected");

    const run3 = await runWorkerOnce(workerOptions({ clock: () => new Date(latestCursor.getTime() + 2_000), types: ["detect"] }));
    assert.equal(run3.status, "pending");
    const run4 = await runWorkerOnce(workerOptions({ clock: () => new Date(latestCursor.getTime() + 3_000), types: ["detect"] }));
    assert.equal(run4.status, "done");
    assert.equal(await Detection.countDocuments(), 60);

    // Subcase H2: sync empty-scan race — pending detect (progress: {}) vs sync transaction advancing completedThrough & fencing pending job.
    await reset();
    const tRace1 = new Date("2026-11-27T11:00:00Z");
    const tRace2 = new Date("2026-11-27T11:05:00Z");
    const raceConn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: BASE_START,
      windows: [{ start: BASE_START, end: null }],
      lastSuccessfulSync: tRace1,
      completedThrough: tRace1,
    });
    const raceAlbumSeed = await seedAlbumWithBaseline({ title: "EmptyRace Album", artist: "EmptyRace Artist", trackCount: 10, reviewedAt: new Date(tRace1.getTime() - DAY) });
    await enqueueJob("detect", `detect:${raceConn._id}`, { connectionId: String(raceConn._id) }, { runAt: tRace1 });
    await enqueueJob("sync", `sync:${raceConn._id}`, { connectionId: String(raceConn._id), connectionRevision: 1 }, { runAt: tRace2 });

    const pausedAfterSyncRead = deferred();
    const resumeSyncWrite = deferred();
    let interceptedSyncRead = false;
    let barrierTimer = null;
    const origJobFindOne = Job.findOne.bind(Job);
    const syncReadSpy = t.mock.method(Job, "findOne", function (filter, ...rest) {
      const query = origJobFindOne(filter, ...rest);
      if (!interceptedSyncRead && filter?.key === `detect:${raceConn._id}` && query && typeof query.exec === "function") {
        const origExec = query.exec.bind(query);
        query.exec = async function () {
          const doc = await origExec();
          if (!interceptedSyncRead && query.getOptions?.()?.session && doc?.status === "pending") {
            interceptedSyncRead = true;
            pausedAfterSyncRead.resolve();
            await Promise.race([
              resumeSyncWrite.promise,
              new Promise((_, reject) => {
                barrierTimer = setTimeout(() => reject(new Error("H2 sync read barrier timed out")), 10_000);
              }),
            ]).finally(() => {
              if (barrierTimer) {
                clearTimeout(barrierTimer);
                barrierTimer = null;
              }
            });
          }
          return doc;
        };
      }
      return query;
    });

    let syncPromise;
    try {
      syncPromise = runWorkerOnce(workerOptions({
        workerId: "sync-empty-race",
        clock: () => tRace2,
        types: ["sync"],
        provider: {
          async recentTracks({ page }) {
            return {
              page,
              totalPages: 1,
              tracks: range(1, 10).map((n) => makeTrack(`Track ${n}`, new Date(tRace1.getTime() + n * 5_000), "EmptyRace Album", "EmptyRace Artist")),
            };
          },
        },
      }));
      await waitForBarrier(pausedAfterSyncRead, syncPromise, "Scenario H2 sync read");

      const detectRaceRes = await runWorkerOnce(workerOptions({
        workerId: "detect-empty-race",
        clock: () => tRace1,
        types: ["detect"],
      }));
      assert.equal(detectRaceRes.status, "done");
      assert.equal(await Detection.countDocuments({ connectionId: raceConn._id }), 0);
      assert.equal((await Job.findOne({ key: `detect:${raceConn._id}` }).lean()).status, "done");

      resumeSyncWrite.resolve();
      const syncRes = await syncPromise;
      assert.equal(interceptedSyncRead, true);
      assert.equal(syncRes.status, "done");
      assert.equal((await Connection.findById(raceConn._id).lean()).completedThrough.toISOString(), tRace2.toISOString());
      assert.equal((await Job.findOne({ key: `detect:${raceConn._id}` }).lean()).status, "pending");
    } finally {
      if (barrierTimer) clearTimeout(barrierTimer);
      await releaseAndSettle([resumeSyncWrite], [syncPromise]);
      syncReadSpy.mock.restore();
    }

    const followUpDetectRes = await runWorkerOnce(workerOptions({ clock: () => tRace2, types: ["detect"] }));
    assert.equal(followUpDetectRes.status, "done");
    assert.equal(await Detection.countDocuments({ connectionId: raceConn._id, albumId: raceAlbumSeed.album.albumId }), 1);

    // Completed checkpoint with albumCursor: null still counts as existing progress when enqueueJob marks pending rerun.
    await Job.updateOne(
      { key: `detect:${raceConn._id}` },
      {
        $set: {
          status: "pending",
          progress: { detect: { connectionRevision: 1, evaluatedThrough: tRace1.toISOString(), albumCursor: null, complete: true } },
          requestGeneration: 0,
          rerunRequested: false,
        },
      },
    );
    const completedCpRerun = await enqueueJob(
      "detect",
      `detect:${raceConn._id}`,
      { connectionId: String(raceConn._id) },
      { reopenDone: true, rerunRunning: true, runAt: tRace2 },
    );
    assert.equal(completedCpRerun.rerunRequested, true);
    assert.equal(completedCpRerun.progress.rerun, true);
    assert.equal(completedCpRerun.requestGeneration, 1);
  });

  await t.test("Scenario I: moderator mapping revoke racing detect read prevents automatic listen publication", async (t) => {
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
    const { album, mapping } = await seedAlbumWithBaseline({ title: "Race Album", artist: "Race Artist" });
    const mCase = await MappingCase.create({
      caseId: crypto.randomUUID(),
      key: mapping.key,
      artist: "Race Artist",
      album: "Race Album",
      artistKey: mapping.artistKey,
      albumKey: mapping.albumKey,
      status: "approved",
      revision: 1,
    });
    await seedMatchedScrobbles({ conn, album, mapping, artist: "Race Artist", title: "Race Album", startAt: new Date(now.getTime() - HOUR) });
    await enqueueJob("detect", `detect:${conn._id}`, { connectionId: String(conn._id) }, { runAt: now });

    const prevModerators = process.env.MODERATOR_USER_IDS;
    process.env.MODERATOR_USER_IDS = "moderator";
    const pausedAfterBaselineRead = deferred();
    const resumeAfterRevoke = deferred();
    const origBulkWrite = Baselines.Head.bulkWrite.bind(Baselines.Head);
    let intercepted = false;
    const bulkSpy = t.mock.method(Baselines.Head, "bulkWrite", async function (...args) {
      const out = await origBulkWrite(...args);
      if (!intercepted) {
        intercepted = true;
        pausedAfterBaselineRead.resolve();
        await resumeAfterRevoke.promise;
      }
      return out;
    });
    let detectPromise;
    try {
      detectPromise = runWorkerOnce(workerOptions({ clock: () => now, types: ["detect"] }));
      await waitForBarrier(pausedAfterBaselineRead, detectPromise, "Scenario I baseline read");
      await moderate(mCase.caseId, "revoke", { expectedRevision: 1, reason: "Wrong release" }, "moderator", { clock: () => now });
      resumeAfterRevoke.resolve();
      const firstResult = await detectPromise;
      assert.equal(intercepted, true);
      assert.equal(firstResult.status, "done");
      assert.equal(await Detection.countDocuments(), 0);
      assert.equal(await Listen.countDocuments(), 0, "revoked mapping race must never publish a Listen");
      assert.equal(await AutomaticListenReceipt.countDocuments(), 0, "revoked mapping race must never create a receipt");
    } finally {
      await releaseAndSettle([resumeAfterRevoke], [detectPromise]);
      bulkSpy.mock.restore();
      if (prevModerators === undefined) delete process.env.MODERATOR_USER_IDS;
      else process.env.MODERATOR_USER_IDS = prevModerators;
    }
  });

  await t.test("Scenario J: cooldown preservation on terminal jobs, backoff preservation on settings updates, and detectBatchSize clamping", async (t) => {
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
    const cooldownEnd = new Date(now.getTime() + HOUR);
    const key = `detect:${conn._id}`;
    const { album, mapping } = await seedAlbumWithBaseline({ title: "Cooldown Album", artist: "Cooldown Artist" });
    await seedMatchedScrobbles({ conn, album, mapping, artist: "Cooldown Artist", title: "Cooldown Album", startAt: new Date(now.getTime() - HOUR) });
    await enqueueJob("detect", key, { connectionId: String(conn._id) }, { runAt: now });
    assert.equal((await runWorkerOnce(workerOptions({ clock: () => now, types: ["detect"] }))).status, "done");
    await Detection.updateOne({ connectionId: conn._id }, { $set: { holds: [], "plays.0.evidenceExpiresAt": new Date(now.getTime() - MINUTE) } });
    await Job.updateOne(
      { key },
      { $set: { status: "done", terminalError: true, error: "detection_event_limit", attempts: 3, consecutiveFailures: 3, runAt: cooldownEnd } },
    );

    // Scheduler expiry scan during cooldown must NOT reopen or reset attempts.
    assert.equal(await enqueueDetectionForExpiry({ enqueueJob, env: FULL_ENV, pilotAllowed, now }), 1);
    let jobDoc = await Job.findOne({ key }).lean();
    assert.equal(jobDoc.status, "done");
    assert.equal(jobDoc.attempts, 3);
    assert.equal(jobDoc.consecutiveFailures, 3);
    assert.equal(jobDoc.runAt.toISOString(), cooldownEnd.toISOString());

    // After cooldown expires, scheduler may reopen while preserving failure attempts/consecutiveFailures.
    const afterCooldown = new Date(cooldownEnd.getTime() + 1_000);
    await enqueueDetectionForExpiry({ enqueueJob, env: FULL_ENV, pilotAllowed, now: afterCooldown });
    jobDoc = await Job.findOne({ key }).lean();
    assert.equal(jobDoc.status, "pending");
    assert.equal(jobDoc.attempts, 3);
    assert.equal(jobDoc.consecutiveFailures, 3);

    // Settings update (setTimeZone / setAutoDiary) on a retrying pending job must keep future runAt & error/consecutiveFailures.
    const retryFuture = new Date(afterCooldown.getTime() + 15 * MINUTE);
    await Job.updateOne({ key }, { $set: { status: "pending", runAt: retryFuture, error: "ECONNRESET", consecutiveFailures: 3, attempts: 3 } });
    await setTimeZone({ userId: "user-1", body: { timeZone: "America/New_York" }, env: FULL_ENV, clock: () => afterCooldown });
    await setAutoDiary({ userId: "user-1", body: { enabled: true }, env: FULL_ENV, clock: () => afterCooldown });
    const retryingDoc = await Job.findOne({ key }).lean();
    assert.equal(retryingDoc.status, "pending");
    assert.equal(retryingDoc.runAt.toISOString(), retryFuture.toISOString());
    assert.equal(retryingDoc.error, "ECONNRESET");
    assert.equal(retryingDoc.consecutiveFailures, 3);

    // Clamping check: detectBatchSize: 49 clamps each tx to 10 albums and each run to 50 albums.
    await Detection.deleteMany({});
    await Scrobble.deleteMany({});
    const albums = [];
    for (let i = 0; i < 55; i += 1) {
      const seeded = await seedAlbumWithBaseline({
        title: `Clamp ${String(i).padStart(2, "0")}`,
        artist: "Clamp Artist",
        trackCount: 10,
      });
      albums.push(seeded);
      await seedMatchedScrobbles({
        conn,
        album: seeded.album,
        mapping: seeded.mapping,
        artist: "Clamp Artist",
        title: `Clamp ${String(i).padStart(2, "0")}`,
        startAt: new Date(afterCooldown.getTime() - (60 - i) * HOUR),
        expiresAt: new Date(afterCooldown.getTime() + 29 * DAY),
      });
    }
    await Job.updateOne({ key }, { $set: { status: "pending", runAt: afterCooldown, progress: {}, error: "", attempts: 0, consecutiveFailures: 0, terminalError: false } });
    const batchEvents = [];
    const clampRun = await runWorkerOnce(workerOptions({
      clock: () => afterCooldown,
      types: ["detect"],
      detectBatchSize: 49,
      diagnostics: (ev) => {
        if (ev.type === "detect" && ev.stage === "reconcile") batchEvents.push(ev.albums);
      },
    }));
    assert.equal(clampRun.status, "pending");
    assert.deepEqual(batchEvents, Array(5).fill(MAX_DETECT_ALBUMS_PER_TRANSACTION));
    assert.equal(batchEvents.reduce((a, b) => a + b, 0), MAX_DETECT_ALBUMS_PER_RUN);
    assert.equal(await Detection.countDocuments(), MAX_DETECT_ALBUMS_PER_RUN);

    // Clamping check with detectBatchSize: 7 proves the final batch trims to remaining run allowance (50 = 7*7 + 1).
    await Detection.deleteMany({});
    await DetectionEvidence.deleteMany({});
    await Listen.deleteMany({});
    await AutomaticListenReceipt.deleteMany({});
    await Job.updateOne({ key }, { $set: { status: "pending", runAt: afterCooldown, progress: {}, error: "", attempts: 0, consecutiveFailures: 0, terminalError: false, rerunRequested: false, rerunPayload: null, rerunRunAt: null, rerunResetBackoff: false } });
    const batchEvents7 = [];
    const clampRun7 = await runWorkerOnce(workerOptions({
      clock: () => afterCooldown,
      types: ["detect"],
      detectBatchSize: 7,
      diagnostics: (ev) => {
        if (ev.type === "detect" && ev.stage === "reconcile") batchEvents7.push(ev.albums);
      },
    }));
    assert.equal(clampRun7.status, "pending");
    assert.deepEqual(batchEvents7, [7, 7, 7, 7, 7, 7, 7, 1]);
    assert.equal(batchEvents7.reduce((a, b) => a + b, 0), MAX_DETECT_ALBUMS_PER_RUN);
    assert.equal(await Detection.countDocuments(), MAX_DETECT_ALBUMS_PER_RUN);
  });

  await t.test("Scenario K: baseline head-fence rollback, single-pass vs chunked equivalence, and tx retry budget exhaustion", async () => {
    await reset();
    const now = new Date("2026-11-27T10:00:00Z");
    const connA = await Connection.create({
      userId: "user-1",
      username: "listener-a",
      usernameKey: "listener-a",
      state: "active",
      revision: 1,
      connectedAt: BASE_START,
      windows: [{ start: BASE_START, end: null }],
      lastSuccessfulSync: now,
      completedThrough: now,
      timeZone: "UTC",
      autoDiaryEnabledAt: BASE_START,
    });
    const connB = await Connection.create({
      userId: "user-2",
      username: "listener-b",
      usernameKey: "listener-b",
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
    for (let i = 0; i < 15; i += 1) {
      const trackCount = i < 10 ? 10 : 3;
      const seeded = await seedAlbumWithBaseline({
        title: `Equiv ${String(i).padStart(2, "0")}`,
        artist: "Equiv Artist",
        trackCount: 10,
        reviewedAt: new Date(now.getTime() - DAY),
      });
      albums.push(seeded);
      const startAt = new Date(now.getTime() - (20 - i) * HOUR);
      await seedMatchedScrobbles({ conn: connA, album: seeded.album, mapping: seeded.mapping, artist: "Equiv Artist", title: `Equiv ${String(i).padStart(2, "0")}`, trackCount, startAt });
      await seedMatchedScrobbles({ conn: connB, album: seeded.album, mapping: seeded.mapping, artist: "Equiv Artist", title: `Equiv ${String(i).padStart(2, "0")}`, trackCount, startAt });
    }

    // 1) Head-fence rollback assertion when detect batch throws job_lease_lost after baselinesForAlbums runs.
    const firstSortedAlbumId = albums.map((a) => a.album.albumId).sort()[0];
    const headBefore = await Baselines.Head.findOne({ targetId: firstSortedAlbumId }).select("+workerFence").lean();
    let fenceInsideTx = "";
    await enqueueJob("detect", `detect:${connB._id}`, { connectionId: String(connB._id) }, { runAt: now });
    const failEnv = { ...FULL_ENV, LASTFM_PILOT_USER_IDS: "user-1,user-2" };
    const headFail = await runWorkerOnce(workerOptions({
      clock: () => now,
      env: failEnv,
      types: ["detect"],
      detectBatchSize: 4,
      sessionFactory: async () => {
        const session = await mongoose.startSession();
        const orig = session.withTransaction.bind(session);
        session.withTransaction = (fn) => orig(async () => {
          await fn();
          const insideHead = await Baselines.Head.findOne({ targetId: firstSortedAlbumId }).session(session).select("+workerFence").lean();
          fenceInsideTx = insideHead.workerFence;
          throw new WorkerError("job_lease_lost");
        });
        return session;
      },
    }));
    assert.equal(headFail.error, "job_lease_lost");
    assert.ok(fenceInsideTx && fenceInsideTx !== (headBefore.workerFence || ""), "head fence must have been written inside tx");
    const headAfterFail = await Baselines.Head.findOne({ targetId: firstSortedAlbumId }).select("+workerFence").lean();
    assert.equal(headAfterFail.workerFence || "", headBefore.workerFence || "");

    // 2) Full single-pass vs multi-chunk equivalence comparison.
    const singleSession = await mongoose.startSession();
    try {
      await singleSession.withTransaction(async () => {
        await reconcileConnection({ connectionId: connA._id, clock: () => now, session: singleSession, env: failEnv });
      });
    } finally {
      await singleSession.endSession();
    }

    await Job.updateOne({ key: `detect:${connB._id}` }, { $set: { runAt: now, attempts: 0, consecutiveFailures: 0, error: "" } });
    let chunkClock = now;
    let statusB = "pending";
    let safety = 0;
    while (statusB !== "done" && safety < 10) {
      safety += 1;
      let elapsed = 0;
      const stepRes = await runWorkerOnce(workerOptions({
        clock: () => chunkClock,
        env: failEnv,
        types: ["detect"],
        detectBatchSize: 4,
        elapsedClock: () => elapsed,
        diagnostics: (ev) => {
          if (ev.stage === "reconcile") elapsed += DETECT_RUN_BUDGET_MS / 2;
        },
      }));
      statusB = stepRes.status;
      const j = await Job.findOne({ key: `detect:${connB._id}` }).lean();
      if (j?.runAt && j.runAt > chunkClock) chunkClock = new Date(j.runAt.getTime() + 100);
    }
    assert.equal(statusB, "done");

    const normalizeDetections = (rows) => rows.map((d) => ({
      albumId: d.albumId,
      holds: [...(d.holds || [])].sort(),
      plays: (d.plays || []).map((p) => ({
        ordinal: p.ordinal,
        distinct: p.distinct,
        required: p.required,
        coverage: p.coverage,
        publication: p.publication || null,
        proposedDate: p.proposedDate || null,
      })),
    })).sort((a, b) => a.albumId.localeCompare(b.albumId));

    const detA = normalizeDetections(await Detection.find({ connectionId: connA._id }).lean());
    const detB = normalizeDetections(await Detection.find({ connectionId: connB._id }).lean());
    assert.equal(detA.length, 15);
    assert.deepEqual(detB, detA);
    assert.equal(await Listen.countDocuments({ userId: "user-1" }), 10);
    assert.equal(await Listen.countDocuments({ userId: "user-2" }), 10);
    assert.equal(await AutomaticListenReceipt.countDocuments({ userId: "user-1" }), 10);
    assert.equal(await AutomaticListenReceipt.countDocuments({ userId: "user-2" }), 10);

    // 3) Exhausting detect_transaction_retry_budget_exceeded on a real tx retry sets error + consecutiveFailures + backoff.
    await enqueueJob("detect", `detect:${connB._id}`, { connectionId: String(connB._id) }, { reopenDone: true, runAt: chunkClock });
    let budgetElapsed = 0;
    let txAttempt = 0;
    const budgetFail = await runWorkerOnce(workerOptions({
      clock: () => chunkClock,
      env: failEnv,
      types: ["detect"],
      leaseMs: 20_000,
      elapsedClock: () => budgetElapsed,
      sessionFactory: async () => {
        const session = await mongoose.startSession();
        const orig = session.withTransaction.bind(session);
        session.withTransaction = (fn) => orig(async () => {
          txAttempt += 1;
          const out = await fn();
          if (txAttempt === 1) {
            budgetElapsed += 15_000;
            const err = new mongoose.mongo.MongoServerError({ message: "simulated write conflict", code: 112 });
            err.addErrorLabel("TransientTransactionError");
            throw err;
          }
          return out;
        });
        return session;
      },
    }));
    assert.equal(txAttempt, 2);
    assert.equal(budgetFail.status, "error");
    assert.equal(budgetFail.error, "detect_transaction_retry_budget_exceeded");
    const jobAfterBudget = await Job.findOne({ key: `detect:${connB._id}` }).lean();
    assert.equal(jobAfterBudget.status, "pending");
    assert.equal(jobAfterBudget.error, "detect_transaction_retry_budget_exceeded");
    assert.equal(jobAfterBudget.consecutiveFailures, 1);
    assert.ok(jobAfterBudget.runAt.getTime() > chunkClock.getTime());
  });

  await t.test("Scenario L: AlbumMapping and Detection declare and sync batch-query indexes", async () => {
    const hasIndex = (entries, expected) => entries.some(([keys]) => JSON.stringify(keys) === JSON.stringify(expected));
    assert.ok(hasIndex(AlbumMapping.schema.indexes(), { status: 1, albumId: 1 }));
    assert.ok(hasIndex(Detection.schema.indexes(), { connectionId: 1, albumId: 1 }));
    await Promise.all([AlbumMapping.syncIndexes(), Detection.syncIndexes()]);
    const [mappingIndexes, detectionIndexes] = await Promise.all([
      AlbumMapping.collection.indexes(),
      Detection.collection.indexes(),
    ]);
    assert.ok(mappingIndexes.some((idx) => idx.key?.status === 1 && idx.key?.albumId === 1));
    assert.ok(detectionIndexes.some((idx) => idx.key?.connectionId === 1 && idx.key?.albumId === 1));
  });

  await t.test("Scenario M: workerMain Healthchecks integration covers empty-scrobble cadence, fail-closed scope, terminal detect, Nov 27 retry loop, and network outage recovery", async () => {
    const fakeUuid = "00000000-0000-4000-8000-000000000000";
    const fakePingUrl = `https://hc-ping.com/${fakeUuid}`;
    const expectedDbName = mongoose.connection.name;
    assert.ok(expectedDbName && expectedDbName.length > 0);

    async function runWorkerHarness(opts) {
      await mongoose.disconnect();
      const signals = new EventEmitter();
      const logs = [];
      const sleeps = [];
      try {
        await workerMain({
          signals,
          schedulers: [],
          freshnessIntervalMs: 5 * MINUTE,
          log: (line) => logs.push(line),
          ...opts,
          sleep: async (ms) => {
            sleeps.push(ms);
            if (opts.onSleep) {
              await opts.onSleep({ sleeps, stop: () => signals.emit("SIGTERM") });
            } else {
              signals.emit("SIGTERM");
            }
          },
        });
      } finally {
        if (mongoose.connection.readyState !== 1) {
          await mongoose.connect(replSetUriWithDb);
        }
      }
      return { logs, sleeps };
    }

    // 1) Healthy empty-scrobble sync across two 5-minute ticks without cursor advance on tick 2.
    await reset();
    const baseMs = Date.now();
    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(baseMs - DAY),
      windows: [{ start: new Date(baseMs - DAY), end: null }],
      lastSuccessfulSync: new Date(baseMs - MINUTE),
      completedThrough: new Date(baseMs - MINUTE),
      nextSyncAt: new Date(baseMs - 10_000),
    });
    await enqueueJob("sync", `sync:${conn._id}`, { connectionId: String(conn._id), connectionRevision: 1 }, { runAt: new Date(baseMs - 10_000) });

    let simClockMs = baseMs;
    const healthyPings = [];
    const run1 = await runWorkerHarness({
      clock: () => simClockMs,
      env: {
        ...FULL_ENV,
        MONGO_URI: replSetUriWithDb,
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName,
      },
      runWorkerOnce: (args) => runWorkerOnce({ ...args, provider: emptyProvider(), ownerExists: async () => true }),
      fetch: async (url, init) => {
        healthyPings.push({ at: simClockMs, url, method: init.method, redirect: init.redirect, hasBody: "body" in init });
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
      onSleep: async ({ sleeps, stop }) => {
        if (sleeps.length === 1) {
          // Tick 2 sits 5m later without advancing completedThrough again; still <= 1800s budget.
          simClockMs = baseMs + 5 * MINUTE;
        } else {
          stop();
        }
      },
    });
    assert.equal(healthyPings.length, 2);
    for (const ping of healthyPings) {
      assert.equal(ping.url, fakePingUrl);
      assert.equal(ping.method, "POST");
      assert.equal(ping.redirect, "error");
      assert.equal(ping.hasBody, false);
    }
    const connAfterEmptySync = await Connection.findById(conn._id).lean();
    assert.ok(connAfterEmptySync.completedThrough.getTime() >= baseMs - 1000);
    assert.equal(run1.logs.join("\n").includes(fakeUuid), false);

    // 2) Fail-closed scope matrix: wrong DB, missing flag, and deliberate pause.
    let scopePings = 0;
    const wrongDbRun = await runWorkerHarness({
      clock: () => Date.now(),
      env: {
        ...FULL_ENV,
        MONGO_URI: replSetUriWithDb,
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: "wrong_expected_db",
      },
      runWorkerOnce: async () => ({ processed: false }),
      fetch: async () => { scopePings += 1; return { ok: true, status: 200 }; },
    });
    assert.equal(scopePings, 0);
    const wrongDbLogs = wrongDbRun.logs.join("\n");
    assert.ok(wrongDbLogs.includes("unexpected_database_name"));
    assert.equal(wrongDbLogs.includes("wrong_expected_db"), false);
    assert.equal(wrongDbLogs.includes(expectedDbName), false);
    assert.equal(wrongDbLogs.includes(fakeUuid), false);

    const missingFlagRun = await runWorkerHarness({
      clock: () => Date.now(),
      env: {
        ...FULL_ENV,
        LISTENING_DETECTION_ENABLED: "false",
        MONGO_URI: replSetUriWithDb,
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName,
      },
      runWorkerOnce: async () => ({ processed: false }),
      fetch: async () => { scopePings += 1; return { ok: true, status: 200 }; },
    });
    assert.equal(scopePings, 0);
    assert.ok(missingFlagRun.logs.join("\n").includes("missing_required_flags"));

    await Connection.updateOne({ _id: conn._id }, { $set: { state: "paused" } });
    const pausedRun = await runWorkerHarness({
      clock: () => Date.now(),
      env: {
        ...FULL_ENV,
        MONGO_URI: replSetUriWithDb,
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName,
      },
      runWorkerOnce: async () => ({ processed: false }),
      fetch: async () => { scopePings += 1; return { ok: true, status: 200 }; },
    });
    assert.equal(scopePings, 0);
    const pausedLog = pausedRun.logs.find((l) => l.includes("Listening worker freshness alert:"));
    assert.ok(pausedLog);
    const parsedPausedAlert = JSON.parse(pausedLog.slice("Listening worker freshness alert: ".length));
    assert.equal(parsedPausedAlert.pausedConnections, 1);
    assert.ok(parsedPausedAlert.alertReasons.includes("no_active_pilot_connections_paused"));

    // 3) Terminal detect failure (both done+terminalError AND sync-reopened pending cooldown) withholds ping while sync stays fresh, then recovers.
    await reset();
    const detectStartMs = Date.now();
    const connDetect = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(detectStartMs - DAY),
      windows: [{ start: new Date(detectStartMs - DAY), end: null }],
      lastSuccessfulSync: new Date(detectStartMs - MINUTE),
      completedThrough: new Date(detectStartMs - MINUTE),
      nextSyncAt: new Date(detectStartMs + 5 * MINUTE),
    });
    await Job.create({
      key: `detect:${connDetect._id}`,
      type: "detect",
      payload: { connectionId: String(connDetect._id) },
      status: "done",
      terminalError: true,
      error: "detection_event_limit",
      consecutiveFailures: 1,
      attempts: 1,
      runAt: new Date(detectStartMs + 30 * MINUTE),
    });

    let detectClockMs = detectStartMs;
    const detectPings = [];
    const terminalDetectRun = await runWorkerHarness({
      clock: () => detectClockMs,
      env: {
        ...FULL_ENV,
        MONGO_URI: replSetUriWithDb,
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName,
      },
      runWorkerOnce: (args) => runWorkerOnce({ ...args, provider: emptyProvider(), ownerExists: async () => true }),
      fetch: async () => {
        detectPings.push(detectClockMs);
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
      onSleep: async ({ sleeps, stop }) => {
        if (sleeps.length === 1) {
          // Next pass runs a fresh sync which completes AND reopens detect into pending cooldown with error='detection_event_limit'.
          await enqueueJob("sync", `sync:${connDetect._id}`, { connectionId: String(connDetect._id), connectionRevision: 1 }, { reopenDone: true, runAt: new Date(Date.now() - 1_000) });
          detectClockMs = detectStartMs + 5 * MINUTE;
        } else if (sleeps.length === 2) {
          // Verify reopened pending state stays flagged at next 5m check before we clear cooldown for recovery.
          detectClockMs = detectStartMs + 10 * MINUTE;
        } else if (sleeps.length === 3) {
          const reopened = await Job.findOne({ key: `detect:${connDetect._id}` }).lean();
          assert.equal(reopened.status, "pending");
          assert.equal(reopened.error, "detection_event_limit");
          await Job.updateOne({ key: `detect:${connDetect._id}` }, { $set: { runAt: new Date(Date.now() - 1_000) } });
          detectClockMs = detectStartMs + 15 * MINUTE;
        } else if (sleeps.length === 4) {
          // Give detect pass a turn to finish cleanly, then hit final due tick.
          detectClockMs = detectStartMs + 20 * MINUTE;
        } else {
          stop();
        }
      },
    });
    assert.deepEqual(detectPings, [detectStartMs + 20 * MINUTE]);
    const terminalAlerts = terminalDetectRun.logs
      .filter((l) => l.startsWith("Listening worker freshness alert: "))
      .map((l) => JSON.parse(l.slice("Listening worker freshness alert: ".length)));
    assert.ok(terminalAlerts.length >= 2);
    for (const alert of terminalAlerts) {
      assert.equal(alert.ingestionHealthy, true);
      assert.equal(alert.detectionHealthy, false);
      assert.equal(alert.healthy, false);
      assert.ok(alert.alertReasons.includes("terminal_detection_failures"));
    }

    // 4) Nov 27 retry-only failure loop + temporary Healthchecks network outage + recovery.
    await reset();
    const retryStartMs = Date.now();
    const connRetry = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(retryStartMs - DAY),
      windows: [{ start: new Date(retryStartMs - DAY), end: null }],
      lastSuccessfulSync: new Date(retryStartMs - MINUTE),
      completedThrough: new Date(retryStartMs - MINUTE),
      nextSyncAt: new Date(retryStartMs + 5 * MINUTE),
    });
    await enqueueJob("detect", `detect:${connRetry._id}`, { connectionId: String(connRetry._id) }, { runAt: new Date(retryStartMs - 1_000) });

    let retryClockMs = retryStartMs;
    let injectJobFailure = true;
    let injectFetchFailure = false;
    let failedPass = -1;
    let passCount = 0;
    const retryPings = [];
    const retryRun = await runWorkerHarness({
      clock: () => retryClockMs,
      env: {
        ...FULL_ENV,
        MONGO_URI: replSetUriWithDb,
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName,
      },
      runWorkerOnce: async (args) => {
        if (injectJobFailure) {
          if (failedPass === passCount) return { processed: false };
          failedPass = passCount;
          const job = await Job.findOne({ key: `detect:${connRetry._id}` }).lean();
          return {
            processed: true,
            type: "detect",
            key: job.key,
            jobId: jobIdHash(job.key),
            attempt: 1,
            workerId: args.workerId,
            stage: "reconcile",
            status: "error",
            error: "job_lease_lost",
          };
        }
        return runWorkerOnce({ ...args, provider: emptyProvider(), ownerExists: async () => true });
      },
      fetch: async () => {
        if (injectFetchFailure) {
          const err = new Error(`connect ECONNRESET ${fakePingUrl}`);
          err.cause = { code: "ECONNRESET" };
          throw err;
        }
        retryPings.push(retryClockMs);
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
      onSleep: async ({ sleeps, stop }) => {
        passCount += 1;
        if (sleeps.length <= 2) {
          retryClockMs += MINUTE; // Keep retrying same failing job before 5m mark.
        } else if (sleeps.length === 3) {
          retryClockMs = retryStartMs + 5 * MINUTE; // Hits 5m check while sameJobConsecutiveErrors >= 3 -> suppressed.
        } else if (sleeps.length === 4) {
          injectJobFailure = false; // Allow job to complete cleanly at +6m (before +10m tick).
          retryClockMs = retryStartMs + 6 * MINUTE;
        } else if (sleeps.length === 5) {
          injectFetchFailure = true; // Simulate transient Healthchecks network outage on +10m tick.
          retryClockMs = retryStartMs + 10 * MINUTE;
        } else if (sleeps.length === 6) {
          injectFetchFailure = false;
          retryClockMs = retryStartMs + 15 * MINUTE;
        } else {
          stop();
        }
      },
    });
    assert.deepEqual(retryPings, [retryStartMs, retryStartMs + 15 * MINUTE]);
    assert.equal(retryRun.sleeps.every((ms) => ms === 250 || ms === 5_000), true, "healthcheck outage must never trigger pass failure backoff");
    const retryJoined = retryRun.logs.join("\n");
    assert.ok(retryJoined.includes('"repeated_same_job_errors"'));
    assert.ok(retryJoined.includes("Listening worker healthcheck ping failed: ECONNRESET"));
    assert.equal(retryJoined.includes(fakeUuid), false);
  });

  await t.test("Scenario N: spawned listeningWorker.js and listeningMetrics.js verify disabled default, invalid URL rejection, fail-closed DB mismatch, and terminal detect exit code 2", async () => {
    const workerScript = path.join(ROOT, "scripts", "listeningWorker.js");
    const metricsScript = path.join(ROOT, "scripts", "listeningMetrics.js");
    const expectedDbName = mongoose.connection.name;
    const fakeUuid = "00000000-0000-4000-8000-000000000000";

    async function spawnWorkerUntil({ extraEnv = {}, ready }) {
      const child = spawn(process.execPath, [workerScript], {
        cwd: ROOT,
        env: {
          ...process.env,
          MONGO_URI: replSetUriWithDb,
          ...FULL_ENV,
          LASTFM_DISCOVERY_ENABLED: "false",
          LASTFM_DEEP_SWEEP_ENABLED: "false",
          ...extraEnv,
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
        let matched = false;
        while (Date.now() < deadline) {
          if (await ready({ stdout, stderr })) {
            matched = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(matched, true, `spawned worker did not satisfy condition within 15s; stderr=${stderr}`);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
      }
      const exit = await Promise.race([
        exitPromise,
        new Promise((_, reject) => setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
          reject(new Error("spawned worker did not exit after SIGTERM"));
        }, 5_000)),
      ]);
      if (process.platform === "win32") {
        assert.ok((exit.code === 0 && exit.signal === null) || exit.signal === "SIGTERM", `unexpected exit: ${JSON.stringify(exit)}`);
      } else {
        assert.equal(exit.code, 0);
        assert.equal(exit.signal, null);
      }
      return { stdout, stderr };
    }

    // 1) Disabled by default + processes due detect job cleanly.
    await reset();
    const now = new Date();
    const conn = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(now.getTime() - DAY),
      windows: [{ start: new Date(now.getTime() - DAY), end: null }],
      lastSuccessfulSync: new Date(now.getTime() - MINUTE),
      completedThrough: new Date(now.getTime() - MINUTE),
      nextSyncAt: new Date(now.getTime() + 10 * MINUTE),
    });
    await enqueueJob("detect", `detect:${conn._id}`, { connectionId: String(conn._id) }, { runAt: new Date(now.getTime() - 5_000) });

    const disabledOut = await spawnWorkerUntil({
      extraEnv: { LASTFM_SYNC_ENABLED: "false", HEALTHCHECKS_PING_URL: "" },
      ready: async () => (await Job.findOne({ key: `detect:${conn._id}` }).lean())?.status === "done",
    });
    assert.equal(disabledOut.stderr.includes("healthcheck"), false);

    // 2) Invalid URL fails closed without leaking secret URL/token and still runs worker jobs.
    const invalidToken = "top-secret-invalid-ping-token";
    await enqueueJob("detect", `detect:${conn._id}`, { connectionId: String(conn._id) }, { reopenDone: true, runAt: new Date(Date.now() - 5_000) });
    const invalidOut = await spawnWorkerUntil({
      extraEnv: {
        LASTFM_SYNC_ENABLED: "false",
        HEALTHCHECKS_PING_URL: `http://evil.example/${invalidToken}`,
      },
      ready: async ({ stderr }) => stderr.includes("HEALTHCHECKS_PING_URL_INVALID")
        && (await Job.findOne({ key: `detect:${conn._id}` }).lean())?.status === "done",
    });
    assert.ok(invalidOut.stderr.includes("Listening worker healthcheck disabled: HEALTHCHECKS_PING_URL_INVALID"));
    assert.equal(invalidOut.stderr.includes(invalidToken), false);
    assert.equal(invalidOut.stderr.includes("evil.example"), false);

    // 3) Valid fake Healthchecks URL with wrong expected DB fails closed before any HTTP request and never leaks secrets.
    const mismatchOut = await spawnWorkerUntil({
      extraEnv: {
        LASTFM_SYNC_ENABLED: "false",
        HEALTHCHECKS_PING_URL: `https://hc-ping.com/${fakeUuid}`,
        HEALTHCHECKS_EXPECTED_DB_NAME: "wrong_expected_db",
      },
      ready: ({ stderr }) => stderr.includes("unexpected_database_name"),
    });
    assert.ok(mismatchOut.stderr.includes("Listening worker freshness alert:"));
    assert.equal(mismatchOut.stderr.includes(fakeUuid), false);
    assert.equal(mismatchOut.stderr.includes("wrong_expected_db"), false);
    assert.equal(mismatchOut.stderr.includes(expectedDbName), false);

    // 4) listeningMetrics --check-freshness detects terminal detect failure even while sync stays fresh and exits with code 2.
    await Job.updateOne(
      { key: `detect:${conn._id}` },
      { $set: { status: "done", terminalError: true, error: "detection_event_limit", consecutiveFailures: 1 } },
    );
    await Connection.updateOne(
      { _id: conn._id },
      { $set: { lastSuccessfulSync: new Date(), completedThrough: new Date() } },
    );
    const metricsRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [metricsScript, "--environment", "prod", "--check-freshness"], {
        cwd: ROOT,
        env: {
          ...process.env,
          MONGO_URI: replSetUriWithDb,
          ...FULL_ENV,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        reject(new Error("listeningMetrics child timed out"));
      }, 15_000);
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
    });
    assert.equal(metricsRes.code, 2, `expected exit code 2, got ${JSON.stringify(metricsRes)}`);
    const parsedMetrics = JSON.parse(metricsRes.stdout);
    assert.equal(parsedMetrics.environment, "prod");
    assert.equal(parsedMetrics.syncFreshness.healthy, false);
    assert.equal(parsedMetrics.syncFreshness.ingestionHealthy, true);
    assert.equal(parsedMetrics.syncFreshness.detectionHealthy, false);
    assert.equal(parsedMetrics.syncFreshness.jobs.terminalDetectionFailures, 1);
    assert.ok(parsedMetrics.syncFreshness.alertReasons.includes("terminal_detection_failures"));
  });

  await t.test("Scenario O: external ping waits for durable post-activation sync+cursor proof while keeping local grace and mixed pilots green", async () => {
    const fakeUuid = "00000000-0000-4000-8000-000000000000";
    const fakePingUrl = `https://hc-ping.com/${fakeUuid}`;
    const expectedDbName = mongoose.connection.name;
    const { collectSyncFreshness } = require("../lib/listening/freshness");

    async function runWorkerHarness(opts) {
      await mongoose.disconnect();
      const signals = new EventEmitter();
      const logs = [];
      const sleeps = [];
      try {
        await workerMain({
          signals,
          schedulers: [],
          freshnessIntervalMs: 5 * MINUTE,
          log: (line) => logs.push(line),
          ...opts,
          sleep: async (ms) => {
            sleeps.push(ms);
            if (opts.onSleep) {
              await opts.onSleep({ sleeps, stop: () => signals.emit("SIGTERM") });
            } else {
              signals.emit("SIGTERM");
            }
          },
        });
      } finally {
        if (mongoose.connection.readyState !== 1) {
          await mongoose.connect(replSetUriWithDb);
        }
      }
      return { logs, sleeps };
    }

    // 1) Pre-first-sync suppresses startup ping, then recovers on next tick after a real 0-track empty scan completes.
    await reset();
    const baseMs = Date.now();
    const connNew = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(baseMs - 60_000),
      windows: [{ start: new Date(baseMs - 60_000), end: null }],
      lastSuccessfulSync: null,
      completedThrough: null,
      nextSyncAt: new Date(baseMs - 5_000),
    });
    await enqueueJob("sync", `sync:${connNew._id}`, { connectionId: String(connNew._id), connectionRevision: 1 }, { runAt: new Date(baseMs - 5_000) });

    let simClockMs = baseMs;
    const preFirstPings = [];
    const preFirstRun = await runWorkerHarness({
      clock: () => simClockMs,
      env: {
        ...FULL_ENV,
        MONGO_URI: replSetUriWithDb,
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName,
      },
      runWorkerOnce: (args) => runWorkerOnce({ ...args, provider: emptyProvider(), ownerExists: async () => true }),
      fetch: async () => {
        preFirstPings.push(simClockMs);
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
      onSleep: async ({ sleeps, stop }) => {
        if (sleeps.length === 1) {
          simClockMs = baseMs + 5 * MINUTE;
        } else {
          stop();
        }
      },
    });
    assert.deepEqual(preFirstPings, [baseMs + 5 * MINUTE]);
    assert.equal(preFirstRun.logs.some((l) => l.includes("Listening worker healthcheck suppressed: no_verified_synced_connection")), true);
    assert.equal(preFirstRun.logs.some((l) => l.includes("Listening worker freshness alert:")), false);
    assert.equal(preFirstRun.logs.join("\n").includes(fakeUuid), false);

    // 2) Never-synced-only never sends an external success ping even as local metrics still honor initial grace.
    await reset();
    const neverMs = Date.now();
    await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(neverMs - 60_000),
      windows: [{ start: new Date(neverMs - 60_000), end: null }],
      lastSuccessfulSync: null,
      completedThrough: null,
      nextSyncAt: new Date(neverMs + 10 * MINUTE),
    });
    const localMetricsGrace = await collectSyncFreshness(new Date(neverMs + 5 * MINUTE), {
      env: { ...FULL_ENV, HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName },
      requireScope: true,
    });
    assert.equal(localMetricsGrace.healthy, true);
    assert.equal(localMetricsGrace.scopeValid, true);
    assert.equal(localMetricsGrace.verifiedSyncedConnections, 0);

    let neverClockMs = neverMs;
    let neverPings = 0;
    await runWorkerHarness({
      clock: () => neverClockMs,
      env: {
        ...FULL_ENV,
        MONGO_URI: replSetUriWithDb,
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName,
      },
      runWorkerOnce: async () => ({ processed: false }),
      fetch: async () => {
        neverPings += 1;
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
      onSleep: async ({ sleeps, stop }) => {
        if (sleeps.length === 1) neverClockMs = neverMs + 5 * MINUTE;
        else if (sleeps.length === 2) neverClockMs = neverMs + 10 * MINUTE;
        else if (sleeps.length === 3) neverClockMs = neverMs + 35 * MINUTE;
        else stop();
      },
    });
    assert.equal(neverPings, 0);

    // 3) Pre-resume cursor suppresses startup ping, then recovers after empty scan advances completedThrough & lastSuccessfulSync.
    await reset();
    const resumeMs = Date.now();
    const connResumed = await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(resumeMs - 3 * DAY),
      windows: [
        { start: new Date(resumeMs - 3 * DAY), end: new Date(resumeMs - 2 * DAY) },
        { start: new Date(resumeMs - 60_000), end: null },
      ],
      lastSuccessfulSync: new Date(resumeMs - 2 * DAY),
      completedThrough: new Date(resumeMs - 2 * DAY),
      nextSyncAt: new Date(resumeMs - 5_000),
    });
    await enqueueJob("sync", `sync:${connResumed._id}`, { connectionId: String(connResumed._id), connectionRevision: 1 }, { runAt: new Date(resumeMs - 5_000) });

    let resumeClockMs = resumeMs;
    const resumePings = [];
    const resumeRun = await runWorkerHarness({
      clock: () => resumeClockMs,
      env: {
        ...FULL_ENV,
        MONGO_URI: replSetUriWithDb,
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName,
      },
      runWorkerOnce: (args) => runWorkerOnce({ ...args, provider: emptyProvider(), ownerExists: async () => true }),
      fetch: async () => {
        resumePings.push(resumeClockMs);
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
      onSleep: async ({ sleeps, stop }) => {
        if (sleeps.length === 1) {
          resumeClockMs = resumeMs + 5 * MINUTE;
        } else {
          stop();
        }
      },
    });
    assert.deepEqual(resumePings, [resumeMs + 5 * MINUTE]);
    assert.equal(resumeRun.logs.some((l) => l.includes("Listening worker healthcheck suppressed: no_verified_synced_connection")), true);
    assert.equal(resumeRun.logs.some((l) => l.includes("Listening worker freshness alert:")), false);

    // 4) Established healthy pilot + newly added unsynced pilot within grace keeps external green pings active.
    await reset();
    const mixMs = Date.now();
    await Connection.create({
      userId: "user-1",
      username: "established-listener",
      usernameKey: "established-listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(mixMs - DAY),
      windows: [{ start: new Date(mixMs - DAY), end: null }],
      lastSuccessfulSync: new Date(mixMs - 60_000),
      completedThrough: new Date(mixMs - 60_000),
      nextSyncAt: new Date(mixMs + 10 * MINUTE),
    });
    await Connection.create({
      userId: "user-2",
      username: "new-listener",
      usernameKey: "new-listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(mixMs - 60_000),
      windows: [{ start: new Date(mixMs - 60_000), end: null }],
      lastSuccessfulSync: null,
      completedThrough: null,
      nextSyncAt: new Date(mixMs + 10 * MINUTE),
    });

    const mixPings = [];
    await runWorkerHarness({
      clock: () => mixMs,
      env: {
        ...FULL_ENV,
        LASTFM_PILOT_USER_IDS: "user-1,user-2",
        MONGO_URI: replSetUriWithDb,
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName,
      },
      runWorkerOnce: async () => ({ processed: false }),
      fetch: async () => {
        mixPings.push(mixMs);
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
    });
    assert.deepEqual(mixPings, [mixMs]);

    // 5) Unmodified spawned node scripts/listeningWorker.js withholds external ping when only a never-synced pilot exists.
    await reset();
    const spawnMs = Date.now();
    await Connection.create({
      userId: "user-1",
      username: "listener",
      usernameKey: "listener",
      state: "active",
      revision: 1,
      connectedAt: new Date(spawnMs - 60_000),
      windows: [{ start: new Date(spawnMs - 60_000), end: null }],
      lastSuccessfulSync: null,
      completedThrough: null,
      nextSyncAt: new Date(spawnMs + 10 * MINUTE),
    });
    const workerScript = path.join(ROOT, "scripts", "listeningWorker.js");
    const child = spawn(process.execPath, [workerScript], {
      cwd: ROOT,
      env: {
        ...process.env,
        MONGO_URI: replSetUriWithDb,
        ...FULL_ENV,
        LASTFM_DISCOVERY_ENABLED: "false",
        LASTFM_DEEP_SWEEP_ENABLED: "false",
        HEALTHCHECKS_PING_URL: fakePingUrl,
        HEALTHCHECKS_EXPECTED_DB_NAME: expectedDbName,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    const exitPromise = new Promise((resolve) => {
      child.on("close", (code, signal) => resolve({ code, signal }));
    });
    try {
      const deadline = Date.now() + 15_000;
      let suppressed = false;
      while (Date.now() < deadline) {
        if (stderr.includes("Listening worker healthcheck suppressed: no_verified_synced_connection")) {
          suppressed = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(suppressed, true, `spawned worker did not suppress pre-first-sync healthcheck; stderr=${stderr}`);
      assert.equal(stderr.includes("Listening worker freshness alert:"), false);
      assert.equal(stderr.includes("Listening worker healthcheck ping failed:"), false);
      assert.equal(stderr.includes(fakeUuid), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
    }
    const exit = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        reject(new Error("spawned worker did not exit after SIGTERM"));
      }, 5_000)),
    ]);
    if (process.platform === "win32") {
      assert.ok((exit.code === 0 && exit.signal === null) || exit.signal === "SIGTERM", `unexpected exit: ${JSON.stringify(exit)}`);
    } else {
      assert.equal(exit.code, 0);
      assert.equal(exit.signal, null);
    }
  });
});
