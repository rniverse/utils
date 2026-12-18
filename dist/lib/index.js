// @rniverse/utils — everything, for scripts and quick use. Importing the root
// loads every helper and its dependency (dayjs plugins, pino, jose, ajv,
// undici, valibot). Services and libraries import the subpath they need
// (`@rniverse/utils/logger`, `/env`, `/jose`, …), which loads only that module.
// A test keeps every module under lib/utils reachable by its own subpath.
export * from './enum/index.js';
export * from './type/index.js';
export * from './utils/index.js';
// NOTE: `./patch` (String.prototype.fmt) is intentionally NOT re-exported here —
// it mutates a global. Import `@rniverse/utils/patch` explicitly to enable it.
// The side-effect-free `fmt()` is available from the root.
//# sourceMappingURL=index.js.map