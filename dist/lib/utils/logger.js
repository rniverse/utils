import { pino, } from 'pino';
import pretty from 'pino-pretty';
import { MASK_CENSOR } from '../enum/mask.enum.js';
import { cxt$req } from './context/index.js';
import { environment } from './env.js';
import { secrets, walkTarget } from './sanitize.js';
// Pretty + synchronous output is for local dev and tests only — in production it
// blocks the event loop per line and pino-pretty is not built for it. Elsewhere
// we emit newline-delimited JSON (pino's default) and let the platform render it.
//
// A terminal (`isTTY`) only switches to pretty outside production: `docker run
// -t` gives a production container a TTY, and its logs must stay JSON.
const __pretty = () => {
    const forced = environment.get('LOG_PRETTY');
    if (forced === 'true')
        return true;
    if (forced === 'false')
        return false;
    const env = environment.get('NODE_ENV');
    if (env === 'test')
        return true;
    return env !== 'production' && Boolean(process.stdout?.isTTY);
};
// A `log` level between debug (20) and info (30) — call it via `log.log(...)`.
const customLevels = { log: 25 };
const lf = (key, label) => `{if ${key}}${label ?? key}:{${key}} - {end}`;
const mlf = (keys) => keys
    .map((k) => {
    const [key, label] = k.split(',');
    return lf(key ?? k, label ?? k);
})
    .join('');
// Keep secrets out of the logs even when a whole request / user / config object
// is passed. `__scrub` runs as pino's `formatters.log` (every logged object)
// and in front of `child` / `setBindings` (child-logger bindings). It masks
// every key whose name matches a secret case-insensitively (`X-API-KEY`,
// `Set-Cookie`, `API_KEY`) at any depth — the same rule `mask()` uses — in
// plain objects, arrays, class instances, the JSON form of objects with
// `toJSON`, and the own properties of Errors (an `HttpError.body`).
//
// There are no pino `redact` paths: pino matches them exactly, so covering the
// spellings and depths took hundreds of paths, which cost 2-3x CPU on every
// line, and still missed what `__scrub` catches.
/** How deep `__scrub` looks; past it the rest is logged as is. */
const SCRUB_DEPTH = 32;
/** Where an object contains itself — the marker pino's safe stringify uses. */
const CIRCULAR = '[Circular]';
/** An own, enumerable data property — even for the key `__proto__`. */
const __define = (target, key, value) => Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
});
/**
 * An Error with its secrets masked: a copy with the same prototype and the
 * same property descriptors (so pino's err serializer still sees its type,
 * message, stack and cause), or the Error itself when nothing needed masking.
 */
const __scrubError = (error, scrub, depth) => {
    const descriptors = Object.getOwnPropertyDescriptors(error);
    /** The value of an own property; an accessor is read, a throw skips it. */
    const read = (key, descriptor) => {
        if ('value' in descriptor)
            return { value: descriptor.value };
        try {
            return { value: Reflect.get(error, key) };
        }
        catch {
            return undefined;
        }
    };
    let changed = false;
    for (const key of Object.keys(descriptors)) {
        const descriptor = descriptors[key];
        // Only what pino prints: enumerable properties, `cause` and `errors`.
        if (!descriptor)
            continue;
        if (!descriptor.enumerable && key !== 'cause' && key !== 'errors') {
            continue;
        }
        const current = read(key, descriptor);
        if (!current)
            continue;
        const next = scrub.hide.has(key.toLowerCase())
            ? MASK_CENSOR
            : __walk(current.value, scrub, depth + 1);
        if (next === current.value && 'value' in descriptor)
            continue;
        descriptors[key] = {
            value: next,
            enumerable: descriptor.enumerable,
            writable: true,
            configurable: true,
        };
        changed ||= next !== current.value;
    }
    if (!changed)
        return error;
    // The copy lacks the original's internal slots, so an own accessor left
    // (V8 may keep `stack` as one) gets its value copied too.
    for (const key of Object.keys(descriptors)) {
        const descriptor = descriptors[key];
        if (!descriptor || 'value' in descriptor)
            continue;
        const current = read(key, descriptor);
        if (!current)
            continue;
        descriptors[key] = {
            value: current.value,
            enumerable: descriptor.enumerable,
            writable: true,
            configurable: true,
        };
    }
    return Object.create(Object.getPrototypeOf(error), descriptors);
};
/**
 * Mask `scrub.hide` keys (lower-cased) at any depth. Copy-on-write: a value
 * with nothing to mask is returned as is — the same object, so pino's
 * serializers still get the original and a log call with no secrets allocates
 * nothing. A value that had something masked comes back as a plain copy (an
 * Error keeps its prototype). Built-in values, bson values and objects whose
 * JSON form is not an object are logged as is (see `walkTarget`).
 */
