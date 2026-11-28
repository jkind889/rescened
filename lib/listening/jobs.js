const crypto = require("node:crypto");
const { flags } = require("./common");

const JOB_TYPES = new Set(["sync", "discovery", "reprocess", "cleanup", "detect", "sweep"]);
const JOB_PRIORITY_TIERS = Object.freeze([
  Object.freeze(["cleanup", "sync"]),
  Object.freeze(["reprocess", "detect", "discovery"]),
  Object.freeze(["sweep"]),
]);
const BASE_JOB_BACKOFF_MS = 60_000;
const MAX_JOB_BACKOFF_MS = 60 * 60 * 1_000;
const CATALOG_REDISCOVERY_RETRY_MS = 60 * 60 * 1_000;
const MAX_ENQUEUE_CAS_ATTEMPTS = 8;

const WORKER_BOOT_HEX = crypto.randomBytes(4).toString("hex");

const KNOWN_ERROR_CODES = new Set([
  // Worker, reconciliation, publication, and script codes
  "job_lease_lost",
  "job_lease_expired",
  "job_enqueue_conflict",
  "listening_job_failed",
  "invalid_job_window",
  "listening_batch_limit_exceeded",
  "owner_check_unavailable",
  "pilot_access_removed",
  "connection_revision_changed",
  "connection_cursor_changed",
  "connection_cursor_regressed",
  "invalid_evaluated_through",
  "mapping_revision_changed",
  "mapping_case_revision_changed",
  "discovery_incomplete",
  "discovery_failed",
  "discovery_transaction_failed",
  "catalog_scan_lease_lost",
  "detection_event_limit",
  "detection_revision_changed",
  "detect_transaction_retry_budget_exceeded",
  "DETECTION_REVISION_CHANGED",
  "MONGO_URI_REQUIRED",
  "LISTENING_FRESHNESS_FAILED",
  "LISTENING_WORKER_SCHEDULE_FAILED",
  "LISTENING_WORKER_PASS_FAILED",
  "LISTENING_WORKER_STOPPED",
  "HEALTHCHECKS_PING_URL_INVALID",
  "HEALTHCHECKS_PING_FAILED",
  "HEALTHCHECKS_PING_TIMEOUT",
  "HEALTHCHECKS_PING_HTTP_ERROR",
  "HEALTHCHECKS_PING_ABORTED",
  // Provider codes
  "lastfm_rate_limited",
  "lastfm_request_budget_exhausted",
  "lastfm_temporarily_unavailable",
  "lastfm_timeout",
  "lastfm_unavailable",
  "lastfm_not_configured",
  "lastfm_request_rejected",
  "lastfm_malformed_response",
  "lastfm_response_too_large",
  "lastfm_page_limit_exceeded",
  "lastfm_pagination_changed",
  "invalid_lastfm_token",
  "provider_evidence_incomplete",
  // Node / network error codes and names
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_SOCKET_CLOSED",
  "ABORT_ERR",
  "AbortError",
  "TimeoutError",
  // Mongo / Mongoose error names
  "MongoNetworkError",
  "MongoNetworkTimeoutError",
  "MongoServerError",
  "MongoServerSelectionError",
  "MongoTopologyClosedError",
  "MongoNotConnectedError",
  "MongoWriteConcernError",
  "MongoExpiredSessionError",
  "MongoTransactionError",
  "MongoPoolClearedError",
  "MongoWaitQueueTimeoutError",
  "MongoDriverError",
  "MongoError",
  "MongooseError",
  "MongooseServerSelectionError",
  "ValidationError",
  "CastError",
  "VersionError",
  "StrictModeError",
]);

const KNOWN_MONGO_NUMERIC_CODES = new Set([
  "6", "7", "50", "89", "91", "112", "189", "244", "251", "262",
  "10107", "11000", "11600", "11602", "13435", "13436",
]);

class WorkerError extends Error {
  constructor(code, options = {}) {
    super(code);
    this.name = "ListeningWorkerError";
    this.code = code;
    this.retryable = options.retryable !== false;
  }
}

/**
 * Parses allowed pilot user IDs from environment configuration.
 */
