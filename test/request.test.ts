import { describe, expect, test } from 'bun:test';
import { type AddressInfo, createServer } from 'node:net';
import { cxt$req } from '@utils/context';
import { HttpError, http, trace$ } from '@utils/request';

type Call = {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: unknown;
};

/** A fetch stand-in that records every call and replies from `reply`. */
function stub(reply: (call: Call) => Response | Promise<Response>) {
	const calls: Call[] = [];
	const impl = (async (input: string | URL, init: RequestInit = {}) => {
		const headers: Record<string, string> = {};
		new Headers(init.headers).forEach((value, key) => {
			headers[key] = value;
		});
		const call: Call = {
			url: String(input),
			method: init.method ?? 'GET',
			headers,
			body: init.body,
		};
		calls.push(call);
		return reply(call);
	}) as unknown as typeof fetch;
	return { fetch: impl, calls };
}

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json' },
	});

describe('trace$', () => {
	test('headers() mirrors the current store', () => {
		expect(trace$.headers()).toEqual({});
		cxt$req.run({ requestId: 'r-1', userId: 'u-1' }, () => {
			expect(trace$.headers()).toEqual({
				'x-request-id': 'r-1',
				'x-user-id': 'u-1',
			});
		});
	});

	test('seed() takes a safe x-request-id and ignores x-user-id', () => {
		const req = new Request('http://svc/x', {
			headers: { 'x-request-id': 'abc-123', 'x-user-id': 'attacker' },
		});
		expect(trace$.seed(req)).toEqual({ requestId: 'abc-123' });
	});

	test('seed() rejects an unsafe or missing id', () => {
		const spaced = new Request('http://svc/x', {
			headers: { 'x-request-id': 'has spaces' },
		});
		const tooLong = new Request('http://svc/x', {
			headers: { 'x-request-id': 'a'.repeat(129) },
		});
		expect(trace$.seed(spaced)).toBeUndefined();
		expect(trace$.seed(tooLong)).toBeUndefined();
		expect(trace$.seed(new Request('http://svc/x'))).toBeUndefined();
	});
});

describe('http — propagation', () => {
	test('adds the trace headers to an outbound call', async () => {
		const { fetch, calls } = stub(() => json({ ok: true }));
		const svc = http({ baseURL: 'http://b', fetch });

		await cxt$req.run({ requestId: 'r-9', userId: 'u-9' }, () =>
			svc.get('/thing'),
		);

		const call = calls[0];
		expect(call?.url).toBe('http://b/thing');
		expect(call?.headers['x-request-id']).toBe('r-9');
		expect(call?.headers['x-user-id']).toBe('u-9');
	});

	test('an explicit header wins over the context', async () => {
		const { fetch, calls } = stub(() => json({}));
		const svc = http({ baseURL: 'http://b', fetch });
		await cxt$req.run({ requestId: 'r-ctx' }, () =>
			svc.get('/x', { headers: { 'x-request-id': 'r-manual' } }),
		);
		expect(calls[0]?.headers['x-request-id']).toBe('r-manual');
	});

	test('propagate:false keeps the trace headers off external calls', async () => {
		const { fetch, calls } = stub(() => json({}));
		const google = http({ baseURL: 'http://google', fetch, propagate: false });
		await cxt$req.run({ requestId: 'r', userId: 'u' }, () => google.get('/x'));
		expect(calls[0]?.headers['x-request-id']).toBeUndefined();
		expect(calls[0]?.headers['x-user-id']).toBeUndefined();
	});
});