const __walk = (value, scrub, depth) => {
    if (depth > SCRUB_DEPTH)
        return value;
    if (typeof value !== 'object' || value === null)
        return value;
    if (scrub.done.has(value))
        return scrub.done.get(value);
    // Not the original: a masked copy that pointed back at it would print the
    // original's secrets once before pino noticed the cycle.
    if (scrub.ancestors.has(value))
        return CIRCULAR;
    const error = value instanceof Error;
    const node = error ? value : walkTarget(value);
    if (node === undefined)
        return value;
    scrub.ancestors.add(value);
    try {
        let result;
        if (error) {
            result = __scrubError(value, scrub, depth);
        }
        else if (Array.isArray(node)) {
            let out;
            node.forEach((item, i) => {
                const next = __walk(item, scrub, depth + 1);
                if (next === item)
                    return;
                out ??= [...node];
                out[i] = next;
            });
            result = out ?? value;
        }
        else {
            let out;
            for (const [key, item] of Object.entries(node)) {
                const next = scrub.hide.has(key.toLowerCase())
                    ? MASK_CENSOR
                    : __walk(item, scrub, depth + 1);
                if (next === item)
                    continue;
                if (!out) {
                    out = {};
                    for (const [k, v] of Object.entries(node))
                        __define(out, k, v);
                }
                __define(out, key, next);
            }
            result = out ?? value;
        }
        scrub.done.set(value, result);
        return result;
    }
    finally {
        scrub.ancestors.delete(value);
    }
};
const __scrub = (value, hide) => __walk(value, { hide, ancestors: new WeakSet(), done: new WeakMap() }, 0);
const __stream = (destination) => pretty({
    colorize: !destination,
    translateTime: 'yyyy-mm-dd HH:MM:ss l',
    sync: true,
    customLevels: 'log:25',
    messageFormat: `${mlf(['reqId', 'userId'])}{msg}`,
    ignore: 'reqId,userId,pid,hostname',
    ...(destination ? { destination } : {}),
});
/**
 * Mask secrets in child-logger bindings (`log.child({ authorization })`) and
 * `setBindings`. pino renders bindings once, when the child is made, and
 * resets `formatters.bindings` for children, so the scrub goes in front of
 * `child` itself. Children inherit the wrapper through the prototype chain.
 */
const __scrubBindings = (logger, hide) => {
    const { child, setBindings } = logger;
    logger.child = function (bindings, options) {
        return Reflect.apply(child, this, [__scrub(bindings, hide), options]);
    };
    logger.setBindings = function (bindings) {
        Reflect.apply(setBindings, this, [__scrub(bindings, hide)]);
    };
    return logger;
};
/**
 * A pino logger. Every option falls back to its env var, then a built-in
 * default — env is read when this is called, so `log` (created at import)
 * sees the env as it was then.
 */
export const createLogger = (options = {}) => {
    const props = options.redact ?? secrets();
    const hide = new Set(props.map((prop) => prop.toLowerCase()));
    const settings = {
        level: options.level ?? environment.get('LOG_LEVEL', 'info'),
        customLevels,
        formatters: {
            log: (object) => __scrub(object, hide),
        },
        mixin() {
            return {
                reqId: cxt$req.get('requestId'),
                userId: cxt$req.get('userId'),
            };
        },
    };
    const readable = options.pretty ?? __pretty();
    const logger = readable
        ? pino(settings, __stream(options.destination))
        : options.destination
            ? pino(settings, options.destination)
            : pino(settings);
    return __scrubBindings(logger, hide);
};
export const log = createLogger();
//# sourceMappingURL=logger.js.map