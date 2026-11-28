const assert = require("node:assert/strict");
const test = require("node:test");
const { Connection, Job } = require("../models/Listening");
const { collectSyncFreshness, evaluateSyncFreshness, DEFAULT_FRESHNESS_THRESHOLDS, resolveThresholds } = require("../lib/listening/freshness");
const { parseArgs } = require("../scripts/listeningMetrics");

const BASE_NOW = new Date("2026-11-27T10:00:00Z");

test("healthy empty scan: zero active connections is healthy and emptyScanHealthy", () => {
  const result = evaluateSyncFreshness({ connections: [], jobs: [], now: BASE_NOW });
  assert.equal(result.healthy, true);
  assert.equal(result.status, "ok");
  assert.equal(result.emptyScanHealthy, true);
  assert.equal(result.evaluatedBasis, "lastSuccessfulSync_and_completedThrough");
  assert.equal(result.activeConnections, 0);
  assert.deepEqual(result.alertReasons, []);
  assert.equal(result.staleConnections, 0);
  assert.equal(result.neverSyncedConnections, 0);
});

test("healthy empty scan: active connections with fresh lastSuccessfulSync and completedThrough (0 scrobbles) are healthy", () => {
  const freshSync = new Date(BASE_NOW.getTime() - 120_000);
  const result = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      {
        connectedAt: new Date(BASE_NOW.getTime() - 10 * 86_400_000),
        lastSuccessfulSync: freshSync,
        completedThrough: freshSync,
      },
    ],
    jobs: [
      { type: "sync", status: "done", runAt: freshSync, attempts: 0 },
    ],
  });
  assert.equal(result.healthy, true);
  assert.equal(result.status, "ok");
  assert.equal(result.emptyScanHealthy, true);
  assert.equal(result.activeConnections, 1);
  assert.deepEqual(result.alertReasons, []);
  assert.equal(result.maximumLastSuccessfulSyncAgeSeconds, 120);
  assert.equal(result.maximumCompletedThroughLagSeconds, 120);
});

test("stalled sync is detected even when nextSyncAt is freshly set in the future", () => {
  const futureNextSyncAt = new Date(BASE_NOW.getTime() + 5 * 60_000);
  const staleAt = new Date(BASE_NOW.getTime() - 2 * 60 * 60_000);
  const freshAt = new Date(BASE_NOW.getTime() - 60_000);

  const staleBoth = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      {
        connectedAt: new Date(BASE_NOW.getTime() - 7 * 86_400_000),
        lastSuccessfulSync: staleAt,
        completedThrough: staleAt,
        nextSyncAt: futureNextSyncAt,
      },
    ],
    jobs: [],
  });
  assert.equal(staleBoth.healthy, false);
  assert.equal(staleBoth.status, "alert");
  assert.equal(staleBoth.emptyScanHealthy, false);
  assert.equal(staleBoth.evaluatedBasis, "lastSuccessfulSync_and_completedThrough");
  assert.ok(staleBoth.alertReasons.includes("stale_last_successful_sync"));
  assert.ok(staleBoth.alertReasons.includes("stale_completed_through"));
  assert.equal(staleBoth.staleConnections, 1);
  assert.equal("nextSyncAt" in staleBoth, false);

  const staleCursorOnly = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      {
        connectedAt: new Date(BASE_NOW.getTime() - 7 * 86_400_000),
        lastSuccessfulSync: freshAt,
        completedThrough: staleAt,
        nextSyncAt: futureNextSyncAt,
      },
    ],
    jobs: [],
  });
  assert.equal(staleCursorOnly.healthy, false);
  assert.equal(staleCursorOnly.status, "alert");
  assert.deepEqual(staleCursorOnly.alertReasons, ["stale_completed_through"]);
  assert.equal(staleCursorOnly.evaluatedBasis, "lastSuccessfulSync_and_completedThrough");
});

