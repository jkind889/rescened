const { Connection, Job } = require("../../models/Listening");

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

// Evaluates sync freshness strictly from durable sync completion and cursor
// timestamps plus active job queue state. Never treats nextSyncAt as freshness,
// and treats completed empty scans as healthy.
function evaluateSyncFreshness({ connections = [], jobs = [], now = new Date(), thresholds = {} } = {}) {
  const observedAt = new Date(now);
  const limits = resolveThresholds(thresholds);
  const activeConnections = Array.isArray(connections) ? connections : [];
  const openJobs = Array.isArray(jobs) ? jobs : [];

  let staleConnections = 0;
  let neverSyncedConnections = 0;
  let maxSyncAge = 0;
  let maxCursorLag = 0;
  let staleLastSync = false;
  let neverSyncedPastGrace = false;
  let staleCompletedThrough = false;

  for (const conn of activeConnections) {
    if (!conn || typeof conn !== "object") continue;
    const connectedAt = toValidDate(conn.connectedAt) || observedAt;
    const connectAge = Math.max(0, (observedAt - connectedAt) / 1000);
    const lastSync = toValidDate(conn.lastSuccessfulSync);
    const completedThrough = toValidDate(conn.completedThrough);
    let isStale = false;

    if (!lastSync) {
      maxSyncAge = Math.max(maxSyncAge, connectAge);
      if (connectAge > limits.maxSyncAgeSeconds) {
        neverSyncedConnections += 1;
        neverSyncedPastGrace = true;
        isStale = true;
      }
    } else {
      const syncAge = Math.max(0, (observedAt - lastSync) / 1000);
      maxSyncAge = Math.max(maxSyncAge, syncAge);
      if (syncAge > limits.maxSyncAgeSeconds) {
        staleLastSync = true;
        isStale = true;
      }
    }

    if (completedThrough) {
      const cursorLag = Math.max(0, (observedAt - completedThrough) / 1000);
      maxCursorLag = Math.max(maxCursorLag, cursorLag);
      if (cursorLag > limits.maxCursorLagSeconds) {
        staleCompletedThrough = true;
        isStale = true;
      }
    } else if (connectAge > limits.maxCursorLagSeconds) {
      maxCursorLag = Math.max(maxCursorLag, connectAge);
      staleCompletedThrough = true;
      isStale = true;
    }

    if (isStale) staleConnections += 1;
  }

  let total = 0;
  let pending = 0;
  let running = 0;
  let dueSync = 0;
  let starvedSync = 0;
  let expiredLeases = 0;
  let repeatedFailures = 0;
  let maxAttempts = 0;
  const byType = {};

  for (const job of openJobs) {
    if (!job || typeof job !== "object" || job.status === "done") continue;
    total += 1;
    if (job.status === "pending") pending += 1;
    if (job.status === "running") running += 1;
    const type = String(job.type || "unknown");
    byType[type] = (byType[type] || 0) + 1;
    const attempts = Math.max(0, Number(job.attempts) || 0);
    if (attempts > maxAttempts) maxAttempts = attempts;
    if (attempts >= limits.highAttemptThreshold) repeatedFailures += 1;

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
        if (attempts === 0 && overdueSec > limits.maxSyncAgeSeconds) starvedSync += 1;
      }
    }
  }

  const alertReasons = [];
  if (staleLastSync) alertReasons.push("stale_last_successful_sync");
  if (neverSyncedPastGrace) alertReasons.push("never_synced_past_grace");
  if (staleCompletedThrough) alertReasons.push("stale_completed_through");
  if (starvedSync > 0) alertReasons.push("due_sync_starved");
  if (expiredLeases > 0) alertReasons.push("expired_job_leases");
  if (repeatedFailures > 0) alertReasons.push("repeated_job_failures");

  const healthy = alertReasons.length === 0;
  const status = healthy ? "ok" : "alert";
  const emptyScanHealthy = healthy;

  return {
    status,
    healthy,
    evaluatedBasis: "lastSuccessfulSync_and_completedThrough",
    observedAt: observedAt.toISOString(),
    thresholds: limits,
    activeConnections: activeConnections.length,
    emptyScanHealthy,
    staleConnections,
    neverSyncedConnections,
    maximumLastSuccessfulSyncAgeSeconds: Math.round(maxSyncAge * 100) / 100,
    maximumCompletedThroughLagSeconds: Math.round(maxCursorLag * 100) / 100,
    alertReasons,
    jobs: { total, pending, running, dueSync, starvedSync, expiredLeases, repeatedFailures, maxAttempts, byType },
  };
}

async function collectSyncFreshness(now = new Date(), options = {}) {
  const connections = await Connection.find({ state: "active" })
    .select("connectedAt completedThrough lastSuccessfulSync")
    .lean();
  const jobs = await Job.find({ status: { $in: ["pending", "running"] } })
    .select("type status runAt leaseUntil attempts")
    .lean();
  return evaluateSyncFreshness({ connections, jobs, now, thresholds: options?.thresholds });
}

module.exports = {
  DEFAULT_FRESHNESS_THRESHOLDS,
  resolveThresholds,
  evaluateSyncFreshness,
  collectSyncFreshness,
};
