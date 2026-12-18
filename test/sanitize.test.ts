import { describe, expect, test } from 'bun:test';
import { MASK_PROPS } from '@enum/mask.enum';
import { mask, sanitize, secrets } from '@utils/sanitize';

describe('sanitize', () => {
	test('drops default keys, shallow', () => {
		const out = sanitize({
			id: 1,
			password: 'p',
			hash: 'h',
			token: 't',
			name: 'x',
		});
		expect(out).toEqual({ id: 1, name: 'x' });
	});

	test('honours a custom key list', () => {
		const out = sanitize({ a: 1, b: 2, c: 3 }, ['b']);
		expect(out).toEqual({ a: 1, c: 3 });
	});

	test('shallow by default leaves nested secrets', () => {
		const out = sanitize({ user: { password: 'p', name: 'x' } });
		expect(out).toEqual({ user: { password: 'p', name: 'x' } });
	});

	test('deep option strips nested keys and walks arrays', () => {
		const out = sanitize(
			{ list: [{ password: 'p', ok: 1 }], nested: { token: 't', ok: 2 } },
			undefined,
			{ deep: true },
		);
		expect(out).toEqual({ list: [{ ok: 1 }], nested: { ok: 2 } } as typeof out);
	});
});

describe('mask', () => {
	test('replaces values at default keys', () => {
		expect(mask({ id: 1, password: 'hunter2', name: 'x' })).toEqual({
			id: 1,
			password: '***',
			name: 'x',
		});
	});

	test('custom mask string + key list', () => {
		expect(mask({ a: 'secret', b: 'keep' }, ['a'], '[redacted]')).toEqual({
			a: '[redacted]',
			b: 'keep',
		});
	});

	test('deep option masks nested + arrays', () => {
		const out = mask({ items: [{ secret: 's', ok: 1 }] }, undefined, '***', {
			deep: true,
		});
		expect(out).toEqual({ items: [{ secret: '***', ok: 1 }] });
	});

	test('does not mutate the input', () => {
		const input = { password: 'p' };
		mask(input);
		expect(input.password).toBe('p');
	});
});

describe('secrets / MASK_PROPS', () => {
	const withEnv = (value: string | undefined, fn: () => void) => {
		const previous = process.env.MASK_PROPS;
		if (value === undefined) delete process.env.MASK_PROPS;
		else process.env.MASK_PROPS = value;
		try {
			fn();
		} finally {
			if (previous === undefined) delete process.env.MASK_PROPS;
			else process.env.MASK_PROPS = previous;
		}
	};

	test('defaults to the built-in list, the same one the logger uses', () => {
		withEnv(undefined, () => {
			expect(secrets()).toEqual([...MASK_PROPS]);
			const out = sanitize({
				accessToken: 'a',
				refreshToken: 'r',
				authorization: 'Bearer x',
				cookie: 'c',
				name: 'x',
			});
			expect(out).toEqual({ name: 'x' });
		});
	});

	test('MASK_PROPS replaces the list (comma-separated, trimmed, blanks dropped)', () => {
		withEnv(' apiKey , pin ,, ', () => {
			expect(secrets()).toEqual(['apiKey', 'pin']);
			// password is NOT masked any more — the env var replaces, not extends
			expect(mask({ apiKey: 'k', pin: '1234', password: 'p' })).toEqual({
				apiKey: '***',
				pin: '***',
				password: 'p',
			});
		});
	});

	test('a blank MASK_PROPS counts as unset', () => {
		withEnv('   ', () => {
			expect(secrets()).toEqual([...MASK_PROPS]);
		});
	});
});

describe('review fixes', () => {
	test('Dates and Buffers survive a deep walk; key match ignores case', () => {
		const at = new Date(0);
		const buf = Buffer.from('hi');
		const out = mask(
			{ at, buf, Authorization: 'x', nested: { 'X-Api-Key': 'k' } },
			undefined,
			undefined,
			{ deep: true },
		);
		expect(out.at).toBe(at);
		expect(out.buf).toBe(buf);
		expect(out.Authorization).toBe('***');
		expect(out.nested['X-Api-Key']).toBe('***');
	});
});

describe('review/hardening fixes', () => {
	class User {
		constructor(
			public email: string,
			public password: string,
		) {}
	}

	test('class instances are walked, not passed through with secrets', () => {
		expect(mask(new User('a@b', 'hunter2'))).toEqual({
			email: 'a@b',
			password: '***',
		} as User);
		expect(
			sanitize({ user: new User('a@b', 'hunter2') }, undefined, {
				deep: true,
			}),
		).toEqual({ user: { email: 'a@b' } as User });
		const derived = Object.create({ kind: 'ctx' });
		derived.token = 'tok';
		expect(mask(derived)).toEqual({ token: '***' });
	});

	test('built-in values are still kept as is', () => {
		const url = new URL('https://x.example/?token=t');
		const map = new Map([['password', 'p']]);
		const error = new Error('boom');
		const out = mask({ url, map, error }, undefined, undefined, {
			deep: true,
		});
		expect(out.url).toBe(url);
		expect(out.map).toBe(map);
		expect(out.error).toBe(error);
	});

	test('an own __proto__ key never becomes the prototype', () => {
		const parsed = JSON.parse('{"__proto__":{"password":"leak"},"name":"x"}');
		for (const out of [sanitize(parsed), mask(parsed)]) {
			expect((out as { password?: string }).password).toBeUndefined();
			expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
			expect(Object.keys(out)).toContain('__proto__');
		}
	});

	test('a cycle is marked instead of overflowing the stack', () => {
		const loop: Record<string, unknown> = { a: 1, password: 'p' };
		loop.self = loop;
		expect(mask(loop, undefined, undefined, { deep: true })).toEqual({
			a: 1,
			password: '***',
			self: '[Circular]',
		});
		expect(sanitize(loop, undefined, { deep: true })).toEqual({
			a: 1,
			self: '[Circular]',
		});
	});
});

describe('value objects (review round 2)', () => {
	/** Shaped like bson's ObjectId: internal fields, `_bsontype`, `toJSON`. */
	class ObjectIdLike {
		readonly _bsontype = 'ObjectId';
		readonly buffer = new Uint8Array([1, 2, 3]);
		toJSON() {
			return '010203';
		}
	}
	class Money {
		constructor(readonly cents: number) {}
		toJSON() {
			return `${this.cents}c`;
		}
	}
	class Model {
		constructor(private readonly fields: Record<string, unknown>) {}
		toJSON() {
			return { ...this.fields };
		}
	}

	test('a bson value and an object whose JSON is a string are kept as is', () => {
		const id = new ObjectIdLike();
		const price = new Money(5);
		const out = mask(
			{ row: { _id: id, price, password: 'p' } },
			undefined,
			'***',
			{
				deep: true,
			},
		);
		expect(out.row._id).toBe(id);
		expect(out.row.price).toBe(price);
		expect(out.row.password).toBe('***');
		expect(
			sanitize({ row: { _id: id } }, ['password'], { deep: true }).row?._id,
		).toBe(id);
	});

	test('an object whose JSON is an object is masked through that form', () => {
		const user = new Model({ name: 'n', password: 'p' });
		expect(mask(user)).toEqual({ name: 'n', password: '***' } as never);
		expect(sanitize({ user }, undefined, { deep: true })).toEqual({
			user: { name: 'n' },
		} as never);
	});

	test('a toJSON that throws keeps the value as is', () => {
		const odd = {
			password: 'p',
			toJSON() {
				throw new Error('no');
			},
		};
		expect(mask({ odd }, undefined, '***', { deep: true }).odd).toBe(odd);
	});
});
