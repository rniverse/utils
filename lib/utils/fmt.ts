// lib/utils/fmt.ts
// Standalone template formatter — no global mutation.
// fmt(template, params) or fmt(template, ...positional)

import * as lodash from 'es-toolkit/compat';

/**
 * Look `key` (a lodash path: `a.b`, `a[0]`) up in `params`. Own and inherited
 * properties count — so a getter such as `URL#host` works — but never one
 * that comes from `Object.prototype` (`constructor`, `toString`, `__proto__`…),
 * which would print the source of `Object`.
 */
const __lookup = (
	params: unknown,
	key: string,
): { found: false } | { found: true; value: unknown } => {
	let current: unknown = params;
	for (const segment of lodash.toPath(key)) {
		if (current === null || current === undefined) return { found: false };
		const holder = Object(current) as Record<string, unknown>;
		if (!Object.hasOwn(holder, segment)) {
			if (segment in Object.prototype || !(segment in holder)) {
				return { found: false };
			}
		}
		current = holder[segment];
	}
	return { found: true, value: current };
};

export const fmt = (template: string, ...args: any[]): string => {
	let str = template;
	if (!args.length) return str;

	const t = typeof args[0];
	const params: any =
		t === 'string' || t === 'number'
			? Array.prototype.slice.call(args)
			: args[0];

	// Find all placeholders in the template using regex (case-insensitive)
	const placeholderRegex = /\{([^}]+)\}/gi;
	str = str.replace(placeholderRegex, (match, key) => {
		// Supports nested properties with dot notation, and getters.
		const hit = __lookup(params, key);
		if (hit.found) return String(hit.value);
		// Try case-insensitive match if exact key not found
		if (typeof params === 'object' && params !== null) {
			const lowerKey = key.toLowerCase();
			for (const paramKey of Object.keys(params)) {
				if (paramKey.toLowerCase() === lowerKey) {
					const caseInsensitiveValue = lodash.get(params, paramKey);
					return String(caseInsensitiveValue);
				}
			}
		}
		return match;
	});

	return str;
};
