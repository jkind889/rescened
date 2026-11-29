const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { Job } = require("../models/Listening");
const { main, failureDelay, logDiagnostic, FAILURE_BACKOFF_MS, MAX_FAILURE_BACKOFF_MS, SCHEDULE_INTERVAL_MS } = require("../scripts/listeningWorker");

// Runs the worker loop against fakes; `step` sees each sleep and may stop the loop.
function harness({
  schedulers,
  runWorkerOnce,
  step,
  clock = () => 0,
  env = { MONGO_URI: "mongodb://127.0.0.1:1/unused" },
  workerId,
  freshnessIntervalMs,
  checkFreshness,
  fetch,
  healthchecksTimeoutMs,
  signals = new EventEmitter(),
}) {
  const sleeps = [];
  const logs = [];
  let disconnected = false;
  const run = main({
    env,
    clock,
    log: (line) => logs.push(line),
    connect: async () => {},
    disconnect: async () => { disconnected = true; },
    initialize: async () => {},
    schedulers,
    runWorkerOnce,
    signals,
    workerId,
    freshnessIntervalMs,
    checkFreshness,
    fetch,
    healthchecksTimeoutMs,
    sleep: async (ms) => {
      sleeps.push(ms);
      step({ sleeps, stop: () => signals.emit("SIGTERM") });
    },
  });
  return { run, sleeps, logs, signals, isDisconnected: () => disconnected };
}

test("failure backoff doubles from the base and is capped", () => {
  assert.equal(failureDelay(1), FAILURE_BACKOFF_MS);
  assert.equal(failureDelay(2), FAILURE_BACKOFF_MS * 2);
  assert.equal(failureDelay(3), FAILURE_BACKOFF_MS * 4);
  assert.equal(failureDelay(50), MAX_FAILURE_BACKOFF_MS);
});

test("a failing pass is logged and retried with backoff instead of ending the worker", async () => {
  let calls = 0;
  const transient = Object.assign(new Error("connection mongodb://user:secret@host lost"), { name: "MongoNetworkError" });
  const { run, sleeps, logs, signals, isDisconnected } = harness({
    schedulers: [],
    // Two failures, then a successful idle pass.
    runWorkerOnce: async () => {
      calls += 1;
      if (calls <= 2) throw transient;
      return { processed: false };
    },
    step: ({ sleeps: seen, stop }) => { if (seen.length === 3) stop(); },
  });
  await run;
  assert.deepEqual(sleeps, [FAILURE_BACKOFF_MS, FAILURE_BACKOFF_MS * 2, 5_000]);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /MongoNetworkError/);
  assert.doesNotMatch(logs.join("\n"), /secret/);
  assert.equal(isDisconnected(), true);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
});

test("a successful pass resets the backoff", async () => {
  const outcomes = ["fail", "fail", "ok", "fail"];
  const { run, sleeps } = harness({
    schedulers: [],
    runWorkerOnce: async () => {
      const next = outcomes.shift();
      if (next === "fail") throw Object.assign(new Error("x"), { code: 11600 });
      return { processed: false };
    },
    step: ({ sleeps: seen, stop }) => { if (seen.length === 4) stop(); },
  });
  await run;
  assert.deepEqual(sleeps, [FAILURE_BACKOFF_MS, FAILURE_BACKOFF_MS * 2, 5_000, FAILURE_BACKOFF_MS]);
});

test("a failing schedule scan does not stop the worker", async () => {
  let now = 0;
  let scheduleCalls = 0;
  let jobCalls = 0;
  const { run, logs } = harness({
    clock: () => now,
    schedulers: [async () => { scheduleCalls += 1; if (scheduleCalls === 1) throw Object.assign(new Error("x"), { code: "ECONNRESET" }); }],
    runWorkerOnce: async () => {
      jobCalls += 1;
      return { processed: false };
    },
    step: ({ sleeps: seen, stop }) => {
      now += seen[seen.length - 1];
      if (seen.length === 2) stop();
    },
  });
  await run;
  assert.equal(scheduleCalls, 2);
  assert.equal(jobCalls, 2);
  assert.match(logs[0], /ECONNRESET/);
});

