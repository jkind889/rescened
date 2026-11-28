const crypto = require("node:crypto");
const mongoose = require("mongoose");

const uuid = {
  type: String,
  required: true,
  unique: true,
  immutable: true,
  default: () => crypto.randomUUID(),
  match: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
};

const errorSchema = new mongoose.Schema({ code: { type: String, required: true }, at: { type: Date, required: true } }, { _id: false });
const gapSchema = new mongoose.Schema({ from: { type: Date, required: true }, to: { type: Date, required: true } }, { _id: false });
const windowSchema = new mongoose.Schema({ start: { type: Date, required: true }, end: { type: Date, default: null } }, { _id: false });

const connectionSchema = new mongoose.Schema({
  userId: { type: String, required: true, unique: true, trim: true },
  username: { type: String, required: true, trim: true, maxlength: 200 },
  usernameKey: { type: String, required: true, trim: true, maxlength: 200 },
  state: { type: String, required: true, enum: ["active", "paused", "disconnected"], default: "active" },
  revision: { type: Number, required: true, min: 1, default: 1 },
  connectedAt: { type: Date, required: true },
  windows: { type: [windowSchema], default: [] },
  completedThrough: { type: Date, default: null },
  progress: { type: mongoose.Schema.Types.Mixed, default: {} },
  lastSuccessfulSync: { type: Date, default: null },
  nextSyncAt: { type: Date, default: null },
  error: { type: errorSchema, default: null },
  retentionGap: { type: gapSchema, default: null },
  lastSweepAt: { type: Date, default: null },
  // Owner-selected IANA zone for proposed diary dates; snapshotted per detection.
  timeZone: { type: String, default: null, maxlength: 100 },
  // Automatic diary opt-in. Only plays qualifying at or after this time publish.
  autoDiaryEnabledAt: { type: Date, default: null },
  // Internal optimistic-write fence. Never serialize it from an owner API.
  workerFence: { type: String, default: "", select: false },
}, { timestamps: true });
connectionSchema.index({ usernameKey: 1 }, {
  unique: true,
  partialFilterExpression: { state: { $in: ["active", "paused"] } },
});
connectionSchema.index({ state: 1, nextSyncAt: 1 });