describe('http — JSON in / out', () => {
	test('serialises a plain object body and parses the reply', async () => {
		const { fetch, calls } = stub((call) =>
			json({ echo: JSON.parse(String(call.body)) }),
		);
		const svc = http({ baseURL: 'http://b', fetch });
		const out = await svc.post('/x', { body: { a: 1 } });
		expect(calls[0]?.headers['content-type']).toBe('application/json');
		expect(out).toEqual({ echo: { a: 1 } });
	});

	test('a string body is sent as-is with no content-type added', async () => {
		const { fetch, calls } = stub(() => json({}));
		const svc = http({ baseURL: 'http://b', fetch });
		await svc.post('/x', { body: 'raw' });
		expect(calls[0]?.body).toBe('raw');
		expect(calls[0]?.headers['content-type']).toBeUndefined();
	});

	test('204 resolves to undefined', async () => {
		const { fetch } = stub(() => new Response(null, { status: 204 }));
		const svc = http({ baseURL: 'http://b', fetch });
		expect(await svc.delete('/x')).toBeUndefined();
	});

	test('query params are appended', async () => {
		const { fetch, calls } = stub(() => json({}));
		const svc = http({ baseURL: 'http://b', fetch });
		await svc.get('/search', { query: { q: 'hi', page: 2, skip: undefined } });
		expect(calls[0]?.url).toBe('http://b/search?q=hi&page=2');
	});

	test('non-2xx throws HttpError carrying the parsed body', async () => {
		const { fetch } = stub(() => json({ error: 'nope' }, 422));
		const svc = http({ baseURL: 'http://b', fetch });
		const error = (await svc.get('/x').catch((e) => e)) as HttpError;
		expect(error).toBeInstanceOf(HttpError);
		expect(error.status).toBe(422);
		expect(error.body).toEqual({ error: 'nope' });
	});

	test('send() returns the raw Response, even on a 4xx', async () => {
		const { fetch } = stub(() => json({}, 404));
		const svc = http({ baseURL: 'http://b', fetch });
		const response = await svc.send('GET', '/missing');
		expect(response.status).toBe(404);
	});
});

describe('http — retry', () => {
	test('a GET retries on 5xx, then succeeds', async () => {
		let n = 0;
		const { fetch, calls } = stub(() =>
			++n < 3 ? json({}, 503) : json({ ok: true }),
		);
		const svc = http({ baseURL: 'http://b', fetch });
		const out = await svc.get<{ ok: boolean }>('/x');
		expect(out).toEqual({ ok: true });
		expect(calls).toHaveLength(3);
	});

	test('a POST is not retried by default', async () => {
		const { fetch, calls } = stub(() => json({}, 503));
		const svc = http({ baseURL: 'http://b', fetch });
		await svc.post('/x', { body: {} }).catch(() => {});
		expect(calls).toHaveLength(1);
	});

	test('retries:0 disables retry for a GET', async () => {
		const { fetch, calls } = stub(() => json({}, 500));
		const svc = http({ baseURL: 'http://b', fetch, retries: 0 });
		await svc.get('/x').catch(() => {});
		expect(calls).toHaveLength(1);
	});

	test('a per-call retries opts a POST in', async () => {
		let n = 0;
		const { fetch, calls } = stub(() =>
			++n < 2 ? json({}, 502) : json({ ok: true }),
		);
		const svc = http({ baseURL: 'http://b', fetch });
		const out = await svc.post<{ ok: boolean }>('/x', { body: {}, retries: 3 });
		expect(out).toEqual({ ok: true });
		expect(calls).toHaveLength(2);
	});
});

describe('http — backoff', () => {
	const failing = () => stub(() => json({}, 503));

	test('the default waits 200ms then 400ms between the 3 attempts of a GET', async () => {
		const { fetch, calls } = failing();
		const svc = http({ baseURL: 'http://b', fetch });
		const started = Date.now();
		await svc.get('/x').catch(() => {});
		expect(calls).toHaveLength(3);
		expect(Date.now() - started).toBeGreaterThanOrEqual(550);
	});

	test('a client backoff replaces the default', async () => {
		const { fetch, calls } = failing();
		const svc = http({
			baseURL: 'http://b',
			fetch,
			backoff: { strategy: 'fixed', min: 0, max: 0 },
		});
		const started = Date.now();
		await svc.get('/x').catch(() => {});
		expect(calls).toHaveLength(3);
		expect(Date.now() - started).toBeLessThan(150);
	});

	test('a per-call backoff overrides the client one', async () => {
		const { fetch } = failing();
		const svc = http({
			baseURL: 'http://b',
			fetch,
			backoff: { strategy: 'fixed', min: 0, max: 0 },
		});
		const started = Date.now();
		await svc.get('/x', { backoff: { min: 60, max: 60 } }).catch(() => {});
		expect(Date.now() - started).toBeGreaterThanOrEqual(110);
		expect(Date.now() - started).toBeLessThan(400); // not the 200+400 default
	});

	test('a partial backoff keeps the other default fields', async () => {
		const { fetch, calls } = failing();
		// only min changes: still exponential, still capped at 2s → waits 5, 10
		const svc = http({ baseURL: 'http://b', fetch, backoff: { min: 5 } });
		const started = Date.now();
		await svc.get('/x').catch(() => {});
		expect(calls).toHaveLength(3);
		expect(Date.now() - started).toBeLessThan(150);
	});

	test('an invalid backoff rejects with RangeError', async () => {
		const { fetch } = failing();
		const svc = http({ baseURL: 'http://b', fetch, backoff: { max: 50 } });
		// default min 200 > max 50
		await expect(svc.get('/x')).rejects.toBeInstanceOf(RangeError);
	});
});

