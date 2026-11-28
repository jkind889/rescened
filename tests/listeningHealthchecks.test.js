const assert = require("node:assert/strict");
const test = require("node:test");
const {
  HEALTHCHECKS_ALLOWED_HOSTS,
  HEALTHCHECKS_TIMEOUT_MS,
  MAX_HEALTHCHECKS_TIMEOUT_MS,
  pingHealthchecks,
  validateHealthchecksPingUrl,
} = require("../lib/listening/healthchecks");

const FAKE_UUID = "00000000-0000-4000-8000-000000000000";
const FAKE_UUID_URL = `https://hc-ping.com/${FAKE_UUID}`;
const FAKE_KEY = "AbCdEfGhIjKlMnOpQrStUv";
const FAKE_SLUG_URL = `https://hc-ping.com/${FAKE_KEY}/rescened-prod-worker`;

test("validateHealthchecksPingUrl disables gracefully when unset or blank", () => {
  assert.equal(HEALTHCHECKS_ALLOWED_HOSTS.has("hc-ping.com"), true);
  assert.equal(HEALTHCHECKS_ALLOWED_HOSTS.has("hchk.io"), true);
  for (const blank of [undefined, null, "", "   ", "\t\n"]) {
    assert.deepEqual(validateHealthchecksPingUrl(blank), {
      enabled: false,
      valid: false,
      url: null,
      errorCode: null,
    });
  }
});

test("validateHealthchecksPingUrl accepts strict HTTPS UUID and ping-key/slug URLs", () => {
  assert.deepEqual(validateHealthchecksPingUrl(FAKE_UUID_URL), {
    enabled: true,
    valid: true,
    url: FAKE_UUID_URL,
    errorCode: null,
  });
  assert.deepEqual(validateHealthchecksPingUrl(`  https://hchk.io/${FAKE_UUID}  `), {
    enabled: true,
    valid: true,
    url: `https://hchk.io/${FAKE_UUID}`,
    errorCode: null,
  });
  assert.deepEqual(validateHealthchecksPingUrl(FAKE_SLUG_URL), {
    enabled: true,
    valid: true,
    url: FAKE_SLUG_URL,
    errorCode: null,
  });
  for (const slug of ["start", "fail", "log"]) {
    const slugUrl = `https://hc-ping.com/${FAKE_KEY}/${slug}`;
    assert.deepEqual(validateHealthchecksPingUrl(slugUrl), {
      enabled: true,
      valid: true,
      url: slugUrl,
      errorCode: null,
    });
  }
});

test("validateHealthchecksPingUrl fails closed on non-HTTPS, wrong host, query, fragment, auth, port, or state modifiers", () => {
  const invalidUrls = [
    12345,
    {},
    `http://hc-ping.com/${FAKE_UUID}`,
    `http://hchk.io/${FAKE_UUID}`,
    `https://example.com/${FAKE_UUID}`,
    `https://hc-ping.com.evil.example/${FAKE_UUID}`,
    `https://sub.hc-ping.com/${FAKE_UUID}`,
    `https://user:pass@hc-ping.com/${FAKE_UUID}`,
    `https://hc-ping.com:8443/${FAKE_UUID}`,
    `${FAKE_UUID_URL}?create=1`,
    `${FAKE_UUID_URL}?`,
    `${FAKE_UUID_URL}#section`,
    `${FAKE_UUID_URL}#`,
    `${FAKE_UUID_URL}/`,
    `${FAKE_UUID_URL}/fail`,
    `${FAKE_UUID_URL}/start`,
    `${FAKE_UUID_URL}/log`,
    `${FAKE_UUID_URL}/1`,
    `${FAKE_UUID_URL}/0`,
    `${FAKE_SLUG_URL}/fail`,
    `${FAKE_SLUG_URL}/start`,
    `${FAKE_SLUG_URL}/log`,
    `https://hc-ping.com/${FAKE_UUID.slice(0, 8)} extra`,
    `https://hc-ping.com/short/slug`,
    "https://hc-ping.com/",
    "not-a-url",
  ];

  for (const candidate of invalidUrls) {
    assert.deepEqual(
      validateHealthchecksPingUrl(candidate),
      {
        enabled: true,
        valid: false,
        url: null,
        errorCode: "HEALTHCHECKS_PING_URL_INVALID",
      },
      `expected rejection for ${String(candidate)}`,
    );
  }
});

