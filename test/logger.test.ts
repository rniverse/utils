import { describe, expect, test } from 'bun:test';
import { Writable } from 'node:stream';
import { createLogger, HttpError, log, random, ulid } from '@utils';
import { cxt$req } from '@utils/context';
import { uuid } from '@utils/id';

describe('Logger', () => {
	test('should be defined', () => {
		expect(log).toBeDefined();
		expect(typeof log.info).toBe('function');
		expect(typeof log.error).toBe('function');
		expect(typeof log.warn).toBe('function');
		expect(typeof log.debug).toBe('function');
	});

	test('should include request ID in mixin when context is set', () => {
		let _logOutput: any = null;

		// Create a custom logger that captures output
		const testLogger = log.child({
			// Override write to capture
			write: (chunk: any) => {
				_logOutput = chunk;
			},
		});

		cxt$req.run({ requestId: uuid.generate() }, () => {
			const requestId = cxt$req.requestId();
			testLogger.info('test message');

			// Check that mixin is called and returns requestId
			expect(requestId).toBeTruthy();
			expect(typeof requestId).toBe('string');
		});
	});

	test('should not include request ID when context is not set', () => {
		const requestId = cxt$req.requestId();
		expect(requestId).toBeUndefined();
	});

	test('should have correct log levels', () => {
		expect(log.level).toBeDefined();
	});

	test('should support child loggers', () => {
		const childLogger = log.child({ module: 'test' });
		expect(childLogger).toBeDefined();
		expect(typeof childLogger.info).toBe('function');
	});

	test('should handle multiple log calls with same request context', () => {
		cxt$req.run({ requestId: uuid.generate() }, () => {
			const id1 = cxt$req.requestId();
			log.info('first log');
			const id2 = cxt$req.requestId();
			log.info('second log');

			expect(id1).toBe(id2);
		});
	});

	test('should isolate request IDs across concurrent contexts', async () => {
		const sleep = (ms: number) =>
			new Promise((resolve) => setTimeout(resolve, ms));

		const work = () =>
			cxt$req.run({ requestId: uuid.generate() }, async () => {
				const mine = cxt$req.requestId();
				cxt$req.set('userId', ulid.generate());
				log.info('inside work: %s', mine);
				await sleep(10 * random.int(1, 3));
				log.info('after sleep: %s', cxt$req.requestId());
				expect(cxt$req.requestId()).toBe(mine);
			});

		await Promise.all([work(), work(), work()]);
	});
	test('should support structured logging', () => {
		const data = { userId: 123, action: 'login' };
		expect(() => log.info(data, 'user action')).not.toThrow();
	});

	test('should support error logging', () => {
		const error = new Error('test error');
		expect(() => log.error(error, 'error occurred')).not.toThrow();
	});

	test('should handle undefined and null values', () => {
		expect(() => log.info(undefined as any)).not.toThrow();
		expect(() => log.info(null as any)).not.toThrow();
	});
});