test("a persistently failing scheduler backs off independently without blocking sibling schedulers, queued jobs, or freshness checks", async () => {
  let now = 0;
  const healthyAt = [];
  const failedAt = [];
  const freshnessAt = [];
  const jobAt = [];
  let passJobs = 0;

  const { run, sleeps, logs } = harness({
    clock: () => now,
    freshnessIntervalMs: 60_000,
    schedulers: [
      async () => { healthyAt.push(now); },
      async () => {
        failedAt.push(now);
        if (failedAt.length <= 4) {
          throw Object.assign(new Error("mongodb://user:secret@host/db err"), { code: "sk_secret_token" });
        }
      },
    ],
    checkFreshness: async () => {
      freshnessAt.push(now);
      return { status: "ok", healthy: true, emptyScanHealthy: true, alertReasons: [] };
    },
    runWorkerOnce: async () => {
      jobAt.push(now);
      passJobs += 1;
      return { processed: passJobs % 2 === 1 };
    },
    step: ({ sleeps: seen, stop }) => {
      const timeline = [5_000, 15_000, 35_000, 60_000, 75_000, 120_000, 135_000];
      if (seen.length <= timeline.length) {
        now = timeline[seen.length - 1];
      } else {
        stop();
      }
    },
  });

  await run;
  assert.deepEqual(failedAt, [0, 5_000, 15_000, 35_000, 75_000, 135_000]);
  assert.deepEqual(healthyAt, [0, 60_000, 120_000]);
  assert.deepEqual(freshnessAt, [0, 60_000, 120_000]);
  assert.equal(jobAt.length, 16);
  assert.equal(sleeps.every((ms) => ms === 250), true);
  assert.equal(logs.filter((line) => line.startsWith("Listening worker schedule failed: LISTENING_WORKER_SCHEDULE_FAILED")).length, 4);
  assert.equal(logs.join("\n").includes("secret"), false);
});

test("schedule scans run at most once per interval while jobs keep flowing", async () => {
  let now = 0;
  let scheduleCalls = 0;
  let jobCalls = 0;
  const { run } = harness({
    clock: () => now,
    schedulers: [async () => { scheduleCalls += 1; }],
    // Alternate one processed job with an empty queue on every pass.
    runWorkerOnce: async () => ({ processed: (jobCalls += 1) % 2 === 1 }),
    step: ({ sleeps: seen, stop }) => {
      now += 1_000;
      if (seen.length === 5) now += SCHEDULE_INTERVAL_MS;
      if (seen.length === 6) stop();
    },
  });
  await run;
  assert.equal(scheduleCalls, 2);
});

test("a stop signal ends the loop and disconnects", async () => {
  const { run, sleeps, isDisconnected } = harness({
    schedulers: [],
    runWorkerOnce: async () => ({ processed: false }),
    step: ({ stop }) => stop(),
  });
  await run;
  assert.deepEqual(sleeps, [5_000]);
  assert.equal(isDisconnected(), true);
});


test("due scans run between slow jobs before the 100-job pass ends", async () => {
  let now = 0; let jobs = 0;
  const scannedAfter = [];
  const { run } = harness({
    clock: () => now,
    schedulers: [async () => { scannedAfter.push(jobs); }],
    runWorkerOnce: async () => { jobs += 1; now += 40_000; return { processed: jobs < 6 }; },
    step: ({ stop }) => stop(),
  });
  await run;
  assert.deepEqual(scannedAfter, [0, 2, 4]);
});

test("returned lease-loss failures are visible without logging sensitive fields", async () => {
  let jobs = 0;
  const { run, logs } = harness({
    schedulers: [],
    runWorkerOnce: async ({ diagnostics }) => {
      jobs += 1;
      if (jobs > 1) return { processed: false };
      diagnostics({ type: "sweep", stage: "persist", rows: 10, durationMs: 1234.4, username: "secret-user", key: "secret-key", message: "secret-message" });
      return { processed: true, status: "error", error: "job_lease_lost", key: "secret-key" };
    },
    step: ({ stop }) => stop(),
  });
  await run;
  assert.match(logs.join("\n"), /job_lease_lost/);
  assert.match(logs.join("\n"), /"durationMs":1234/);
  assert.doesNotMatch(logs.join("\n"), /secret/);
  logDiagnostic({ type: "mongodb://secret", stage: "persist", rows: 3 }, (line) => logs.push(line));
  assert.equal(logs.length, 2);
});

