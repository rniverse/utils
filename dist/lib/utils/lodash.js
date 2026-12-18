import * as eskit from 'es-toolkit';
import * as lodash from 'es-toolkit/compat';
import { walkTarget } from './sanitize.js';
const isNil = lodash.isNil;
export const cleanup = (obj, clear = isNil) => {
    // Returns a new structure with `clear`ed values removed at every depth;
    // the input is not changed. Plain objects, class instances and arrays are
    // walked (an instance comes back as a plain object of its own enumerable
    // properties, or of its `toJSON()` form when it has one); built-in values —
    // a Date, Buffer, Map, URL, Error, a bson ObjectId, a Money whose JSON is a
    // string — are kept as is. Same rule as `sanitize` / `mask`: `walkTarget`.
    if (isNil(obj))
        return obj;
    const node = walkTarget(obj);
    if (node === undefined)
        return obj;
    if (Array.isArray(node)) {
        return node.map((item) => cleanup(item, clear));
    }
    const out = {};
    for (const key of Object.keys(node)) {
        if (clear(node[key]))
            continue;
        // defineProperty, so a `__proto__` key stays a key.
        Object.defineProperty(out, key, {
            value: cleanup(node[key], clear),
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return out;
};
export const pickOne = (obj, keys, df) => {
    if (!Array.isArray(keys)) {
        keys = [keys];
    }
    for (const key of keys) {
        const value = lodash.get(obj, key);
        if (isNil(value)) {
            continue;
        }
        return value;
    }
    return df;
};
export const templated = (template, input) => {
    const result = {};
    for (const [key, config] of Object.entries(template)) {
        let value;
        if (isNil(config)) {
            value = undefined;
        }
        else {
            if (config.hardcode !== undefined) {
                value = config.hardcode;
            }
            else if (config.getters?.length) {
                value = pickOne(input, config.getters, undefined);
            }
            else if (config.now) {
                value = new Date().toISOString();
            }
            if (isNil(value))
                value = config.default ?? value;
        }
        lodash.set(result, key, value);
    }
    return result;
};
export const titleCase = (str) => {
    return lodash.startCase(lodash.camelCase(str));
};
// Create a new object with lodash methods plus cleanup
export const _ = Object.assign({}, {
    get: lodash.get,
    set: lodash.set,
    has: lodash.has,
}, eskit, {
    cleanup,
    pickOne,
    templated,
    titleCase,
});
//# sourceMappingURL=lodash.js.map