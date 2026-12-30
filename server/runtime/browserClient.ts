// MIT-licensed HTTP and reactive WebSocket client for Node, workers, and browsers.
// Isomorphic: must never import Node-only modules.

import {
  BackendError,
  backendToJson,
  jsonToBackend,
  type Value,
} from './values.js';
import {
  getFunctionName,
  type FunctionReference,
  type FunctionReturnType,
  type OptionalRestArgs,
} from './server.js';

export class UnauthenticatedHttpError extends Error {
  constructor(message = 'Unauthenticated') {
    super(message);
    this.name = 'UnauthenticatedHttpError';
  }
}

export interface HttpClientOptions {
  skipBackendDeploymentUrlCheck?: boolean;
  fetch?: typeof globalThis.fetch;
}

export class BackendHttpClient {
  readonly url: string;
  private token: string | null = null;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(address: string, options?: HttpClientOptions) {
    this.url = address.replace(/\/+$/, '');
    this.fetchImpl = options?.fetch ?? globalThis.fetch.bind(globalThis);
  }

  setAuth(token: string): void {
    this.token = token;
  }

  clearAuth(): void {
    this.token = null;
  }

  private async rpc<T>(
    endpoint: 'query' | 'mutation' | 'action',
    fnRef: FunctionReference<any, any> | string,
    args?: Record<string, unknown>,
    tokenOverride?: string | null,
  ): Promise<T> {
    const path = getFunctionName(fnRef);
    const encodedArgs = backendToJson(args ?? {}) ?? {};
    const bearer = tokenOverride !== undefined ? tokenOverride : this.token;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Backend-Client': 'statecraft-mit-1.0.0',
    };
    if (bearer) {
      headers.Authorization = `Bearer ${bearer}`;
    }

    const res = await this.fetchImpl(`${this.url}/api/${endpoint}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        path,
        format: 'backend_encoded_json',
        args: [encodedArgs],
      }),
    });

    if (res.status === 401) {
      throw new UnauthenticatedHttpError(`HTTP 401 calling ${path}`);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} calling ${path}: ${text.slice(0, 500)}`);
    }
    let body: {
      status?: string;
      value?: unknown;
      errorMessage?: string;
      errorData?: unknown;
    };
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`Malformed JSON from ${path}: ${text.slice(0, 200)}`);
    }
    if (body.status === 'success') {
      return jsonToBackend(body.value) as T;
    }
    if (body.status === 'error') {
      if (body.errorData !== undefined) {
        const decodedData = jsonToBackend(body.errorData) as Value;
        throw new BackendError(decodedData);
      }
      throw new Error(body.errorMessage ?? `Error calling ${path}`);
    }
    throw new Error(`Unexpected response status from ${path}: ${text.slice(0, 200)}`);
  }

  async query<Query extends FunctionReference<'query', any>>(
    query: Query,
    ...args: OptionalRestArgs<Query>
  ): Promise<FunctionReturnType<Query>> {
    return this.rpc<FunctionReturnType<Query>>(
      'query',
      query,
      (args[0] as Record<string, unknown>) ?? {},
    );
  }

  async mutation<Mutation extends FunctionReference<'mutation', any>>(
    mutation: Mutation,
    ...args: OptionalRestArgs<Mutation>
  ): Promise<FunctionReturnType<Mutation>> {
    return this.rpc<FunctionReturnType<Mutation>>(
      'mutation',
      mutation,
      (args[0] as Record<string, unknown>) ?? {},
    );
  }

  async action<Action extends FunctionReference<'action', any>>(
    action: Action,
    ...args: OptionalRestArgs<Action>
  ): Promise<FunctionReturnType<Action>> {
    return this.rpc<FunctionReturnType<Action>>(
      'action',
      action,
      (args[0] as Record<string, unknown>) ?? {},
    );
  }

  /** Internal helper allowing unauthenticated calls (e.g. `auth:signIn` token refresh). */
  async actionWithToken<T = unknown>(
    fnRef: FunctionReference<'action', any> | string,
    args: Record<string, unknown>,
    token: string | null,
  ): Promise<T> {
    return this.rpc<T>('action', fnRef, args, token);
  }

  async queryWithToken<T = unknown>(
    fnRef: FunctionReference<'query', any> | string,
    args: Record<string, unknown>,
    token: string | null,
  ): Promise<T> {
    return this.rpc<T>('query', fnRef, args, token);
  }

  async mutationWithToken<T = unknown>(
    fnRef: FunctionReference<'mutation', any> | string,
    args: Record<string, unknown>,
    token: string | null,
  ): Promise<T> {
    return this.rpc<T>('mutation', fnRef, args, token);
  }
}

// ---------------------------------------------------------------------------
// Multiplexed Reactive WebSocket Client (`BackendClient`)
// ---------------------------------------------------------------------------

export interface WsClientOptions {
  webSocketConstructor?: typeof globalThis.WebSocket;
  unsavedChangesWarning?: boolean;
  onAuthError?: () => void;
}