test("grace period allows newly connected accounts without syncs, then alerts once past maxSyncAgeSeconds", () => {
  const maxSyncAgeSeconds = DEFAULT_FRESHNESS_THRESHOLDS.maxSyncAgeSeconds;
  const withinGrace = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      {
        connectedAt: new Date(BASE_NOW.getTime() - (maxSyncAgeSeconds - 60) * 1000),
        lastSuccessfulSync: null,
        completedThrough: null,
      },
    ],
    jobs: [],
  });
  assert.equal(withinGrace.healthy, true);
  assert.equal(withinGrace.status, "ok");
  assert.equal(withinGrace.neverSyncedConnections, 0);
  assert.deepEqual(withinGrace.alertReasons, []);

  const atExactBoundary = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      {
        connectedAt: new Date(BASE_NOW.getTime() - maxSyncAgeSeconds * 1000),
        lastSuccessfulSync: null,
        completedThrough: null,
      },
    ],
    jobs: [],
  });
  assert.equal(atExactBoundary.healthy, true);
  assert.equal(atExactBoundary.neverSyncedConnections, 0);

  const pastGrace = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      {
        connectedAt: new Date(BASE_NOW.getTime() - (maxSyncAgeSeconds + 1) * 1000),
        lastSuccessfulSync: null,
        completedThrough: null,
      },
    ],
    jobs: [],
  });
  assert.equal(pastGrace.healthy, false);
  assert.equal(pastGrace.status, "alert");
  assert.equal(pastGrace.neverSyncedConnections, 1);
  assert.equal(pastGrace.staleConnections, 1);
  assert.ok(pastGrace.alertReasons.includes("never_synced_past_grace"));
  assert.ok(pastGrace.alertReasons.includes("stale_completed_through"));
});

test("detects Nov 27 failure signature: stale timestamps, starved 0-attempt sync, and 277-attempt detect job", () => {
  const now = new Date("2026-11-27T11:30:00Z");
  const lastSync = new Date("2026-11-27T09:51:46Z");
  const syncRunAt = new Date("2026-11-27T09:58:24Z");
  const detectRunAt = new Date("2026-11-27T08:50:37Z");

  const result = evaluateSyncFreshness({
    now,
    connections: [
      {
        connectedAt: new Date("2026-11-01T00:00:00Z"),
        lastSuccessfulSync: lastSync,
        completedThrough: lastSync,
        nextSyncAt: new Date(now.getTime() + 5 * 60_000),
      },
    ],
    jobs: [
      { type: "sync", status: "pending", runAt: syncRunAt, attempts: 0 },
      { type: "detect", status: "pending", runAt: detectRunAt, attempts: 277 },
    ],
  });

  assert.equal(result.healthy, false);
  assert.equal(result.status, "alert");
  for (const reason of ["stale_last_successful_sync", "stale_completed_through", "due_sync_starved", "repeated_job_failures"]) {
    assert.ok(result.alertReasons.includes(reason), `expected alertReasons to include ${reason}`);
  }
  assert.equal(result.jobs.starvedSync, 1);
  assert.equal(result.jobs.dueSync, 1);
  assert.equal(result.jobs.maxAttempts, 277);
  assert.equal(result.jobs.repeatedFailures, 1);
  assert.deepEqual(result.jobs.byType, { sync: 1, detect: 1 });
});

test("expired lease detection flags running jobs past maxExpiredLeaseSeconds", () => {
  const freshAt = new Date(BASE_NOW.getTime() - 60_000);
  const justUnder = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [{ connectedAt: freshAt, lastSuccessfulSync: freshAt, completedThrough: freshAt }],
    jobs: [{ type: "detect", status: "running", leaseUntil: new Date(BASE_NOW.getTime() - 299_000), attempts: 1 }],
  });
  assert.equal(justUnder.healthy, true);
  assert.equal(justUnder.jobs.expiredLeases, 0);

  const expired = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [{ connectedAt: freshAt, lastSuccessfulSync: freshAt, completedThrough: freshAt }],
    jobs: [{ type: "detect", status: "running", leaseUntil: new Date(BASE_NOW.getTime() - 300_000), attempts: 1 }],
  });
  assert.equal(expired.healthy, false);
  assert.equal(expired.status, "alert");
  assert.equal(expired.jobs.expiredLeases, 1);
  assert.ok(expired.alertReasons.includes("expired_job_leases"));
});