describe('createLogger options', () => {
	/** A destination that collects each written line. */
	const sink = () => {
		const lines: string[] = [];
		const destination = new Writable({
			write(chunk, _encoding, callback) {
				lines.push(String(chunk));
				callback();
			},
		});
		return { lines, destination };
	};
	const json = (lines: string[]) => lines.map((line) => JSON.parse(line));

	test('level option wins; below-level lines are dropped', () => {
		const { lines, destination } = sink();
		const logger = createLogger({ level: 'warn', pretty: false, destination });
		logger.info('hidden');
		logger.warn('shown');
		expect(json(lines).map((l) => l.msg)).toEqual(['shown']);
	});

	test('level falls back to LOG_LEVEL', () => {
		const previous = process.env.LOG_LEVEL;
		process.env.LOG_LEVEL = 'error';
		try {
			expect(createLogger({ pretty: false }).level).toBe('error');
		} finally {
			if (previous === undefined) delete process.env.LOG_LEVEL;
			else process.env.LOG_LEVEL = previous;
		}
	});

	test('default redaction masks secrets at the top level and two levels deep', () => {
		const { lines, destination } = sink();
		const logger = createLogger({ level: 'info', pretty: false, destination });
		logger.info(
			{
				password: 'p',
				user: { accessToken: 'a', name: 'x' },
				req: { headers: { cookie: 'c', host: 'h' } },
			},
			'm',
		);
		const [line] = json(lines);
		expect(line.password).toBe('***');
		expect(line.user).toEqual({ accessToken: '***', name: 'x' });
		expect(line.req.headers).toEqual({ cookie: '***', host: 'h' });
	});

	test('redact option replaces the list', () => {
		const { lines, destination } = sink();
		const logger = createLogger({
			level: 'info',
			pretty: false,
			redact: ['apiKey'],
			destination,
		});
		logger.info({ apiKey: 'k', password: 'p' }, 'm');
		const [line] = json(lines);
		expect(line.apiKey).toBe('***');
		expect(line.password).toBe('p');
	});

	test('redaction falls back to MASK_PROPS', () => {
		const previous = process.env.MASK_PROPS;
		process.env.MASK_PROPS = 'pin';
		try {
			const { lines, destination } = sink();
			const logger = createLogger({
				level: 'info',
				pretty: false,
				destination,
			});
			logger.info({ pin: 1234, password: 'p' }, 'm');
			const [line] = json(lines);
			expect(line.pin).toBe('***');
			expect(line.password).toBe('p');
		} finally {
			if (previous === undefined) delete process.env.MASK_PROPS;
			else process.env.MASK_PROPS = previous;
		}
	});

	test('pretty: false writes JSON, pretty: true writes readable text', () => {
		const plain = sink();
		createLogger({
			level: 'info',
			pretty: false,
			destination: plain.destination,
		}).info('hello');
		expect(() => JSON.parse(plain.lines[0] ?? '')).not.toThrow();

		const readable = sink();
		createLogger({
			level: 'info',
			pretty: true,
			destination: readable.destination,
		}).info('hello');
		const text = readable.lines.join('');
		expect(text).toContain('hello');
		expect(() => JSON.parse(text)).toThrow();
	});
});

