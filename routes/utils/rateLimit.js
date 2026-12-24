const {
  RateLimiterMemory,
  RateLimiterRes,
} = require("rate-limiter-flexible");

const DEFAULT_TRUST_PROXY_HOPS = 0;
const RATE_LIMIT_ERROR_CODE = "RATE_LIMITED";

const RATE_LIMITS = {
  globalApi: {
    keyPrefix: "rescened:global-api",
    points: 300,
    duration: 5 * 60,
    message: "Too many requests. Please slow down and try again soon.",
  },
  // Share pages are proxied from Vercel, so many crawlers share each Vercel
  // address. This bucket keeps them off the global API budget.
  sharePreview: {
    keyPrefix: "rescened:share-preview",
    points: 600,
    duration: 5 * 60,
    message: "Too many preview requests. Please try again soon.",
  },
  search: {
    keyPrefix: "rescened:search",
    points: 90,
    duration: 60,
    message: "Too many searches. Please slow down and try again soon.",
  },
  // Batched artist-link checks made by ordinary page views. Their own bucket
  // keeps browsing off the search budget; the global API limit still applies.
  artistLinks: {
    keyPrefix: "rescened:artist-links",
    points: 120,
    duration: 60,
    message: "Too many artist link checks. Please try again soon.",
  },
  // Artist picker discovery, per signed-in user. Local registry searches are
  // cheap; MusicBrainz searches share the provider's 1 req/s budget.
  artistDiscoveryLocal: {
    keyPrefix: "rescened:artist-discovery-local",
    points: 60,
    duration: 60,
    message: "Too many artist searches. Please try again soon.",
  },
  artistSuggestionCreate: {
    keyPrefix: "rescened:artist-suggestion-create",
    points: 10,
    duration: 10 * 60,
    message: "Too many artist suggestions. Please try again soon.",
  },
  artistDiscoveryProvider: {
    keyPrefix: "rescened:artist-discovery-provider",
    points: 15,
    duration: 60,
    message: "Too many MusicBrainz artist searches. Please try again soon.",
  },
  contributorEditions: {
    keyPrefix: "rescened:contributor-editions", points: 10, duration: 60,
    message: "Too many edition requests. Please try again soon.",
  },
  externalSearch: {
    keyPrefix: "rescened:external-search",
    points: 30,
    duration: 60,
    message: "Too many external searches. Please try again soon.",
  },
  albumSave: {
    keyPrefix: "rescened:album-save",
    points: 30,
    duration: 10 * 60,
    message: "Too many save attempts. Please try again soon.",
  },
  reviewCreate: {
    keyPrefix: "rescened:review-create",
    points: 6,
    duration: 10 * 60,
    message: "Too many review submissions. Please try again soon.",
  },
  diaryMutation: {
    keyPrefix: "rescened:diary-mutation",
    points: 30,
    duration: 10 * 60,
    message: "Too many diary updates. Please try again soon.",
  },
  reviewMutation: {
    keyPrefix: "rescened:review-mutation",
    points: 30,
    duration: 10 * 60,
    message: "Too many review updates. Please try again soon.",
  },
  likeMutation: {
    keyPrefix: "rescened:like-mutation",
    points: 120,
    duration: 10 * 60,
    message: "Too many like updates. Please try again soon.",
  },
  trackRankingMutation: {
    keyPrefix: "rescened:track-ranking-mutation",
    points: 60,
    duration: 10 * 60,
    message: "Too many track ranking updates. Please try again soon.",
  },
  boardMutation: {
    keyPrefix: "rescened:board-mutation",
    points: 60,
    duration: 10 * 60,
    message: "Too many board updates. Please try again soon.",
  },
  queueMutation: {
    keyPrefix: "rescened:queue-mutation",
    points: 60,
    duration: 10 * 60,
    message: "Too many queue updates. Please try again soon.",
  },
  commentCreate: {
    keyPrefix: "rescened:comment-create",
    points: 20,
    duration: 10 * 60,
    message: "Too many comments. Please try again soon.",
  },
  commentMutation: {
    keyPrefix: "rescened:comment-mutation",
    points: 60,
    duration: 10 * 60,
    message: "Too many comment updates. Please try again soon.",
  },
  commentReport: {
    keyPrefix: "rescened:comment-report",
    points: 10,
    duration: 10 * 60,
    message: "Too many reports. Please try again soon.",
  },
  profileStats: {
    keyPrefix: "rescened:profile-stats",
    points: 60,
    duration: 10 * 60,
    message: "Too many stats requests. Please try again soon.",
  },
  // Each export reads a user's whole dataset, so the budget is small.
  dataExport: {
    keyPrefix: "rescened:data-export",
    points: 10,
    duration: 60 * 60,
    message: "Too many exports. Please try again later.",
  },
  submissionCreate: {
    keyPrefix: "rescened:submission-create",
    points: 10,
    duration: 10 * 60,
    message: "Too many suggestion submissions. Please try again soon.",
  },
  correctionCreate: {
    keyPrefix: "rescened:correction-create",
    points: 6,
    duration: 5 * 60,
    message: "Too many correction submissions. Please try again soon.",
  },
  submissionMutation: {
    keyPrefix: "rescened:submission-mutation",
    points: 20,
    duration: 10 * 60,
    message: "Too many suggestion updates. Please try again soon.",
  },
  // Genre suggestions are small and frequent, so they get their own bucket
  // rather than sharing the album suggestion or correction creation limits.
  genreSuggestion: {
    keyPrefix: "rescened:genre-suggestion",
    points: 20,
    duration: 60 * 60,
    message: "Too many genre suggestions. Please try again later.",
  },
  notificationMutation: {
    keyPrefix: "rescened:notification-mutation",
    points: 60,
    duration: 10 * 60,
    message: "Too many notification updates. Please try again soon.",
  },
  moderationMutation: {
    keyPrefix: "rescened:moderation-mutation",
    points: 120,
    duration: 10 * 60,
    message: "Too many moderation commands. Please try again soon.",
  },
};

