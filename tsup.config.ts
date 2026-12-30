import path from "node:path";
import { defineConfig } from "tsup";
import type { Plugin } from "esbuild";

/**
 * The React bundle imports the core from the package's own core bundle instead of copying it (interface v2-plan H2b:
 * the copy put ≈ 280 KB of duplicate code into every zen.land page's first load, and two copies of the client).
 * Every import from `src/react.ts` or `src/react/**` that leaves `src/react/` becomes `./index.js` (ESM) or `./index.cjs` (CJS), so what
 * React code takes from the core at run time must be exported by `src/index.ts` (test/reactBundle.test.ts builds both and checks).
 */
function coreFromIndex(): Plugin {
  const reactDir = path.resolve("src/react");
  const reactEntry = path.resolve("src/react.ts");
  return {
    name: "core-from-index",
    setup(build) {
      const format = build.initialOptions.format;
      build.onResolve({ filter: /^\.\.?\// }, (args) => {
        if (args.importer !== reactEntry && !args.importer.startsWith(reactDir + path.sep)) return undefined;
        if (path.resolve(args.resolveDir, args.path).startsWith(reactDir + path.sep)) return undefined;
        return { path: format === "cjs" ? "./index.cjs" : "./index.js", external: true };
      });
    },
  };
}

/**
 * The ESM core is split so a bundler leaves out what a page doesn't use (interface v2-plan H2b: one `index.js` was
 * evaluated whole on every zen.land page). Every core source file is an entry, so esbuild's `splitting` puts each
 * module's code in its own chunk and `index.js` only re-exports; with `"sideEffects": false` in package.json webpack
 * skips the chunks a page never reaches. Only `index.js` is public (package.json `exports`); the other entry files
 * exist only to make the chunks. Rule that keeps this safe: no core module may run code with effects at import
 * (no globals, no registration); `zenland` (the default client) is a plain value and is dropped when unused.
 * CJS stays one bundle (`index.cjs`). No `clean` here (the configs run in parallel): `npm run build` empties dist first.
 */
const coreEntries = ["src/**/*.ts", "!src/react.ts", "!src/react/**"];

export default defineConfig([
  // Core, CommonJS: one bundle + types for both formats
  {
    entry: { index: "src/index.ts" },
    format: ["cjs"],
    dts: { entry: { index: "src/index.ts" } },
    sourcemap: true,
    external: ["react", "@tanstack/react-query"],
  },
  // Core, ESM: split into chunks (see above)
  {
    entry: coreEntries,
    format: ["esm"],
    splitting: true,
    dts: { entry: { index: "src/index.ts" } },
    sourcemap: true,
    external: ["react", "@tanstack/react-query"],
  },
  // React bundle (requires React + React Query); the core comes from the core bundle (coreFromIndex)
  {
    entry: { react: "src/react.ts" },
    format: ["cjs", "esm"],
    dts: true,
    sourcemap: true,
    external: ["react", "@tanstack/react-query"],
    esbuildPlugins: [coreFromIndex()],
    esbuildOptions(options) {
      options.banner = {
        js: '"use client";',
      };
    },
  },
]);
