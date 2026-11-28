const { sanitizeErrorCode } = require("./jobs");

const HEALTHCHECKS_ALLOWED_HOSTS = Object.freeze(new Set(["hc-ping.com", "hchk.io"]));
const HEALTHCHECKS_TIMEOUT_MS = 5_000;
const MAX_HEALTHCHECKS_TIMEOUT_MS = 15_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const PING_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/u;
const SLUG_RE = /^[A-Za-z0-9_-]{1,100}$/u;

/**
 * Validates that an optional Healthchecks.io ping URL is a strict HTTPS base
 * ping endpoint with no credentials, query, fragment, or state-modifier suffix.
 */
function validateHealthchecksPingUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null || (typeof rawUrl === "string" && rawUrl.trim() === "")) {
    return { enabled: false, valid: false, url: null, errorCode: null };
  }
  if (typeof rawUrl !== "string") {
    return { enabled: true, valid: false, url: null, errorCode: "HEALTHCHECKS_PING_URL_INVALID" };
  }
  const trimmed = rawUrl.trim();
  if (/\s/u.test(trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    return { enabled: true, valid: false, url: null, errorCode: "HEALTHCHECKS_PING_URL_INVALID" };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { enabled: true, valid: false, url: null, errorCode: "HEALTHCHECKS_PING_URL_INVALID" };
  }

  if (
    parsed.protocol !== "https:"
    || !HEALTHCHECKS_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())
    || parsed.port !== ""
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.search !== ""
    || parsed.hash !== ""
  ) {
    return { enabled: true, valid: false, url: null, errorCode: "HEALTHCHECKS_PING_URL_INVALID" };
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (parsed.pathname !== `/${segments.join("/")}`) {
    return { enabled: true, valid: false, url: null, errorCode: "HEALTHCHECKS_PING_URL_INVALID" };
  }

  let validPath = false;
  if (segments.length === 1) {
    validPath = UUID_RE.test(segments[0]);
  } else if (segments.length === 2) {
    validPath = !UUID_RE.test(segments[0])
      && PING_KEY_RE.test(segments[0])
      && SLUG_RE.test(segments[1]);
  }

  if (!validPath) {
    return { enabled: true, valid: false, url: null, errorCode: "HEALTHCHECKS_PING_URL_INVALID" };
  }

  return { enabled: true, valid: true, url: parsed.toString(), errorCode: null };
}

/**
 * Sends a bounded, empty-body HTTPS POST healthcheck ping and isolates all
 * network, timeout, and HTTP errors from caller execution.
 */
async function pingHealthchecks(rawUrl, options = {}) {
  const validated = validateHealthchecksPingUrl(rawUrl);
  if (!validated.valid) {
    return {
      ok: false,
      status: null,
      errorCode: validated.errorCode || "HEALTHCHECKS_PING_URL_INVALID",
    };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { ok: false, status: null, errorCode: "HEALTHCHECKS_PING_FAILED" };
  }

  const rawTimeout = Number(options.timeoutMs);
  const resolvedTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(MAX_HEALTHCHECKS_TIMEOUT_MS, Math.max(1, Math.round(rawTimeout)))
    : HEALTHCHECKS_TIMEOUT_MS;

  const callerSignal = options.signal || null;
  if (callerSignal?.aborted) {
    return { ok: false, status: null, aborted: true, errorCode: "HEALTHCHECKS_PING_ABORTED" };
  }

  const controller = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;
  let resolveInterrupt;
  const interruptPromise = new Promise((resolve) => {
    resolveInterrupt = resolve;
  });
  const onCallerAbort = () => {
    abortedByCaller = true;
    controller.abort();
    resolveInterrupt("abort");
  };
  if (callerSignal && typeof callerSignal.addEventListener === "function") {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    resolveInterrupt("timeout");
  }, resolvedTimeoutMs);
  timer.unref?.();

  const requestPromise = (async () => {
    try {
      const response = await fetchImpl(validated.url, {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: { "User-Agent": "rescened-listening-worker" },
      });
      if (response?.body && typeof response.body.cancel === "function") {
        try {
          await response.body.cancel();
        } catch {
          // Ignore stream cancellation failures after receiving status.
        }
      }
      if (abortedByCaller) {
        return { ok: false, status: null, aborted: true, errorCode: "HEALTHCHECKS_PING_ABORTED" };
      }
      if (response && response.ok) {
        return { ok: true, status: response.status, errorCode: null };
      }
      return {
        ok: false,
        status: Number.isInteger(response?.status) ? response.status : null,
        errorCode: response ? "HEALTHCHECKS_PING_HTTP_ERROR" : "HEALTHCHECKS_PING_FAILED",
      };
    } catch (error) {
      if (abortedByCaller) {
        return { ok: false, status: null, aborted: true, errorCode: "HEALTHCHECKS_PING_ABORTED" };
      }
      if (
        timedOut
        || controller.signal.aborted
        || error?.name === "TimeoutError"
        || error?.name === "AbortError"
        || error?.code === "ABORT_ERR"
        || error?.code === "HEALTHCHECKS_PING_TIMEOUT"
      ) {
        return { ok: false, status: null, errorCode: "HEALTHCHECKS_PING_TIMEOUT" };
      }
      return {
        ok: false,
        status: null,
        errorCode: sanitizeErrorCode(error?.cause?.code || error?.code || error?.name, "HEALTHCHECKS_PING_FAILED"),
      };
    }
  })();
  // Prevent unhandled rejections if a stalled request settles after timeout/abort wins the race.
  requestPromise.catch(() => {});

  try {
    const outcome = await Promise.race([requestPromise, interruptPromise]);
    if (outcome === "abort") {
      return { ok: false, status: null, aborted: true, errorCode: "HEALTHCHECKS_PING_ABORTED" };
    }
    if (outcome === "timeout") {
      return { ok: false, status: null, errorCode: "HEALTHCHECKS_PING_TIMEOUT" };
    }
    return outcome;
  } finally {
    clearTimeout(timer);
    if (callerSignal && typeof callerSignal.removeEventListener === "function") {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}

module.exports = {
  HEALTHCHECKS_ALLOWED_HOSTS,
  HEALTHCHECKS_TIMEOUT_MS,
  MAX_HEALTHCHECKS_TIMEOUT_MS,
  validateHealthchecksPingUrl,
  pingHealthchecks,
};
