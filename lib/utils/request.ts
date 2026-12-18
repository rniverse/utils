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

/**
 * `url` without credentials, query or fragment — what an error message may
 * show. `?api_key=…` and `user:pass@` would otherwise end up in every log line
 * that prints the error.
 */
function __displayUrl(url: string): string {
	try {
		const parsed = new URL(url);
		parsed.username = '';
		parsed.password = '';
		parsed.search = '';
		parsed.hash = '';
		return parsed.href;
	} catch {
		return url.split(/[?#]/)[0] ?? '';
	}
}

export class HttpError extends Error {
	readonly status: number;
	readonly body: unknown;

	constructor(response: Response, body: unknown) {
		super(
			`${response.status} ${response.statusText} — ${__displayUrl(response.url)}`,
		);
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

const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);

/**
 * An absolute URL for this client: `http://` or `https://`. Anything else —
 * `items:batchGet`, `//host/x` — is a path under `baseURL`.
 */
const ABSOLUTE_URL = /^https?:\/\//i;

/**
 * Resolve `path` under `base`, keeping the base's own path and query: base
 * `http://svc/api/v1?key=k` + `/users` is `http://svc/api/v1/users?key=k`.
 * Plain `new URL(path, base)` would drop `/api/v1` for a leading slash, the
 * last segment for a relative path, and read `items:batchGet` as a URL with
 * the scheme `items:`. A path that resolves outside the base (`../admin`,
 * `%2e%2e/`) throws. An absolute `http(s)://` path is used as is.
 */
function __url(
	path: string,
	base: string | undefined,
	query: Query | undefined,
): URL {
	let url: URL;
	if (!base || ABSOLUTE_URL.test(path)) {
		url = new URL(path);
	} else {
		const root = new URL(base);
		const dir = new URL(root.href);
		dir.search = '';
		dir.hash = '';
		if (!dir.pathname.endsWith('/')) dir.pathname = `${dir.pathname}/`;
		// `./` so a `:` in the first segment is never read as a scheme.
		url = new URL(`./${path.replace(/^[/\\]+/, '')}`, dir);
		if (url.origin !== dir.origin || !url.pathname.startsWith(dir.pathname)) {
			throw new TypeError(
				`http: path ${JSON.stringify(path)} resolves outside baseURL ${__displayUrl(base)}`,
			);
		}
		for (const [key, value] of root.searchParams) {
			if (!url.searchParams.has(key)) url.searchParams.append(key, value);
		}
	}
	for (const [key, value] of Object.entries(query ?? {})) {
		if (value !== null && value !== undefined) {
			url.searchParams.set(key, String(value));
		}
	}
	return url;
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

/** Statuses whose Response may not carry a body. */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * Read the whole body now — inside the attempt, so the attempt's timeout and
 * the caller's signal cover it — and hand back an unread in-memory copy. A
 * server that sends headers and then trickles (or stalls) the body used to
 * hang the call past its timeout.
 */
async function __buffer(response: Response): Promise<Response> {
	const bytes = await response.arrayBuffer();
	const { status } = response;
	const empty = NULL_BODY.has(status) || bytes.byteLength === 0;
	// `new Response` takes only 200-599; a server can send anything from 100
	// to 999. Build the copy with a stand-in and put the real status back, so
	// a 999 still ends as an HttpError, not a RangeError.
	const constructible = status >= 200 && status <= 599;
	const copy = new Response(empty ? null : bytes, {
		status: constructible ? status : 500,
		statusText: response.statusText,
		headers: response.headers,
	});
	return __like(copy, response);
}

/**
 * Give `copy` the status, `ok`, `url` and `redirected` of `original` — the
 * parts `new Response` and `clone()` can't carry over (a status past 599, the
 * url of a fetched response).
 */
function __like(copy: Response, original: Response): Response {
	if (copy.status !== original.status) {
		Object.defineProperty(copy, 'status', { value: original.status });
		Object.defineProperty(copy, 'ok', { value: original.ok });
	}
	Object.defineProperty(copy, 'url', { value: original.url });
	Object.defineProperty(copy, 'redirected', { value: original.redirected });
	return copy;
}

/**
 * Let go of a response that is being thrown away, so its connection is freed.
 * Nothing to do when its body was read or is being read — a `retryable` may
 * have done that — and a failed cancel is not worth an error.
 */
async function __discard(response: Response): Promise<void> {
	const { body } = response;
	if (!body || response.bodyUsed || body.locked) return;
	await body.cancel().catch(() => {});
}

/**
 * Too many redirects. A TypeError like fetch's own, but never retried: the
 * loop is in the server's config and will be there on the next attempt too.
 */
class RedirectLoopError extends TypeError {
	override name = 'RedirectLoopError';
}

/**
 * Retry on a network error / timeout (but not a redirect loop), or a 5xx
 * response. A status past 599 is not a 5xx.
 */
function __transient(result: Outcome<Response>): boolean {
	if (!result.ok) return !(result.error instanceof RedirectLoopError);
	const { status } = result.data;
	return status >= 500 && status <= 599;
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

/**
 * Headers that may follow a redirect to another origin. Everything else —
 * `authorization`, `cookie`, `x-api-key`, the trace headers, any custom
 * header — is dropped, so a 302 from a service can't hand its caller's
 * credentials to whatever host it names. (fetch's own redirect handling drops
 * only `authorization`.)
 */
const CROSS_ORIGIN_HEADERS = new Set([
	'accept',
	'accept-encoding',
	'accept-language',
	'content-language',
	'content-type',
	'user-agent',
]);

type Exchange = {
	method: string;
	headers: HeaderMap;
	body: RawBody | undefined;
};

/**
 * fetch with redirects followed by hand (`redirect: 'manual'`): on a hop to
 * another origin only `CROSS_ORIGIN_HEADERS` are kept, and they stay dropped
 * for the rest of the chain. 303 (and 301/302 after a POST) become a GET
 * without a body, as fetch does. A redirect that would have to resend a
 * `ReadableStream` body, or that leaves http(s), is returned as is.
 */
async function __fetch(
	impl: typeof fetch,
	url: URL,
	exchange: Exchange,
	signal: AbortSignal,
): Promise<Response> {
	let current = url;
	let { method, headers, body } = exchange;
	for (let hop = 0; ; hop++) {
		const response = await impl(current.href, {
			method,
			headers,
			body,
			signal,
			redirect: 'manual',
		});
		const location = response.headers.get('location');
		if (!REDIRECT.has(response.status) || location === null) {
			if (hop > 0) {
				Object.defineProperty(response, 'redirected', { value: true });
			}
			return response;
		}
		const next = new URL(location, current);
		if (next.protocol !== 'http:' && next.protocol !== 'https:') {
			return response;
		}
		const toGet =
			(response.status === 303 && method !== 'HEAD') ||
			((response.status === 301 || response.status === 302) &&
				method === 'POST');
		if (!toGet && body instanceof ReadableStream) return response;
		if (hop >= MAX_REDIRECTS) {
			await __discard(response);
			throw new RedirectLoopError(`http: more than ${MAX_REDIRECTS} redirects`);
		}
		if (toGet) {
			method = 'GET';
			body = undefined;
			const {
				'content-type': _type,
				'content-length': _length,
				...rest
			} = headers;
			headers = rest;
		}
		if (next.origin !== current.origin) {
			headers = Object.fromEntries(
				Object.entries(headers).filter(([key]) =>
					CROSS_ORIGIN_HEADERS.has(key),
				),
			);
		}
		await __discard(response);
		current = next;
	}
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

/**
 * Default `health()` timeout (or the client's, if shorter). A probe has to
 * answer fast — a health check that can take 90s is a hung health check.
 */
const HEALTH_TIMEOUT = 5_000;

export type HttpClient = ReturnType<typeof http>;

export function http(config: ClientConfig = {}) {
	/** Whether the trace headers go to `url`. See `ClientConfig.propagate`. */
	const __propagates = (url: URL): boolean => {
		if (config.propagate !== undefined) return config.propagate;
		if (!config.baseURL) return false;
		return url.origin === new URL(config.baseURL).origin;
	};

	/**
	 * One exchange, with retry. `read` buffers the body inside each attempt
	 * (the `get`/`post`/… path); otherwise the Response is handed over with an
	 * unread body, which the caller's `signal` can still abort.
	 */
	async function exchange(
		method: string,
		path: string,
		options: RequestConfig,
		read: boolean,
	): Promise<Response> {
		const url = __url(path, config.baseURL, options.query);
		const headers = __merge(config.headers, options.headers);

		if (__propagates(url)) {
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

		const impl = config.fetch ?? fetch;
		const caller = options.signal;
		const attempt = async (signal: AbortSignal): Promise<Response> => {
			// The caller's signal goes to fetch as well, so it can still abort a
			// body read after this attempt (and its own signal) is done with.
			const linked = caller ? AbortSignal.any([signal, caller]) : signal;
			const response = await __fetch(
				impl,
				url,
				{ method, headers, body: encoded.body },
				linked,
			);
			return read ? __buffer(response) : response;
		};
		const limit = options.timeout ?? config.timeout ?? TIMEOUT;

		// A stream is consumed by the first attempt; a retry would fail with
		// "body disturbed" and hide the real status.
		const oneShot = encoded.body instanceof ReadableStream;
		const retries = oneShot
			? 0
			: (options.retries ??
				(IDEMPOTENT.has(method) ? (config.retries ?? 2) : 0));

		// Each attempt gets its own timeout; a caller abort stops everything and
		// is never retried.
		const retryable = options.retryable ?? config.retryable ?? __transient;

		return retry(({ signal }) => timeout(attempt, limit, { signal }), {
			attempts: Math.max(0, retries) + 1,
			backoff: { ...BACKOFF, ...config.backoff, ...options.backoff },
			retryable: async (result, context) => {
				// A buffered response is parsed afterwards: the predicate reads a
				// copy, so reading the body there doesn't break that.
				const seen: Outcome<Response> =
					read && result.ok
						? {
								ok: true,
								data: __like(result.data.clone() as Response, result.data),
							}
						: result;
				const again = await retryable(seen, context);
				// A response thrown away for a retry still holds its connection
				// until its body is read; release it first.
				if (again && result.ok) await __discard(result.data);
				return again;
			},
			signal: caller,
		});
	}

	/**
	 * One request, with retry. Returns the raw Response, even for a 4xx/5xx.
	 * The timeout covers the exchange up to the response headers; reading the
	 * body is yours, and your `signal` still aborts it.
	 */
	function send(
		method: string,
		path: string,
		options: RequestConfig = {},
	): Promise<Response> {
		return exchange(method, path, options, false);
	}

	/**
	 * A request whose body is parsed; throws `HttpError` on a non-2xx. The
	 * timeout and the caller's signal cover the body too.
	 */
	async function request<T>(
		method: string,
		path: string,
		options: RequestConfig = {},
	): Promise<T> {
		const response = await exchange(method, path, options, true);
		const body = await __parse(response);
		if (!response.ok) throw new HttpError(response, body);
		return body as T;
	}

	/**
	 * GET the configured health endpoint. Any 2xx is healthy; the parsed body
	 * is the `data`. Never throws. One attempt (`retries: 0`) with a 5s
	 * timeout — or the client's, if shorter — unless `options` say otherwise:
	 * a probe must answer fast, not inherit three 30s attempts.
	 */
	async function health(options?: RequestConfig): Promise<Result<unknown>> {
		const limit = config.timeout
			? Math.min(config.timeout, HEALTH_TIMEOUT)
			: HEALTH_TIMEOUT;
		try {
			// An option passed as `undefined` keeps the probe default — it
			// must not bring back the client's 3 × 30s.
			const given = Object.fromEntries(
				Object.entries(options ?? {}).filter(
					([, value]) => value !== undefined,
				),
			) as RequestConfig;
			const data = await request('GET', config.health ?? HEALTH, {
				retries: 0,
				timeout: limit,
				...given,
			});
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
