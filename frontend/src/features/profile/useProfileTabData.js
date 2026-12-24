import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { API_BASE_URL } from "../../config/api";
import { getApiErrorMessage } from "../../utils/apiErrors";
import {
  EMPTY_TAB_ITEMS,
  applyScopedTabUpdate,
  buildTabRequestKey,
  createInitialTabState,
  createTabRequestGate,
  resolveProfileTabState,
} from "./profileTabLoader";

export default function useProfileTabData({
  scopeKey,
  path,
  enabled,
  getToken,
  isSignedIn,
  errorMessage,
}) {
  const gate = useMemo(() => createTabRequestGate(), []);
  const [state, setState] = useState(createInitialTabState);
  const [revision, setRevision] = useState(0);
  const activeScopeRef = useRef("");
  const settledKeyRef = useRef("");
  const getTokenRef = useRef(getToken);
  const errorMessageRef = useRef(errorMessage);

  useEffect(() => {
    getTokenRef.current = getToken;
    errorMessageRef.current = errorMessage;
  }, [errorMessage, getToken]);

  useEffect(() => {
    const currentScope = `${scopeKey}\0${path}`;
    if (activeScopeRef.current !== currentScope) {
      activeScopeRef.current = currentScope;
      settledKeyRef.current = "";
      gate.cancel();
      setState(createInitialTabState());
    }

    if (!enabled || !scopeKey || !path) {
      gate.cancel();
      return undefined;
    }

    const requestKey = buildTabRequestKey({ scopeKey, path, revision });
    if (settledKeyRef.current === requestKey) {
      return undefined;
    }

    const ticket = gate.begin();
    setState({
      scopeKey,
      path,
      revision,
      status: "loading",
      data: EMPTY_TAB_ITEMS,
      error: "",
    });

    (async () => {
      try {
        const token = isSignedIn ? await getTokenRef.current() : null;
        if (!gate.isCurrent(ticket)) return;
        const response = await fetch(`${API_BASE_URL}${path}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: ticket.signal,
        });
        if (!response.ok) {
          throw new Error(await getApiErrorMessage(response, errorMessageRef.current));
        }
        const payload = await response.json();
        if (!gate.isCurrent(ticket)) return;
        settledKeyRef.current = requestKey;
        setState({
          scopeKey,
          path,
          revision,
          status: "ready",
          data: Array.isArray(payload) ? payload : EMPTY_TAB_ITEMS,
          error: "",
        });
      } catch (fetchError) {
        if (!gate.isCurrent(ticket)) return;
        settledKeyRef.current = requestKey;
        setState({
          scopeKey,
          path,
          revision,
          status: "error",
          data: EMPTY_TAB_ITEMS,
          error: fetchError?.message || errorMessageRef.current,
        });
      }
    })();

    return () => {
      gate.cancel();
    };
  }, [enabled, gate, isSignedIn, path, revision, scopeKey]);

  const retry = useCallback(() => {
    setRevision((current) => current + 1);
  }, []);

  const setData = useCallback((updater, expectedScopeKey = scopeKey) => {
    setState((current) => applyScopedTabUpdate(current, {
      scopeKey: expectedScopeKey,
      path,
      updater,
    }));
  }, [path, scopeKey]);

  const resolved = resolveProfileTabState(state, { scopeKey, path, enabled });

  return {
    ...resolved,
    retry,
    setData,
  };
}