test("privacy check: serialized freshness output strips userId, username, connectionId, job.key, album/artist text, and URIs", () => {
  const staleAt = new Date(BASE_NOW.getTime() - 7200_000);
  const result = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      {
        _id: "conn_secret_object_id",
        connectionId: "conn_secret_123",
        userId: "user_secret",
        username: "secret-listener",
        usernameKey: "secret-listener",
        artist: "Secret Artist",
        album: "Secret Album",
        mongoUri: "mongodb://user:pass@secret-host:27017/prod",
        connectedAt: new Date(BASE_NOW.getTime() - 86_400_000),
        lastSuccessfulSync: staleAt,
        completedThrough: staleAt,
        nextSyncAt: new Date(BASE_NOW.getTime() + 5 * 60_000),
      },
    ],
    jobs: [
      {
        type: "detect",
        key: "secret-key",
        status: "pending",
        runAt: staleAt,
        attempts: 12,
        payload: {
          connectionId: "conn_secret_123",
          userId: "user_secret",
          artist: "Secret Artist",
          album: "Secret Album",
        },
        error: "mongodb+srv://admin:secret@cluster.example/db",
      },
    ],
  });

  const serialized = JSON.stringify(result);
  for (const forbidden of [
    "userId",
    "user_secret",
    "username",
    "secret-listener",
    "connectionId",
    "conn_secret",
    "secret-key",
    "Secret Artist",
    "Secret Album",
    "mongodb://",
    "mongodb+srv://",
    "secret-host",
    "nextSyncAt",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `serialized output must not contain ${forbidden}`);
  }
});

test("resolveThresholds uses valid positive overrides and falls back cleanly on invalid input", () => {
  assert.deepEqual(
    resolveThresholds({ maxSyncAgeSeconds: "600", maxCursorLagSeconds: 0, maxExpiredLeaseSeconds: -5, highAttemptThreshold: "bad" }),
    {
      maxSyncAgeSeconds: 600,
      maxCursorLagSeconds: DEFAULT_FRESHNESS_THRESHOLDS.maxCursorLagSeconds,
      maxExpiredLeaseSeconds: DEFAULT_FRESHNESS_THRESHOLDS.maxExpiredLeaseSeconds,
      highAttemptThreshold: DEFAULT_FRESHNESS_THRESHOLDS.highAttemptThreshold,
    },
  );
});

test("listeningMetrics parseArgs validates required --environment, flags, and positive numeric thresholds", () => {
  assert.deepEqual(
    parseArgs(["--environment", "prod", "--check-freshness", "--max-sync-age-seconds", "600"]),
    {
      environment: "prod",
      checkFreshness: true,
      thresholds: { maxSyncAgeSeconds: 600 },
    },
  );

  assert.deepEqual(
    parseArgs([
      "--environment", "staging-1",
      "--max-sync-age-seconds", "900",
      "--max-cursor-lag-seconds", "1200",
      "--max-expired-lease-seconds", "180",
      "--high-attempt-threshold", "8",
    ]),
    {
      environment: "staging-1",
      checkFreshness: false,
      thresholds: {
        maxSyncAgeSeconds: 900,
        maxCursorLagSeconds: 1200,
        maxExpiredLeaseSeconds: 180,
        highAttemptThreshold: 8,
      },
    },
  );

  const invalidCases = [
    [],
    ["--check-freshness"],
    ["--environment"],
    ["--environment", "--check-freshness"],
    ["--environment", "bad env"],
    ["--environment", "prod", "--unknown-flag"],
    ["--environment", "prod", "--environment", "prod"],
    ["--environment", "prod", "--check-freshness", "--check-freshness"],
    ["--environment", "prod", "--max-sync-age-seconds", "600", "--max-sync-age-seconds", "900"],
    ["--environment", "prod", "--max-sync-age-seconds", "abc"],
    ["--environment", "prod", "--max-sync-age-seconds", "0"],
    ["--environment", "prod", "--max-sync-age-seconds", "-10"],
    ["--environment", "prod", "--max-sync-age-seconds", "12.5"],
    ["--environment", "prod", "--max-cursor-lag-seconds"],
    ["--environment", "prod", "--high-attempt-threshold", "0"],
  ];

  for (const argv of invalidCases) {
    assert.throws(() => parseArgs(argv), /Usage:/, `expected rejection for argv=${JSON.stringify(argv)}`);
  }
});

