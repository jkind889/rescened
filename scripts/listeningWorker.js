#!/usr/bin/env node
const mongoose = require("mongoose");
const ListeningModels = require("../models/Listening");
const { collectSyncFreshness } = require("../lib/listening/freshness");
const { pingHealthchecks, validateHealthchecksPingUrl } = require("../lib/listening/healthchecks");
const { defaultWorkerId, sanitizeErrorCode, sanitizeWorkerId } = require("../lib/listening/jobs");
const { runWorkerOnce, scheduleCatalogRediscoveryJobs, scheduleDueDetectionJobs, scheduleDueSweepJobs, scheduleDueSyncJobs, scheduleStaleMappingJobs } = require("../lib/listening/worker");

const IDLE_DELAY_MS = 5_000;
const BUSY_DELAY_MS = 250;
// Syncs are due every few minutes and connect/resume enqueue their own first
// sync, so the schedule scans do not need to run on every loop.
const SCHEDULE_INTERVAL_MS = 60_000;
const FRESHNESS_CHECK_INTERVAL_MS = 5 * 60_000;
const FAILURE_BACKOFF_MS = 5_000;
const MAX_FAILURE_BACKOFF_MS = 5 * 60_000;
const JOBS_PER_PASS = 100;
const MAX_SAME_JOB_CONSECUTIVE_ERRORS = 3;
const MAX_CONSECUTIVE_JOB_ERRORS = 5;
const MAX_SCHEDULER_FAILURES_FOR_HEALTHCHECK = 2;

const ALLOWED_DIAGNOSTIC_TYPES = new Set(["sync", "sweep", "detect", "discovery", "reprocess", "cleanup"]);
const ALLOWED_DIAGNOSTIC_STAGES = new Set(["acquire", "reclaim", "fetch", "persist", "discover", "reconcile", "publish", "checkpoint", "finalize", "job"]);
const ALLOWED_DIAGNOSTIC_STATUSES = new Set(["ok", "pending", "done", "error"]);
const DIAGNOSTIC_COUNTERS = ["attempt", "page", "rows", "inserted", "existing", "conflicts", "skipped", "albums", "remainingAlbums", "updated", "held", "removed", "published", "durationMs"];
const SAFE_JOB_ID = /^[a-f0-9]{8,64}$/u;

// Codes and error class names only, checked against the safe code allowlist.
function errorCode(error, fallback) {
  return sanitizeErrorCode(error?.code || error?.name, fallback);
}

function failureDelay(consecutiveFailures) {
  return Math.min(FAILURE_BACKOFF_MS * (2 ** Math.max(0, consecutiveFailures - 1)), MAX_FAILURE_BACKOFF_MS);
}

// Explicit allowlist: no job keys, user IDs, scrobble text, provider payloads,
// exception messages, or credentials can enter these operational counters.
function logDiagnostic(event, log) {
  if (!event || typeof event !== "object") return;
  if (!ALLOWED_DIAGNOSTIC_TYPES.has(event.type) || !ALLOWED_DIAGNOSTIC_STAGES.has(event.stage)) return;
  const safe = { type: event.type, stage: event.stage };
  if (typeof event.jobId === "string" && SAFE_JOB_ID.test(event.jobId)) safe.jobId = event.jobId;
  if (typeof event.workerId === "string" && event.workerId.trim()) safe.workerId = sanitizeWorkerId(event.workerId);
  if (ALLOWED_DIAGNOSTIC_STATUSES.has(event.status)) safe.status = event.status;
  if (typeof event.errorCode === "string" && event.errorCode.trim()) safe.errorCode = sanitizeErrorCode(event.errorCode);
  if (typeof event.causeCode === "string" && event.causeCode.trim()) safe.causeCode = sanitizeErrorCode(event.causeCode);
  for (const field of DIAGNOSTIC_COUNTERS) {
    if (Number.isFinite(event[field]) && event[field] >= 0) safe[field] = Math.round(event[field]);
  }
  if (event.status === "error") safe.leaseLost = event.leaseLost === true;
  log(`Listening worker progress: ${JSON.stringify(safe)}`);
}

