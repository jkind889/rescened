const crypto = require("node:crypto");

const JOB_TYPES = new Set(["sync", "discovery", "reprocess", "cleanup", "detect", "sweep"]);
const JOB_PRIORITY_TIERS = Object.freeze([
  Object.freeze(["cleanup", "sync"]),
  Object.freeze(["reprocess", "detect", "discovery"]),
  Object.freeze(["sweep"]),
]);
const BASE_JOB_BACKOFF_MS = 60_000;
const MAX_JOB_BACKOFF_MS = 60 * 60 * 1_000;
const CATALOG_REDISCOVERY_RETRY_MS = 60 * 60 * 1_000;

const WORKER_BOOT_HEX = crypto.randomBytes(4).toString("hex");

class WorkerError extends Error {
  constructor(code, options = {}) {
    super(code);
    this.name = "ListeningWorkerError";
    this.code = code;
    this.retryable = options.retryable !== false;
  }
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
 * Normalizes an error code for persistence and logs without leaking raw messages or URIs.
 */
function sanitizeErrorCode(value, fallback = "listening_job_failed") {
  return String(value || "").trim().replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 80) || fallback;
}

/**
 * Computes retry backoff delay for a failed or expired job.
 */
function jobRetryDelayMs(job) {
  if (job?.type === "discovery" && Boolean(job?.payload?.catalogAlbumId)) {
    return CATALOG_REDISCOVERY_RETRY_MS;
  }
  const attempts = Math.max(1, Number(job?.attempts) || 1);
  return Math.min(BASE_JOB_BACKOFF_MS * (2 ** Math.min(attempts, 6)), MAX_JOB_BACKOFF_MS);
}

/**
 * Parses a timestamp or throws a non-retryable WorkerError if invalid.
 */
function parseDate(value) {
  const result = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(result.getTime())) throw new WorkerError("invalid_job_window", { retryable: false });
  return result;
}

/**
 * Safely enqueues or refreshes a listening job without clobbering active leases.
 */
async function enqueueJob(type, key, payload, options = {}) {
  if (!JOB_TYPES.has(type)) throw new TypeError("Invalid listening job type");
  const JobModel = options.Job || require("../../models/Listening").Job;
  const runAt = (options.runAt !== undefined && options.runAt !== null) ? parseDate(options.runAt) : new Date();
  const sessionOpts = options.session ? { session: options.session } : {};

  if (options.reopenDone && typeof JobModel.updateOne === "function") {
    await JobModel.updateOne(
      { key, status: "done" },
      { $set: { type, payload, status: "pending", runAt, leaseUntil: null, leaseToken: "", leaseOwner: "", progress: {}, error: "", attempts: 0 } },
      sessionOpts,
    );
  }
  // A running or checkpointed detect job would miss this request; ask it to rerun once after completing.
  if (options.rerunRunning && typeof JobModel.updateOne === "function") {
    await JobModel.updateOne(
      { key, $or: [{ status: "running" }, { status: "pending", "progress.detect.albumCursor": { $exists: true } }] },
      { $set: { "progress.rerun": true } },
      sessionOpts,
    );
  }
  if (options.refreshPending && typeof JobModel.updateOne === "function") {
    await JobModel.updateOne(
      { key, status: "pending" },
      { $set: { payload, runAt, error: "" } },
      sessionOpts,
    );
  }
  return JobModel.findOneAndUpdate(
    { key },
    { $setOnInsert: { key, type, payload, status: "pending", runAt, attempts: 0, leaseToken: "", leaseUntil: null, leaseOwner: "", progress: {}, error: "" } },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, ...sessionOpts },
  );
}

module.exports = {
  BASE_JOB_BACKOFF_MS,
  CATALOG_REDISCOVERY_RETRY_MS,
  JOB_PRIORITY_TIERS,
  JOB_TYPES,
  MAX_JOB_BACKOFF_MS,
  WorkerError,
  defaultWorkerId,
  enqueueJob,
  jobIdHash,
  jobRetryDelayMs,
  parseDate,
  sanitizeErrorCode,
  sanitizeWorkerId,
};
