// lib/utils/fmt.ts
// Standalone template formatter — no global mutation.
// fmt(template, params) or fmt(template, ...positional)

import * as lodash from 'es-toolkit/compat';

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
		// Use lodash.get to support nested properties with dot notation
		// Own keys only: `lodash.get` also walks the prototype, so `{constructor}`
		// printed the source of `Object`.
		if (lodash.has(params, key)) {
			return String(lodash.get(params, key));
		}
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