test("freshness distinguishes clean job continuations from consecutive failures and flags overdue continued syncs", () => {
  const freshAt = new Date(BASE_NOW.getTime() - 60_000);

  const healthyContinuations = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [{ connectedAt: new Date(BASE_NOW.getTime() - 86_400_000), lastSuccessfulSync: freshAt, completedThrough: freshAt }],
    jobs: [
      { type: "detect", status: "pending", runAt: BASE_NOW, attempts: 5, consecutiveFailures: 0, error: "", progress: { detect: { albumCursor: "album-10" } } },
    ],
  });
  assert.equal(healthyContinuations.healthy, true);
  assert.deepEqual(healthyContinuations.alertReasons, []);
  assert.equal(healthyContinuations.jobs.repeatedFailures, 0);
  assert.equal(healthyContinuations.jobs.maxAttempts, 5);
  assert.equal(healthyContinuations.jobs.maxConsecutiveFailures, 0);

  const failingContinuations = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [{ connectedAt: new Date(BASE_NOW.getTime() - 86_400_000), lastSuccessfulSync: freshAt, completedThrough: freshAt }],
    jobs: [
      { type: "detect", status: "pending", runAt: BASE_NOW, attempts: 5, consecutiveFailures: 5, error: "ECONNRESET" },
    ],
  });
  assert.equal(failingContinuations.healthy, false);
  assert.deepEqual(failingContinuations.alertReasons, ["repeated_job_failures"]);
  assert.equal(failingContinuations.jobs.repeatedFailures, 1);
  assert.equal(failingContinuations.jobs.maxConsecutiveFailures, 5);

  const starvedContinuedSync = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [{ connectedAt: new Date(BASE_NOW.getTime() - 86_400_000), lastSuccessfulSync: freshAt, completedThrough: freshAt }],
    jobs: [
      {
        type: "sync",
        status: "pending",
        runAt: new Date(BASE_NOW.getTime() - (DEFAULT_FRESHNESS_THRESHOLDS.maxSyncAgeSeconds + 30) * 1000),
        attempts: 3,
        consecutiveFailures: 0,
        error: "",
        progress: { window: { from: freshAt.toISOString(), to: BASE_NOW.toISOString() }, nextPage: 4 },
      },
    ],
  });
  assert.equal(starvedContinuedSync.healthy, false);
  assert.ok(starvedContinuedSync.alertReasons.includes("due_sync_starved"));
  assert.equal(starvedContinuedSync.jobs.starvedSync, 1);
  assert.equal(starvedContinuedSync.jobs.repeatedFailures, 0);
});

