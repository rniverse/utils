import { describe, expect, test } from 'bun:test';
import { fmt } from '@utils/fmt';

describe('fmt', () => {
	test('named, nested, indexed and positional placeholders', () => {
		expect(
			fmt('{a.b} {x[0]} {name.length}', { a: { b: 1 }, x: [9], name: 'abc' }),
		).toBe('1 9 3');
		expect(fmt('{0}-{1}', 'a', 'b')).toBe('a-b');
		expect(fmt('{missing}', { a: 1 })).toBe('{missing}');
	});

	test('inherited getters work (review/hardening)', () => {
		expect(fmt('{host}{pathname}', new URL('https://example.com/p'))).toBe(
			'example.com/p',
		);
		class Point {
			constructor(private readonly x: number) {}
			get double() {
				return this.x * 2;
			}
		}
		expect(fmt('{double}', new Point(4))).toBe('8');
	});

	test('Object.prototype members are never printed', () => {
		const template =
			'{constructor} {toString} {__proto__} {a.constructor} {hasOwnProperty}';
		expect(fmt(template, { a: {} })).toBe(template);
		expect(fmt('{constructor}', new URL('https://x.example'))).toBe(
			'{constructor}',
		);
	});

	test('an own property named like a prototype member is used', () => {
		expect(fmt('{constructor}', { constructor: 'mine' })).toBe('mine');
	});
});

describe('fmt: methods and throwing getters (review round 2)', () => {
	class Svc {
		name = 'svc';
		save() {
			return 'db.write(secret)';
		}
		get boom(): string {
			throw new Error('getter threw');
		}
	}

	test('a method is not printed; its placeholder stays', () => {
		expect(fmt('{name}:{save}', new Svc())).toBe('svc:{save}');
		expect(fmt('{cb}', { cb: () => 1 })).toBe('{cb}');
		expect(fmt('{CB}', { cb: () => 1 })).toBe('{CB}');
	});

	test('a getter that throws leaves the placeholder instead of throwing', () => {
		expect(fmt('{boom}-{name}', new Svc())).toBe('{boom}-svc');
		const bag = {
			get Boom(): string {
				throw new Error('no');
			},
		};
		expect(fmt('{boom}', bag)).toBe('{boom}');
	});
});