test("logDiagnostic supports detect/discovery/reprocess/cleanup types and stages while stripping sensitive fields", () => {
  const logs = [];
  const validJobId = "0123456789abcdef";
  const cases = [
    { type: "detect", stage: "reclaim", status: "pending", errorCode: "job_lease_expired" },
    { type: "detect", stage: "discover", albums: 25, remainingAlbums: 15, rows: 250, durationMs: 12.4 },
    { type: "discovery", stage: "reconcile", status: "error", errorCode: "lastfm_timeout", causeCode: "ECONNRESET" },
    { type: "reprocess", stage: "checkpoint", status: "pending", durationMs: 88.6 },
    { type: "cleanup", stage: "finalize", status: "done", durationMs: 5.1 },
  ];

  for (const item of cases) {
    logDiagnostic({
      ...item,
      jobId: validJobId,
      attempt: 3,
      workerId: "replica-1",
      key: "detect:secret-key",
      username: "secret-listener",
      userId: "user_secret",
      message: "mongodb://user:pass@host/db error",
      MONGO_URI: "mongodb+srv://user:pass@cluster/db",
      connectionString: "mongodb://secret:pass@localhost:27017/app",
    }, (line) => logs.push(line));
  }

  assert.equal(logs.length, cases.length);
  const parsed = logs.map((line) => {
    assert.ok(line.startsWith("Listening worker progress: "));
    return JSON.parse(line.slice("Listening worker progress: ".length));
  });

  assert.deepEqual(parsed[0], {
    type: "detect",
    stage: "reclaim",
    jobId: validJobId,
    workerId: "replica-1",
    status: "pending",
    errorCode: "job_lease_expired",
    attempt: 3,
  });
  assert.deepEqual(parsed[1], {
    type: "detect",
    stage: "discover",
    jobId: validJobId,
    workerId: "replica-1",
    attempt: 3,
    albums: 25,
    remainingAlbums: 15,
    rows: 250,
    durationMs: 12,
  });
  assert.deepEqual(parsed[2], {
    type: "discovery",
    stage: "reconcile",
    jobId: validJobId,
    workerId: "replica-1",
    status: "error",
    errorCode: "lastfm_timeout",
    causeCode: "ECONNRESET",
    attempt: 3,
    leaseLost: false,
  });
  assert.deepEqual(parsed[3], {
    type: "reprocess",
    stage: "checkpoint",
    jobId: validJobId,
    workerId: "replica-1",
    status: "pending",
    attempt: 3,
    durationMs: 89,
  });
  assert.deepEqual(parsed[4], {
    type: "cleanup",
    stage: "finalize",
    jobId: validJobId,
    workerId: "replica-1",
    status: "done",
    attempt: 3,
    durationMs: 5,
  });

  logDiagnostic({ type: "detect", stage: "finalize", jobId: "not-a-hex-job-id" }, (line) => logs.push(line));
  assert.equal("jobId" in JSON.parse(logs[5].slice("Listening worker progress: ".length)), false);

  const joined = logs.join("\n");
  for (const forbidden of [
    "secret",
    "username",
    "userId",
    "message",
    "MONGO_URI",
    "connectionString",
    "mongodb://",
    "mongodb+srv://",
    "\"key\"",
  ]) {
    assert.equal(joined.includes(forbidden), false, `diagnostic logs must not include ${forbidden}`);
  }
});

test("main passes workerId to runWorkerOnce and logs safe structured job failure metadata without leaking secrets", async () => {
  const seenWorkerIds = [];
  let calls = 0;
  const { run, logs } = harness({
    env: { MONGO_URI: "mongodb://user:pass@127.0.0.1:1/unused", RAILWAY_REPLICA_ID: "rep-42" },
    schedulers: [],
    runWorkerOnce: async ({ workerId }) => {
      seenWorkerIds.push(workerId);
      calls += 1;
      if (calls === 1) {
        return {
          processed: true,
          status: "error",
          type: "detect",
          jobId: "abcdef0123456789",
          attempt: 4,
          workerId,
          stage: "reconcile",
          error: "job_lease_lost",
          cause: "ECONNRESET",
          key: "detect:secret-conn",
          userId: "user_secret",
          username: "secret-listener",
          message: "mongodb://user:pass@host/db",
        };
      }
      return { processed: false };
    },
    step: ({ stop }) => stop(),
  });

  await run;
  assert.equal(seenWorkerIds.length, 2);
  assert.match(seenWorkerIds[0], /^rep-42-/);
  const failureLog = logs.find((line) => line.startsWith("Listening worker job failed: "));
  assert.ok(failureLog);
  assert.ok(failureLog.startsWith("Listening worker job failed: job_lease_lost "));
  const meta = JSON.parse(failureLog.slice("Listening worker job failed: job_lease_lost ".length));
  assert.deepEqual(meta, {
    type: "detect",
    jobId: "abcdef0123456789",
    attempt: 4,
    workerId: seenWorkerIds[0],
    stage: "reconcile",
    errorCode: "job_lease_lost",
    causeCode: "ECONNRESET",
  });
  const joined = logs.join("\n");
  for (const forbidden of ["secret", "userId", "username", "message", "mongodb://", "detect:"]) {
    assert.equal(joined.includes(forbidden), false, `failure log must not include ${forbidden}`);
  }
});