describe('http — timeout', () => {
	test('aborts a slow request', async () => {
		const { fetch } = stub(
			() =>
				new Promise<Response>((_resolve, reject) => {
					setTimeout(
						() => reject(new DOMException('aborted', 'AbortError')),
						20,
					);
				}),
		);
		const svc = http({ baseURL: 'http://b', fetch, retries: 0 });
		await expect(svc.get('/slow', { timeout: 10 })).rejects.toThrow();
	});
});

describe('trace$.seed — SAFE_REQUEST_ID_REGEX', () => {
	const withEnv = (value: string | undefined, fn: () => void) => {
		const previous = process.env.SAFE_REQUEST_ID_REGEX;
		if (value === undefined) delete process.env.SAFE_REQUEST_ID_REGEX;
		else process.env.SAFE_REQUEST_ID_REGEX = value;
		try {
			fn();
		} finally {
			if (previous === undefined) delete process.env.SAFE_REQUEST_ID_REGEX;
			else process.env.SAFE_REQUEST_ID_REGEX = previous;
		}
	};
	const inbound = (id: string) =>
		new Request('http://x/', { headers: { 'x-request-id': id } });

	test('default pattern: adopts a safe id, ignores an unsafe one', () => {
		withEnv(undefined, () => {
			expect(trace$.seed(inbound('abc-123'))).toEqual({ requestId: 'abc-123' });
			expect(trace$.seed(inbound('bad id!'))).toBeUndefined();
		});
	});

	test('the env var replaces the pattern', () => {
		withEnv('^req_[0-9]+$', () => {
			expect(trace$.seed(inbound('req_42'))).toEqual({ requestId: 'req_42' });
			expect(trace$.seed(inbound('abc-123'))).toBeUndefined();
		});
	});

	test('an invalid pattern throws, naming the env var', () => {
		withEnv('([unclosed', () => {
			expect(() => trace$.seed(inbound('x'))).toThrow('SAFE_REQUEST_ID_REGEX');
		});
	});
});

describe('http — bodies sent as-is (files, binary)', () => {
	const cases: Array<[string, () => unknown]> = [
		[
			'FormData with a File',
			() => {
				const form = new FormData();
				form.append(
					'upload',
					new File(['hello'], 'a.txt', { type: 'text/plain' }),
				);
				return form;
			},
		],
		['File', () => new File(['hello'], 'a.txt')],
		['Blob', () => new Blob(['hello'])],
		['Uint8Array', () => new Uint8Array([1, 2, 3])],
		['Buffer', () => Buffer.from('hello')],
		['ArrayBuffer', () => new Uint8Array([1, 2, 3]).buffer],
		['URLSearchParams', () => new URLSearchParams({ a: '1' })],
	];

	for (const [name, make] of cases) {
		test(`${name}: passed through unchanged, no JSON content-type`, async () => {
			const body = make();
			const { fetch, calls } = stub(() => json({ ok: true }));
			await http({ baseURL: 'http://b', fetch }).post('/upload', { body });
			expect(calls[0]?.body).toBe(body);
			expect(calls[0]?.headers['content-type']).not.toBe('application/json');
		});
	}

	test('a plain object is still JSON-encoded', async () => {
		const { fetch, calls } = stub(() => json({ ok: true }));
		await http({ baseURL: 'http://b', fetch }).post('/x', { body: { a: 1 } });
		expect(calls[0]?.body).toBe('{"a":1}');
		expect(calls[0]?.headers['content-type']).toBe('application/json');
	});
});

