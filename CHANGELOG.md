# Changelog

## 0.1.0 — review/hardening

Behaviour changes a caller can notice. Everything else in this round is a bug
fix with no change for a correct caller.

### HTTP client (`@rniverse/utils/request`)

- **Trace headers go only to the `baseURL` origin by default.** `x-request-id`
  / `x-user-id` used to go to every URL, third-party APIs included. A client
  without `baseURL`, or an absolute URL to another origin, now sends none.
  `propagate: true` restores "every origin"; `propagate: false` is unchanged.
- **Redirects drop credentials across origins.** Redirects are followed by hand;
  when a hop changes origin only `accept`, `accept-encoding`,
  `accept-language`, `content-language`, `content-type` and `user-agent` are
  kept. Before, fetch dropped only `authorization` and forwarded `x-api-key`,
  `cookie`, the trace headers and custom headers to the new host.
- **The timeout and the caller's `signal` cover the response body** for
  `get` / `post` / `put` / `patch` / `delete`; a body that stalled after the
  headers used to hang the call. For `send()` the timeout still ends at the
  headers, but the `signal` now also aborts reading the body.
- **Path resolution.** Only `http://` / `https://` paths are absolute
  (`items:batchGet` is now a path under `baseURL`, not a URL with the scheme
  `items:`). A path resolving outside `baseURL` (`../admin`, `%2e%2e/`) throws
  `TypeError`. A query on `baseURL` is kept on every request instead of
  breaking the URL.
- **`health()`** defaults to one attempt and a 5s timeout (or the client's
  timeout, if shorter) instead of inheriting 3 × 30s. Options passed to
  `health()` still win.
- **A `ReadableStream` body is never retried** (the retry could only fail with
  "body disturbed", hiding the real status).
- A `retryable` may read the response body; it used to turn the retry into a
  `TypeError: ReadableStream is locked`.
- `HttpError.message` no longer contains the URL's query string, fragment or
  credentials.
- A response status outside 200-599 (a server sending `999`) ends as an
  `HttpError` with that status instead of a `RangeError`, and is not retried
  (only 500-599 are).
- A redirect loop (more than 20 hops) fails at once; it is no longer retried.
- `health({ timeout: undefined })` keeps the probe defaults instead of falling
  back to the client's.
- Docs: the default per-attempt `timeout` is 30s (docs said `0`).

### Masking (`sanitize`, `mask`, `cleanup`, logger)

- `sanitize` / `mask` / `cleanup` walk class instances and
  `Object.create(proto)` objects again (as on `main`) — they had been returned
  untouched, secrets included. Built-in values (Date, RegExp, URL, Map, Set,
  Error, ArrayBuffer and views such as Buffer, Blob, Headers, …) are still kept
  as is, and so are bson values (`_bsontype`: ObjectId, Decimal128, …). An
  object with `toJSON` (a Money, a date-library class, a Mongoose document) is
  judged by its JSON form: walked when that is an object or array, kept as is
  otherwise — so `mask({ _id: objectId }, …, { deep: true })` keeps the
  ObjectId. New exports `isWalkable(value)` and `walkTarget(value)` say which
  is which.
- A deep walk over a cyclic object puts `'[Circular]'` at the cycle instead of
  throwing `RangeError`; a `__proto__` key from `JSON.parse` stays a key.
- The logger masks secret names case-insensitively at any depth, like `mask()`
  (`X-API-KEY`, `API_KEY`, `Set-Cookie`, depth 3+), in plain objects, arrays,
  class instances, `toJSON` forms, Errors' own properties (`HttpError.body`)
  and child bindings (`child`, `setBindings`). pino's `redact` paths are gone:
  they cost 2-3x CPU per line and stopped two levels down. A cycle is logged
  as `'[Circular]'`; the logged object is never changed.
- `MASK_PROPS` adds `idToken`, `access_token`, `refresh_token`, `id_token`,
  `private_key`, `client_secret`.
- A `MASK_PROPS` / `redact` name pino can't parse (with `"`) no longer makes
  `createLogger` — and so the import of `log` — throw; it is masked like any
  other name.
- A TTY no longer switches logs to pretty when `NODE_ENV=production`
  (`docker run -t`). `LOG_PRETTY=false` now forces JSON.

### Other

- `password.verify(plain, digest)` returns `false` for a malformed digest
  instead of throwing (still throws when `argon2` isn't installed).
- `randomInt` refuses bounds outside the safe-integer range (they gave a biased
  result).
- `fmt` reads inherited properties and getters again (`fmt('{host}', url)`),
  but never members of `Object.prototype`. A placeholder that names a method
  or a getter that throws is left as is (it printed the method's source, or
  threw).
- `CircuitBreaker` takes `trialTimeout` (default `cooldown`, or 30s when
  `cooldown` is 0; must be > 0, `Infinity` = never). With `cooldown: 0` a trial
  no longer counts as stuck the moment a second call arrives, and a hung trial
  still expires after 30s instead of refusing every later call.
- `async$seq` is documented as in-memory and per-process; the dead lock code
  is gone.
- `package.json`: `test`, `typecheck` scripts; `lint` no longer writes
  (`lint:fix` does).