function pilotUserIds(env = process.env) {
  return String(env?.LASTFM_PILOT_USER_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

/**
 * Returns the set of listening job types enabled by feature flags.
 */
function enabledWorkerJobTypes(env = process.env) {
  const configured = flags(env);
  const enabled = new Set(["cleanup", "reprocess"]);
  if (configured.sync) enabled.add("sync");
  if (configured.discovery) enabled.add("discovery");
  if (configured.detection) enabled.add("detect");
  if (configured.sync && configured.deepSweep) enabled.add("sweep");
  return enabled;
}

/**
 * Produces a non-reversible 16-hex-character identifier for structured worker diagnostics.
 */
function jobIdHash(key) {
  return crypto.createHash("sha256").update(String(key || "")).digest("hex").slice(0, 16);
}

/**
 * Sanitizes a worker identifier to safe ASCII characters capped at 80 chars.
 */
function sanitizeWorkerId(value) {
  return String(value || "").trim().replace(/[^A-Za-z0-9._:-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "worker";
}

/**
 * Derives a stable, credential-free worker identity containing host, PID, and boot hex.
 */
function defaultWorkerId(env = process.env) {
  const source = env || {};
  const host = sanitizeWorkerId(source.RAILWAY_REPLICA_ID || source.HOSTNAME || "worker");
  const suffix = `${process.pid}-${WORKER_BOOT_HEX}`;
  const prefix = host.slice(0, Math.max(1, 79 - suffix.length)).replace(/-+$/g, "") || "worker";
  return sanitizeWorkerId(`${prefix}-${suffix}`);
}

/**
 * Maps error codes strictly through a known code allowlist so arbitrary strings never enter logs or DB errors.
 */
function sanitizeErrorCode(value, fallback = "listening_job_failed") {
  const safeFallback = KNOWN_ERROR_CODES.has(fallback) ? fallback : "listening_job_failed";
  const normalized = String(value ?? "").trim();
  if (KNOWN_ERROR_CODES.has(normalized) || KNOWN_MONGO_NUMERIC_CODES.has(normalized)) {
    return normalized;
  }
  return safeFallback;
}

/**
 * Computes retry backoff delay for a failed or expired job from consecutive failure count.
 */
function jobRetryDelayMs(job) {
  if (job?.type === "discovery" && Boolean(job?.payload?.catalogAlbumId)) {
    return CATALOG_REDISCOVERY_RETRY_MS;
  }
  const consecutive = Number(job?.consecutiveFailures);
  const count = Number.isFinite(consecutive) && consecutive > 0
    ? consecutive
    : Math.max(1, Number(job?.attempts) || 1);
  return Math.min(BASE_JOB_BACKOFF_MS * (2 ** Math.min(count, 6)), MAX_JOB_BACKOFF_MS);
}

/**
 * Parses a timestamp or throws a non-retryable WorkerError if invalid.
 */
function parseDate(value) {
  const result = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(result.getTime())) throw new WorkerError("invalid_job_window", { retryable: false });
  return result;
}

async function findJobDoc(JobModel, filter, session) {
  let query = JobModel.findOne(filter);
  if (session && query && typeof query.session === "function") query = query.session(session);
  if (query && typeof query.lean === "function") query = query.lean();
  const doc = typeof query?.exec === "function" ? await query.exec() : await query;
  return typeof doc?.toObject === "function" ? doc.toObject() : doc;
}

/**
 * Atomically enqueues or updates a listening job via request-generation CAS without losing reruns or clobbering leases.
 */
async function enqueueJob(type, key, payload, options = {}) {
  if (!JOB_TYPES.has(type)) throw new TypeError("Invalid listening job type");
  const JobModel = options.Job || require("../../models/Listening").Job;
  const runAt = (options.runAt !== undefined && options.runAt !== null) ? parseDate(options.runAt) : new Date();
  const sessionOpts = options.session ? { session: options.session } : {};

  if (typeof JobModel.findOne !== "function" || typeof JobModel.updateOne !== "function") {
    return JobModel.findOneAndUpdate(
      { key },
      { $setOnInsert: { key, type, payload, status: "pending", runAt, attempts: 0, consecutiveFailures: 0, terminalError: false, requestGeneration: 0, rerunRequested: false, rerunPayload: null, rerunRunAt: null, rerunResetBackoff: false, leaseToken: "", leaseUntil: null, leaseOwner: "", progress: {}, error: "" } },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, ...sessionOpts },
    );
  }

  for (let attempt = 0; attempt < MAX_ENQUEUE_CAS_ATTEMPTS; attempt += 1) {
    const existing = await findJobDoc(JobModel, { key }, options.session);
    if (!existing) {
      try {
        const inserted = await JobModel.updateOne(
          { key },
          {
            $setOnInsert: {
              key,
              type,
              payload,
              status: "pending",
              runAt,
              attempts: 0,
              consecutiveFailures: 0,
              terminalError: false,
              requestGeneration: 0,
              rerunRequested: false,
              rerunPayload: null,
              rerunRunAt: null,
              rerunResetBackoff: false,
              leaseToken: "",
              leaseUntil: null,
              leaseOwner: "",
              progress: {},
              error: "",
            },
          },
          { upsert: true, setDefaultsOnInsert: true, ...sessionOpts },
        );
        if (inserted?.upsertedCount === 1) {
          return await findJobDoc(JobModel, { key }, options.session);
        }
        continue;
      } catch (error) {
        if (error?.code === 11000 && !options.session) continue;
        throw error;
      }
    }

    const genFilter = existing.requestGeneration === undefined
      ? { requestGeneration: { $exists: false } }
      : { requestGeneration: existing.requestGeneration };
    const isTerminal = existing.terminalError === true || (existing.status === "done" && Boolean(existing.error));

    if (existing.status === "done") {
      if (!options.reopenDone) return existing;
      const existingRunAt = existing.runAt ? new Date(existing.runAt) : null;
      const inCooldown = isTerminal && existingRunAt && existingRunAt > runAt;
      if (isTerminal && !options.reopenTerminal && inCooldown && !options.queueAfterCooldown) {
        return existing;
      }
      const preserveFailureState = isTerminal && !options.reopenTerminal;
      const nextRunAt = preserveFailureState && existingRunAt && existingRunAt > runAt ? existingRunAt : runAt;
      const reopened = await JobModel.findOneAndUpdate(
        { _id: existing._id, status: "done", ...genFilter },
        {
          $set: {
            type,
            payload,
            status: "pending",
            runAt: nextRunAt,
            leaseUntil: null,
            leaseToken: "",
            leaseOwner: "",
            progress: {},
            error: preserveFailureState ? (existing.error || "") : "",
            terminalError: false,
            attempts: preserveFailureState ? (existing.attempts || 0) : 0,
            consecutiveFailures: preserveFailureState ? (existing.consecutiveFailures || 0) : 0,
            rerunRequested: false,
            rerunPayload: null,
            rerunRunAt: null,
            rerunResetBackoff: false,
          },
          $inc: { requestGeneration: 1 },
        },
        { returnDocument: "after", ...sessionOpts },
      );
      if (reopened) return reopened;
      continue;
    }

    if (existing.status === "running") {
      if (!options.rerunRunning) return existing;
      const marked = await JobModel.findOneAndUpdate(
        { _id: existing._id, status: "running", leaseToken: existing.leaseToken || "", ...genFilter },
        {
          $set: {
            rerunRequested: true,
            rerunPayload: (options.refreshPending || options.rerunPayload) ? payload : (existing.rerunPayload ?? null),
            rerunRunAt: runAt,
            rerunResetBackoff: Boolean(existing.rerunResetBackoff || options.reopenTerminal),
            "progress.rerun": true,
          },
          $inc: { requestGeneration: 1 },
        },
        { returnDocument: "after", ...sessionOpts },
      );
      if (marked) return marked;
      continue;
    }

    if (existing.status === "pending") {
      const hasDetectCheckpoint = Boolean(
        existing.progress?.detect
        && (existing.progress.detect.albumCursor || existing.progress.detect.complete === true || existing.progress.detect.evaluatedThrough),
      );
      const isRetrying = Boolean(existing.error) || Number(existing.consecutiveFailures || 0) > 0;
      const existingRunAt = existing.runAt ? new Date(existing.runAt) : null;
      const needRerunFlag = Boolean(options.rerunRunning && hasDetectCheckpoint);
      const needPayloadRefresh = Boolean(options.refreshPending);
      const needResetForExplicitRefresh = Boolean(options.reopenTerminal && isRetrying);
      const canBringForward = !isRetrying && !hasDetectCheckpoint && existingRunAt && existingRunAt > runAt;

      const setFields = {};
      if (needPayloadRefresh) setFields.payload = payload;
      if (needResetForExplicitRefresh) {
        setFields.runAt = runAt;
        setFields.error = "";
        setFields.attempts = 0;
        setFields.consecutiveFailures = 0;
        setFields.terminalError = false;
      } else if (canBringForward && (options.refreshPending || options.reopenDone)) {
        setFields.runAt = runAt;
      }
      if (needRerunFlag) {
        setFields.rerunRequested = true;
        if (needPayloadRefresh) setFields.rerunPayload = payload;
        setFields.rerunRunAt = runAt;
        if (options.reopenTerminal) setFields.rerunResetBackoff = true;
        setFields["progress.rerun"] = true;
      }

      const mustFencePending = Boolean(options.session || options.rerunRunning || options.refreshPending);
      if (Object.keys(setFields).length === 0 && !mustFencePending) return existing;
      const updateDoc = Object.keys(setFields).length
        ? { $set: setFields, $inc: { requestGeneration: 1 } }
        : { $inc: { requestGeneration: 1 } };
      const updated = await JobModel.findOneAndUpdate(
        { _id: existing._id, status: "pending", ...genFilter },
        updateDoc,
        { returnDocument: "after", ...sessionOpts },
      );
      if (updated) return updated;
      continue;
    }

    return existing;
  }

  throw new WorkerError("job_enqueue_conflict");
}

module.exports = {
  BASE_JOB_BACKOFF_MS,
  CATALOG_REDISCOVERY_RETRY_MS,
  JOB_PRIORITY_TIERS,
  JOB_TYPES,
  KNOWN_ERROR_CODES,
  KNOWN_MONGO_NUMERIC_CODES,
  MAX_JOB_BACKOFF_MS,
  WorkerError,
  defaultWorkerId,
  enabledWorkerJobTypes,
  enqueueJob,
  jobIdHash,
  jobRetryDelayMs,
  parseDate,
  pilotUserIds,
  sanitizeErrorCode,
  sanitizeWorkerId,
};