test("main periodic checkFreshness logs alerts, stays silent on healthy empty scans, and survives errors without failure backoff", async () => {
  let now = 0;
  const unhealthyReport = {
    status: "alert",
    healthy: false,
    emptyScanHealthy: false,
    alertReasons: ["stale_last_successful_sync"],
  };
  const alertHarness = harness({
    clock: () => now,
    schedulers: [],
    freshnessIntervalMs: 1_000,
    checkFreshness: async () => unhealthyReport,
    runWorkerOnce: async () => ({ processed: false }),
    step: ({ stop }) => stop(),
  });
  await alertHarness.run;
  assert.equal(alertHarness.logs.length, 1);
  assert.equal(alertHarness.logs[0], `Listening worker freshness alert: ${JSON.stringify(unhealthyReport)}`);

  let healthyChecks = 0;
  const healthyHarness = harness({
    clock: () => now,
    schedulers: [],
    freshnessIntervalMs: 1_000,
    checkFreshness: async () => {
      healthyChecks += 1;
      return { status: "ok", healthy: true, emptyScanHealthy: true, alertReasons: [] };
    },
    runWorkerOnce: async () => ({ processed: false }),
    step: ({ stop }) => stop(),
  });
  await healthyHarness.run;
  assert.equal(healthyChecks, 1);
  assert.deepEqual(healthyHarness.logs, []);

  now = 0;
  let passCalls = 0;
  let freshnessCalls = 0;
  const throwingHarness = harness({
    clock: () => now,
    schedulers: [],
    freshnessIntervalMs: 1_000,
    checkFreshness: async () => {
      freshnessCalls += 1;
      throw Object.assign(new Error("mongodb://user:secret@host/db unreachable"), { code: "ECONNRESET" });
    },
    runWorkerOnce: async () => {
      passCalls += 1;
      // Process 1 job on the first call of each pass so healthy sleep is BUSY_DELAY_MS (250ms),
      // distinguishing normal loop cadence from failure backoff (5000ms+).
      return { processed: passCalls % 2 === 1 };
    },
    step: ({ sleeps, stop }) => {
      now += 1_000;
      if (sleeps.length === 2) stop();
    },
  });
  await throwingHarness.run;
  assert.equal(freshnessCalls, 2);
  assert.deepEqual(throwingHarness.sleeps, [250, 250]);
  assert.deepEqual(throwingHarness.logs, [
    "Listening worker freshness check failed: ECONNRESET",
    "Listening worker freshness check failed: ECONNRESET",
  ]);
  assert.equal(throwingHarness.logs.join("\n").includes("secret"), false);
});

test("sanitizeErrorCode allowlist replaces unapproved ASCII tokens in diagnostics, failures, and freshness errors", async () => {
  const logs = [];
  const sensitiveToken = "sk_live_secret_token_12345";
  const sensitiveJwt = "Bearer.secret.jwt";
  logDiagnostic({
    type: "sync",
    stage: "persist",
    jobId: "0123456789abcdef",
    workerId: "replica-1",
    status: "error",
    errorCode: sensitiveToken,
    causeCode: sensitiveJwt,
    leaseLost: false,
  }, (line) => logs.push(line));
  const diag = JSON.parse(logs[0].slice("Listening worker progress: ".length));
  assert.equal(diag.errorCode, "listening_job_failed");
  assert.equal(diag.causeCode, "listening_job_failed");

  let step = 0;
  let now = 0;
  const { run, logs: loopLogs } = harness({
    clock: () => now,
    schedulers: [],
    freshnessIntervalMs: 1_000,
    checkFreshness: async () => {
      throw Object.assign(new Error("raw error message"), { code: sensitiveToken, name: sensitiveJwt });
    },
    runWorkerOnce: async () => {
      step += 1;
      if (step === 1) {
        return {
          processed: true,
          status: "error",
          type: "detect",
          jobId: "0123456789abcdef",
          attempt: 1,
          stage: sensitiveToken,
          error: sensitiveToken,
          cause: sensitiveJwt,
        };
      }
      if (step === 2) {
        throw Object.assign(new Error("pass failed"), { code: sensitiveJwt });
      }
      return { processed: false };
    },
    step: ({ sleeps, stop }) => {
      now += 1_000;
      if (sleeps.length >= 2) stop();
    },
  });
  await run;

  const joined = `${logs.join("\n")}\n${loopLogs.join("\n")}`;
  assert.equal(joined.includes(sensitiveToken), false);
  assert.equal(joined.includes(sensitiveJwt), false);
  assert.ok(loopLogs.some((line) => line.includes("Listening worker job failed: listening_job_failed ")));
  assert.ok(loopLogs.some((line) => line.includes('"stage":"job"')));
  assert.ok(loopLogs.some((line) => line.includes("Listening worker pass failed: LISTENING_WORKER_PASS_FAILED")));
  assert.ok(loopLogs.some((line) => line.includes("Listening worker freshness check failed: LISTENING_FRESHNESS_FAILED")));
});

