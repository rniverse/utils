import type { PasswordOptions } from '../type/password.type.js';
export type { PasswordOptions } from '../type/password.type.js';
/**
 * Password hashing with a consistent `(plain, digest)` argument order — argon2's
 * own `verify` takes `(digest, plain)`, a frequent source of bugs.
 *
 * `new Password(options)` for custom argon2 settings; the exported `password`
 * uses `PASSWORD_DEFAULTS`. `verify` needs no settings — they're stored in the
 * digest itself, so a digest made with any settings still verifies.
 */
export declare class Password {
    private readonly settings;
    constructor(options?: PasswordOptions);
    hash: (plain: string) => Promise<string>;
    /**
     * `false` for a wrong password and for a `digest` that isn't an argon2 hash
     * at all (empty, truncated, another scheme): argon2 throws on those, and a
     * login check should fail closed, not 500. Throws only when argon2 itself
     * is missing.
     */
    verify: (plain: string, digest: string) => Promise<boolean>;
}
export declare const password: Password;
//# sourceMappingURL=password.d.ts.map