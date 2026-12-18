# Test coverage

Run everything with `bun test` (or `bun run test`); typecheck with
`bun run typecheck`. Counts are left out on purpose — they drift; `bun test`
prints the current ones.

| File | Covers |
|---|---|
| `test/request.test.ts` | `http()`: trace propagation (only to the `baseURL` origin by default), JSON in/out, raw bodies, retries and backoff, `retryable` (including one that reads the body), timeouts covering a stalled body, the caller signal aborting a body read (also after `send()`), redirects (credentials and trace headers dropped across origins, 303 → GET), path resolution (`items:batchGet`, `../` refused, base query kept), stream bodies never retried, `HttpError` message without query/credentials, `health()` defaults (also with `undefined` options), a status past 599, a redirect loop not retried, the 30s default timeout; `trace$.headers` / `trace$.seed` and `SAFE_REQUEST_ID_REGEX` |
| `test/req.context.test.ts` | `cxt$req`: `run`, `get` / `set` / `patch`, `bindFetch` (fresh store per call, seeds, a seed with `requestId: undefined`), `runWithContext`, isolation under concurrency |
| `test/logger.test.ts` | `log` / `createLogger`: level, pretty vs JSON (a TTY in production stays JSON), destination, redaction (case-insensitive at any depth, child and grandchild bindings, `setBindings`, class instances, `toJSON` values, Error bodies, cycles, shared objects, names pino can't parse, no mutation, errors still serialised) |
| `test/sanitize.test.ts` | `sanitize` / `mask` / `secrets`: defaults, `MASK_PROPS`, deep walks, class instances, built-in, bson and `toJSON` values kept, `toJSON` models masked, `__proto__` keys, cycles |
| `test/lodash.cleanup.test.ts`, `test/lodash.pickOne.test.ts`, `test/lodash.templated.test.ts`, `test/lodash-utils.test.ts` | `cleanup` (incl. class instances, kept built-ins and value objects), `pickOne`, `templated`, `titleCase`, the `_` namespace |
| `test/fmt.test.ts`, `test/string.patch.test.ts` | `fmt` (paths, positional, getters, no `Object.prototype` lookups, methods and throwing getters left as placeholders) and the opt-in `String.prototype.fmt` |
| `test/crypto.test.ts` | `randomToken`, `sha256hex`, `randomInt` (bias, wide ranges, unsafe-integer bounds refused) |
| `test/password.test.ts` | `password` / `Password`: hash, verify, settings, a malformed digest verifies `false` |
| `test/resilience/*.test.ts` | `retry`, `timeout`, `resilient`, `CircuitBreaker` (incl. `trialTimeout` and `cooldown: 0`) |
| `test/exports.test.ts` | every `lib/utils` module has a subpath export, and every export target maps to a source file that exists |
| `test/env.test.ts`, `test/duration.test.ts`, `test/datetime.test.ts`, `test/id.test.ts`, `test/lazy.test.ts`, `test/result.test.ts`, `test/seq.test.ts`, `test/sleep.test.ts` | the remaining modules |

Not covered by tests: the re-export-only modules (`jose`, `valibot`, `undici`,
`ajv`'s configuration) and the built `dist/` output.