class RateLimitExceededError extends Error {
  constructor(retryAfterSeconds, message) {
    super(message || "Too many requests. Please try again soon.");
    this.name = "RateLimitExceededError";
    this.code = RATE_LIMIT_ERROR_CODE;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function getTrustProxyHops() {
  const parsedHops = Number.parseInt(
    process.env.TRUST_PROXY_HOPS || `${DEFAULT_TRUST_PROXY_HOPS}`,
    10,
  );

  return Number.isFinite(parsedHops) && parsedHops > 0 ? parsedHops : DEFAULT_TRUST_PROXY_HOPS;
}

function createRateLimiter(options) {
  return new RateLimiterMemory({
    keyPrefix: options.keyPrefix,
    points: options.points,
    duration: options.duration,
    blockDuration: options.blockDuration || 0,
  });
}

function getRequestUserId(req) {
  if (req.userId) {
    return req.userId;
  }

  try {
    const { getAuth } = require("@clerk/express");
    return getAuth(req).userId || "";
  } catch {
    return "";
  }
}

function getIpRateLimitKey(req) {
  const directIp = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress;
  if (directIp) {
    return `ip:${directIp}`;
  }

  const forwardedHeader = req.headers?.["x-forwarded-for"];
  if (forwardedHeader) {
    const forwardedFor = String(forwardedHeader)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)[0];
    if (forwardedFor) {
      return `ip:${forwardedFor}`;
    }
  }

  return "ip:unknown";
}

function getUserOrIpRateLimitKey(req) {
  const userId = getRequestUserId(req);

  return userId ? `user:${userId}` : getIpRateLimitKey(req);
}

function getAuthenticatedUserRateLimitKey(req) {
  return req.userId ? `user:${req.userId}` : getUserOrIpRateLimitKey(req);
}

function getRetryAfterSeconds(rejectedResult) {
  const retryMs = rejectedResult?.msBeforeNext || 1000;
  return Math.max(1, Math.ceil(retryMs / 1000));
}

function buildRateLimitPayload(error) {
  return {
    error: error.message || "Too many requests. Please try again soon.",
    code: RATE_LIMIT_ERROR_CODE,
    retryAfterSeconds: error.retryAfterSeconds || 1,
  };
}

function setRetryAfterHeader(res, retryAfterSeconds) {
  if (typeof res.set === "function") {
    res.set("Retry-After", String(retryAfterSeconds));
    return;
  }

  if (typeof res.setHeader === "function") {
    res.setHeader("Retry-After", String(retryAfterSeconds));
  }
}

function sendRateLimitError(res, error) {
  setRetryAfterHeader(res, error.retryAfterSeconds || 1);
  return res.status(429).json(buildRateLimitPayload(error));
}

function isRateLimitError(error) {
  return error?.code === RATE_LIMIT_ERROR_CODE;
}

async function consumeRateLimit(limiter, key, message, points = 1) {
  try {
    await limiter.consume(key, points);
  } catch (error) {
    if (error instanceof RateLimiterRes || typeof error?.msBeforeNext === "number") {
      throw new RateLimitExceededError(getRetryAfterSeconds(error), message);
    }

    console.error("Rate limiter failed open after unexpected error.", error);
  }
}

function createRateLimitMiddleware(limiter, options = {}) {
  const keyGenerator = options.keyGenerator || getIpRateLimitKey;
  const message = options.message || "Too many requests. Please try again soon.";
  // A request that does several units of work, such as a bulk command, can
  // charge one point per unit.
  const pointsFor = options.points || (() => 1);

  return async (req, res, next) => {
    try {
      await consumeRateLimit(limiter, keyGenerator(req), message, pointsFor(req));
      next();
    } catch (error) {
      if (isRateLimitError(error)) {
        return sendRateLimitError(res, error);
      }

      next(error);
    }
  };
}

const globalApiLimiter = createRateLimiter(RATE_LIMITS.globalApi);
const sharePreviewLimiter = createRateLimiter(RATE_LIMITS.sharePreview);
const searchLimiter = createRateLimiter(RATE_LIMITS.search);
const artistLinksLimiter = createRateLimiter(RATE_LIMITS.artistLinks);
const externalSearchLimiter = createRateLimiter(RATE_LIMITS.externalSearch);
const artistDiscoveryLocalLimiter = createRateLimiter(RATE_LIMITS.artistDiscoveryLocal);
const artistDiscoveryProviderLimiter = createRateLimiter(RATE_LIMITS.artistDiscoveryProvider);
const artistSuggestionCreateLimiter = createRateLimiter(RATE_LIMITS.artistSuggestionCreate);
const albumSaveLimiter = createRateLimiter(RATE_LIMITS.albumSave);
const reviewCreateLimiter = createRateLimiter(RATE_LIMITS.reviewCreate);
const diaryMutationLimiter = createRateLimiter(RATE_LIMITS.diaryMutation);
const reviewMutationLimiter = createRateLimiter(RATE_LIMITS.reviewMutation);
const likeMutationLimiter = createRateLimiter(RATE_LIMITS.likeMutation);
const trackRankingMutationLimiter = createRateLimiter(RATE_LIMITS.trackRankingMutation);
const profileStatsLimiter = createRateLimiter(RATE_LIMITS.profileStats);
const dataExportLimiter = createRateLimiter(RATE_LIMITS.dataExport);
const commentCreateLimiter = createRateLimiter(RATE_LIMITS.commentCreate);
const commentMutationLimiter = createRateLimiter(RATE_LIMITS.commentMutation);
const commentReportLimiter = createRateLimiter(RATE_LIMITS.commentReport);
const boardMutationLimiter = createRateLimiter(RATE_LIMITS.boardMutation);
const queueMutationLimiter = createRateLimiter(RATE_LIMITS.queueMutation);
const contributorEditionLimiter = createRateLimiter(RATE_LIMITS.contributorEditions);
const submissionCreateLimiter = createRateLimiter(RATE_LIMITS.submissionCreate);
const correctionCreateLimiter = createRateLimiter(RATE_LIMITS.correctionCreate);
const submissionMutationLimiter = createRateLimiter(RATE_LIMITS.submissionMutation);
const moderationMutationLimiter = createRateLimiter(RATE_LIMITS.moderationMutation);
const notificationMutationLimiter = createRateLimiter(RATE_LIMITS.notificationMutation);
const genreSuggestionLimiter = createRateLimiter(RATE_LIMITS.genreSuggestion);

module.exports = {
  RATE_LIMIT_ERROR_CODE,
  RATE_LIMITS,
  RateLimitExceededError,
  diaryMutationRateLimit: createRateLimitMiddleware(diaryMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.diaryMutation.message,
  }),
  albumSaveRateLimit: createRateLimitMiddleware(albumSaveLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.albumSave.message,
  }),
  boardMutationRateLimit: createRateLimitMiddleware(boardMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.boardMutation.message,
  }),
  buildRateLimitPayload,
  commentCreateRateLimit: createRateLimitMiddleware(commentCreateLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.commentCreate.message,
  }),
  commentMutationRateLimit: createRateLimitMiddleware(commentMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.commentMutation.message,
  }),
  commentReportRateLimit: createRateLimitMiddleware(commentReportLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.commentReport.message,
  }),
  consumeRateLimit,
  createRateLimitMiddleware,
  createRateLimiter,
  contributorEditionRateLimit: createRateLimitMiddleware(contributorEditionLimiter, { keyGenerator: getAuthenticatedUserRateLimitKey, message: RATE_LIMITS.contributorEditions.message }),
  externalSearchRateLimit: createRateLimitMiddleware(externalSearchLimiter, {
    keyGenerator: getIpRateLimitKey,
    message: RATE_LIMITS.externalSearch.message,
  }),
  getAuthenticatedUserRateLimitKey,
  getIpRateLimitKey,
  getTrustProxyHops,
  getUserOrIpRateLimitKey,
  globalApiRateLimit: createRateLimitMiddleware(globalApiLimiter, {
    keyGenerator: getIpRateLimitKey,
    message: RATE_LIMITS.globalApi.message,
  }),
  sharePreviewRateLimit: createRateLimitMiddleware(sharePreviewLimiter, {
    keyGenerator: getIpRateLimitKey,
    message: RATE_LIMITS.sharePreview.message,
  }),
  isRateLimitError,
  likeMutationRateLimit: createRateLimitMiddleware(likeMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.likeMutation.message,
  }),
  // Stats run several aggregations per request and are readable without
  // signing in, so they get their own bucket keyed by user, or IP when anonymous.
  profileStatsRateLimit: createRateLimitMiddleware(profileStatsLimiter, {
    keyGenerator: getUserOrIpRateLimitKey,
    message: RATE_LIMITS.profileStats.message,
  }),
  dataExportRateLimit: createRateLimitMiddleware(dataExportLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.dataExport.message,
  }),
  queueMutationRateLimit: createRateLimitMiddleware(queueMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.queueMutation.message,
  }),
  reviewCreateRateLimit: createRateLimitMiddleware(reviewCreateLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.reviewCreate.message,
  }),
  reviewMutationRateLimit: createRateLimitMiddleware(reviewMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.reviewMutation.message,
  }),
  trackRankingMutationRateLimit: createRateLimitMiddleware(trackRankingMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.trackRankingMutation.message,
  }),
  correctionCreateRateLimit: createRateLimitMiddleware(correctionCreateLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.correctionCreate.message,
  }),
  submissionCreateRateLimit: createRateLimitMiddleware(submissionCreateLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.submissionCreate.message,
  }),
  submissionMutationRateLimit: createRateLimitMiddleware(submissionMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.submissionMutation.message,
  }),
  genreSuggestionRateLimit: createRateLimitMiddleware(genreSuggestionLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.genreSuggestion.message,
  }),
  moderationMutationRateLimit: createRateLimitMiddleware(moderationMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.moderationMutation.message,
  }),
  // Shares the moderation bucket, charging one point per suggestion, so a
  // bulk approval costs the same as approving each item on its own.
  moderationBulkRateLimit: createRateLimitMiddleware(moderationMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.moderationMutation.message,
    points: (req) => Math.max(1, req.bulkApproval?.items?.length || 1),
  }),
  notificationMutationRateLimit: createRateLimitMiddleware(notificationMutationLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.notificationMutation.message,
  }),
  searchRateLimit: createRateLimitMiddleware(searchLimiter, {
    keyGenerator: getIpRateLimitKey,
    message: RATE_LIMITS.search.message,
  }),
  artistDiscoveryLocalRateLimit: createRateLimitMiddleware(artistDiscoveryLocalLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.artistDiscoveryLocal.message,
  }),
  artistDiscoveryProviderRateLimit: createRateLimitMiddleware(artistDiscoveryProviderLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.artistDiscoveryProvider.message,
  }),
  artistSuggestionCreateRateLimit: createRateLimitMiddleware(artistSuggestionCreateLimiter, {
    keyGenerator: getAuthenticatedUserRateLimitKey,
    message: RATE_LIMITS.artistSuggestionCreate.message,
  }),
  artistLinksRateLimit: createRateLimitMiddleware(artistLinksLimiter, {
    keyGenerator: getIpRateLimitKey,
    message: RATE_LIMITS.artistLinks.message,
  }),
  sendRateLimitError,
};
