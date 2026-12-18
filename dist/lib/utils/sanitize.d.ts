/**
 * Secret property names: the `MASK_PROPS` env var (comma-separated) when set,
 * else the built-in `MASK_PROPS` list. The env var replaces the list — it
 * doesn't add to it. Read on every call, so the logger and `sanitize`/`mask`
 * always agree.
 */
export declare function secrets(): string[];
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
export declare function isWalkable(value: unknown): value is Record<string, unknown>;
/**
 * What a walk looks inside for `value`, or `undefined` to keep `value` as is.
 * - an array, or an object that `isWalkable`: the value itself;
 * - an object with `toJSON` (not a built-in or bson value): what `toJSON()`
 *   returns — the form `JSON.stringify` would print — when that is an array or
 *   a walkable object. So a model whose `toJSON()` gives its fields is still
 *   masked, while a Money whose `toJSON()` gives `"5c"` is kept as the Money.
 *   A `toJSON` that throws keeps the value as is.
 */
export declare function walkTarget(value: unknown): Record<string, unknown> | unknown[] | undefined;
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
export declare function sanitize<T extends object>(obj: T, keys?: string[], options?: {
    deep?: boolean;
}): Partial<T>;
/**
 * Replace the values at the given keys with `maskWith` instead of dropping them.
 * Shallow by default; pass `{ deep: true }` for nested structures. Walks the
 * same objects as `sanitize`.
 *
 * Default keys: `secrets()` — the `MASK_PROPS` env var, else the built-in list.
 */
export declare function mask<T>(obj: T, keys?: string[], maskWith?: string, options?: {
    deep?: boolean;
}): T;
//# sourceMappingURL=sanitize.d.ts.map