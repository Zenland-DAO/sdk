/**
 * `@zenland/sdk/react` must take the core from `@zenland/sdk`'s own bundle, never carry a copy (tsup.config.ts,
 * coreFromIndex). A copy doubled the SDK in every zen.land page's first load (interface v2-plan H2b) and gave React
 * code a second client class. Builds the package into a temporary folder in the package and reads the ESM and CJS React bundles.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let out: string;

beforeAll(() => {
  // Inside the package, so the bundles resolve its node_modules (viem) when loaded.
  out = mkdtempSync(join(process.cwd(), ".react-bundle-test-"));
  execFileSync("npx", ["tsup", "--out-dir", out, "--no-dts"], { stdio: "ignore" });
}, 120_000);

afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("react bundle", () => {
  it("imports the core from ./index.js and ./index.cjs only", () => {
    for (const [file, core] of [["react.js", "./index.js"], ["react.cjs", "./index.cjs"]]) {
      const code = readFileSync(join(out, file), "utf8");
      const specifiers = [...code.matchAll(/(?:from |require\()"([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(specifiers)).toEqual(new Set(["react", "react/jsx-runtime", "@tanstack/react-query", core]));
      // The core is ≈ 280 KB; the React part alone is ≈ 10 KB.
      expect(code.length).toBeLessThan(40_000);
    }
  });

  it("every name it takes from the core exists there", async () => {
    // Read, not run: loading the React bundle would load React itself.
    const esmCore = Object.keys(await import(pathToFileURL(join(out, "index.js")).href));
    const esmNames = [...readFileSync(join(out, "react.js"), "utf8").matchAll(/import \{([^}]+)\} from "\.\/index\.js"/g)]
      .flatMap((m) => m[1].split(",").map((n) => n.trim().split(/\s+as\s+/)[0]));
    expect(esmNames).toContain("createZenlandClient");
    for (const name of esmNames) expect(esmCore).toContain(name);

    const cjsCore = Object.keys(createRequire(import.meta.url)(join(out, "index.cjs")));
    const cjs = readFileSync(join(out, "react.cjs"), "utf8");
    const vars = [...cjs.matchAll(/var (\w+) = require\("\.\/index\.cjs"\)/g)].map((m) => m[1]);
    const cjsNames = vars.flatMap((v) => [...cjs.matchAll(new RegExp(`\\b${v}\\.(\\w+)`, "g"))].map((m) => m[1]));
    expect(cjsNames).toContain("createZenlandClient");
    for (const name of cjsNames) expect(cjsCore).toContain(name);
  });
});

describe("core ESM bundle (split, tsup.config.ts)", () => {
  it("index.js only re-exports chunks, so a bundler can leave out the unused ones", () => {
    const code = readFileSync(join(out, "index.js"), "utf8").replace(/\/\/# sourceMappingURL=.*\n?$/, "");
    const statements = code.replace(/(import|export)\s*(\{[^}]*\}\s*(from\s*)?)?("[^"]+")?;/g, "").trim();
    expect(statements).toBe("");
    expect(code).toMatch(/from "\.\/chunk-[A-Z0-9]+\.js"/);
  });

  it("ESM and CJS export the same names", async () => {
    const esm = Object.keys(await import(pathToFileURL(join(out, "index.js")).href)).sort();
    const cjs = Object.keys(createRequire(import.meta.url)(join(out, "index.cjs"))).filter((k) => k !== "default").sort();
    expect(esm.length).toBeGreaterThan(50);
    expect(esm).toEqual(cjs);
  });

  it("package.json says the package has no side effects (what lets webpack drop chunks)", () => {
    expect(JSON.parse(readFileSync("package.json", "utf8")).sideEffects).toBe(false);
  });
});