test("main runs periodic checkFreshness between slow jobs inside a single pass", async () => {
  let now = 0;
  let jobs = 0;
  const checkedAtJob = [];
  const { run } = harness({
    clock: () => now,
    schedulers: [],
    freshnessIntervalMs: 5 * 60_000,
    checkFreshness: async () => {
      checkedAtJob.push(jobs);
      return { status: "ok", healthy: true, emptyScanHealthy: true, alertReasons: [] };
    },
    runWorkerOnce: async () => {
      jobs += 1;
      now += 3 * 60_000;
      return { processed: jobs < 5 };
    },
    step: ({ stop }) => stop(),
  });
  await run;
  assert.deepEqual(checkedAtJob, [0, 2, 4]);
});

test("SIGTERM during freshness check or scheduler scan stops before claiming a job", async () => {
  const freshnessSignals = new EventEmitter();
  let freshnessRunCalls = 0;
  const freshnessStop = harness({
    signals: freshnessSignals,
    clock: () => 0,
    schedulers: [],
    freshnessIntervalMs: 1_000,
    checkFreshness: async () => {
      freshnessSignals.emit("SIGTERM");
      return { status: "ok", healthy: true, emptyScanHealthy: true, alertReasons: [] };
    },
    runWorkerOnce: async () => {
      freshnessRunCalls += 1;
      return { processed: false };
    },
    step: () => {
      assert.fail("worker should exit cleanly without sleeping after SIGTERM");
    },
  });
  await freshnessStop.run;
  assert.equal(freshnessRunCalls, 0);
  assert.equal(freshnessStop.isDisconnected(), true);

  const scheduleSignals = new EventEmitter();
  let scheduleRunCalls = 0;
  let freshnessChecksAfterSignal = 0;
  const scheduleStop = harness({
    signals: scheduleSignals,
    clock: () => 0,
    schedulers: [async () => { scheduleSignals.emit("SIGTERM"); }],
    freshnessIntervalMs: 1_000,
    checkFreshness: async () => {
      freshnessChecksAfterSignal += 1;
      return { status: "ok", healthy: true, emptyScanHealthy: true, alertReasons: [] };
    },
    runWorkerOnce: async () => {
      scheduleRunCalls += 1;
      return { processed: false };
    },
    step: () => {
      assert.fail("worker should exit cleanly without sleeping after SIGTERM");
    },
  });
  await scheduleStop.run;
  assert.equal(scheduleRunCalls, 0);
  assert.equal(freshnessChecksAfterSignal, 0);
  assert.equal(scheduleStop.isDisconnected(), true);
});

test("SIGTERM during lease reclamation or tier acquisition prevents claiming a job", async (t) => {
  // Case A: SIGTERM arrives while reclaimExpiredLeases awaits Job.find -> acquireJob never called.
  const reclaimSignals = new EventEmitter();
  const findSpy = t.mock.method(Job, "find", () => ({
    sort: () => ({
      limit: () => ({
        lean: async () => {
          reclaimSignals.emit("SIGTERM");
          return [];
        },
      }),
    }),
  }));
  const reclaimAcquireSpy = t.mock.method(Job, "findOneAndUpdate", () => ({ lean: async () => null }));
  try {
    const reclaimStop = harness({
      signals: reclaimSignals,
      env: { MONGO_URI: "mongodb://127.0.0.1:1/unused", LASTFM_SYNC_ENABLED: "true", LASTFM_PILOT_USER_IDS: "user-1" },
      schedulers: [],
      freshnessIntervalMs: 0,
      step: () => {
        assert.fail("worker should exit cleanly without sleeping after SIGTERM");
      },
    });
    await reclaimStop.run;
    assert.equal(findSpy.mock.callCount(), 1);
    assert.equal(reclaimAcquireSpy.mock.callCount(), 0);
    assert.equal(reclaimStop.isDisconnected(), true);
  } finally {
    findSpy.mock.restore();
    reclaimAcquireSpy.mock.restore();
  }

  // Case B: SIGTERM arrives during tier-0 acquireJob -> later priority tiers never called.
  const tierSignals = new EventEmitter();
  const tierFindSpy = t.mock.method(Job, "find", () => ({
    sort: () => ({ limit: () => ({ lean: async () => [] }) }),
  }));
  const tierAcquireSpy = t.mock.method(Job, "findOneAndUpdate", () => ({
    lean: async () => {
      tierSignals.emit("SIGTERM");
      return null;
    },
  }));
  try {
    const tierStop = harness({
      signals: tierSignals,
      env: {
        MONGO_URI: "mongodb://127.0.0.1:1/unused",
        LASTFM_SYNC_ENABLED: "true",
        LISTENING_DETECTION_ENABLED: "true",
        LASTFM_PILOT_USER_IDS: "user-1",
      },
      schedulers: [],
      freshnessIntervalMs: 0,
      step: () => {
        assert.fail("worker should exit cleanly without sleeping after SIGTERM");
      },
    });
    await tierStop.run;
    assert.equal(tierFindSpy.mock.callCount(), 1);
    assert.equal(tierAcquireSpy.mock.callCount(), 1);
    assert.equal(tierStop.isDisconnected(), true);
  } finally {
    tierFindSpy.mock.restore();
    tierAcquireSpy.mock.restore();
  }
});