const authAttemptSchema = new mongoose.Schema({
  stateHash: { type: String, required: true, unique: true, immutable: true },
  userId: { type: String, required: true, index: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
  consumedAt: { type: Date, default: null },
  callbackUrl: { type: String, required: true, maxlength: 2_000 },
}, { timestamps: true });

const scrobbleSchema = new mongoose.Schema({
  eventId: uuid,
  connectionId: { type: mongoose.Schema.Types.ObjectId, ref: "ListeningConnection", required: true, index: true },
  connectionRevision: { type: Number, required: true, min: 1 },
  identityKey: { type: String, required: true },
  artist: { type: String, default: "", maxlength: 500 },
  album: { type: String, default: "", maxlength: 500 },
  track: { type: String, default: "", maxlength: 500 },
  artistKey: { type: String, default: "", maxlength: 500 },
  albumKey: { type: String, default: "", maxlength: 500 },
  trackKey: { type: String, default: "", maxlength: 500 },
  artistMbid: { type: String, default: "", maxlength: 64 },
  albumMbid: { type: String, default: "", maxlength: 64 },
  trackMbid: { type: String, default: "", maxlength: 64 },
  playedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
  resolution: { type: String, required: true, enum: ["matched", "unresolved", "unavailable"] },
  albumId: { type: String, default: "" },
  mappingId: { type: String, default: "" },
  mappingRevision: { type: Number, default: null },
  catalogRevision: { type: Number, default: null },
  baselineAvailable: { type: Boolean, default: false },
  // Set when a repeated delivery disagrees on the populated track identifier,
  // the only one detection relies on.
  identityConflict: { type: Boolean, default: false },
  // Every populated identifier a repeated delivery disagreed on, including
  // artist/album IDs that are recorded for diagnosis but do not block counting.
  identityConflictFields: { type: [String], default: [] },
}, { timestamps: true });
scrobbleSchema.index({ connectionId: 1, identityKey: 1 }, { unique: true });
scrobbleSchema.index({ artistKey: 1, albumKey: 1, resolution: 1 });
// Owner event pages sort one connection's scrobbles newest first.
scrobbleSchema.index({ connectionId: 1, playedAt: -1, _id: -1 });
scrobbleSchema.index({ connectionId: 1, artistKey: 1, albumKey: 1 });

const mappingCaseSchema = new mongoose.Schema({
  caseId: uuid,
  key: { type: String, required: true, unique: true, immutable: true },
  provider: { type: String, required: true, enum: ["lastfm"], default: "lastfm" },
  artist: { type: String, required: true, maxlength: 500 },
  album: { type: String, required: true, maxlength: 500 },
  artistKey: { type: String, required: true, maxlength: 500 },
  albumKey: { type: String, required: true, maxlength: 500 },
  normalizationVersion: { type: Number, required: true, enum: [1], default: 1 },
  status: { type: String, required: true, enum: ["pending", "approved", "rejected", "no_catalog_match"], default: "pending" },
  revision: { type: Number, required: true, min: 1, default: 1 },
  discoveryGeneration: { type: Number, required: true, min: 0, default: 0 },
  encounterCount: { type: Number, required: true, min: 0, default: 0 },
  // Distinct connections with retained unresolved scrobbles, refreshed on each new one. Stores no user IDs.
  listenerCount: { type: Number, required: true, min: 0, default: 0 },
  candidates: { type: [mongoose.Schema.Types.Mixed], default: [] },
  evidence: { type: [mongoose.Schema.Types.Mixed], default: [] },
  evidenceHash: { type: String, default: "" },
  discoveryError: { type: String, default: "" },
  refreshedAt: { type: Date, default: null },
}, { timestamps: true });
// Bounded catalog rediscovery scans one artist and resumes by immutable internal ID.
mappingCaseSchema.index({ artistKey: 1, status: 1, _id: 1 });
mappingCaseSchema.index({ status: 1, encounterCount: -1, updatedAt: 1 });
// The moderator queue ranks albums heard by the most listeners first.
mappingCaseSchema.index({ status: 1, listenerCount: -1, encounterCount: -1, updatedAt: 1 });

const albumMappingSchema = new mongoose.Schema({
  mappingId: uuid,
  key: { type: String, required: true, unique: true, immutable: true },
  provider: { type: String, required: true, enum: ["lastfm"], default: "lastfm" },
  artist: { type: String, required: true, maxlength: 500 },
  album: { type: String, required: true, maxlength: 500 },
  artistKey: { type: String, required: true, maxlength: 500 },
  albumKey: { type: String, required: true, maxlength: 500 },
  normalizationVersion: { type: Number, required: true, enum: [1], default: 1 },
  albumId: { type: String, required: true, lowercase: true },
  catalogRevision: { type: Number, required: true, min: 1 },
  revision: { type: Number, required: true, min: 1, default: 1 },
  status: { type: String, required: true, enum: ["active", "revoked"], default: "active" },
  evidence: { type: [mongoose.Schema.Types.Mixed], default: [] },
  reviewer: { type: String, required: true },
  reason: { type: String, required: true, maxlength: 2_000 },
  // Internal transaction fence; never serialized by owner or moderator APIs.
  workerFence: { type: String, default: "", select: false },
}, { timestamps: true });
albumMappingSchema.index({ artistKey: 1, albumKey: 1, status: 1 });
// The worker's stale-mapping pass scans active mappings.
albumMappingSchema.index({ status: 1 });
// Batched detection reconciliation loads active mappings for a bounded album chunk.
albumMappingSchema.index({ status: 1, albumId: 1 });

const mappingAuditSchema = new mongoose.Schema({
  auditId: uuid,
  caseId: { type: String, required: true, index: true },
  mappingId: { type: String, default: "", index: true },
  action: { type: String, required: true },
  reviewer: { type: String, required: true },
  reason: { type: String, required: true, maxlength: 2_000 },
  revision: { type: Number, required: true, min: 1 },
  details: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: { createdAt: true, updatedAt: false } });

const jobSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, immutable: true },
  type: { type: String, required: true, enum: ["sync", "discovery", "reprocess", "cleanup", "detect", "sweep"] },
  payload: { type: mongoose.Schema.Types.Mixed, required: true, default: {} },
  status: { type: String, required: true, enum: ["pending", "running", "done"], default: "pending" },
  runAt: { type: Date, required: true, default: Date.now },
  leaseUntil: { type: Date, default: null },
  leaseToken: { type: String, default: "" },
  leaseOwner: { type: String, default: "" },
  attempts: { type: Number, required: true, min: 0, default: 0 },
  consecutiveFailures: { type: Number, required: true, min: 0, default: 0 },
  terminalError: { type: Boolean, required: true, default: false },
  requestGeneration: { type: Number, required: true, min: 0, default: 0 },
  rerunRequested: { type: Boolean, required: true, default: false },
  rerunPayload: { type: mongoose.Schema.Types.Mixed, default: null },
  rerunRunAt: { type: Date, default: null },
  rerunResetBackoff: { type: Boolean, required: true, default: false },
  progress: { type: mongoose.Schema.Types.Mixed, default: {} },
  error: { type: String, default: "" },
}, { timestamps: true });
jobSchema.index({ status: 1, runAt: 1, leaseUntil: 1 });
jobSchema.index({ type: 1, status: 1, runAt: 1 });
// Bound the active catalog backlog without scanning historical discovery jobs.
jobSchema.index({ type: 1, status: 1 }, { partialFilterExpression: { "payload.catalogAlbumId": { $exists: true } } });
// Connection cleanup retires that connection's other jobs.
jobSchema.index({ "payload.connectionId": 1 }, { sparse: true });