test("pingHealthchecks sends empty-body POST with redirect error and cancels response body", async () => {
  const seen = [];
  let bodyCancelled = false;
  const result = await pingHealthchecks(FAKE_UUID_URL, {
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return {
        ok: true,
        status: 200,
        body: {
          cancel: async () => {
            bodyCancelled = true;
          },
        },
      };
    },
  });

  assert.deepEqual(result, { ok: true, status: 200, errorCode: null });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, FAKE_UUID_URL);
  assert.equal(seen[0].init.method, "POST");
  assert.equal(seen[0].init.redirect, "error");
  assert.equal("body" in seen[0].init, false);
  assert.equal(seen[0].init.headers["User-Agent"], "rescened-listening-worker");
  assert.ok(seen[0].init.signal instanceof AbortSignal);
  assert.equal(bodyCancelled, true);
});

test("pingHealthchecks isolates HTTP errors, timeouts, caller abort, and network throws without leaking URL", async () => {
  assert.equal(HEALTHCHECKS_TIMEOUT_MS, 5_000);
  assert.equal(MAX_HEALTHCHECKS_TIMEOUT_MS, 15_000);

  const badUrlResult = await pingHealthchecks(`http://hc-ping.com/${FAKE_UUID}`, {
    fetchImpl: async () => assert.fail("fetch should not be called for invalid URL"),
  });
  assert.deepEqual(badUrlResult, { ok: false, status: null, errorCode: "HEALTHCHECKS_PING_URL_INVALID" });

  const httpFail = await pingHealthchecks(FAKE_UUID_URL, {
    fetchImpl: async () => ({ ok: false, status: 503, body: { cancel: async () => {} } }),
  });
  assert.deepEqual(httpFail, { ok: false, status: 503, errorCode: "HEALTHCHECKS_PING_HTTP_ERROR" });

  const timedOut = await pingHealthchecks(FAKE_UUID_URL, {
    timeoutMs: 15,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    }),
  });
  assert.deepEqual(timedOut, { ok: false, status: null, errorCode: "HEALTHCHECKS_PING_TIMEOUT" });

  const callerController = new AbortController();
  const callerAbortedPromise = pingHealthchecks(FAKE_UUID_URL, {
    timeoutMs: 5_000,
    signal: callerController.signal,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    }),
  });
  callerController.abort();
  const callerAborted = await callerAbortedPromise;
  assert.deepEqual(callerAborted, { ok: false, status: null, aborted: true, errorCode: "HEALTHCHECKS_PING_ABORTED" });

  const networkThrow = await pingHealthchecks(FAKE_UUID_URL, {
    fetchImpl: async () => {
      const err = new Error(`connect ECONNRESET ${FAKE_UUID_URL}`);
      err.cause = { code: "ECONNRESET" };
      throw err;
    },
  });
  assert.deepEqual(networkThrow, { ok: false, status: null, errorCode: "ECONNRESET" });
  assert.equal(JSON.stringify(networkThrow).includes(FAKE_UUID), false);

  const arbitraryThrow = await pingHealthchecks(FAKE_UUID_URL, {
    fetchImpl: async () => {
      throw new Error(`secret token ${FAKE_UUID_URL}`);
    },
  });
  assert.deepEqual(arbitraryThrow, { ok: false, status: null, errorCode: "HEALTHCHECKS_PING_FAILED" });
  assert.equal(JSON.stringify(arbitraryThrow).includes(FAKE_UUID), false);

  // Hard deadline when fetchImpl ignores signal and never resolves.
  const stuckFetchTimeout = await pingHealthchecks(FAKE_UUID_URL, {
    timeoutMs: 15,
    fetchImpl: () => new Promise(() => {}),
  });
  assert.deepEqual(stuckFetchTimeout, { ok: false, status: null, errorCode: "HEALTHCHECKS_PING_TIMEOUT" });

  // Hard deadline when response.body.cancel() hangs after headers arrive.
  const stuckCancelTimeout = await pingHealthchecks(FAKE_UUID_URL, {
    timeoutMs: 15,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: { cancel: () => new Promise(() => {}) },
    }),
  });
  assert.deepEqual(stuckCancelTimeout, { ok: false, status: null, errorCode: "HEALTHCHECKS_PING_TIMEOUT" });

  // Caller AbortSignal wins promptly even when fetchImpl ignores signal.
  const stuckAbortController = new AbortController();
  const stuckAbortPromise = pingHealthchecks(FAKE_UUID_URL, {
    timeoutMs: 5_000,
    signal: stuckAbortController.signal,
    fetchImpl: () => new Promise(() => {}),
  });
  stuckAbortController.abort();
  assert.deepEqual(await stuckAbortPromise, {
    ok: false,
    status: null,
    aborted: true,
    errorCode: "HEALTHCHECKS_PING_ABORTED",
  });
});
