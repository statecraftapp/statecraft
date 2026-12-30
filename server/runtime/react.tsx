// MIT-licensed React client, hooks, and authentication provider for Statecraft.
// Drop-in replacement for `backend/react` and `server/runtime/react`.

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  BackendClient,
  UnauthenticatedHttpError,
  type WsClientOptions,
} from './browserClient.js';
import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
  OptionalRestArgs,
} from './server.js';
import { getFunctionName } from './server.js';

// ---------------------------------------------------------------------------
// `BackendReactClient`
// ---------------------------------------------------------------------------

export class BackendReactClient {
  readonly url: string;
  readonly inner: BackendClient;
  private refreshHandler?: () => Promise<string | null>;

  constructor(address: string, options?: WsClientOptions) {
    this.url = address.replace(/\/+$/, '');
    this.inner = new BackendClient(this.url, options);
  }

  setAuthToken(token: string | null): void {
    this.inner.setAuthToken(token);
  }

  setRefreshHandler(fn: (() => Promise<string | null>) | undefined): void {
    this.refreshHandler = fn;
    this.inner.setOnAuthError(
      fn
        ? () => {
            void fn();
          }
        : undefined,
    );
  }

  /**
   * Ask the auth provider to refresh the session token, for transports it does
   * not manage itself (such as the binary Yjs room socket). Resolves to the new
   * token, or null when signed out or no provider is mounted.
   */
  async requestAuthRefresh(): Promise<string | null> {
    return this.refreshHandler ? this.refreshHandler() : null;
  }

  clearAuth(): void {
    this.inner.setAuthToken(null);
  }

  private async withAutoRefresh<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (err instanceof UnauthenticatedHttpError && this.refreshHandler) {
        const fresh = await this.refreshHandler();
        if (fresh) {
          return await op();
        }
      }
      throw err;
    }
  }

  async query<Query extends FunctionReference<'query', 'public'>>(
    query: Query,
    ...args: OptionalRestArgs<Query>
  ): Promise<FunctionReturnType<Query>> {
    return this.withAutoRefresh(() => this.inner.query(query, ...args));
  }

  async mutation<Mutation extends FunctionReference<'mutation', 'public'>>(
    mutation: Mutation,
    ...args: OptionalRestArgs<Mutation>
  ): Promise<FunctionReturnType<Mutation>> {
    return this.withAutoRefresh(() => this.inner.mutation(mutation, ...args));
  }

  async action<Action extends FunctionReference<'action', 'public'>>(
    action: Action,
    ...args: OptionalRestArgs<Action>
  ): Promise<FunctionReturnType<Action>> {
    return this.withAutoRefresh(() => this.inner.action(action, ...args));
  }

  async close(): Promise<void> {
    await this.inner.close();
  }
}

// ---------------------------------------------------------------------------
// Contexts (`BackendProvider`, `BackendAuthProvider`)
// ---------------------------------------------------------------------------

const ClientContext = createContext<BackendReactClient | null>(null);