test("healthcheck stays disabled when unset and fails closed without leaking invalid URLs", async () => {
  const fakeUuid = "00000000-0000-4000-8000-000000000000";
  const secretToken = "top-secret-ping-token-value";
  let fetchCalls = 0;

  const disabled = harness({
    schedulers: [],
    checkFreshness: async () => ({ status: "ok", healthy: true, scopeValid: true, verifiedSyncedConnections: 1, emptyScanHealthy: true, alertReasons: [] }),
    fetch: async () => {
      fetchCalls += 1;
      return { ok: true, status: 200 };
    },
    runWorkerOnce: async () => ({ processed: false }),
    step: ({ stop }) => stop(),
  });
  await disabled.run;
  assert.equal(fetchCalls, 0);
  assert.equal(disabled.logs.length, 0);

  const invalid = harness({
    env: {
      MONGO_URI: "mongodb://127.0.0.1:1/unused",
      HEALTHCHECKS_PING_URL: `http://hc-ping.com/${secretToken}`,
    },
    schedulers: [],
    checkFreshness: async () => ({ status: "ok", healthy: true, scopeValid: true, verifiedSyncedConnections: 1, emptyScanHealthy: true, alertReasons: [] }),
    fetch: async () => {
      fetchCalls += 1;
      return { ok: true, status: 200 };
    },
    runWorkerOnce: async () => ({ processed: false }),
    step: ({ stop }) => stop(),
  });
  await invalid.run;
  assert.equal(fetchCalls, 0);
  assert.ok(invalid.logs.some((line) => line.includes("Listening worker healthcheck disabled: HEALTHCHECKS_PING_URL_INVALID")));
  assert.equal(invalid.logs.join("\n").includes(secretToken), false);
  assert.equal(invalid.logs.join("\n").includes(fakeUuid), false);
});

test("healthcheck pings empty-body POST only on due 5-min ticks when healthy and verified", async () => {
  const fakePingUrl = "https://hc-ping.com/00000000-0000-4000-8000-000000000000";
  let now = 0;
  const pings = [];
  const freshnessCalls = [];

  const { run, logs } = harness({
    clock: () => now,
    env: {
      MONGO_URI: "mongodb://127.0.0.1:1/unused",
      HEALTHCHECKS_PING_URL: fakePingUrl,
    },
    schedulers: [],
    freshnessIntervalMs: 5 * 60_000,
    checkFreshness: async (at, opts) => {
      freshnessCalls.push({ at: at.getTime(), requireScope: opts?.requireScope });
      return { status: "ok", healthy: true, scopeValid: true, verifiedSyncedConnections: 1, emptyScanHealthy: true, alertReasons: [] };
    },
    fetch: async (url, init) => {
      pings.push({ now, url, method: init.method, hasBody: "body" in init });
      return { ok: true, status: 200, body: { cancel: async () => {} } };
    },
    runWorkerOnce: async () => ({ processed: false }),
    step: ({ sleeps, stop }) => {
      if (sleeps.length === 1) now = 4 * 60_000;
      else if (sleeps.length === 2) now = 5 * 60_000;
      else if (sleeps.length === 3) now = 10 * 60_000;
      else stop();
    },
  });
  await run;

  assert.deepEqual(freshnessCalls, [
    { at: 0, requireScope: true },
    { at: 5 * 60_000, requireScope: true },
    { at: 10 * 60_000, requireScope: true },
  ]);
  assert.equal(pings.length, 3);
  assert.deepEqual(pings.map((p) => p.now), [0, 5 * 60_000, 10 * 60_000]);
  for (const ping of pings) {
    assert.equal(ping.method, "POST");
    assert.equal(ping.hasBody, false);
  }
  assert.equal(logs.join("\n").includes("00000000-0000-4000-8000-000000000000"), false);
});

