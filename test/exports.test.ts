import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import pkg from '../package.json';

const ROOT = join(import.meta.dir, '..');
const UTILS_DIR = join(ROOT, 'lib', 'utils');
const MODULE_EXT = /\.ts$/;

/** Every lib/utils module: a `.ts` file (not a `.d.ts`) or a directory. */
const __modules = (): string[] =>
	readdirSync(UTILS_DIR)
		.filter((entry) => entry !== 'index.ts')
		.filter(
			(entry) =>
				(MODULE_EXT.test(entry) && !entry.endsWith('.d.ts')) ||
				statSync(join(UTILS_DIR, entry)).isDirectory(),
		)
		.map((entry) => entry.replace(MODULE_EXT, ''));

/** `./dist/lib/utils/env.js` (or `.d.ts`) -> `lib/utils/env.ts`. */
const __source = (target: string): string =>
	target.replace(/^\.\/dist\//, '').replace(/(\.d\.ts|\.js)$/, '.ts');

const __targets = (): string[] =>
	Object.values(pkg.exports).flatMap((entry) =>
		typeof entry === 'string' ? [entry] : Object.values(entry),
	);

describe('package exports', () => {
	test('every lib/utils module has its own subpath', () => {
		const exported = Object.keys(pkg.exports);
		const missing = __modules().filter(
			(name) => !exported.includes(`./${name}`),
		);
		expect(missing).toEqual([]);
	});

	test('the module list is real: a .ts file or a directory, nothing else', () => {
		const names = __modules();
		expect(names).toContain('request');
		expect(names).toContain('context');
		for (const name of names) {
			const file = join(UTILS_DIR, `${name}.ts`);
			const dir = join(UTILS_DIR, name);
			expect(existsSync(file) || statSync(dir).isDirectory()).toBe(true);
		}
	});

	test('every export target maps to a source file that exists', () => {
		const missing = __targets()
			.filter((target) => target.startsWith('./dist/'))
			.map(__source)
			.filter((source) => !existsSync(join(ROOT, source)));
		expect(missing).toEqual([]);
	});

	test('the source mapping itself catches a wrong target', () => {
		expect(existsSync(join(ROOT, __source('./dist/lib/utils/nope.js')))).toBe(
			false,
		);
		expect(__source('./dist/lib/utils/env.d.ts')).toBe('lib/utils/env.ts');
	});
});
