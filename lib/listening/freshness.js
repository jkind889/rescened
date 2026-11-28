const mongoose = require("mongoose");
const { Connection, Job } = require("../../models/Listening");
const { flags } = require("./common");
const { enabledWorkerJobTypes, pilotUserIds } = require("./jobs");

const TERMINAL_DETECT_ERROR_CODES = Object.freeze(new Set(["detection_event_limit", "invalid_evaluated_through"]));

const DEFAULT_FRESHNESS_THRESHOLDS = Object.freeze({
  maxSyncAgeSeconds: 1800,
  maxCursorLagSeconds: 1800,
  maxExpiredLeaseSeconds: 300,
  highAttemptThreshold: 5,
});

function toValidDate(value) {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function resolveThresholds(overrides = {}) {
  const input = overrides && typeof overrides === "object" ? overrides : {};
  const resolved = {};
  for (const [key, fallback] of Object.entries(DEFAULT_FRESHNESS_THRESHOLDS)) {
    const raw = input[key];
    const numeric = typeof raw === "number"
      ? raw
      : (typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN);
    resolved[key] = Number.isFinite(numeric) && numeric > 0 ? Math.max(1, numeric) : fallback;
  }
  return resolved;
}

function latestActivationAt(conn, fallback) {
  const windows = Array.isArray(conn?.windows) ? conn.windows : [];
  let openStart = null;
  let latestStart = null;
  for (const win of windows) {
    const start = toValidDate(win?.start);
    if (!start) continue;
    if (!latestStart || start > latestStart) latestStart = start;
    if (!win?.end && (!openStart || start > openStart)) openStart = start;
  }
  return openStart || latestStart || toValidDate(conn?.connectedAt) || fallback;
}

// Evaluates sync freshness strictly from durable sync completion and cursor
// timestamps plus active job queue state. Never treats nextSyncAt as freshness,
// and treats completed empty scans as healthy.
function evaluateSyncFreshness({ connections = [], jobs = [], pausedConnections = 0, scope = null, now = new Date(), thresholds = {} } = {}) {
  const observedAt = new Date(now);
  const limits = resolveThresholds(thresholds);
  const activeConnections = Array.isArray(connections) ? connections : [];
  const rawJobs = Array.isArray(jobs) ? jobs : [];
  const pausedCount = Math.max(0, Number(pausedConnections) || 0);

  // Deduplicate by _id so concurrent status transitions across open/terminal queries cannot double-count.
  const seenJobIds = new Set();
  const dedupedJobs = [];
  for (const job of rawJobs) {
    if (!job || typeof job !== "object") continue;
    if (job._id !== undefined && job._id !== null) {
      const idKey = String(job._id);
      if (seenJobIds.has(idKey)) continue;
      seenJobIds.add(idKey);
    }
    dedupedJobs.push(job);
  }

  let staleConnections = 0;
  let neverSyncedConnections = 0;
  let verifiedSyncedConnections = 0;
  let maxSyncAge = 0;
  let maxCursorLag = 0;
  let staleLastSync = false;
  let neverSyncedPastGrace = false;
  let staleCompletedThrough = false;

  for (const conn of activeConnections) {
    if (!conn || typeof conn !== "object") continue;
    const activatedAt = latestActivationAt(conn, observedAt);
    const activationAge = Math.max(0, (observedAt - activatedAt) / 1000);
    const lastSync = toValidDate(conn.lastSuccessfulSync);
    const completedThrough = toValidDate(conn.completedThrough);
    let isStale = false;
    let hasFreshSync = false;
    let hasFreshCursor = false;

    if (!lastSync) {
      maxSyncAge = Math.max(maxSyncAge, activationAge);
      if (activationAge > limits.maxSyncAgeSeconds) {
        neverSyncedConnections += 1;
        neverSyncedPastGrace = true;
        isStale = true;
      }
    } else if (lastSync < activatedAt) {
      // Newly resumed connections keep their prior pre-pause timestamp while syncing in the new window.
      maxSyncAge = Math.max(maxSyncAge, activationAge);
      if (activationAge > limits.maxSyncAgeSeconds) {
        staleLastSync = true;
        isStale = true;
      }
    } else {
      const syncAge = Math.max(0, (observedAt - lastSync) / 1000);
      maxSyncAge = Math.max(maxSyncAge, syncAge);
      if (syncAge > limits.maxSyncAgeSeconds) {
        staleLastSync = true;
        isStale = true;
      } else {
        hasFreshSync = true;
      }
    }

    if (completedThrough && completedThrough >= activatedAt) {
      const cursorLag = Math.max(0, (observedAt - completedThrough) / 1000);
      maxCursorLag = Math.max(maxCursorLag, cursorLag);
      if (cursorLag > limits.maxCursorLagSeconds) {
        staleCompletedThrough = true;
        isStale = true;
      } else {
        hasFreshCursor = true;
      }
    } else {
      maxCursorLag = Math.max(maxCursorLag, activationAge);
      if (activationAge > limits.maxCursorLagSeconds) {
        staleCompletedThrough = true;
        isStale = true;
      }
    }

    if (isStale) staleConnections += 1;
    if (hasFreshSync && hasFreshCursor) verifiedSyncedConnections += 1;
  }

  let total = 0;
  let pending = 0;
  let running = 0;
  let dueSync = 0;
  let starvedSync = 0;
  let expiredLeases = 0;
  let repeatedFailures = 0;
  let terminalDetectionFailures = 0;
  let maxAttempts = 0;
  let maxConsecutiveFailures = 0;
  const byType = {};

  for (const job of dedupedJobs) {
    const type = String(job.type || "unknown");
    const jobError = typeof job.error === "string" ? job.error.trim() : "";
    if (job.status === "done") {
      if (type === "detect" && (job.terminalError === true || jobError !== "")) {
        terminalDetectionFailures += 1;
      }
      continue;
    }
    total += 1;
    if (job.status === "pending") pending += 1;
    if (job.status === "running") running += 1;
    byType[type] = (byType[type] || 0) + 1;
    if (type === "detect" && TERMINAL_DETECT_ERROR_CODES.has(jobError)) {
      terminalDetectionFailures += 1;
    }
    const attempts = Math.max(0, Number(job.attempts) || 0);
    if (attempts > maxAttempts) maxAttempts = attempts;

    let failureCount;
    if (job.consecutiveFailures !== undefined && job.consecutiveFailures !== null) {
      failureCount = Math.max(0, Number(job.consecutiveFailures) || 0);
    } else if (!job.error && (job.progress?.detect?.albumCursor || job.progress?.window)) {
      failureCount = 0;
    } else {
      failureCount = attempts;
    }
    if (failureCount > maxConsecutiveFailures) maxConsecutiveFailures = failureCount;
    if (failureCount >= limits.highAttemptThreshold) repeatedFailures += 1;

    if (job.status === "running" && job.leaseUntil) {
      const leaseUntil = toValidDate(job.leaseUntil);
      if (leaseUntil) {
        const expiredSec = (observedAt - leaseUntil) / 1000;
        if (expiredSec >= limits.maxExpiredLeaseSeconds) expiredLeases += 1;
      }
    }

    if (type === "sync" && job.status === "pending" && job.runAt) {
      const runAt = toValidDate(job.runAt);
      if (runAt) {
        const overdueSec = (observedAt - runAt) / 1000;
        if (overdueSec >= 0) dueSync += 1;
        if (overdueSec > limits.maxSyncAgeSeconds) starvedSync += 1;
      }
    }
  }

  const scopeAlertReasons = [];
  if (scope?.requireScope === true) {
    const expectedDbName = typeof scope.expectedDbName === "string" ? scope.expectedDbName : "";
    const actualDbName = typeof scope.actualDbName === "string" ? scope.actualDbName : "";
    if (expectedDbName.trim() === "") {
      scopeAlertReasons.push("missing_expected_db_name");
    } else if (!actualDbName || actualDbName !== expectedDbName) {
      scopeAlertReasons.push("unexpected_database_name");
    }
    if (!scope.syncEnabled || !scope.detectionEnabled) {
      scopeAlertReasons.push("missing_required_flags");
    }
    if (!(Number(scope.pilotCount) > 0)) {
      scopeAlertReasons.push("missing_pilot_scope");
    } else if (scope.syncEnabled && activeConnections.length === 0) {
      scopeAlertReasons.push(pausedCount > 0 ? "no_active_pilot_connections_paused" : "no_matching_pilot_connections");
    }
  }

  const ingestionAlertReasons = [];
  if (staleLastSync) ingestionAlertReasons.push("stale_last_successful_sync");
  if (neverSyncedPastGrace) ingestionAlertReasons.push("never_synced_past_grace");
  if (staleCompletedThrough) ingestionAlertReasons.push("stale_completed_through");
  if (starvedSync > 0) ingestionAlertReasons.push("due_sync_starved");
  if (expiredLeases > 0) ingestionAlertReasons.push("expired_job_leases");
  if (repeatedFailures > 0) ingestionAlertReasons.push("repeated_job_failures");

  const detectionAlertReasons = [];
  if (terminalDetectionFailures > 0) detectionAlertReasons.push("terminal_detection_failures");

  const alertReasons = [...scopeAlertReasons, ...ingestionAlertReasons, ...detectionAlertReasons];
  const scopeValid = scopeAlertReasons.length === 0;
  const ingestionHealthy = scopeValid && ingestionAlertReasons.length === 0;
  const detectionHealthy = scopeValid && detectionAlertReasons.length === 0;
  const healthy = alertReasons.length === 0;
  const status = healthy ? "ok" : "alert";
  const emptyScanHealthy = healthy;

  return {
    status,
    healthy,
    scopeValid,
    ingestionHealthy,
    detectionHealthy,
    evaluatedBasis: "lastSuccessfulSync_and_completedThrough",
    observedAt: observedAt.toISOString(),
    thresholds: limits,
    activeConnections: activeConnections.length,
    verifiedSyncedConnections,
    pausedConnections: pausedCount,
    emptyScanHealthy,
    staleConnections,
    neverSyncedConnections,
    maximumLastSuccessfulSyncAgeSeconds: Math.round(maxSyncAge * 100) / 100,
    maximumCompletedThroughLagSeconds: Math.round(maxCursorLag * 100) / 100,
    alertReasons,
    jobs: {
      total,
      pending,
      running,
      dueSync,
      starvedSync,
      expiredLeases,
      repeatedFailures,
      terminalDetectionFailures,
      maxAttempts,
      maxConsecutiveFailures,
      byType,
    },
  };
}

async function collectSyncFreshness(now = new Date(), options = {}) {
  const env = options?.env || process.env;
  const configured = flags(env);
  const allowedUsers = pilotUserIds(env);
  const enabledTypes = [...enabledWorkerJobTypes(env)];

  const pilotConnections = allowedUsers.length && (configured.sync || configured.detection)
    ? await Connection.find({ state: { $in: ["active", "paused"] }, userId: { $in: allowedUsers } })
      .select("_id state connectedAt windows completedThrough lastSuccessfulSync")
      .lean()
    : [];
  const connections = configured.sync ? pilotConnections.filter((conn) => conn.state === "active") : [];
  const pausedConnections = pilotConnections.filter((conn) => conn.state === "paused").length;
  const activeIdValues = connections.flatMap((conn) => [String(conn._id), conn._id]);
  const detectIdValues = pilotConnections.flatMap((conn) => [String(conn._id), conn._id]);

  const globalTypes = enabledTypes.filter((type) => type === "cleanup" || type === "discovery" || type === "reprocess");
  const syncOwnedTypes = enabledTypes.filter((type) => type === "sync" || type === "sweep");
  const detectEnabled = enabledTypes.includes("detect");

  const jobBranches = [];
  if (globalTypes.length) jobBranches.push({ type: { $in: globalTypes } });
  if (syncOwnedTypes.length && activeIdValues.length) {
    jobBranches.push({ type: { $in: syncOwnedTypes }, "payload.connectionId": { $in: activeIdValues } });
  }
  if (detectEnabled && detectIdValues.length) {
    jobBranches.push({ type: "detect", "payload.connectionId": { $in: detectIdValues } });
  }

  const openFilter = jobBranches.length
    ? {
      status: { $in: ["pending", "running"] },
      ...(jobBranches.length === 1 ? jobBranches[0] : { $or: jobBranches }),
    }
    : null;
  const terminalDetectFilter = detectEnabled && detectIdValues.length
    ? {
      type: "detect",
      status: "done",
      "payload.connectionId": { $in: detectIdValues },
      $or: [{ terminalError: true }, { error: { $nin: ["", null] } }],
    }
    : null;

  let jobsQuery = null;
  if (openFilter && terminalDetectFilter) {
    jobsQuery = { $or: [openFilter, terminalDetectFilter] };
  } else if (openFilter) {
    jobsQuery = openFilter;
  } else if (terminalDetectFilter) {
    jobsQuery = terminalDetectFilter;
  }

  const jobs = jobsQuery
    ? await Job.find(jobsQuery)
      .select("type status runAt leaseUntil attempts consecutiveFailures terminalError error progress.window progress.detect.albumCursor")
      .lean()
    : [];

  const scope = options?.requireScope
    ? {
      requireScope: true,
      expectedDbName: typeof options.expectedDbName === "string"
        ? options.expectedDbName
        : String(env.HEALTHCHECKS_EXPECTED_DB_NAME || ""),
      actualDbName: typeof options.actualDbName === "string"
        ? options.actualDbName
        : String(mongoose.connection?.name || ""),
      syncEnabled: configured.sync,
      detectionEnabled: configured.detection,
      pilotCount: allowedUsers.length,
    }
    : null;

  return evaluateSyncFreshness({
    connections,
    jobs,
    pausedConnections,
    scope,
    now,
    thresholds: options?.thresholds,
  });
}

module.exports = {
  DEFAULT_FRESHNESS_THRESHOLDS,
  TERMINAL_DETECT_ERROR_CODES,
  resolveThresholds,
  evaluateSyncFreshness,
  collectSyncFreshness,
};
