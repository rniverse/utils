// lib/utils/request.ts
//
// A small JSON HTTP client for service-to-service calls. Every outbound request
// carries the current request context (requestId / userId) as headers, so a
// chain A -> B -> C shares one requestId. An explicit header always wins.

import { SAFE_REQUEST_ID_REGEX } from '../enum/request.enum';
import type { Backoff, RetryOptions } from '../type/resilience.type';
import { cxt$req, type TRequestContext } from './context';
import { environment } from './env';
import { type Outcome, retry, timeout } from './resilience';
import type { Result } from './result';

// ── Trace propagation ─────────────────────────────────────────────────

const REQUEST_ID = 'x-request-id';
const USER_ID = 'x-user-id';

let __compiled: { source: string; pattern: RegExp } | undefined;

/**
 * The accepted-request-id pattern: `SAFE_REQUEST_ID_REGEX` env, else the
 * built-in one. Recompiled only when the env value changes. An invalid pattern
 * throws — loudly, rather than silently accepting every id.
 */
function __safe(): RegExp {
	const source = environment.get(
		'SAFE_REQUEST_ID_REGEX',
		SAFE_REQUEST_ID_REGEX,
	);
	if (__compiled?.source !== source) {
		try {
			__compiled = { source, pattern: new RegExp(source) };
		} catch (error) {
			throw new Error(
				`SAFE_REQUEST_ID_REGEX is not a valid regular expression: ${source}`,
				{ cause: error },
			);
		}
	}
	return __compiled.pattern;
}

export const trace$ = {
	REQUEST_ID,
	USER_ID,

	/** The trace headers for the current context — usable with any client. */
	headers(): Record<string, string> {
		const out: Record<string, string> = {};
		const reqId = cxt$req.requestId();
		const userId = cxt$req.userId();
		if (reqId) out[REQUEST_ID] = reqId;
		if (userId) out[USER_ID] = userId;
		return out;
	},

	/**
	 * The context to adopt from an inbound request — pass to
	 * `cxt$req.bindFetch(handler, trace$.seed)`.
	 *
	 * Only the correlation id is read off the wire. `x-user-id` is ignored on
	 * purpose: identity is set by auth once the token is verified, never from a
	 * header the caller controls.
	 */
	seed(req: Request): Partial<TRequestContext> | undefined {
		const inbound = req.headers.get(REQUEST_ID)?.trim();
		if (inbound && __safe().test(inbound)) return { requestId: inbound };
		return undefined;
	},
};

// ── Client ────────────────────────────────────────────────────────────

export class HttpError extends Error {
	readonly status: number;
	readonly body: unknown;

	constructor(response: Response, body: unknown) {
		super(`${response.status} ${response.statusText} — ${response.url}`);
		this.name = 'HttpError';
		this.status = response.status;
		this.body = body;
	}
}

type HeaderMap = Record<string, string>;
type Query = Record<string, string | number | boolean | null | undefined>;
// Anything fetch can send natively goes out as-is, never JSON-encoded: string,
// Blob (and so File), FormData, URLSearchParams, ReadableStream, ArrayBuffer,
// and typed arrays / DataView (so Buffer and Uint8Array too).
type RawBody = NonNullable<RequestInit['body']>;

export type ClientConfig = {
	baseURL?: string;
	/** Sent on every request; a per-call header of the same name overrides it. */
	headers?: HeaderMap;
	/** Abort an attempt after this many ms. Default 30s; 0 waits forever. */
	timeout?: number;
	/**
	 * Extra attempts for an idempotent call (GET/HEAD/PUT/DELETE/OPTIONS) that
	 * hits a network error or a 5xx. Default 2. Other methods never retry unless
	 * a per-call `retries` opts in.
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
	/** Attach the trace headers to outbound requests. Default true. */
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

const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);

/** An absolute URL carries its own scheme (`https:`, `http:`, …). */
const ABSOLUTE_URL = /^[a-z][a-z\d+.-]*:/i;

/**
 * Resolve `path` under `base`, keeping the base's own path: base
 * `http://svc/api/v1` + `/users` is `http://svc/api/v1/users`. Plain
 * `new URL(path, base)` would drop `/api/v1` for a leading slash, and the last
 * segment for a relative path. An absolute `path` is used as is.
 */
function __url(
	path: string,
	base: string | undefined,
	query: Query | undefined,
): string {
	const url =
		!base || ABSOLUTE_URL.test(path)
			? new URL(path)
			: new URL(
					path.replace(/^\/+/, ''),
					base.endsWith('/') ? base : `${base}/`,
				);
	for (const [key, value] of Object.entries(query ?? {})) {
		if (value !== null && value !== undefined) {
			url.searchParams.set(key, String(value));
		}
	}
	return url.toString();
}

/** Fold header layers into one map; later layers win, every name lower-cased. */
function __merge(...layers: (HeaderMap | undefined)[]): HeaderMap {
	const map: HeaderMap = {};
	for (const layer of layers) {
		for (const [key, value] of Object.entries(layer ?? {})) {
			map[key.toLowerCase()] = value;
		}
	}
	return map;
}

