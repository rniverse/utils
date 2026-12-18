// lib/utils/crypto.ts
// Small Web Crypto helpers. No dependencies — `crypto` is a global in Bun and
// Node >= 20.
/** Cryptographically-random opaque token, base64url-encoded. */
export function randomToken(bytes = 32) {
    const buffer = new Uint8Array(bytes);
    crypto.getRandomValues(buffer);
    return Buffer.from(buffer).toString('base64url');
}
/** Size of the space one `randomInt` draw comes from: 48 bits. */
const RANDOM_SPACE = 2 ** 48;
/**
 * Cryptographically-secure random integer in `[min, max]` (inclusive), with no
 * modulo bias. Use this over `random.int` for anything security-sensitive —
 * one-time codes, secure selection, shuffles.
 */
export function randomInt(min, max) {
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    // Past 2^53 a double can't hold every integer: `lo + n` rounds, and some
    // values in the range can never come out while others come out twice as
    // often.
    if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) {
        throw new RangeError('randomInt: min and max must be within Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER');
    }
    if (hi < lo)
        throw new RangeError('randomInt: max must be >= min');
    const range = hi - lo + 1;
    if (range === 1)
        return lo;
    // 48 random bits per draw: exact in a double, and wide enough for any
    // realistic range. A wider range used to make `limit` negative and spin
    // forever, so refuse it instead.
    if (range > RANDOM_SPACE) {
        throw new RangeError(`randomInt: range must be <= 2^48, got ${range}`);
    }
    // Reject the final partial bucket so every value is equally likely.
    const limit = RANDOM_SPACE - (RANDOM_SPACE % range);
    const buffer = new Uint32Array(2);
    let n;
    do {
        crypto.getRandomValues(buffer);
        n = (buffer[0] ?? 0) * 2 ** 16 + ((buffer[1] ?? 0) >>> 16);
    } while (n >= limit);
    return lo + (n % range);
}
/** SHA-256 of `value`, hex-encoded. Handy for storing a lookup hash of a token. */
export async function sha256hex(value) {
    const encoded = new TextEncoder().encode(value);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return Buffer.from(digest).toString('hex');
}
//# sourceMappingURL=crypto.js.map