test("freshness measures resume grace from latest activation window after a multi-day pause", () => {
  const daysAgo = new Date(BASE_NOW.getTime() - 3 * 86_400_000);
  const pausedAt = new Date(BASE_NOW.getTime() - 2 * 86_400_000);
  const resumedWithinGrace = new Date(BASE_NOW.getTime() - 120_000);

  const healthyResumed = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      {
        connectedAt: daysAgo,
        windows: [
          { start: daysAgo, end: pausedAt },
          { start: resumedWithinGrace, end: null },
        ],
        lastSuccessfulSync: pausedAt,
        completedThrough: pausedAt,
      },
    ],
    jobs: [],
  });
  assert.equal(healthyResumed.healthy, true);
  assert.deepEqual(healthyResumed.alertReasons, []);

  const resumedPastGrace = new Date(BASE_NOW.getTime() - (DEFAULT_FRESHNESS_THRESHOLDS.maxSyncAgeSeconds + 30) * 1000);
  const staleResumed = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      {
        connectedAt: daysAgo,
        windows: [
          { start: daysAgo, end: pausedAt },
          { start: resumedPastGrace, end: null },
        ],
        lastSuccessfulSync: pausedAt,
        completedThrough: pausedAt,
      },
    ],
    jobs: [],
  });
  assert.equal(staleResumed.healthy, false);
  assert.ok(staleResumed.alertReasons.includes("stale_last_successful_sync"));
  assert.ok(staleResumed.alertReasons.includes("stale_completed_through"));
});

test("collectSyncFreshness scopes connection-owned jobs to eligible pilot owners while keeping global job coverage", async (t) => {
  const freshAt = new Date(BASE_NOW.getTime() - 60_000);
  const jobQueries = [];

  // 1) Zero eligible connections: only global job types are queried, excluding former-pilot sync/sweep/detect jobs.
  const connFindSpy = t.mock.method(Connection, "find", () => ({
    select: () => ({ lean: async () => [] }),
  }));
  const jobFindSpy = t.mock.method(Job, "find", (filter) => {
    jobQueries.push(filter);
    return {
      select: () => ({ lean: async () => [] }),
    };
  });

  const zeroPilot = await collectSyncFreshness(BASE_NOW, {
    env: {
      LASTFM_SYNC_ENABLED: "true",
      LISTENING_DETECTION_ENABLED: "true",
      LASTFM_DEEP_SWEEP_ENABLED: "true",
      LASTFM_DISCOVERY_ENABLED: "true",
      LASTFM_PILOT_USER_IDS: "current-pilot",
    },
  });
  assert.equal(zeroPilot.healthy, true);
  assert.deepEqual(jobQueries[0], {
    status: { $in: ["pending", "running"] },
    type: { $in: ["cleanup", "reprocess", "discovery"] },
  });
  connFindSpy.mock.restore();
  jobFindSpy.mock.restore();

  // 2) Active and paused pilot connections scope sync/sweep to active owners and detect to active+paused owners.
  const activeConn = { _id: "656f00000000000000000001", state: "active", connectedAt: freshAt, windows: [], lastSuccessfulSync: freshAt, completedThrough: freshAt };
  const pausedConn = { _id: "656f00000000000000000002", state: "paused", connectedAt: freshAt, windows: [], lastSuccessfulSync: freshAt, completedThrough: freshAt };
  let capturedConnFilter = null;
  const capturedJobFilters = [];
  t.mock.method(Connection, "find", (filter) => {
    capturedConnFilter = filter;
    return { select: () => ({ lean: async () => [activeConn, pausedConn] }) };
  });
  t.mock.method(Job, "find", (filter) => {
    capturedJobFilters.push(filter);
    return { select: () => ({ lean: async () => [] }) };
  });

  const scoped = await collectSyncFreshness(BASE_NOW, {
    env: {
      LASTFM_SYNC_ENABLED: "true",
      LISTENING_DETECTION_ENABLED: "true",
      LASTFM_DEEP_SWEEP_ENABLED: "true",
      LASTFM_DISCOVERY_ENABLED: "true",
      LASTFM_PILOT_USER_IDS: "current-pilot",
    },
  });
  assert.equal(scoped.healthy, true);
  assert.equal(scoped.activeConnections, 1);
  assert.equal(scoped.pausedConnections, 1);
  assert.deepEqual(capturedConnFilter, { state: { $in: ["active", "paused"] }, userId: { $in: ["current-pilot"] } });
  assert.equal(capturedJobFilters.length, 1);
  assert.deepEqual(capturedJobFilters[0], {
    $or: [
      {
        status: { $in: ["pending", "running"] },
        $or: [
          { type: { $in: ["cleanup", "reprocess", "discovery"] } },
          { type: { $in: ["sync", "sweep"] }, "payload.connectionId": { $in: ["656f00000000000000000001", "656f00000000000000000001"] } },
          { type: "detect", "payload.connectionId": { $in: ["656f00000000000000000001", "656f00000000000000000001", "656f00000000000000000002", "656f00000000000000000002"] } },
        ],
      },
      {
        type: "detect",
        status: "done",
        "payload.connectionId": { $in: ["656f00000000000000000001", "656f00000000000000000001", "656f00000000000000000002", "656f00000000000000000002"] },
        $or: [{ terminalError: true }, { error: { $nin: ["", null] } }],
      },
    ],
  });
});