describe('http — retryable', () => {
	const tooMany = () => {
		let n = 0;
		return stub(() => (++n < 2 ? json({}, 429) : json({ ok: true })));
	};
	const fast = { strategy: 'fixed', min: 0, max: 0 } as const;

	test('a 429 is not retried by default', async () => {
		const { fetch, calls } = tooMany();
		await http({ baseURL: 'http://b', fetch, backoff: fast })
			.get('/x')
			.catch(() => {});
		expect(calls).toHaveLength(1);
	});

	test('a client retryable can add 429', async () => {
		const { fetch, calls } = tooMany();
		const svc = http({
			baseURL: 'http://b',
			fetch,
			backoff: fast,
			retryable: (result) =>
				!result.ok || result.data.status >= 500 || result.data.status === 429,
		});
		expect(await svc.get<{ ok: boolean }>('/x')).toEqual({ ok: true });
		expect(calls).toHaveLength(2);
	});

	test('a per-call retryable overrides the client one', async () => {
		const { fetch, calls } = stub(() => json({}, 503));
		const svc = http({ baseURL: 'http://b', fetch, backoff: fast });
		await svc.get('/x', { retryable: () => false }).catch(() => {});
		expect(calls).toHaveLength(1);
	});

	test('retryable does not make a POST retry — retries still decides that', async () => {
		const { fetch, calls } = stub(() => json({}, 503));
		const svc = http({
			baseURL: 'http://b',
			fetch,
			backoff: fast,
			retryable: () => true,
		});
		await svc.post('/x', { body: {} }).catch(() => {});
		expect(calls).toHaveLength(1);
	});
});

describe('http — health', () => {
	test('GETs /health by default; a 2xx is ok with the parsed body', async () => {
		const { fetch, calls } = stub(() => json({ up: true }));
		const svc = http({ baseURL: 'http://svc', fetch });
		expect(await svc.health()).toEqual({ ok: true, data: { up: true } });
		expect(calls[0]?.method).toBe('GET');
		expect(calls[0]?.url).toBe('http://svc/health');
	});

	test('uses the configured path', async () => {
		const { fetch, calls } = stub(() => new Response(null, { status: 204 }));
		const svc = http({ baseURL: 'http://svc', health: '/api/health', fetch });
		expect((await svc.health()).ok).toBe(true);
		expect(calls[0]?.url).toBe('http://svc/api/health');
	});

	test('a non-2xx or network error is { ok: false }, never thrown', async () => {
		const down = http({
			baseURL: 'http://svc',
			retries: 0,
			fetch: stub(() => json({ up: false }, 503)).fetch,
		});
		const bad = await down.health();
		expect(bad.ok).toBe(false);
		expect(!bad.ok && bad.error).toBeInstanceOf(HttpError);

		const broken = http({
			baseURL: 'http://svc',
			retries: 0,
			fetch: (async () => {
				throw new TypeError('fetch failed');
			}) as unknown as typeof fetch,
		});
		expect((await broken.health()).ok).toBe(false);
	});
});

describe('review fixes', () => {
	test('baseURL keeps its own path for leading-slash and relative paths', async () => {
		const seen: string[] = [];
		const fetch = (async (url: string) => {
			seen.push(String(url));
			return new Response('{}', {
				headers: { 'content-type': 'application/json' },
			});
		}) as unknown as typeof globalThis.fetch;
		const svc = http({ baseURL: 'http://b/api/v1', fetch, propagate: false });
		await svc.get('/users');
		await svc.get('users');
		await svc.get('http://other/x');
		expect(seen).toEqual([
			'http://b/api/v1/users',
			'http://b/api/v1/users',
			'http://other/x',
		]);
	});

	test('a non-JSON error body under a JSON content-type still throws HttpError', async () => {
		const fetch = (async () =>
			new Response('<html>bad gateway</html>', {
				status: 502,
				headers: { 'content-type': 'application/json' },
			})) as unknown as typeof globalThis.fetch;
		const svc = http({
			baseURL: 'http://b',
			fetch,
			retries: 0,
			propagate: false,
		});
		const error = (await svc.get('/x').catch((e: unknown) => e)) as HttpError;
		expect(error).toBeInstanceOf(HttpError);
		expect(error.body).toBe('<html>bad gateway</html>');
	});
});