interface SubListener {
  onValue: (value: any) => void;
  onError?: (err: Error) => void;
}

interface SubGroup {
  readonly id: number;
  readonly key: string;
  readonly path: string;
  readonly encodedArgs: unknown;
  registeredOnSocket: boolean;
  hasValue: boolean;
  latestValue: unknown;
  latestError: Error | null;
  readonly listeners: Set<SubListener>;
}

export function toSyncWebSocketUrl(httpBaseUrl: string): string {
  const trimmed = httpBaseUrl.replace(/\/+$/, '');
  const wsBase = trimmed.startsWith('https://')
    ? `wss://${trimmed.slice('https://'.length)}`
    : trimmed.startsWith('http://')
      ? `ws://${trimmed.slice('http://'.length)}`
      : trimmed;
  return `${wsBase}/api/sync`;
}

export class BackendClient {
  readonly url: string;
  readonly http: BackendHttpClient;
  private readonly WsCtor: typeof globalThis.WebSocket;
  private onAuthErrorCb?: () => void;

  private ws: WebSocket | null = null;
  private authKnown = false;
  private authToken: string | null = null;
  private authAcked = false;
  private nextSubId = 1;
  private readonly subByKey = new Map<string, SubGroup>();
  private readonly subById = new Map<number, SubGroup>();

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private backoffMs = 250;
  private closed = false;
  private batchNotifier: ((fn: () => void) => void) | null = null;

  constructor(address: string, options?: WsClientOptions) {
    this.url = address.replace(/\/+$/, '');
    this.http = new BackendHttpClient(this.url);
    this.WsCtor = options?.webSocketConstructor ?? globalThis.WebSocket;
    this.onAuthErrorCb = options?.onAuthError;
  }

  setBatchNotifier(fn: (run: () => void) => void): void {
    this.batchNotifier = fn;
  }

  setOnAuthError(cb: (() => void) | undefined): void {
    this.onAuthErrorCb = cb;
  }

  /**
   * Configure or update the bearer token for both HTTP calls and `/api/sync`.
   * Subscriptions wait to dispatch until auth is initially set (when managed by
   * `BackendAuthProvider`), preventing a spurious unauthenticated query flash.
   */
  setAuthToken(token: string | null): void {
    const changed = !this.authKnown || this.authToken !== token;
    this.authKnown = true;
    this.authToken = token;
    if (token) this.http.setAuth(token);
    else this.http.clearAuth();

    if (!changed) return;
    if (this.ws && this.ws.readyState === 1 /* OPEN */) {
      // Server-side `case 'auth'` automatically re-evaluates all subscriptions already
      // registered on this socket; keep `registeredOnSocket` intact to avoid 2x evaluation.
      this.authAcked = false;
      this.sendFrame({ type: 'auth', token });
    } else if (this.subByKey.size > 0) {
      this.ensureConnected();
    }
  }

  /** Mark client as explicitly anonymous (used when no auth provider wraps the tree). */
  ensureAnonymousIfUnconfigured(): void {
    if (!this.authKnown) {
      this.setAuthToken(null);
    }
  }

  private ensureConnected(): void {
    if (this.closed) return;
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) {
      return;
    }
    if (!this.WsCtor) return;

    const wsUrl = toSyncWebSocketUrl(this.url);
    const socket = new this.WsCtor(wsUrl);
    this.ws = socket;
    this.authAcked = false;
    for (const g of this.subByKey.values()) {
      g.registeredOnSocket = false;
    }

    socket.onopen = () => {
      if (this.ws !== socket || this.closed) return;
      this.backoffMs = 250;
      if (this.authToken !== null) {
        this.sendFrame({ type: 'auth', token: this.authToken });
      } else {
        this.authAcked = true;
        this.flushAllSubscriptions();
      }
      this.startKeepAlive();
    };

    socket.onmessage = (ev: MessageEvent) => {
      if (this.ws !== socket || this.closed) return;
      const text = typeof ev.data === 'string' ? ev.data : String(ev.data);
      this.handleInboundFrame(text);
    };

