import type { TemplateConfig, TObject } from '@type';
import * as eskit from 'es-toolkit';
import * as lodash from 'es-toolkit/compat';

const isNil = lodash.isNil;
export const cleanup = (
	obj: any,
	clear: (value: any) => boolean = isNil,
): any => {
	// Returns a new structure with `clear`ed values removed at every depth;
	// the input is not changed. Only plain objects and arrays are walked — a
	// Date, Buffer or class instance is a value and is kept as is.
	if (isNil(obj)) return obj;
	if (Array.isArray(obj)) {
		return obj.map((item) => cleanup(item, clear));
	}
	if (lodash.isPlainObject(obj)) {
		return Object.keys(obj).reduce((acc, key) => {
			if (clear(obj[key])) {
				return acc;
			}
			acc[key] = cleanup(obj[key], clear);
			return acc;
		}, {} as any);
	}
	return obj;
};

export const pickOne = <T>(
	obj: T,
	keys: string[] | string,
	df?: T[keyof T],
): any => {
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

export const templated = (
	template: { [key: string]: TemplateConfig },
	input: TObject,
) => {
	const result: TObject = {};

	for (const [key, config] of Object.entries(template)) {
		let value: any;
		if (isNil(config)) {
			value = undefined;
		} else {
			if (config.hardcode !== undefined) {
				value = config.hardcode;
			} else if (config.getters?.length) {
				value = pickOne(input, config.getters, undefined);
			} else if (config.now) {
				value = new Date().toISOString();
			}
			if (isNil(value)) value = config.default ?? value;
		}
		lodash.set(result, key, value);
	}
	return result;
};

export const titleCase = (str: string): string => {
	return lodash.startCase(lodash.camelCase(str));
};

// Create a new object with lodash methods plus cleanup
export const _ = Object.assign(
	{},
	{
		get: lodash.get,
		set: lodash.set,
		has: lodash.has,
	},
	eskit,
	{
		cleanup,
		pickOne,
		templated,
		titleCase,
	},
);