test("terminal detect failures fail freshness even while sync timestamps are fresh, without double-counting duplicates", () => {
  const freshSync = new Date(BASE_NOW.getTime() - 120_000);
  const conn = {
    connectedAt: new Date(BASE_NOW.getTime() - 10 * 86_400_000),
    lastSuccessfulSync: freshSync,
    completedThrough: freshSync,
  };

  const doneTerminal = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [conn],
    jobs: [
      { _id: "job-detect-1", type: "detect", status: "done", terminalError: true, error: "detection_event_limit", consecutiveFailures: 1, attempts: 1 },
      { _id: "job-detect-1", type: "detect", status: "done", terminalError: true, error: "detection_event_limit", consecutiveFailures: 1, attempts: 1 },
    ],
  });
  assert.equal(doneTerminal.healthy, false);
  assert.equal(doneTerminal.ingestionHealthy, true);
  assert.equal(doneTerminal.detectionHealthy, false);
  assert.equal(doneTerminal.jobs.total, 0);
  assert.equal(doneTerminal.jobs.terminalDetectionFailures, 1);
  assert.deepEqual(doneTerminal.alertReasons, ["terminal_detection_failures"]);

  const reopenedCooldown = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [conn],
    jobs: [
      { type: "detect", status: "pending", terminalError: false, error: "detection_event_limit", runAt: new Date(BASE_NOW.getTime() + 600_000), consecutiveFailures: 1, attempts: 1 },
      { type: "detect", status: "pending", terminalError: false, error: "invalid_evaluated_through", runAt: new Date(BASE_NOW.getTime() + 600_000), consecutiveFailures: 1, attempts: 1 },
      { type: "detect", status: "pending", terminalError: false, error: "ECONNRESET", runAt: new Date(BASE_NOW.getTime() + 60_000), consecutiveFailures: 1, attempts: 1 },
    ],
  });
  assert.equal(reopenedCooldown.healthy, false);
  assert.equal(reopenedCooldown.ingestionHealthy, true);
  assert.equal(reopenedCooldown.detectionHealthy, false);
  assert.equal(reopenedCooldown.jobs.terminalDetectionFailures, 2);
  assert.deepEqual(reopenedCooldown.alertReasons, ["terminal_detection_failures"]);
});

