// lib/utils/fmt.ts
// Standalone template formatter — no global mutation.
// fmt(template, params) or fmt(template, ...positional)
import * as lodash from 'es-toolkit/compat';
const MISSING = { found: false };
/**
 * Read `holder[key]` for printing. A getter that throws, or a value that is a
 * function (a method such as `save` would print its source), counts as not
 * found — the placeholder stays in the output.
 */
const __read = (holder, key) => {
    let value;
    try {
        value = holder[key];
    }
    catch {
        return MISSING;
    }
    return typeof value === 'function' ? MISSING : { found: true, value };
};
/**
 * Look `key` (a lodash path: `a.b`, `a[0]`) up in `params`. Own and inherited
 * properties count — so a getter such as `URL#host` works — but never one
 * that comes from `Object.prototype` (`constructor`, `toString`, `__proto__`…),
 * which would print the source of `Object`. See `__read` for what else is
 * left as a placeholder.
 */
const __lookup = (params, key) => {
    let current = params;
    for (const segment of lodash.toPath(key)) {
        if (current === null || current === undefined)
            return MISSING;
        const holder = Object(current);
        if (!Object.hasOwn(holder, segment)) {
            if (segment in Object.prototype || !(segment in holder)) {
                return MISSING;
            }
        }
        try {
            current = holder[segment];
        }
        catch {
            return MISSING;
        }
    }
    return typeof current === 'function'
        ? MISSING
        : { found: true, value: current };
};
export const fmt = (template, ...args) => {
    let str = template;
    if (!args.length)
        return str;
    const t = typeof args[0];
    const params = t === 'string' || t === 'number'
        ? Array.prototype.slice.call(args)
        : args[0];
    // Find all placeholders in the template using regex (case-insensitive)
    const placeholderRegex = /\{([^}]+)\}/gi;
    str = str.replace(placeholderRegex, (match, key) => {
        // Supports nested properties with dot notation, and getters.
        const hit = __lookup(params, key);
        if (hit.found)
            return String(hit.value);
        // Try case-insensitive match if exact key not found
        if (typeof params === 'object' && params !== null) {
            const lowerKey = key.toLowerCase();
            for (const paramKey of Object.keys(params)) {
                if (paramKey.toLowerCase() === lowerKey) {
                    const read = __read(params, paramKey);
                    return read.found ? String(read.value) : match;
                }
            }
        }
        return match;
    });
    return str;
};
//# sourceMappingURL=fmt.js.map