// Private measurement record of one discovery job execution or skip, for
// docs/DETERMINISTIC_MAPPING_METRICS_PLAN.md. Internal joins only: never serialized by an API and
// never printed by a report. Stores no user IDs. The worker sets a 90-day expiry.
const attemptCandidateSchema = new mongoose.Schema({
  albumId: { type: String, required: true, lowercase: true },
  catalogRevision: { type: Number, default: null },
}, { _id: false, strict: "throw" });
const discoveryAttemptSchema = new mongoose.Schema({
  attemptId: uuid,
  evidenceVersion: { type: Number, required: true, enum: [1], default: 1 },
  caseId: { type: String, required: true },
  // SHA-256 of the job key: case-revision keys embed long names, and a record must always validate.
  jobKeyHash: { type: String, required: true, match: /^[0-9a-f]{64}$/u },
  trigger: { type: String, required: true, enum: ["catalog", "moderator_refresh", "case_revision"] },
  // Catalog jobs only: the public ID of the observed pair's album, when the scanner recorded it.
  pairAlbumId: { type: String, default: "", lowercase: true },
  // Lease acquisitions so far, including this one; not a provider-call count.
  leaseAttempt: { type: Number, required: true, min: 0 },
  outcome: { type: String, required: true, enum: ["committed", "skipped", "conflict", "failed"] },
  skipReason: { type: String, default: "", enum: ["", "case_missing", "case_approved", "case_not_eligible"] },
  errorCode: { type: String, default: "", maxlength: 200 },
  caseRevision: { type: Number, default: null },
  statusBefore: { type: String, default: "" },
  statusAfter: { type: String, default: "" },
  // Facts about this run's own result, captured before retained candidates can hide a failed refresh.
  providerComplete: { type: Boolean, default: null },
  queryCapReached: { type: Boolean, default: null },
  candidateCapReached: { type: Boolean, default: null },
  candidatesBefore: { type: [attemptCandidateSchema], default: [] },
  candidatesAfter: { type: [attemptCandidateSchema], default: [] },
  storedCandidatesReplaced: { type: Boolean, default: false },
  pairCandidateBefore: { type: Boolean, default: null },
  pairCandidateAfter: { type: Boolean, default: null },
  startedAt: { type: Date, required: true },
  // When the record was written: the commit time for committed runs.
  completedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
}, { timestamps: false, strict: "throw" });
discoveryAttemptSchema.index({ caseId: 1, startedAt: 1 });
discoveryAttemptSchema.index({ startedAt: 1 });

// A single leased scanner owns the bounded recent/full cursors. Jobs are independently leased.
const catalogScanSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, immutable: true },
  state: { type: mongoose.Schema.Types.Mixed, default: {} },
  leaseUntil: { type: Date, default: null },
  leaseToken: { type: String, default: "" },
}, { timestamps: true });

// Private detected sessions. Never serialized into public activity.
const DETECTION_HOLDS = ["sync_incomplete", "stale_baseline", "stale_mapping", "stale_rule", "evidence_expired", "reconciliation_required"];
const detectionPlaySchema = new mongoose.Schema({
  playId: { ...uuid, unique: false },
  ordinal: { type: Number, required: true, min: 1 },
  distinct: { type: Number, required: true, min: 0 },
  required: { type: Number, required: true, min: 1 },
  eventCount: { type: Number, required: true, min: 0 },
  firstEventId: { type: String, required: true },
  firstEventAt: { type: Date, required: true },
  lastEventAt: { type: Date, required: true },
  qualifiedAt: { type: Date, default: null },
  qualifyingEventId: { type: String, default: "" },
  coverage: { type: String, required: true, enum: ["below_threshold", "qualified"] },
  proposedDate: { type: String, default: null },
  // When coverage would fall below the threshold as credited evidence expires.
  evidenceExpiresAt: { type: Date, default: null },
  // A published play is a fixed boundary.
  publishedAt: { type: Date, default: null },
  listenId: { type: String, default: null },
  publication: { type: String, default: null, enum: [null, "published", "needs_confirmation", "manual_duplicate", "dismissed", "suppressed"] },
}, { _id: false });