test("multi-tick healthy empty scrobble scan stays green within age budget without per-tick cursor advances", () => {
  const lastSync = new Date("2026-11-27T10:00:00Z");
  const conn = {
    connectedAt: new Date("2026-11-01T00:00:00Z"),
    lastSuccessfulSync: lastSync,
    completedThrough: lastSync,
  };
  const validScope = {
    requireScope: true,
    expectedDbName: "rescened_prod",
    actualDbName: "rescened_prod",
    syncEnabled: true,
    detectionEnabled: true,
    pilotCount: 1,
  };

  // Tick 1 (6m after lastSync) and Tick 2 (11m after lastSync) share the exact same cursor/sync timestamp.
  for (const offsetMinutes of [6, 11, 29]) {
    const res = evaluateSyncFreshness({
      now: new Date(lastSync.getTime() + offsetMinutes * 60_000),
      connections: [conn],
      jobs: [],
      scope: validScope,
    });
    assert.equal(res.healthy, true);
    assert.equal(res.scopeValid, true);
    assert.equal(res.emptyScanHealthy, true);
    assert.deepEqual(res.alertReasons, []);
  }

  // Only once maxSyncAgeSeconds / maxCursorLagSeconds (1800s) is exceeded does freshness flip to alert.
  const staleRes = evaluateSyncFreshness({
    now: new Date(lastSync.getTime() + 31 * 60_000),
    connections: [conn],
    jobs: [],
    scope: validScope,
  });
  assert.equal(staleRes.healthy, false);
  assert.equal(staleRes.scopeValid, true);
  assert.deepEqual(staleRes.alertReasons, ["stale_last_successful_sync", "stale_completed_through"]);
});

test("fail-closed scope matrix rejects missing DB name, wrong DB, missing flags, empty pilot list, 0 connections, and paused-only connections without leaking DB names", () => {
  const freshSync = new Date(BASE_NOW.getTime() - 60_000);
  const activeConn = {
    connectedAt: new Date(BASE_NOW.getTime() - 86_400_000),
    lastSuccessfulSync: freshSync,
    completedThrough: freshSync,
  };

  const cases = [
    {
      name: "missing expected db",
      connections: [activeConn],
      pausedConnections: 0,
      scope: { requireScope: true, expectedDbName: "", actualDbName: "secret_actual_db", syncEnabled: true, detectionEnabled: true, pilotCount: 1 },
      expectedReason: "missing_expected_db_name",
    },
    {
      name: "unexpected db name",
      connections: [activeConn],
      pausedConnections: 0,
      scope: { requireScope: true, expectedDbName: "secret_expected_db", actualDbName: "secret_actual_db", syncEnabled: true, detectionEnabled: true, pilotCount: 1 },
      expectedReason: "unexpected_database_name",
    },
    {
      name: "unexpected db name trailing NBSP",
      connections: [activeConn],
      pausedConnections: 0,
      scope: { requireScope: true, expectedDbName: "secret_expected_db", actualDbName: "secret_expected_db\u00A0", syncEnabled: true, detectionEnabled: true, pilotCount: 1 },
      expectedReason: "unexpected_database_name",
    },
    {
      name: "unexpected db name trailing ASCII space",
      connections: [activeConn],
      pausedConnections: 0,
      scope: { requireScope: true, expectedDbName: "secret_expected_db", actualDbName: "secret_expected_db ", syncEnabled: true, detectionEnabled: true, pilotCount: 1 },
      expectedReason: "unexpected_database_name",
    },
    {
      name: "missing required flags",
      connections: [activeConn],
      pausedConnections: 0,
      scope: { requireScope: true, expectedDbName: "secret_expected_db", actualDbName: "secret_expected_db", syncEnabled: true, detectionEnabled: false, pilotCount: 1 },
      expectedReason: "missing_required_flags",
    },
    {
      name: "missing pilot scope",
      connections: [],
      pausedConnections: 0,
      scope: { requireScope: true, expectedDbName: "secret_expected_db", actualDbName: "secret_expected_db", syncEnabled: true, detectionEnabled: true, pilotCount: 0 },
      expectedReason: "missing_pilot_scope",
    },
    {
      name: "zero matching pilot connections",
      connections: [],
      pausedConnections: 0,
      scope: { requireScope: true, expectedDbName: "secret_expected_db", actualDbName: "secret_expected_db", syncEnabled: true, detectionEnabled: true, pilotCount: 1 },
      expectedReason: "no_matching_pilot_connections",
    },
    {
      name: "deliberate pilot pause",
      connections: [],
      pausedConnections: 1,
      scope: { requireScope: true, expectedDbName: "secret_expected_db", actualDbName: "secret_expected_db", syncEnabled: true, detectionEnabled: true, pilotCount: 1 },
      expectedReason: "no_active_pilot_connections_paused",
    },
  ];

  for (const c of cases) {
    const res = evaluateSyncFreshness({
      now: BASE_NOW,
      connections: c.connections,
      pausedConnections: c.pausedConnections,
      jobs: [],
      scope: c.scope,
    });
    assert.equal(res.healthy, false, c.name);
    assert.equal(res.scopeValid, false, c.name);
    assert.equal(res.ingestionHealthy, false, c.name);
    assert.equal(res.detectionHealthy, false, c.name);
    assert.ok(res.alertReasons.includes(c.expectedReason), `${c.name}: expected ${c.expectedReason}, got ${JSON.stringify(res.alertReasons)}`);
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes("secret_expected_db"), false, c.name);
    assert.equal(serialized.includes("secret_actual_db"), false, c.name);
  }
});