function __isRaw(value: unknown): value is RawBody {
	return (
		typeof value === 'string' ||
		value instanceof URLSearchParams ||
		value instanceof FormData ||
		value instanceof Blob ||
		value instanceof ReadableStream ||
		value instanceof ArrayBuffer ||
		ArrayBuffer.isView(value)
	);
}

/** Serialise the body and report the content-type it implies, if any. */
function __encode(value: unknown): { body?: RawBody; type?: string } {
	if (value === undefined || value === null) return {};
	if (__isRaw(value)) return { body: value };
	return { body: JSON.stringify(value), type: 'application/json' };
}

/**
 * JSON when the response looks like JSON, otherwise text; empty -> undefined.
 * An error response whose body isn't valid JSON (a proxy's HTML 502 page with
 * a JSON content-type) comes back as text, so the caller still gets an
 * `HttpError` and not a `SyntaxError`.
 */
async function __parse(response: Response): Promise<unknown> {
	if (response.status === 204 || response.status === 205) return undefined;
	const type = response.headers.get('content-type') ?? '';
	const text = await response.text();
	if (!text) return undefined;
	if (!type.includes('json')) return text;
	try {
		return JSON.parse(text);
	} catch (error) {
		if (response.ok) throw error;
		return text;
	}
}

/** Retry on a network error / timeout, or a 5xx response. */
function __transient(result: Outcome<Response>): boolean {
	if (!result.ok) return true;
	return result.data.status >= 500;
}

/** Default wait between retries: 200ms, 400ms, 800ms, … capped at 2s. */
const BACKOFF: Backoff = { strategy: 'exponential', min: 200, max: 2_000 };

/**
 * Default per-attempt timeout. A call to another service must never wait
 * forever; pass `timeout: 0` to opt out on purpose (a long download).
 */
const TIMEOUT = 30_000;

/** Default `health()` path. */
const HEALTH = '/health';

export type HttpClient = ReturnType<typeof http>;

export function http(config: ClientConfig = {}) {
	const propagate = config.propagate ?? true;

	/** One request, with retry. Returns the raw Response, even for a 4xx/5xx. */
	async function send(
		method: string,
		path: string,
		options: RequestConfig = {},
	): Promise<Response> {
		const url = __url(path, config.baseURL, options.query);
		const headers = __merge(config.headers, options.headers);

		if (propagate) {
			for (const [key, value] of Object.entries(trace$.headers())) {
				if (key in headers) continue; // an explicit header wins
				headers[key] = value;
			}
		}

		const carriesBody = method !== 'GET' && method !== 'HEAD';
		const encoded = __encode(carriesBody ? options.body : undefined);
		if (encoded.type && !headers['content-type']) {
			headers['content-type'] = encoded.type;
		}

		const call = (signal: AbortSignal): Promise<Response> =>
			(config.fetch ?? fetch)(url, {
				method,
				headers,
				body: encoded.body,
				signal,
			});
		const limit = options.timeout ?? config.timeout ?? TIMEOUT;

		const retries =
			options.retries ?? (IDEMPOTENT.has(method) ? (config.retries ?? 2) : 0);

		// Each attempt gets its own timeout; a caller abort stops everything and
		// is never retried.
		const retryable = options.retryable ?? config.retryable ?? __transient;

		return retry(({ signal }) => timeout(call, limit, { signal }), {
			attempts: Math.max(0, retries) + 1,
			backoff: { ...BACKOFF, ...config.backoff, ...options.backoff },
			// A response that is about to be thrown away for a retry still holds
			// its connection until its body is read; release it first.
			retryable: async (result, context) => {
				const again = await retryable(result, context);
				if (again && result.ok) await result.data.body?.cancel();
				return again;
			},
			signal: options.signal,
		});
	}

	/** A request whose body is parsed; throws `HttpError` on a non-2xx. */
	async function request<T>(
		method: string,
		path: string,
		options?: RequestConfig,
	): Promise<T> {
		const response = await send(method, path, options);
		const body = await __parse(response);
		if (!response.ok) throw new HttpError(response, body);
		return body as T;
	}

	/**
	 * GET the configured health endpoint with the client's timeout and
	 * retries. Any 2xx is healthy; the parsed body is the `data`. Never throws.
	 */
	async function health(options?: RequestConfig): Promise<Result<unknown>> {
		try {
			const data = await request('GET', config.health ?? HEALTH, options);
			return { ok: true, data };
		} catch (error) {
			return { ok: false, error };
		}
	}

	return {
		send,
		health,
		get: <T = unknown>(path: string, options?: RequestConfig) =>
			request<T>('GET', path, options),
		post: <T = unknown>(path: string, options?: RequestConfig) =>
			request<T>('POST', path, options),
		put: <T = unknown>(path: string, options?: RequestConfig) =>
			request<T>('PUT', path, options),
		patch: <T = unknown>(path: string, options?: RequestConfig) =>
			request<T>('PATCH', path, options),
		delete: <T = unknown>(path: string, options?: RequestConfig) =>
			request<T>('DELETE', path, options),
	};
}