test("healthcheck suppresses Nov 27 retry-only failure loop across idle sleeps and resumes after forward progress", async () => {
  const fakePingUrl = "https://hc-ping.com/00000000-0000-4000-8000-000000000000";
  let now = 0;
  let stepIndex = 0;
  const pings = [];

  const { run, logs } = harness({
    clock: () => now,
    env: {
      MONGO_URI: "mongodb://127.0.0.1:1/unused",
      HEALTHCHECKS_PING_URL: fakePingUrl,
    },
    schedulers: [],
    freshnessIntervalMs: 5 * 60_000,
    checkFreshness: async () => ({ status: "ok", healthy: true, scopeValid: true, verifiedSyncedConnections: 1, emptyScanHealthy: true, alertReasons: [] }),
    fetch: async () => {
      pings.push(now);
      return { ok: true, status: 200, body: { cancel: async () => {} } };
    },
    runWorkerOnce: async () => {
      stepIndex += 1;
      // Same job repeatedly fails / loses lease (passes 1..3), interspersed with idle passes; then step 7 makes checkpoint progress.
      if (stepIndex === 1 || stepIndex === 3 || stepIndex === 5) {
        return { processed: true, status: "error", type: "detect", jobId: "aaaaaaaaaaaaaaaa", error: "job_lease_lost" };
      }
      if (stepIndex === 7) {
        return { processed: true, status: "pending", type: "detect", jobId: "aaaaaaaaaaaaaaaa" };
      }
      return { processed: false };
    },
    step: ({ sleeps, stop }) => {
      if (sleeps.length === 1) now = 60_000;
      else if (sleeps.length === 2) now = 120_000;
      else if (sleeps.length === 3) now = 5 * 60_000; // 3 same-job errors -> suppressed at 5m
      else if (sleeps.length === 4) now = 10 * 60_000; // step 7 succeeds, then end-of-pass or next tick recovers
      else if (sleeps.length === 5) now = 15 * 60_000;
      else stop();
    },
  });
  await run;

  assert.deepEqual(pings, [0, 600_000, 900_000]);
  assert.ok(logs.some((line) => line.includes('"repeated_same_job_errors"')));
});

test("healthcheck tolerates a single transient job error and isolates network outages without disrupting worker loop", async () => {
  const fakeUuid = "00000000-0000-4000-8000-000000000000";
  const fakePingUrl = `https://hc-ping.com/${fakeUuid}`;
  let now = 0;
  let jobCalls = 0;
  let pingAttempt = 0;
  const successfulPings = [];

  const { run, sleeps, logs } = harness({
    clock: () => now,
    env: {
      MONGO_URI: "mongodb://127.0.0.1:1/unused",
      HEALTHCHECKS_PING_URL: fakePingUrl,
    },
    schedulers: [],
    freshnessIntervalMs: 5 * 60_000,
    checkFreshness: async () => ({ status: "ok", healthy: true, scopeValid: true, verifiedSyncedConnections: 1, emptyScanHealthy: true, alertReasons: [] }),
    fetch: async () => {
      pingAttempt += 1;
      if (pingAttempt === 1) {
        const err = new Error(`connect ECONNRESET ${fakePingUrl}`);
        err.cause = { code: "ECONNRESET" };
        throw err;
      }
      if (pingAttempt === 2) {
        return { ok: false, status: 502, body: { cancel: async () => {} } };
      }
      successfulPings.push(now);
      return { ok: true, status: 200, body: { cancel: async () => {} } };
    },
    runWorkerOnce: async () => {
      jobCalls += 1;
      if (jobCalls === 1) {
        return { processed: true, status: "error", type: "sync", jobId: "bbbbbbbbbbbbbbbb", error: "lastfm_timeout" };
      }
      if (jobCalls === 2) {
        return { processed: true, status: "done", type: "sync", jobId: "bbbbbbbbbbbbbbbb" };
      }
      return { processed: false };
    },
    step: ({ sleeps: seen, stop }) => {
      if (seen.length === 1) now = 5 * 60_000;
      else if (seen.length === 2) now = 10 * 60_000;
      else stop();
    },
  });
  await run;

  // Worker keeps normal busy/idle delays even while Healthchecks fetch failed at t=0 and t=5m.
  assert.deepEqual(sleeps, [250, 5_000, 5_000]);
  assert.deepEqual(successfulPings, [10 * 60_000]);
  assert.ok(logs.some((line) => line.includes("Listening worker healthcheck ping failed: ECONNRESET")));
  assert.ok(logs.some((line) => line.includes("Listening worker healthcheck ping failed: HEALTHCHECKS_PING_HTTP_ERROR")));
  assert.equal(logs.join("\n").includes(fakeUuid), false);
});