describe('review/hardening fixes', () => {
	const encoder = new TextEncoder();

	/** A server that sends headers at once and then never finishes the body. */
	const stalling = () =>
		Bun.serve({
			port: 0,
			fetch: () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(encoder.encode('{"a":'));
						},
					}),
					{ headers: { 'content-type': 'application/json' } },
				),
		});

	test('the timeout covers a body that stalls after the headers', async () => {
		const server = stalling();
		try {
			const svc = http({
				baseURL: `http://localhost:${server.port}`,
				timeout: 150,
				retries: 0,
			});
			const started = Date.now();
			const error = await svc.get('/x').catch((e: unknown) => e);
			expect((error as Error).name).toBe('TimeoutError');
			expect(Date.now() - started).toBeLessThan(1_500);
		} finally {
			server.stop(true);
		}
	});

	test('the caller signal aborts a stalled body read', async () => {
		const server = stalling();
		try {
			const svc = http({ baseURL: `http://localhost:${server.port}` });
			const controller = new AbortController();
			setTimeout(() => controller.abort(new Error('caller gave up')), 100);
			const error = await svc
				.get('/x', { signal: controller.signal, timeout: 0 })
				.catch((e: unknown) => e);
			expect((error as Error).message).toBe('caller gave up');
		} finally {
			server.stop(true);
		}
	});

	test('send(): the caller signal still aborts the body after send resolves', async () => {
		const server = stalling();
		try {
			const svc = http({ baseURL: `http://localhost:${server.port}` });
			const controller = new AbortController();
			const response = await svc.send('GET', '/x', {
				signal: controller.signal,
			});
			setTimeout(() => controller.abort(new Error('stop reading')), 50);
			const error = await response.text().catch((e: unknown) => e);
			expect((error as Error).message).toBe('stop reading');
		} finally {
			server.stop(true);
		}
	});

	describe('redirects', () => {
		let seen: Record<string, string> = {};
		const target = Bun.serve({
			port: 0,
			fetch(req) {
				seen = Object.fromEntries(req.headers);
				return Response.json({ method: req.method });
			},
		});
		// localhost vs 127.0.0.1: same machine, different origin.
		const other = `http://127.0.0.1:${target.port}`;
		const origin = Bun.serve({
			port: 0,
			fetch(req) {
				const { pathname } = new URL(req.url);
				if (pathname === '/away') return Response.redirect(`${other}/x`, 302);
				if (pathname === '/home') return Response.redirect('/landed', 307);
				if (pathname === '/see-other') {
					return Response.redirect(`${other}/x`, 303);
				}
				seen = Object.fromEntries(req.headers);
				return Response.json({ method: req.method });
			},
		});
		const base = `http://localhost:${origin.port}`;
		const secretHeaders = {
			authorization: 'Bearer T',
			'x-api-key': 'K',
			cookie: 'c=1',
			'x-tenant': 't1',
			accept: 'application/json',
		};

		test('a cross-origin redirect drops credentials and trace headers', async () => {
			const svc = http({ baseURL: base, headers: secretHeaders });
			await cxt$req.run({ requestId: 'r-1', userId: 'u-1' }, () =>
				svc.get('/away'),
			);
			expect(seen.host).toBe(`127.0.0.1:${target.port}`);
			for (const name of [
				'authorization',
				'x-api-key',
				'cookie',
				'x-tenant',
				'x-request-id',
				'x-user-id',
			]) {
				expect(seen[name]).toBeUndefined();
			}
			expect(seen.accept).toBe('application/json');
		});

		test('a same-origin redirect keeps every header', async () => {
			const svc = http({ baseURL: base, headers: secretHeaders });
			await cxt$req.run({ requestId: 'r-2' }, () => svc.get('/home'));
			expect(seen['x-api-key']).toBe('K');
			expect(seen.authorization).toBe('Bearer T');
			expect(seen['x-request-id']).toBe('r-2');
		});

		test('303 after a POST continues as a GET without the body', async () => {
			const svc = http({ baseURL: base });
			const out = await svc.post<{ method: string }>('/see-other', {
				body: { a: 1 },
			});
			expect(out.method).toBe('GET');
			expect(seen['content-type']).toBeUndefined();
		});

		test('servers stop', () => {
			origin.stop(true);
			target.stop(true);
		});
	});

	test('trace headers go only to the baseURL origin by default', async () => {
		const { fetch, calls } = stub(() => json({}));
		const svc = http({ baseURL: 'http://internal', fetch });
		const everywhere = http({ fetch, propagate: true });
		const noBase = http({ fetch });
		await cxt$req.run({ requestId: 'r', userId: 'u' }, async () => {
			await svc.get('/x');
			await svc.get('https://api.third-party.example/v1');
			await everywhere.get('https://api.third-party.example/v1');
			await noBase.get('https://api.third-party.example/v1');
		});
		expect(calls.map((c) => c.headers['x-request-id'])).toEqual([
			'r',
			undefined,
			'r',
			undefined,
		]);
		expect(calls[1]?.headers['x-user-id']).toBeUndefined();
	});

	test('a retryable that reads the body still retries', async () => {
		let n = 0;
		const { fetch, calls } = stub(() =>
			++n < 2 ? json({ e: 1 }, 503) : json({ ok: true }),
		);
		const svc = http({
			baseURL: 'http://b',
			fetch,
			backoff: { strategy: 'fixed', min: 0, max: 0 },
			retryable: async (result) => {
				if (!result.ok) return true;
				await result.data.text();
				return result.data.status >= 500;
			},
		});
		expect(await svc.get<{ ok: boolean }>('/x')).toEqual({ ok: true });
		expect(calls).toHaveLength(2);

		// and the raw send() path, where the body is a live stream
		n = 0;
		const response = await svc.send('GET', '/x');
		expect(response.status).toBe(200);
	});

	test('a retryable that reads the final body does not break parsing', async () => {
		const { fetch } = stub(() => json({ ok: true }));
		const svc = http({
			baseURL: 'http://b',
			fetch,
			retryable: async (result) => {
				if (result.ok) await result.data.text();
				return false;
			},
		});
		expect(await svc.get<{ ok: boolean }>('/x')).toEqual({ ok: true });
	});

	test('a ReadableStream body is sent once, never retried', async () => {
		const { fetch, calls } = stub(() => json({}, 503));
		const svc = http({
			baseURL: 'http://b',
			fetch,
			backoff: { strategy: 'fixed', min: 0, max: 0 },
		});
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(encoder.encode('payload'));
				controller.close();
			},
		});
		const error = await svc.put('/x', { body }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(HttpError);
		expect((error as HttpError).status).toBe(503);
		expect(calls).toHaveLength(1);
	});

	test('path resolution: colons, climbing out, base query', async () => {
		const { fetch, calls } = stub(() => json({}));
		const svc = http({ baseURL: 'http://b/api/v1', fetch });
		await svc.get('items:batchGet');
		await svc.get('//evil.example/x');
		await svc.get('\\\\evil.example/x');
		expect(calls.map((c) => c.url)).toEqual([
			'http://b/api/v1/items:batchGet',
			'http://b/api/v1/evil.example/x',
			'http://b/api/v1/evil.example/x',
		]);
		for (const path of ['../admin', '/users/../../x', '%2e%2e/admin']) {
			await expect(svc.get(path)).rejects.toThrow('resolves outside baseURL');
		}

		const keyed = http({ baseURL: 'http://b/api?key=abc', fetch });
		await keyed.get('/users', { query: { page: 2 } });
		expect(calls.at(-1)?.url).toBe('http://b/api/users?key=abc&page=2');
	});

	test('HttpError message leaves out the query and credentials', async () => {
		const fetch = (async (url: string) => {
			const response = new Response('nope', { status: 401 });
			Object.defineProperty(response, 'url', { value: url });
			return response;
		}) as unknown as typeof globalThis.fetch;
		const svc = http({ fetch });
		const error = (await svc
			.get('https://user:pw@x.example/a', { query: { api_key: 'SECRET' } })
			.catch((e: unknown) => e)) as HttpError;
		expect(error.message).toContain('https://x.example/a');
		expect(error.message).not.toContain('SECRET');
		expect(error.message).not.toContain('pw');
	});

	test('health(): one attempt and a short timeout by default', async () => {
		let n = 0;
		const hanging = (async (_url: string, init: RequestInit) => {
			n++;
			return new Promise<Response>((_resolve, reject) => {
				init.signal?.addEventListener('abort', () =>
					reject(init.signal?.reason),
				);
			});
		}) as unknown as typeof globalThis.fetch;
		const svc = http({ baseURL: 'http://svc', fetch: hanging, timeout: 50 });
		const started = Date.now();
		expect((await svc.health()).ok).toBe(false);
		expect(n).toBe(1);
		expect(Date.now() - started).toBeLessThan(500);

		// a 503 is not retried either
		const { fetch, calls } = stub(() => json({}, 503));
		expect((await http({ baseURL: 'http://svc', fetch }).health()).ok).toBe(
			false,
		);
		expect(calls).toHaveLength(1);
	});

	test('a GET without a timeout option gets the 30s default', async () => {
		let signal: AbortSignal | undefined;
		const fetch = (async (_url: string, init: RequestInit) => {
			signal = init.signal ?? undefined;
			return json({});
		}) as unknown as typeof globalThis.fetch;
		const realSetTimeout = globalThis.setTimeout;
		const delays: number[] = [];
		globalThis.setTimeout = ((fn: () => void, ms?: number) => {
			delays.push(ms ?? 0);
			return realSetTimeout(fn, ms);
		}) as typeof setTimeout;
		try {
			await http({ baseURL: 'http://b', fetch }).get('/x');
		} finally {
			globalThis.setTimeout = realSetTimeout;
		}
		expect(signal).toBeDefined();
		expect(delays).toContain(30_000);
	});
});