async function main(options = {}) {
  const env = options.env || process.env;
  const clock = options.clock || Date.now;
  const log = options.log || ((line) => process.stderr.write(`${line}\n`));
  const connect = options.connect || ((uri) => mongoose.connect(uri));
  const disconnect = options.disconnect || (() => mongoose.disconnect());
  const initialize = options.initialize || (() => Promise.all(Object.values(ListeningModels).map((Model) => Model.init())));
  const schedulers = options.schedulers || [scheduleDueSyncJobs, scheduleDueSweepJobs, scheduleDueDetectionJobs, scheduleStaleMappingJobs, scheduleCatalogRediscoveryJobs];
  const runOnce = options.runWorkerOnce || runWorkerOnce;
  const signals = options.signals || process;
  const workerId = sanitizeWorkerId(options.workerId || defaultWorkerId(env));
  const freshnessIntervalMs = Number.isFinite(options.freshnessIntervalMs) ? options.freshnessIntervalMs : FRESHNESS_CHECK_INTERVAL_MS;
  const healthcheckConfig = validateHealthchecksPingUrl(env.HEALTHCHECKS_PING_URL);
  const fetchImpl = options.fetch || globalThis.fetch;
  const healthchecksTimeoutMs = options.healthchecksTimeoutMs;
  const checkFreshness = options.checkFreshness || (async (nowDate, checkOpts = {}) => (
    mongoose.connection.readyState === 1
      ? collectSyncFreshness(nowDate, { env, requireScope: Boolean(checkOpts.requireScope) })
      : null
  ));

  const uri = env.MONGO_URI;
  if (!uri) throw Object.assign(new Error("MONGO_URI is required"), { code: "MONGO_URI_REQUIRED" });
  await connect(uri);
  await initialize();
  if (healthcheckConfig.enabled && !healthcheckConfig.valid) {
    log(`Listening worker healthcheck disabled: ${healthcheckConfig.errorCode}`);
  }

  let stopping = false;
  let wake = null;
  const stopController = new AbortController();
  const stop = () => {
    stopping = true;
    stopController.abort();
    wake?.();
  };
  // Sleeps are cut short by a stop signal so a long backoff never delays shutdown.
  const sleep = options.sleep || ((ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    wake = () => { clearTimeout(timer); resolve(); };
  }).finally(() => { wake = null; }));
  signals.once("SIGINT", stop);
  signals.once("SIGTERM", stop);

  const schedulerStates = schedulers.map(() => ({ nextRunAt: -Infinity, failures: 0 }));
  let lastFreshnessCheckAt = -Infinity;
  let consecutiveFailures = 0;
  let consecutiveJobErrors = 0;
  let sameJobConsecutiveErrors = 0;
  let lastErrorJobKey = "";

  function loopHealthReasons() {
    const reasons = [];
    if (consecutiveFailures > 0) reasons.push("worker_pass_backoff");
    if (schedulerStates.some((state) => state.failures >= MAX_SCHEDULER_FAILURES_FOR_HEALTHCHECK)) {
      reasons.push("scheduler_failures");
    }
    if (sameJobConsecutiveErrors >= MAX_SAME_JOB_CONSECUTIVE_ERRORS) {
      reasons.push("repeated_same_job_errors");
    }
    if (consecutiveJobErrors >= MAX_CONSECUTIVE_JOB_ERRORS) {
      reasons.push("repeated_job_errors");
    }
    return reasons;
  }

  async function runDueSchedulers() {
    for (let i = 0; i < schedulers.length && !stopping; i += 1) {
      const state = schedulerStates[i];
      if (clock() < state.nextRunAt) continue;
      try {
        await schedulers[i]({ env });
        state.failures = 0;
        state.nextRunAt = clock() + SCHEDULE_INTERVAL_MS;
      } catch (error) {
        state.failures += 1;
        const delay = failureDelay(state.failures);
        state.nextRunAt = clock() + delay;
        log(`Listening worker schedule failed: ${errorCode(error, "LISTENING_WORKER_SCHEDULE_FAILED")} (attempt ${state.failures}, retrying in ${Math.round(delay / 1000)}s)`);
      }
    }
  }

  async function maybeCheckFreshness() {
    if (stopping || !(freshnessIntervalMs > 0) || clock() - lastFreshnessCheckAt < freshnessIntervalMs) return;
    lastFreshnessCheckAt = clock();
    try {
      const freshness = await checkFreshness(new Date(clock()), { requireScope: healthcheckConfig.valid });
      if (freshness && freshness.healthy === false) {
        log(`Listening worker freshness alert: ${JSON.stringify(freshness)}`);
      }
      if (!healthcheckConfig.valid || stopping) return;
      if (!freshness) {
        log("Listening worker healthcheck suppressed: database_not_connected");
        return;
      }
      if (freshness.healthy !== true) return;
      if (freshness.scopeValid !== true) {
        log("Listening worker healthcheck suppressed: scope_not_verified");
        return;
      }
      if (!(Number(freshness.verifiedSyncedConnections) >= 1)) {
        log("Listening worker healthcheck suppressed: no_verified_synced_connection");
        return;
      }
      const loopReasons = loopHealthReasons();
      if (loopReasons.length > 0) {
        log(`Listening worker healthcheck suppressed: ${JSON.stringify({ reasons: loopReasons })}`);
        return;
      }
      const ping = await pingHealthchecks(healthcheckConfig.url, {
        fetchImpl,
        timeoutMs: healthchecksTimeoutMs,
        signal: stopController.signal,
      });
      if (!ping.ok && !ping.aborted && !stopping) {
        log(`Listening worker healthcheck ping failed: ${sanitizeErrorCode(ping.errorCode, "HEALTHCHECKS_PING_FAILED")}`);
      }
    } catch (error) {
      log(`Listening worker freshness check failed: ${errorCode(error, "LISTENING_FRESHNESS_FAILED")}`);
    }
  }

  try {
    while (!stopping) {
      let processed = 0;
      // A transient database error (failover, network blip) must not end the
      // worker: log it, back off, and try again. Unfinished jobs keep their
      // lease and are retaken when it expires.
      try {
        for (; processed < JOBS_PER_PASS && !stopping; processed += 1) {
          // Check between jobs, not only after 100 jobs. A continuous backlog
          // must not stop newly due regular syncs or freshness checks from running on time.
          await runDueSchedulers();
          await maybeCheckFreshness();
          if (stopping) break;
          const result = await runOnce({
            env,
            workerId,
            shouldStop: () => stopping,
            diagnostics: (event) => logDiagnostic(event, log),
          });
          if (result.status === "error") {
            const errKey = (typeof result.jobId === "string" && result.jobId)
              || (typeof result.key === "string" && result.key)
              || (typeof result.type === "string" && result.type)
              || "unknown";
            consecutiveJobErrors += 1;
            if (errKey === lastErrorJobKey) {
              sameJobConsecutiveErrors += 1;
            } else {
              lastErrorJobKey = errKey;
              sameJobConsecutiveErrors = 1;
            }
            const failureMeta = {
              type: typeof result.type === "string" && ALLOWED_DIAGNOSTIC_TYPES.has(result.type) ? result.type : undefined,
              jobId: typeof result.jobId === "string" && SAFE_JOB_ID.test(result.jobId) ? result.jobId : undefined,
              attempt: Number.isFinite(result.attempt) && result.attempt >= 0 ? Math.round(result.attempt) : undefined,
              workerId: sanitizeWorkerId(result.workerId || workerId),
              stage: typeof result.stage === "string" && ALLOWED_DIAGNOSTIC_STAGES.has(result.stage) ? result.stage : "job",
              errorCode: result.error === "job_lease_lost" ? "job_lease_lost" : sanitizeErrorCode(result.error, "listening_job_failed"),
              ...(result.cause ? { causeCode: sanitizeErrorCode(result.cause) } : {}),
            };
            log(`Listening worker job failed: ${failureMeta.errorCode} ${JSON.stringify(failureMeta)}`);
          } else if (result.processed) {
            consecutiveJobErrors = 0;
            sameJobConsecutiveErrors = 0;
            lastErrorJobKey = "";
          }
          if (!result.processed) break;
        }
        consecutiveFailures = 0;
        await maybeCheckFreshness();
      } catch (error) {
        consecutiveFailures += 1;
        const delay = failureDelay(consecutiveFailures);
        log(`Listening worker pass failed: ${errorCode(error, "LISTENING_WORKER_PASS_FAILED")} (attempt ${consecutiveFailures}, retrying in ${Math.round(delay / 1000)}s)`);
        if (!stopping) await sleep(delay);
        continue;
      }
      if (!stopping) await sleep(processed ? BUSY_DELAY_MS : IDLE_DELAY_MS);
    }
  } finally {
    signals.removeListener("SIGINT", stop);
    signals.removeListener("SIGTERM", stop);
    await disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`Listening worker stopped: ${errorCode(error, "LISTENING_WORKER_STOPPED")}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  failureDelay,
  logDiagnostic,
  FAILURE_BACKOFF_MS,
  MAX_FAILURE_BACKOFF_MS,
  SCHEDULE_INTERVAL_MS,
  FRESHNESS_CHECK_INTERVAL_MS,
  MAX_SAME_JOB_CONSECUTIVE_ERRORS,
  MAX_CONSECUTIVE_JOB_ERRORS,
  MAX_SCHEDULER_FAILURES_FOR_HEALTHCHECK,
};