describe('logger redaction (review/hardening)', () => {
	const sink = () => {
		const lines: string[] = [];
		const destination = new Writable({
			write(chunk, _encoding, callback) {
				lines.push(String(chunk));
				callback();
			},
		});
		return { lines, destination };
	};
	const json = (lines: string[]) => lines.map((line) => JSON.parse(line));

	test('secret names match in any case, at any depth, like mask()', () => {
		const { lines, destination } = sink();
		const logger = createLogger({ level: 'info', pretty: false, destination });
		logger.info(
			{
				headers: { 'X-Api-Key': 'k1', 'Set-Cookie': 's1', 'X-API-KEY': 'k2' },
				env: { API_KEY: 'k3', CLIENT_SECRET: 'k4' },
				oauth: {
					access_token: 'at',
					refresh_token: 'rt',
					id_token: 'it',
					client_secret: 'cs',
				},
				a: { b: { c: { password: 'deep3', keep: 1 } } },
				list: [{ password: 'inarr' }],
			},
			'm',
		);
		const [line] = json(lines);
		expect(line.headers).toEqual({
			'X-Api-Key': '***',
			'Set-Cookie': '***',
			'X-API-KEY': '***',
		});
		expect(line.env).toEqual({ API_KEY: '***', CLIENT_SECRET: '***' });
		expect(Object.values(line.oauth)).toEqual(['***', '***', '***', '***']);
		expect(line.a.b.c).toEqual({ password: '***', keep: 1 });
		expect(line.list).toEqual([{ password: '***' }]);
	});

	test('child bindings and class instances are masked', () => {
		const { lines, destination } = sink();
		class Req {
			headers = { 'X-API-KEY': 'k', host: 'h' };
		}
		const logger = createLogger({ level: 'info', pretty: false, destination });
		logger.child({ Authorization: 'Bearer x' }).info({ req: new Req() }, 'm');
		const [line] = json(lines);
		expect(line.Authorization).toBe('***');
		expect(line.req.headers).toEqual({ 'X-API-KEY': '***', host: 'h' });
	});

	test('the logged object is not mutated', () => {
		const { destination } = sink();
		const logger = createLogger({ level: 'info', pretty: false, destination });
		const input = { nested: { password: 'p' } };
		logger.info(input, 'm');
		expect(input.nested.password).toBe('p');
	});

	test('a secret name pino cannot parse is masked instead of crashing', () => {
		const { lines, destination } = sink();
		const warn = console.warn;
		console.warn = () => {};
		try {
			const logger = createLogger({
				level: 'info',
				pretty: false,
				redact: ['a"b', 'x[0]', 'password'],
				destination,
			});
			logger.info({ 'a"b': 1, 'x[0]': 2, password: 'p', ok: 3 }, 'm');
			const [line] = json(lines);
			expect(line).toMatchObject({
				'a"b': '***',
				'x[0]': '***',
				password: '***',
				ok: 3,
			});
		} finally {
			console.warn = warn;
		}
	});

	test('an Error is still serialised by pino', () => {
		const { lines, destination } = sink();
		const logger = createLogger({ level: 'info', pretty: false, destination });
		logger.error({ err: new Error('boom'), password: 'p' }, 'failed');
		const [line] = json(lines);
		expect(line.err.message).toBe('boom');
		expect(line.password).toBe('***');
	});

	test('a terminal does not switch production logs to pretty', () => {
		const saved = {
			NODE_ENV: process.env.NODE_ENV,
			LOG_PRETTY: process.env.LOG_PRETTY,
			isTTY: process.stdout.isTTY,
		};
		process.env.NODE_ENV = 'production';
		delete process.env.LOG_PRETTY;
		Object.defineProperty(process.stdout, 'isTTY', {
			value: true,
			configurable: true,
		});
		try {
			const { lines, destination } = sink();
			createLogger({ level: 'info', destination }).info('hello');
			expect(() => JSON.parse(lines[0] ?? '')).not.toThrow();
		} finally {
			process.env.NODE_ENV = saved.NODE_ENV;
			if (saved.LOG_PRETTY === undefined) delete process.env.LOG_PRETTY;
			else process.env.LOG_PRETTY = saved.LOG_PRETTY;
			Object.defineProperty(process.stdout, 'isTTY', {
				value: saved.isTTY,
				configurable: true,
			});
		}
	});
});