describe('review round 2', () => {
	test('a status past 599 ends as an HttpError, and is not retried', async () => {
		let hits = 0;
		const server = createServer((socket) => {
			socket.once('data', () => {
				hits++;
				socket.end(
					'HTTP/1.1 999 Weird\r\ncontent-type: text/plain\r\ncontent-length: 2\r\n\r\nno',
				);
			});
		});
		await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
		const { port } = server.address() as AddressInfo;
		try {
			const svc = http({
				baseURL: `http://127.0.0.1:${port}`,
				backoff: { min: 1, max: 1 },
			});
			const error = await svc.get('/x').catch((e: unknown) => e);
			expect(error).toBeInstanceOf(HttpError);
			expect((error as HttpError).status).toBe(999);
			expect((error as HttpError).body).toBe('no');
			expect(hits).toBe(1);
			expect((await svc.send('GET', '/x')).status).toBe(999);
		} finally {
			server.close();
		}
	});

	test('a redirect loop fails once, without retries', async () => {
		const { fetch, calls } = stub(
			() => new Response(null, { status: 302, headers: { location: '/loop' } }),
		);
		const svc = http({
			baseURL: 'http://svc',
			fetch,
			backoff: { min: 1, max: 1 },
		});
		await expect(svc.get('/loop')).rejects.toThrow(TypeError);
		expect(calls).toHaveLength(21);
	});

	test('health(): an option passed as undefined keeps the probe default', async () => {
		const { fetch, calls } = stub(() => json({}, 503));
		const svc = http({
			baseURL: 'http://svc',
			fetch,
			backoff: { min: 1, max: 1 },
		});
		const out = await svc.health({ retries: undefined, timeout: undefined });
		expect(out.ok).toBe(false);
		expect(calls).toHaveLength(1);
	});
});