interface AuthContextValue {
  isLoading: boolean;
  isAuthenticated: boolean;
  token: string | null;
  signIn: (
    provider: string,
    params?: FormData | Record<string, unknown>,
  ) => Promise<{ signingIn: boolean; redirect?: URL }>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue>({
  isLoading: false,
  isAuthenticated: false,
  token: null,
  signIn: async () => {
    throw new Error('BackendAuthProvider is not mounted');
  },
  signOut: async () => {
    throw new Error('BackendAuthProvider is not mounted');
  },
});

export function BackendProvider({
  client,
  children,
}: {
  client: BackendReactClient;
  children: ReactNode;
}): React.ReactElement {
  useEffect(() => {
    client.inner.ensureAnonymousIfUnconfigured();
  }, [client]);

  return React.createElement(
    ClientContext.Provider,
    { value: client },
    children,
  );
}

// ---------------------------------------------------------------------------
// JWT Expiry Inspection & Storage Helpers for Browser Auth
// ---------------------------------------------------------------------------

function storageNamespace(url: string): string {
  return url.replace(/[^a-zA-Z0-9]/g, '_');
}

function parseJwtExpMs(jwt: string): number | null {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const json = JSON.parse(atob(padded)) as { exp?: number };
    return typeof json.exp === 'number' ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

const PROACTIVE_REFRESH_LEAD_MS = 5 * 60 * 1000; // Refresh 5 min before expiry

// Single-flight module cache for OAuth `?code=` exchanges so React 18 `<StrictMode>`
// double-mounts share the single-use server redemption instead of losing tokens on unmount.
let inflightOAuthCodeExchange: Promise<{
  token: string;
  refreshToken?: string;
} | null> | null = null;

function formDataToObject(
  input?: FormData | Record<string, unknown>,
): Record<string, unknown> {
  if (!input) return {};
  if (typeof FormData !== 'undefined' && input instanceof FormData) {
    const out: Record<string, unknown> = {};
    input.forEach((value, key) => {
      if (typeof value === 'string') {
        out[key] = value;
      }
    });
    return out;
  }
  return input as Record<string, unknown>;
}

export function BackendAuthProvider({
  client,
  children,
}: {
  client: BackendReactClient;
  children: ReactNode;
}): React.ReactElement {
  const ns = useMemo(() => storageNamespace(client.url), [client.url]);
  const jwtKey = `statecraft_auth_jwt_${ns}`;
  const rtKey = `statecraft_auth_rt_${ns}`;

  const [state, setState] = useState<{
    isLoading: boolean;
    isAuthenticated: boolean;
    token: string | null;
  }>({
    isLoading: true,
    isAuthenticated: false,
    token: null,
  });

  const inflightRefreshRef = useRef<Promise<string | null> | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const persistTokens = useCallback(
    (tokens: { token: string; refreshToken?: string } | null) => {
      try {
        if (tokens?.token) {
          window.localStorage.setItem(jwtKey, tokens.token);
          if (tokens.refreshToken) {
            window.localStorage.setItem(rtKey, tokens.refreshToken);
          }
        } else {
          window.localStorage.removeItem(jwtKey);
          window.localStorage.removeItem(rtKey);
        }
      } catch {
        // Ignore storage quota / private-mode errors
      }

      const nextToken = tokens?.token ?? null;
      client.setAuthToken(nextToken);
      setState({
        isLoading: false,
        isAuthenticated: nextToken !== null,
        token: nextToken,
      });
    },
    [client, jwtKey, rtKey],
  );

  const refreshSession = useCallback(async (): Promise<string | null> => {
    if (inflightRefreshRef.current) {
      return inflightRefreshRef.current;
    }
    const task = (async () => {
      let storedRt: string | null = null;
      try {
        storedRt = window.localStorage.getItem(rtKey);
      } catch {
        storedRt = null;
      }
      if (!storedRt) {
        persistTokens(null);
        return null;
      }
      try {
        const res = await client.inner.http.actionWithToken<{
          tokens?: { token: string; refreshToken?: string } | null;
        }>('auth:signIn', { refreshToken: storedRt, calledBy: 'web' }, null);
        if (res?.tokens?.token) {
          persistTokens(res.tokens);
          return res.tokens.token;
        }
        // `{ tokens: null }` means session was destroyed server-side.
        persistTokens(null);
        return null;
      } catch {
        // Transient network error: preserve stored refresh token so reload/retry can recover.
        setState((prev) => ({ ...prev, isLoading: false }));
        return null;
      }
    })().finally(() => {
      inflightRefreshRef.current = null;
    });

    inflightRefreshRef.current = task;
    return task;
  }, [client, persistTokens, rtKey]);

  // Schedule proactive refresh whenever active JWT changes.
  useEffect(() => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    if (!state.token) return;
    const expMs = parseJwtExpMs(state.token);
    if (!expMs) return;
    const delay = Math.max(1_000, expMs - Date.now() - PROACTIVE_REFRESH_LEAD_MS);
    refreshTimerRef.current = setTimeout(() => {
      void refreshSession();
    }, Math.min(delay, 24 * 60 * 60 * 1000));
    return () => {
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [state.token, refreshSession]);

  // Register refresh handler on client for 401 / WS authError recovery.
  useEffect(() => {
    client.setRefreshHandler(refreshSession);
    return () => client.setRefreshHandler(undefined);
  }, [client, refreshSession]);

  // Initial bootstrap on mount: redeem `?code=` OAuth callback if present, else restore/refresh localStorage session.
  useEffect(() => {
    let cancelled = false;

    (async () => {
      if (typeof window !== 'undefined') {
        const url = new URL(window.location.href);
        const oauthCode = url.searchParams.get('code');
        // Redeem OAuth exchange code if present on non-provider callback routes.
        if (
          oauthCode &&
          !url.pathname.startsWith('/api/') &&
          !url.searchParams.has('state')
        ) {
          url.searchParams.delete('code');
          try {
            window.history.replaceState({}, '', url.pathname + url.search + url.hash);
          } catch {
            // Ignore srcdoc/history security restrictions
          }
          if (!inflightOAuthCodeExchange) {
            const p = client.inner.http
              .actionWithToken<{
                tokens?: { token: string; refreshToken?: string } | null;
              }>('auth:signIn', { params: { code: oauthCode } }, null)
              .then((res) => {
                const toks = res?.tokens?.token ? res.tokens : null;
                if (toks) {
                  try {
                    window.localStorage.setItem(jwtKey, toks.token);
                    if (toks.refreshToken) {
                      window.localStorage.setItem(rtKey, toks.refreshToken);
                    }
                  } catch {
                    // ignore storage quota errors
                  }
                }
                return toks;
              })
              .catch((err) => {
                console.error('[auth] OAuth code exchange failed', err);
                return null;
              })
              .finally(() => {
                if (inflightOAuthCodeExchange === p) {
                  inflightOAuthCodeExchange = null;
                }
              });
            inflightOAuthCodeExchange = p;
          }
        }

        if (inflightOAuthCodeExchange) {
          const toks = await inflightOAuthCodeExchange;
          if (toks?.token) {
            if (!cancelled) {
              persistTokens(toks);
            }
            return;
          }
        }
      }

      let storedJwt: string | null = null;
      let storedRt: string | null = null;
      try {
        storedJwt = window.localStorage.getItem(jwtKey);
        storedRt = window.localStorage.getItem(rtKey);
      } catch {
        // ignore
      }

      if (storedJwt) {
        const expMs = parseJwtExpMs(storedJwt);
        if (expMs && expMs > Date.now() + 30_000) {
          if (!cancelled) {
            client.setAuthToken(storedJwt);
            setState({
              isLoading: false,
              isAuthenticated: true,
              token: storedJwt,
            });
          }
          // The JWT is unexpired, but its session may have been revoked
          // server-side (signed out elsewhere, password changed). Check once in
          // the background so the UI is not held up; a 401 means revoked.
          const jwtAtBoot = storedJwt;
          void client.inner.http
            .queryWithToken('auth:isAuthenticated', {}, jwtAtBoot)
            .catch(async (err) => {
              if (!(err instanceof UnauthenticatedHttpError)) return; // offline: stay optimistic
              let current: string | null = null;
              try {
                current = window.localStorage.getItem(jwtKey);
              } catch {
                current = null;
              }
              if (current === jwtAtBoot) await refreshSession();
            });
          return;
        }
      }

      if (storedRt) {
        await refreshSession();
        return;
      }

      if (!cancelled) {
        client.setAuthToken(null);
        setState({
          isLoading: false,
          isAuthenticated: false,
          token: null,
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [client, jwtKey, rtKey, persistTokens, refreshSession]);

  const signIn = useCallback(
    async (
      provider: string,
      rawParams?: FormData | Record<string, unknown>,
    ): Promise<{ signingIn: boolean; redirect?: URL }> => {
      const params = formDataToObject(rawParams);
      const res = await client.inner.http.actionWithToken<{
        tokens?: { token: string; refreshToken?: string } | null;
        redirect?: string;
        signingIn?: boolean;
      }>('auth:signIn', { provider, params }, state.token);

      if (typeof res?.redirect === 'string' && res.redirect) {
        const target = new URL(res.redirect);
        if (typeof window !== 'undefined') {
          window.location.href = target.toString();
        }
        return { signingIn: false, redirect: target };
      }

      if (res?.tokens?.token) {
        persistTokens(res.tokens);
        return { signingIn: true };
      }

      return { signingIn: false };
    },
    [client, persistTokens, state.token],
  );

  const signOut = useCallback(async (): Promise<void> => {
    const currentJwt = state.token;
    persistTokens(null);
    if (currentJwt) {
      try {
        await client.inner.http.actionWithToken('auth:signOut', {}, currentJwt);
      } catch {
        // Best effort server session cleanup
      }
    }
  }, [client, persistTokens, state.token]);

  const authValue = useMemo<AuthContextValue>(
    () => ({
      isLoading: state.isLoading,
      isAuthenticated: state.isAuthenticated,
      token: state.token,
      signIn,
      signOut,
    }),
    [state.isLoading, state.isAuthenticated, state.token, signIn, signOut],
  );

  return React.createElement(
    ClientContext.Provider,
    { value: client },
    React.createElement(AuthContext.Provider, { value: authValue }, children),
  );
}

// ---------------------------------------------------------------------------
// Auth Boundary Components & Hooks (`Authenticated`, `Unauthenticated`, `AuthLoading`, `useAuthActions`, `useAuthToken`)
// ---------------------------------------------------------------------------

export function Authenticated({ children }: { children: ReactNode }): React.ReactElement | null {
  const { isLoading, isAuthenticated } = useContext(AuthContext);
  if (isLoading || !isAuthenticated) return null;
  return React.createElement(React.Fragment, null, children);
}

export function Unauthenticated({ children }: { children: ReactNode }): React.ReactElement | null {
  const { isLoading, isAuthenticated } = useContext(AuthContext);
  if (isLoading || isAuthenticated) return null;
  return React.createElement(React.Fragment, null, children);
}

export function AuthLoading({ children }: { children: ReactNode }): React.ReactElement | null {
  const { isLoading } = useContext(AuthContext);
  if (!isLoading) return null;
  return React.createElement(React.Fragment, null, children);
}

export function useBackendAuth(): { isLoading: boolean; isAuthenticated: boolean } {
  const { isLoading, isAuthenticated } = useContext(AuthContext);
  return { isLoading, isAuthenticated };
}

export function useAuthActions(): {
  signIn: AuthContextValue['signIn'];
  signOut: AuthContextValue['signOut'];
} {
  const { signIn, signOut } = useContext(AuthContext);
  return { signIn, signOut };
}

export function useAuthToken(): string | null {
  return useContext(AuthContext).token;
}

// ---------------------------------------------------------------------------
// Data Hooks (`useBackend`, `useQuery`, `useMutation`, `useAction`)
// ---------------------------------------------------------------------------

export function useBackend(): BackendReactClient {
  const client = useContext(ClientContext);
  if (!client) {
    throw new Error('Could not find BackendClient! Wrap component tree in BackendProvider or BackendAuthProvider.');
  }
  return client;
}

export type OptionalRestArgsOrSkip<FuncRef extends FunctionReference<any, any>> =
  keyof FuncRef['_args'] extends never
    ? [args?: Record<string, never> | 'skip']
    : Record<string, never> extends FuncRef['_args']
      ? [args?: FuncRef['_args'] | 'skip']
      : [args: FuncRef['_args'] | 'skip'];

export function useQuery<Query extends FunctionReference<'query', 'public'>>(
  query: Query,
  ...args: OptionalRestArgsOrSkip<Query>
): FunctionReturnType<Query> | undefined {
  const client = useBackend();
  const firstArg = args[0];
  const skip = firstArg === 'skip';
  const queryArgs = (skip ? undefined : (firstArg ?? {})) as Record<string, unknown> | undefined;

  const canonical = skip
    ? null
    : BackendClient.canonicalQueryKey(query, queryArgs);
  const subKey = canonical?.key ?? null;

  const [, forceRender] = useState(0);
  const cached = subKey ? client.inner.peekCachedQueryByKey(subKey) : null;

  useEffect(() => {
    if (!subKey) return;
    let initialSync = true;
    const renderedHasValue = cached?.hasValue ?? false;
    const renderedValue = cached?.value;
    const renderedError = cached?.error ?? null;
    const unsubscribe = client.inner.onUpdate(
      query,
      queryArgs as any,
      (val) => {
        if (initialSync && renderedHasValue && Object.is(val, renderedValue)) {
          return;
        }
        forceRender((c) => c + 1);
      },
      (err) => {
        if (initialSync && renderedError && Object.is(err, renderedError)) {
          return;
        }
        forceRender((c) => c + 1);
      },
    );
    initialSync = false;
    return unsubscribe;
  }, [client, subKey]);

  if (!cached) return undefined;
  if (cached.error) {
    throw cached.error;
  }
  return cached.hasValue ? (cached.value as FunctionReturnType<Query>) : undefined;
}

export interface ReactMutation<Mutation extends FunctionReference<'mutation', 'public'>> {
  (...args: OptionalRestArgs<Mutation>): Promise<FunctionReturnType<Mutation>>;
  withOptimisticUpdate(optimisticUpdate: (...args: any[]) => void): ReactMutation<Mutation>;
}

/**
 * The function is the same one on every render, so it is safe in an effect's
 * dependencies. `api.x.y` is a new object each time it is read, so the name
 * is what identifies it.
 */
export function useMutation<Mutation extends FunctionReference<'mutation', 'public'>>(
  mutation: Mutation,
): ReactMutation<Mutation> {
  const client = useBackend();
  const name = getFunctionName(mutation);
  return useMemo(() => {
    const ref = name as unknown as Mutation;
    const fn = ((...args: OptionalRestArgs<Mutation>) =>
      client.mutation(ref, ...args)) as ReactMutation<Mutation>;
    fn.withOptimisticUpdate = () => fn;
    return fn;
  }, [client, name]);
}

export interface ReactAction<Action extends FunctionReference<'action', 'public'>> {
  (...args: OptionalRestArgs<Action>): Promise<FunctionReturnType<Action>>;
}

export function useAction<Action extends FunctionReference<'action', 'public'>>(
  action: Action,
): ReactAction<Action> {
  const client = useBackend();
  const name = getFunctionName(action);
  return useMemo(
    () => (...args: OptionalRestArgs<Action>) => client.action(name as unknown as Action, ...args),
    [client, name],
  );
}

export type { FunctionArgs, FunctionReturnType };