describe('logger masking without redact paths (review round 2)', () => {
	const sink = () => {
		const lines: string[] = [];
		const destination = new Writable({
			write(chunk, _encoding, callback) {
				lines.push(String(chunk));
				callback();
			},
		});
		const logger = createLogger({ level: 'info', pretty: false, destination });
		const parsed = () => lines.map((line) => JSON.parse(line));
		return { logger, parsed };
	};

	test('a secret deep inside a class instance is masked', () => {
		const { logger, parsed } = sink();
		class Config {
			db = { pool: { auth: { password: 'deep', user: 'u' } } };
		}
		const config = new Config();
		logger.info({ config }, 'm');
		expect(parsed()[0].config.db.pool.auth).toEqual({
			password: '***',
			user: 'u',
		});
		expect(config.db.pool.auth.password).toBe('deep');
	});

	test('an HttpError body is masked at any depth; err still serialises', () => {
		const { logger, parsed } = sink();
		const response = new Response(null, { status: 401 });
		const err = new HttpError(response, {
			error: { detail: { access_token: 'at', reason: 'expired' } },
		});
		logger.error({ err, other: err }, 'failed');
		const [line] = parsed();
		expect(line.err.type).toBe('HttpError');
		expect(line.err.message).toContain('401');
		expect(typeof line.err.stack).toBe('string');
		expect(line.err.body.error.detail).toEqual({
			access_token: '***',
			reason: 'expired',
		});
		expect(line.other.body.error.detail.access_token).toBe('***');
		// the thrown error itself is not touched
		expect(
			(err.body as { error: { detail: { access_token: string } } }).error.detail
				.access_token,
		).toBe('at');
	});

	test('a logged Error with secrets keeps its class for instanceof checks', () => {
		const { logger, parsed } = sink();
		const error = Object.assign(new TypeError('bad'), { token: 't' });
		logger.error(error);
		const [line] = parsed();
		expect(line.err.type).toBe('TypeError');
		expect(line.err.token).toBe('***');
		expect(line.msg).toBe('bad');
	});

	test('an Error getter and aggregated errors are masked too', () => {
		const { logger, parsed } = sink();
		const error = new Error('outer', { cause: new Error('inner') });
		Object.defineProperty(error, 'secret', {
			get: () => 's',
			enumerable: true,
		});
		logger.error({ err: error }, 'failed');
		logger.error(
			new AggregateError(
				[Object.assign(new Error('one'), { password: 'p' })],
				'many',
			),
		);
		const [first, second] = parsed();
		expect(first.err.secret).toBe('***');
		expect(first.err.message).toBe('outer: inner');
		expect(second.err.aggregateErrors[0].password).toBe('***');
		expect(second.err.aggregateErrors[0].message).toBe('one');
		expect(Object.getOwnPropertyDescriptor(error, 'secret')?.get).toBeDefined();
	});

	test('grandchild bindings and setBindings are masked', () => {
		const { logger, parsed } = sink();
		const child = logger.child({ service: 's' });
		const grandchild = child.child({ headers: { Cookie: 'c', host: 'h' } });
		grandchild.info('a');
		child.setBindings({ apiKey: 'k' });
		child.info('b');
		const [a, b] = parsed();
		expect(a.headers).toEqual({ Cookie: '***', host: 'h' });
		expect(a.service).toBe('s');
		expect(b.apiKey).toBe('***');
	});

	test('value objects are logged as their JSON form; a model is masked', () => {
		const { logger, parsed } = sink();
		class ObjectIdLike {
			readonly _bsontype = 'ObjectId';
			toJSON() {
				return 'abc';
			}
		}
		class Model {
			toJSON() {
				return { name: 'n', password: 'p' };
			}
		}
		logger.info({ id: new ObjectIdLike(), user: new Model() }, 'm');
		const [line] = parsed();
		expect(line.id).toBe('abc');
		expect(line.user).toEqual({ name: 'n', password: '***' });
	});

	test('a shared object is masked everywhere it appears', () => {
		const { logger, parsed } = sink();
		const shared = { token: 't' };
		logger.info({ a: shared, b: [shared, { c: shared }] }, 'm');
		const [line] = parsed();
		expect(line.a.token).toBe('***');
		expect(line.b[0].token).toBe('***');
		expect(line.b[1].c.token).toBe('***');
	});
});

describe('logger cycles (review round 2)', () => {
	test('a cycle back to a masked object never prints its secret', () => {
		const lines: string[] = [];
		const destination = new Writable({
			write(chunk, _encoding, callback) {
				lines.push(String(chunk));
				callback();
			},
		});
		const logger = createLogger({ level: 'info', pretty: false, destination });
		const node: Record<string, unknown> = { password: 'p', name: 'n' };
		node.self = node;
		logger.info({ node }, 'm');
		expect(lines[0]).not.toContain('"p"');
		const [line] = lines.map((l) => JSON.parse(l));
		expect(line.node).toEqual({
			password: '***',
			name: 'n',
			self: '[Circular]',
		});
	});
});
