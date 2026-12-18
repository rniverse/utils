import { describe, expect, test } from 'bun:test';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import pkg from '../package.json';

const UTILS_DIR = join(import.meta.dir, '..', 'lib', 'utils');
const MODULE_EXT = /\.ts$/;

const __modules = (): string[] =>
	readdirSync(UTILS_DIR)
		.filter((entry) => entry !== 'index.ts')
		.map((entry) => entry.replace(MODULE_EXT, ''))
		.filter((name) => {
			const path = join(UTILS_DIR, name);
			return MODULE_EXT.test(`${name}.ts`) || statSync(path).isDirectory();
		});

describe('package exports', () => {
	test('every lib/utils module has its own subpath', () => {
		const exported = Object.keys(pkg.exports);
		const missing = __modules().filter(
			(name) => !exported.includes(`./${name}`),
		);
		expect(missing).toEqual([]);
	});
});
