// Pure state and request-gating helpers for tab-scoped lazy profile fetches.
// Keeps stale responses, profile switches, and unmounts from bleeding data or
// status across tabs or users.

export const EMPTY_TAB_ITEMS = Object.freeze([]);

export function createInitialTabState() {
  return {
    scopeKey: "",
    path: "",
    revision: 0,
    status: "idle",
    data: EMPTY_TAB_ITEMS,
    error: "",
  };
}

export function createTabRequestGate() {
  let current = null;
  return {
    begin() {
      current?.abort();
      current = new AbortController();
      return current;
    },
    isCurrent(ticket) {
      return current === ticket && !ticket.signal.aborted;
    },
    cancel() {
      current?.abort();
      current = null;
    },
  };
}

export function buildProfileScopeKey({ isPublicProfile, publicUserId, isSignedIn, viewerId }) {
  const viewer = isSignedIn ? (viewerId || "signed-in") : "anon";
  if (isPublicProfile) return `public:${publicUserId || ""}:viewer:${viewer}`;
  return `me:${viewer}`;
}

export function buildTabRequestKey({ scopeKey, path, revision }) {
  return `${scopeKey}\0${path}\0${revision}`;
}

export function resolveProfileTabState(state, { scopeKey, path, enabled }) {
  const matchesScope = Boolean(scopeKey && path && state.scopeKey === scopeKey && state.path === path);
  const status = matchesScope ? state.status : "idle";
  const data = matchesScope ? state.data : EMPTY_TAB_ITEMS;
  const error = matchesScope ? state.error : "";
  const isLoading = Boolean(enabled && scopeKey && path && (status === "loading" || status === "idle"));
  return { status, data, error, isLoading };
}

export function applyScopedTabUpdate(state, { scopeKey, path, updater }) {
  if (!scopeKey || !path || state.scopeKey !== scopeKey || state.path !== path || state.status !== "ready") {
    return state;
  }
  const nextData = typeof updater === "function" ? updater(state.data) : updater;
  return { ...state, data: Array.isArray(nextData) ? nextData : EMPTY_TAB_ITEMS };
}

export function resolveDisplayedCount({ tabStatus, itemsLength, profileCount }) {
  if (tabStatus === "ready") return Math.max(0, Number(itemsLength) || 0);
  if (profileCount === null || profileCount === undefined) return null;
  const parsed = Number(profileCount);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : null;
}
