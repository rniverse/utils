import { pino } from 'pino';
import pretty from 'pino-pretty';
import { MASK_CENSOR } from '../enum/mask.enum';
import type { LoggerOptions } from '../type/logger.type';
import { cxt$req } from './context';
import { environment } from './env';
import { secrets } from './sanitize';

export type { LoggerOptions } from '../type/logger.type';

// Pretty + synchronous output is for local dev and tests only — in production it
// blocks the event loop per line and pino-pretty is not built for it. Elsewhere
// we emit newline-delimited JSON (pino's default) and let the platform render it.
//
// A terminal (`isTTY`) only switches to pretty outside production: `docker run
// -t` gives a production container a TTY, and its logs must stay JSON.
const __pretty = (): boolean => {
	const forced = environment.get('LOG_PRETTY');
	if (forced === 'true') return true;
	if (forced === 'false') return false;
	const env = environment.get('NODE_ENV');
	if (env === 'test') return true;
	return env !== 'production' && Boolean(process.stdout?.isTTY);
};

// A `log` level between debug (20) and info (30) — call it via `log.log(...)`.
const customLevels = { log: 25 };

const lf = (key: string, label?: string) =>
	`{if ${key}}${label ?? key}:{${key}} - {end}`;
const mlf = (keys: string[]) =>
	keys
		.map((k) => {
			const [key, label] = k.split(',');
			return lf(key ?? k, label ?? k);
		})
		.join('');

// Keep secrets out of the logs even when a whole request / user / config object
// is passed. Two layers:
//
// 1. `__scrub` (pino's `formatters.log`) walks the logged object — plain
//    objects and arrays, at any depth — and masks every key whose name matches
//    a secret case-insensitively (`X-API-KEY`, `Set-Cookie`, `API_KEY`), the
//    same rule `mask()` uses. Class instances (an Error, a Request, a model) are
//    left for pino's serializers, which run after this and expect the original.
// 2. pino's own `redact` paths, for what layer 1 doesn't see: child-logger
//    bindings and class instances, at the top level and two levels down, in
//    the common spellings of each name.
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** Characters pino's path parser can't take even bracket-quoted. */
const UNQUOTABLE = /["[\]\\]/;

/** A redact path segment: bare for an identifier, bracket-quoted otherwise. */
const __segment = (prop: string) =>
	IDENTIFIER.test(prop) ? `.${prop}` : `[${JSON.stringify(prop)}]`;

/** `x-api-key` -> `X-Api-Key`, `api_key` -> `Api_Key`. */
const __title = (prop: string) =>
	prop
		.toLowerCase()
		.replace(
			/(^|[-_])([a-z])/g,
			(_, sep: string, ch: string) => `${sep}${ch.toUpperCase()}`,
		);

/**
 * pino matches redact paths exactly, so each secret is listed as written,
 * lower-cased, upper-cased, capitalised and Title-Cased (`x-api-key`,
 * `X-API-KEY`, `X-api-key`, `X-Api-Key`), at the top level and two levels
 * down. A name like `x-api-key` is bracket-quoted; as a bare segment pino
 * refuses the whole path list. A name pino can't parse at all (one with a `"`)
 * is left to `__scrub` instead of crashing the logger — and with it every
 * module that imports `log`.
 */
const __paths = (props: string[]): string[] => {
	const skipped = props.filter((prop) => UNQUOTABLE.test(prop));
	if (skipped.length) {
		console.warn(
			`@rniverse/utils logger: ${JSON.stringify(skipped)} can't be a pino redact path; masked by key match only`,
		);
	}
	const names = new Set(
		props
			.filter((prop) => !UNQUOTABLE.test(prop))
			.flatMap((prop) => [
				prop,
				prop.toLowerCase(),
				prop.toUpperCase(),
				prop.charAt(0).toUpperCase() + prop.slice(1),
				__title(prop),
			]),
	);
	return [...names].flatMap((name) => {
		const segment = __segment(name);
		const top = segment.startsWith('.') ? segment.slice(1) : segment;
		return [top, `*${segment}`, `*.*${segment}`];
	});
};

/** How deep `__scrub` looks; past it the rest is logged as is. */
const SCRUB_DEPTH = 32;

const __plain = (value: unknown): value is Record<string, unknown> => {
	if (typeof value !== 'object' || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

/**
 * Mask `hide` keys (lower-cased) in plain objects and arrays at any depth.
 * Copy-on-write: an object with nothing to mask is returned as is, so a log
 * call with no secrets allocates nothing. A cycle is left for pino's safe
 * stringify to mark.
 */
const __scrub = (
	value: unknown,
	hide: Set<string>,
	depth = 0,
	ancestors: WeakSet<object> = new WeakSet(),
): unknown => {
	if (depth > SCRUB_DEPTH) return value;
	const array = Array.isArray(value);
	if (!array && !__plain(value)) return value;
	const node = value as object;
	if (ancestors.has(node)) return value;
	ancestors.add(node);
	try {
		if (array) {
			let out: unknown[] | undefined;
			(value as unknown[]).forEach((item, i) => {
				const next = __scrub(item, hide, depth + 1, ancestors);
				if (next === item) return;
				out ??= [...(value as unknown[])];
				out[i] = next;
			});
			return out ?? value;
		}
		let out: Record<string, unknown> | undefined;
		for (const [key, item] of Object.entries(node)) {
			const next = hide.has(key.toLowerCase())
				? MASK_CENSOR
				: __scrub(item, hide, depth + 1, ancestors);
			if (next === item) continue;
			out ??= { ...(node as Record<string, unknown>) };
			// defineProperty, so a `__proto__` key stays a key.
			Object.defineProperty(out, key, {
				value: next,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		return out ?? value;
	} finally {
		ancestors.delete(node);
	}
};

const __stream = (destination: LoggerOptions['destination']) =>
	pretty({
		colorize: !destination,
		translateTime: 'yyyy-mm-dd HH:MM:ss l',
		sync: true,
		customLevels: 'log:25',
		messageFormat: `${mlf(['reqId', 'userId'])}{msg}`,
		ignore: 'reqId,userId,pid,hostname',
		...(destination ? { destination } : {}),
	});

/**
 * A pino logger. Every option falls back to its env var, then a built-in
 * default — env is read when this is called, so `log` (created at import)
 * sees the env as it was then.
 */
export const createLogger = (options: LoggerOptions = {}) => {
	const props = options.redact ?? secrets();
	const hide = new Set(props.map((prop) => prop.toLowerCase()));
	const settings = {
		level: options.level ?? environment.get('LOG_LEVEL', 'info'),
		customLevels,
		redact: {
			paths: __paths(props),
			censor: MASK_CENSOR,
		},
		formatters: {
			log: (object: Record<string, unknown>) =>
				__scrub(object, hide) as Record<string, unknown>,
		},
		mixin() {
			return {
				reqId: cxt$req.get('requestId'),
				userId: cxt$req.get('userId'),
			};
		},
	};
	const readable = options.pretty ?? __pretty();
	if (readable) return pino(settings, __stream(options.destination));
	return options.destination
		? pino(settings, options.destination)
		: pino(settings);
};

export const log = createLogger();