test("hard hang inside worker pass sends zero pings, and unverified scope or scheduler failures withhold pings until recovery", async () => {
  const fakePingUrl = "https://hc-ping.com/00000000-0000-4000-8000-000000000000";

  // 1) Hard hang: healthy worker sends initial t=0 ping, then stalls inside runWorkerOnce across multiple due intervals without firing any background pings.
  let hangNow = 0;
  let hangPings = 0;
  let releaseHang;
  let markHangEntered;
  const hangEntered = new Promise((resolve) => { markHangEntered = resolve; });
  const hangStall = new Promise((resolve) => { releaseHang = resolve; });
  const hangSignals = new EventEmitter();
  const hang = harness({
    signals: hangSignals,
    clock: () => hangNow,
    env: { MONGO_URI: "mongodb://127.0.0.1:1/unused", HEALTHCHECKS_PING_URL: fakePingUrl },
    schedulers: [],
    freshnessIntervalMs: 15,
    checkFreshness: async () => ({ status: "ok", healthy: true, scopeValid: true, verifiedSyncedConnections: 1, emptyScanHealthy: true, alertReasons: [] }),
    fetch: async () => {
      hangPings += 1;
      return { ok: true, status: 200, body: { cancel: async () => {} } };
    },
    runWorkerOnce: async () => {
      markHangEntered();
      await hangStall;
      return { processed: false };
    },
    step: () => assert.fail("should exit on SIGTERM after hang releases without sleeping"),
  });
  await hangEntered;
  assert.equal(hangPings, 1);
  hangNow += 30 * 60_000;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(hangPings, 1);
  hangSignals.emit("SIGTERM");
  releaseHang();
  await hang.run;
  assert.equal(hangPings, 1);

  // 2) Unverified scope or zero verified synced connections fails closed; persistent scheduler failure (>= 2) withholds ping until recovered.
  let now = 0;
  let tick = 0;
  let schedulerShouldFail = true;
  const recoveredPings = [];
  const scoped = harness({
    clock: () => now,
    env: { MONGO_URI: "mongodb://127.0.0.1:1/unused", HEALTHCHECKS_PING_URL: fakePingUrl },
    schedulers: [async () => {
      if (schedulerShouldFail) throw Object.assign(new Error("db error"), { code: "ECONNRESET" });
    }],
    freshnessIntervalMs: 5 * 60_000,
    checkFreshness: async () => {
      tick += 1;
      if (tick === 1) return { status: "ok", healthy: true, scopeValid: false, verifiedSyncedConnections: 1, alertReasons: [] };
      if (tick === 2) return { status: "ok", healthy: true, scopeValid: true, verifiedSyncedConnections: 0, alertReasons: [] };
      return { status: "ok", healthy: true, scopeValid: true, verifiedSyncedConnections: 1, alertReasons: [] };
    },
    fetch: async () => {
      recoveredPings.push(now);
      return { ok: true, status: 200, body: { cancel: async () => {} } };
    },
    runWorkerOnce: async () => ({ processed: false }),
    step: ({ sleeps, stop }) => {
      if (sleeps.length === 1) {
        now = 5 * 60_000; // tick 2: verifiedSyncedConnections === 0 -> withheld (no_verified_synced_connection)
      } else if (sleeps.length === 2) {
        now = 10 * 60_000; // tick 3: verifiedSyncedConnections === 1, scheduler failure >= 2 -> withheld (scheduler_failures)
      } else if (sleeps.length === 3) {
        schedulerShouldFail = false;
        now = 15 * 60_000; // scheduler recovers -> ping sent
      } else if (sleeps.length === 4) {
        now = 20 * 60_000;
      } else {
        stop();
      }
    },
  });
  await scoped.run;
  assert.equal(scoped.logs.some((l) => l.includes("scope_not_verified")), true);
  assert.equal(scoped.logs.some((l) => l.includes("no_verified_synced_connection")), true);
  assert.equal(scoped.logs.some((l) => l.includes('"scheduler_failures"')), true);
  assert.equal(scoped.logs.some((l) => l.includes("Listening worker freshness alert:")), false);
  assert.deepEqual(recoveredPings, [15 * 60_000, 20 * 60_000]);

  // 3) SIGTERM during an in-flight slow Healthchecks HTTP request aborts it cleanly without waiting for timeout.
  const abortSignals = new EventEmitter();
  let fetchAbortedOnShutdown = false;
  const abortRun = harness({
    signals: abortSignals,
    env: { MONGO_URI: "mongodb://127.0.0.1:1/unused", HEALTHCHECKS_PING_URL: fakePingUrl },
    schedulers: [],
    freshnessIntervalMs: 5 * 60_000,
    healthchecksTimeoutMs: 10_000,
    checkFreshness: async () => ({ status: "ok", healthy: true, scopeValid: true, verifiedSyncedConnections: 1, emptyScanHealthy: true, alertReasons: [] }),
    fetch: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        fetchAbortedOnShutdown = true;
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
      abortSignals.emit("SIGTERM");
    }),
    runWorkerOnce: async () => ({ processed: false }),
    step: () => assert.fail("should exit immediately after SIGTERM"),
  });
  await abortRun.run;
  assert.equal(fetchAbortedOnShutdown, true);
  assert.equal(abortRun.isDisconnected(), true);
});
