/**
 * Property names treated as secrets by default — masked in logs (`log`,
 * `createLogger`) and dropped / masked by `sanitize` / `mask`. Matched
 * case-insensitively, so `API_KEY` and `X-Api-Key` are covered too; the
 * snake_case OAuth names are listed because `access_token` is not
 * `accessToken` in any case. Overridden at runtime by the `MASK_PROPS` env var
 * (comma-separated), which REPLACES this list rather than adding to it.
 */
export const MASK_PROPS = [
    'password',
    'hash',
    'token',
    'accessToken',
    'refreshToken',
    'idToken',
    'access_token',
    'refresh_token',
    'id_token',
    'secret',
    'authorization',
    'cookie',
    'set-cookie',
    'apiKey',
    'api_key',
    'x-api-key',
    'privateKey',
    'private_key',
    'clientSecret',
    'client_secret',
];
/** What masked values are replaced with. */
export const MASK_CENSOR = '***';
//# sourceMappingURL=mask.enum.js.map