    socket.onclose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.authAcked = false;
      for (const g of this.subByKey.values()) {
        g.registeredOnSocket = false;
      }
      this.stopKeepAlive();
      if (!this.closed && this.subByKey.size > 0) {
        this.scheduleReconnect();
      }
    };

    socket.onerror = () => {
      // Handled by `onclose`
    };
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    this.pingTimer = setInterval(() => {
      this.sendFrame({ type: 'ping' });
    }, 25_000);
    (this.pingTimer as unknown as { unref?: () => void }).unref?.();
  }

  private stopKeepAlive(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(5_000, Math.floor(this.backoffMs * 1.8));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closed && this.subByKey.size > 0) {
        this.ensureConnected();
      }
    }, delay);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  private sendFrame(payload: unknown): void {
    if (!this.ws || this.ws.readyState !== 1 /* OPEN */) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      // Ignore transient socket error
    }
  }

  private flushAllSubscriptions(): void {
    for (const group of this.subByKey.values()) {
      if (group.registeredOnSocket) continue;
      group.registeredOnSocket = true;
      this.sendFrame({
        type: 'sub',
        id: group.id,
        path: group.path,
        args: group.encodedArgs,
      });
    }
  }

  private handleInboundFrame(rawText: string): void {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }

    if (msg.type === 'authAck') {
      const wasUnacked = !this.authAcked;
      this.authAcked = true;
      if (wasUnacked) {
        this.flushAllSubscriptions();
      }
      return;
    }

    if (msg.type === 'authError') {
      this.onAuthErrorCb?.();
      return;
    }

    if (msg.type === 'batch' && Array.isArray(msg.updates)) {
      const deliver = () => {
        for (const item of msg.updates as Array<Record<string, any>>) {
          const group = this.subById.get(Number(item.id));
          if (!group) continue;
          if (item.status === 'success') {
            const decoded = jsonToBackend(item.value);
            group.hasValue = true;
            group.latestValue = decoded;
            group.latestError = null;
            for (const l of group.listeners) {
              l.onValue(decoded);
            }
          } else if (item.status === 'error') {
            const err =
              item.errorData !== undefined
                ? new BackendError(jsonToBackend(item.errorData) as Value)
                : new Error(String(item.errorMessage ?? 'Query failed'));
            group.latestError = err;
            for (const l of group.listeners) {
              l.onError?.(err);
            }
          }
        }
      };
      if (this.batchNotifier) this.batchNotifier(deliver);
      else deliver();
    }
  }

  static canonicalQueryKey(
    fnRef: FunctionReference<'query', any> | string,
    args?: Record<string, unknown>,
  ): { key: string; path: string; encodedArgs: unknown } {
    const path = getFunctionName(fnRef);
    const encodedArgs = backendToJson(args ?? {}) ?? {};
    return {
      key: `${path}::${JSON.stringify(encodedArgs)}`,
      path,
      encodedArgs,
    };
  }

  peekCachedQueryByKey(
    key: string,
  ): { hasValue: boolean; value: any; error: Error | null } {
    const group = this.subByKey.get(key);
    if (!group) return { hasValue: false, value: undefined, error: null };
    return {
      hasValue: group.hasValue,
      value: group.latestValue,
      error: group.latestError,
    };
  }

  peekCachedQuery(
    fnRef: FunctionReference<'query', any> | string,
    args?: Record<string, unknown>,
  ): { hasValue: boolean; value: any; error: Error | null } {
    const { key } = BackendClient.canonicalQueryKey(fnRef, args);
    return this.peekCachedQueryByKey(key);
  }

  onUpdate<Query extends FunctionReference<'query', any>>(
    query: Query,
    args: Query['_args'],
    onValue: (value: FunctionReturnType<Query>) => void,
    onError?: (err: Error) => void,
  ): () => void {
    this.ensureAnonymousIfUnconfigured();
    const { key, path, encodedArgs } = BackendClient.canonicalQueryKey(
      query,
      args,
    );

    let group = this.subByKey.get(key);
    const isNewGroup = !group;
    if (!group) {
      const id = this.nextSubId++;
      group = {
        id,
        key,
        path,
        encodedArgs,
        registeredOnSocket: false,
        hasValue: false,
        latestValue: undefined,
        latestError: null,
        listeners: new Set(),
      };
      this.subByKey.set(key, group);
      this.subById.set(id, group);
    }

    const listener: SubListener = { onValue, onError };
    group.listeners.add(listener);

    if (group.hasValue) {
      onValue(group.latestValue as FunctionReturnType<Query>);
    } else if (group.latestError && onError) {
      onError(group.latestError);
    }

    this.ensureConnected();
    if (
      isNewGroup &&
      !group.registeredOnSocket &&
      this.ws &&
      this.ws.readyState === 1 /* OPEN */ &&
      (this.authAcked || this.authToken === null)
    ) {
      group.registeredOnSocket = true;
      this.sendFrame({
        type: 'sub',
        id: group.id,
        path: group.path,
        args: group.encodedArgs,
      });
    }

    return () => {
      const current = this.subByKey.get(key);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size === 0) {
        this.subByKey.delete(key);
        this.subById.delete(current.id);
        this.sendFrame({ type: 'unsub', id: current.id });
      }
    };
  }

  async query<Query extends FunctionReference<'query', any>>(
    query: Query,
    ...args: OptionalRestArgs<Query>
  ): Promise<FunctionReturnType<Query>> {
    return this.http.query(query, ...args);
  }

  async mutation<Mutation extends FunctionReference<'mutation', any>>(
    mutation: Mutation,
    ...args: OptionalRestArgs<Mutation>
  ): Promise<FunctionReturnType<Mutation>> {
    return this.http.mutation(mutation, ...args);
  }

  async action<Action extends FunctionReference<'action', any>>(
    action: Action,
    ...args: OptionalRestArgs<Action>
  ): Promise<FunctionReturnType<Action>> {
    return this.http.action(action, ...args);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopKeepAlive();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.subByKey.clear();
    this.subById.clear();
  }
}