const detectionSchema = new mongoose.Schema({
  sessionId: uuid,
  userId: { type: String, required: true },
  connectionId: { type: mongoose.Schema.Types.ObjectId, ref: "ListeningConnection", required: true, index: true },
  window: { type: windowSchema, required: true },
  windowKey: { type: String, required: true },
  albumId: { type: String, required: true, lowercase: true },
  baseline: {
    baselineId: { type: String, required: true },
    version: { type: Number, default: null },
    tracklistHash: { type: String, required: true },
  },
  ruleVersion: { type: Number, required: true, min: 1 },
  matchingVersion: { type: Number, required: true, min: 1 },
  countable: { type: mongoose.Schema.Types.Mixed, required: true },
  mappings: { type: [new mongoose.Schema({ mappingId: String, revision: Number }, { _id: false })], default: [] },
  timeZone: { type: String, default: null },
  lifecycle: { type: String, required: true, enum: ["open", "closed"] },
  coverage: { type: String, required: true, enum: ["below_threshold", "qualified"] },
  holds: { type: [{ type: String, enum: DETECTION_HOLDS }], default: [] },
  startedAt: { type: Date, required: true },
  lastEventAt: { type: Date, required: true },
  plays: { type: [detectionPlaySchema], default: [] },
  // Retained event membership links recomputed sessions to stored ones.
  eventIds: { type: [String], default: [] },
  predecessorSessionIds: { type: [String], default: [] },
  evaluatedThrough: { type: Date, required: true },
  connectionRevision: { type: Number, required: true, min: 1 },
  processingRevision: { type: Number, required: true, min: 1, default: 1 },
  // Derived from evidence expiry plus a visible expired period; never refreshed by recomputation.
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
}, { timestamps: true });
detectionSchema.index({ connectionId: 1, eventIds: 1 });
// Batched detection discovery, reconciliation, and publication scope by connection and album.
detectionSchema.index({ connectionId: 1, albumId: 1 });
detectionSchema.index({ userId: 1, startedAt: -1 });
// Owner detection pages sort one connection's sessions newest first.
detectionSchema.index({ connectionId: 1, startedAt: -1, _id: -1 });
// The worker polls for plays whose credited evidence has expired.
detectionSchema.index({ "plays.evidenceExpiresAt": 1 });

const detectionEvidenceSchema = new mongoose.Schema({
  sessionId: { type: String, required: true, index: true },
  connectionId: { type: mongoose.Schema.Types.ObjectId, ref: "ListeningConnection", required: true, index: true },
  eventId: { type: String, required: true },
  trackId: { type: String, required: true },
  play: { type: Number, default: null },
  credit: { type: String, required: true, enum: ["credited", "repeat", "excluded_position"] },
  rules: { type: [String], default: [] },
  playedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
}, { timestamps: { createdAt: true, updatedAt: false } });

const providerBudgetSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, immutable: true },
  windowStartedAt: { type: Date, required: true },
  used: { type: Number, required: true, min: 0, default: 0 },
  cooldownUntil: { type: Date, default: null },
}, { timestamps: true });

const providerCacheSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, immutable: true },
  value: { type: mongoose.Schema.Types.Mixed, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
}, { timestamps: true });

function model(name, schema) {
  return mongoose.models[name] || mongoose.model(name, schema);
}

module.exports = {
  Connection: model("ListeningConnection", connectionSchema),
  AuthAttempt: model("ListeningAuthAttempt", authAttemptSchema),
  Scrobble: model("ListeningScrobble", scrobbleSchema),
  MappingCase: model("ListeningMappingCase", mappingCaseSchema),
  AlbumMapping: model("ListeningAlbumMapping", albumMappingSchema),
  MappingAudit: model("ListeningMappingAudit", mappingAuditSchema),
  Job: model("ListeningJob", jobSchema),
  CatalogScan: model("ListeningCatalogScan", catalogScanSchema),
  DiscoveryAttempt: model("ListeningDiscoveryAttempt", discoveryAttemptSchema),
  Detection: model("ListeningDetection", detectionSchema),
  DetectionEvidence: model("ListeningDetectionEvidence", detectionEvidenceSchema),
  ProviderBudget: model("ListeningProviderBudget", providerBudgetSchema),
  ProviderCache: model("ListeningProviderCache", providerCacheSchema),
};
