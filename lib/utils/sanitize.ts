// lib/utils/sanitize.ts

import { MASK_CENSOR, MASK_PROPS } from '../enum/mask.enum';
import { environment } from './env';

/**
 * Secret property names: the `MASK_PROPS` env var (comma-separated) when set,
 * else the built-in `MASK_PROPS` list. The env var replaces the list — it
 * doesn't add to it. Read on every call, so the logger and `sanitize`/`mask`
 * always agree.
 */
export function secrets(): string[] {
	const raw = environment.get('MASK_PROPS');
	if (!raw) return [...MASK_PROPS];
	return raw
		.split(',')
		.map((prop) => prop.trim())
		.filter(Boolean);
}

/** Built-ins that are values, never bags of properties. */
const VALUE_TYPES = [
	Date,
	RegExp,
	URL,
	URLSearchParams,
	Map,
	Set,
	WeakMap,
	WeakSet,
	Promise,
	Error,
	ArrayBuffer,
	Blob,
	Headers,
	FormData,
	Request,
	Response,
	ReadableStream,
	Boolean,
	Number,
	String,
].filter((type) => typeof type === 'function');

/**
 * Whether a walk (`sanitize`, `mask`, `cleanup`) should look inside `value`:
 * any non-array object — plain, `Object.create(proto)` or a class instance —
 * except the built-in value types (Date, RegExp, URL, Map, Set, Error,
 * ArrayBuffer and its views such as Buffer, Blob, Headers, …), which are kept
 * as is. Walking a Date with `Object.entries` turned it into `{}`; skipping
 * class instances let `mask(new User(...))` return the password in clear.
 */
export function isWalkable(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false;
	if (Array.isArray(value) || ArrayBuffer.isView(value)) return false;
	if (
		typeof SharedArrayBuffer === 'function' &&
		value instanceof SharedArrayBuffer
	) {
		return false;
	}
	return !VALUE_TYPES.some((type) => value instanceof type);
}

/** What a deep walk puts where an object contains itself. */
const CIRCULAR = '[Circular]';

/** Secret names match case-insensitively: `Authorization` is `authorization`. */
const keySet = (keys: string[]) => new Set(keys.map((k) => k.toLowerCase()));

/** An own, enumerable data property — even for the key `__proto__`. */
const __define = (target: object, key: string, value: unknown) =>
	Object.defineProperty(target, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});

const DROP = Symbol('drop');

/**
 * Copy `root`, deciding per key with `decide`: `DROP` leaves the key out, an
 * object `{ value }` replaces it, `undefined` keeps it (walked when `deep`).
 * Arrays are always mapped. A cycle becomes `'[Circular]'` instead of
 * overflowing the stack. The output is a plain object built with own
 * properties, so a `__proto__` key (from `JSON.parse`) stays a key and never
 * becomes the copy's prototype.
 */
function __rebuild(
	root: unknown,
	deep: boolean,
	decide: (key: string) => typeof DROP | { value: unknown } | undefined,
): unknown {
	const ancestors = new WeakSet<object>();

	const walk = (value: unknown): unknown => {
		const array = Array.isArray(value);
		if (!array && !isWalkable(value)) return value;
		const node = value as object;
		if (ancestors.has(node)) return CIRCULAR;
		ancestors.add(node);
		try {
			if (array) return (value as unknown[]).map(walk);
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(node)) {
				const decided = decide(k);
				if (decided === DROP) continue;
				__define(out, k, decided ? decided.value : deep ? walk(v) : v);
			}
			return out;
		} finally {
			ancestors.delete(node);
		}
	};

	return walk(root);
}

/**
 * Drop the given keys from an object. Shallow by default; pass `{ deep: true }`
 * to strip matching keys anywhere in a nested structure.
 *
 * Plain objects and class instances are copied into plain objects (own
 * enumerable properties only); built-in values such as Date or Buffer are
 * kept as is. See `isWalkable`.
 *
 * Default keys: `secrets()` — the `MASK_PROPS` env var, else the built-in list.
 */
export function sanitize<T extends object>(
	obj: T,
	keys: string[] = secrets(),
	options: { deep?: boolean } = {},
): Partial<T> {
	const drop = keySet(keys);
	return __rebuild(obj, Boolean(options.deep), (k) =>
		drop.has(k.toLowerCase()) ? DROP : undefined,
	) as Partial<T>;
}

/**
 * Replace the values at the given keys with `maskWith` instead of dropping them.
 * Shallow by default; pass `{ deep: true }` for nested structures. Walks the
 * same objects as `sanitize`.
 *
 * Default keys: `secrets()` — the `MASK_PROPS` env var, else the built-in list.
 */
export function mask<T>(
	obj: T,
	keys: string[] = secrets(),
	maskWith = MASK_CENSOR,
	options: { deep?: boolean } = {},
): T {
	const hide = keySet(keys);
	return __rebuild(obj, Boolean(options.deep), (k) =>
		hide.has(k.toLowerCase()) ? { value: maskWith } : undefined,
	) as T;
}
