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

/** A bson value (ObjectId, Decimal128, Long, …) names its type in `_bsontype`. */
const __bson = (value: object): boolean =>
	typeof (value as { _bsontype?: unknown })._bsontype === 'string';

/** An object that decides its own JSON form. */
const __hasToJSON = (
	value: object,
): value is { toJSON(key: string): unknown } =>
	typeof (value as { toJSON?: unknown }).toJSON === 'function';

/** A built-in value type, a typed array / Buffer, or a SharedArrayBuffer. */
const __builtin = (value: object): boolean =>
	ArrayBuffer.isView(value) ||
	(typeof SharedArrayBuffer === 'function' &&
		value instanceof SharedArrayBuffer) ||
	VALUE_TYPES.some((type) => value instanceof type);

/**
 * Whether a walk (`sanitize`, `mask`, `cleanup`) should look inside `value`
 * as it is: any non-array object — plain, `Object.create(proto)` or a class
 * instance — except
 * - the built-in value types (Date, RegExp, URL, Map, Set, Error, ArrayBuffer
 *   and its views such as Buffer, Blob, Headers, …),
 * - bson values (`_bsontype`: ObjectId, Decimal128, Long, …),
 * - objects with a `toJSON` method (a Money, a date-library class, a Mongoose
 *   document), whose fields are internals — see `walkTarget`.
 *
 * Walking a Date with `Object.entries` turned it into `{}`, and an ObjectId
 * into its internal bytes; skipping every class instance let
 * `mask(new User(...))` return the password in clear.
 */
export function isWalkable(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false;
	if (Array.isArray(value)) return false;
	if (__bson(value) || __hasToJSON(value)) return false;
	const proto = Object.getPrototypeOf(value);
	// A plain object is never a built-in; skip the instanceof checks.
	return proto === Object.prototype || proto === null || !__builtin(value);
}

/**
 * What a walk looks inside for `value`, or `undefined` to keep `value` as is.
 * - an array, or an object that `isWalkable`: the value itself;
 * - an object with `toJSON` (not a built-in or bson value): what `toJSON()`
 *   returns — the form `JSON.stringify` would print — when that is an array or
 *   a walkable object. So a model whose `toJSON()` gives its fields is still
 *   masked, while a Money whose `toJSON()` gives `"5c"` is kept as the Money.
 *   A `toJSON` that throws keeps the value as is.
 */
export function walkTarget(
	value: unknown,
): Record<string, unknown> | unknown[] | undefined {
	if (Array.isArray(value) || isWalkable(value)) return value;
	if (typeof value !== 'object' || value === null) return undefined;
	if (!__hasToJSON(value) || __bson(value) || __builtin(value)) {
		return undefined;
	}
	try {
		const json = value.toJSON('');
		return Array.isArray(json) || isWalkable(json) ? json : undefined;
	} catch {
		return undefined;
	}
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
		const node = walkTarget(value);
		if (node === undefined) return value;
		if (ancestors.has(node)) return CIRCULAR;
		ancestors.add(node);
		try {
			if (Array.isArray(node)) return node.map(walk);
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
 * enumerable properties only; for an object with `toJSON`, the fields of its
 * JSON form); built-in values such as Date or Buffer, bson values such as
 * ObjectId, and objects whose JSON form is not an object are kept as is. See
 * `walkTarget`.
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