test("verifiedSyncedConnections tracks per-connection post-activation sync+cursor proof without changing local grace", () => {
  const daysAgo = new Date(BASE_NOW.getTime() - 3 * 86_400_000);
  const pausedAt = new Date(BASE_NOW.getTime() - 2 * 86_400_000);
  const resumedAt = new Date(BASE_NOW.getTime() - 120_000);
  const freshAt = new Date(BASE_NOW.getTime() - 60_000);

  // 1) Never-synced within grace stays locally healthy, but has 0 verified synced connections.
  const neverSynced = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [{ connectedAt: resumedAt, lastSuccessfulSync: null, completedThrough: null }],
    jobs: [],
  });
  assert.equal(neverSynced.healthy, true);
  assert.equal(neverSynced.verifiedSyncedConnections, 0);

  // 2) Newly resumed within grace keeps pre-pause timestamps -> locally healthy, 0 verified synced connections.
  const newlyResumed = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [{
      connectedAt: daysAgo,
      windows: [{ start: daysAgo, end: pausedAt }, { start: resumedAt, end: null }],
      lastSuccessfulSync: pausedAt,
      completedThrough: pausedAt,
    }],
    jobs: [],
  });
  assert.equal(newlyResumed.healthy, true);
  assert.equal(newlyResumed.verifiedSyncedConnections, 0);

  // 3) Split proof across two connections (fresh sync on A, fresh cursor on B) does NOT satisfy verifiedSyncedConnections.
  const splitProof = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      { connectedAt: resumedAt, lastSuccessfulSync: freshAt, completedThrough: null },
      { connectedAt: resumedAt, lastSuccessfulSync: null, completedThrough: freshAt },
    ],
    jobs: [],
  });
  assert.equal(splitProof.healthy, true);
  assert.equal(splitProof.verifiedSyncedConnections, 0);

  // 4) Established healthy pilot + newly added/resumed pilot within grace -> locally healthy AND verifiedSyncedConnections = 1.
  const mixed = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [
      { connectedAt: daysAgo, windows: [{ start: daysAgo, end: null }], lastSuccessfulSync: freshAt, completedThrough: freshAt },
      { connectedAt: resumedAt, windows: [{ start: resumedAt, end: null }], lastSuccessfulSync: null, completedThrough: null },
    ],
    jobs: [],
  });
  assert.equal(mixed.healthy, true);
  assert.equal(mixed.activeConnections, 2);
  assert.equal(mixed.verifiedSyncedConnections, 1);

  // 5) Completed empty scan (0 new plays) advancing both fields at/after latest activation counts as verified.
  const emptyScanVerified = evaluateSyncFreshness({
    now: BASE_NOW,
    connections: [{
      connectedAt: daysAgo,
      windows: [{ start: daysAgo, end: pausedAt }, { start: resumedAt, end: null }],
      lastSuccessfulSync: freshAt,
      completedThrough: freshAt,
    }],
    jobs: [],
  });
  assert.equal(emptyScanVerified.healthy, true);
  assert.equal(emptyScanVerified.verifiedSyncedConnections, 1);
});
