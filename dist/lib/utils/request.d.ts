import type { Backoff, RetryOptions } from '../type/resilience.type.js';
import { type TRequestContext } from './context/index.js';
import type { Result } from './result.js';
export declare const trace$: {
    REQUEST_ID: string;
    USER_ID: string;
    /** The trace headers for the current context — usable with any client. */
    headers(): Record<string, string>;
    /**
     * The context to adopt from an inbound request — pass to
     * `cxt$req.bindFetch(handler, trace$.seed)`.
     *
     * Only the correlation id is read off the wire. `x-user-id` is ignored on
     * purpose: identity is set by auth once the token is verified, never from a
     * header the caller controls.
     */
    seed(req: Request): Partial<TRequestContext> | undefined;
};
export declare class HttpError extends Error {
    readonly status: number;
    readonly body: unknown;
    constructor(response: Response, body: unknown);
}
type HeaderMap = Record<string, string>;
type Query = Record<string, string | number | boolean | null | undefined>;
export type ClientConfig = {
    /**
     * Where relative paths resolve: `baseURL` `http://svc/api/v1` + `/users` is
     * `http://svc/api/v1/users`. A query on it (`?key=abc`) is kept on every
     * request. A path can't climb out of it (`../admin` throws); pass an
     * absolute `http(s)://` URL to call somewhere else.
     */
    baseURL?: string;
    /** Sent on every request; a per-call header of the same name overrides it. */
    headers?: HeaderMap;
    /**
     * Abort an attempt after this many ms — the whole exchange, response body
     * included, for `get`/`post`/…; up to the response headers for `send()`.
     * Default 30s; 0 waits forever. With the default 2 retries, a GET to a
     * service that never answers gives up after ~3 × 30s plus backoff.
     */
    timeout?: number;
    /**
     * Extra attempts for an idempotent call (GET/HEAD/PUT/DELETE/OPTIONS) that
     * hits a network error or a 5xx. Default 2. Other methods never retry unless
     * a per-call `retries` opts in. A `ReadableStream` body can be sent only
     * once, so a call with one never retries.
     */
    retries?: number;
    /**
     * Wait between retries. Default exponential, 200ms doubling, capped at 2s.
     * Partial — unset fields keep the default. A per-call `backoff` overrides
     * this field by field.
     */
    backoff?: Partial<Backoff>;
    /**
     * Which outcomes to retry. Default: a network error, a timeout, or a 5xx.
     * Only decides *what* is retried — `retries` still decides how many times,
     * and non-idempotent methods still don't retry unless `retries` is set.
     */
    retryable?: RetryOptions<Response>['retryable'];
    /**
     * Attach the trace headers (`x-request-id`, `x-user-id`). Default: only to
     * the `baseURL`'s origin — an absolute URL to anywhere else (a third-party
     * API) doesn't get them. `true` sends them to every origin, `false` to
     * none.
     */
    propagate?: boolean;
    /**
     * Path (relative to `baseURL`) or absolute URL `health()` calls. Default
     * `/health`.
     */
    health?: string;
    /** Swap the fetch implementation (tests, instrumentation). */
    fetch?: typeof fetch;
};
export type RequestConfig = {
    query?: Query;
    headers?: HeaderMap;
    body?: unknown;
    timeout?: number;
    retries?: number;
    backoff?: Partial<Backoff>;
    retryable?: RetryOptions<Response>['retryable'];
    signal?: AbortSignal;
};
export type HttpClient = ReturnType<typeof http>;
export declare function http(config?: ClientConfig): {
    send: (method: string, path: string, options?: RequestConfig) => Promise<Response>;
    health: (options?: RequestConfig) => Promise<Result<unknown>>;
    get: <T = unknown>(path: string, options?: RequestConfig) => Promise<T>;
    post: <T = unknown>(path: string, options?: RequestConfig) => Promise<T>;
    put: <T = unknown>(path: string, options?: RequestConfig) => Promise<T>;
    patch: <T = unknown>(path: string, options?: RequestConfig) => Promise<T>;
    delete: <T = unknown>(path: string, options?: RequestConfig) => Promise<T>;
};
export {};
//# sourceMappingURL=request.d.ts.map