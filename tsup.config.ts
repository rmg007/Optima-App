import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node20",
  outDir: "dist",
  clean: true,
  dts: false,
sourcemap: true,
  banner: { js: "#!/usr/bin/env node" },
  external: ["better-sqlite3", "tree-sitter", "tree-sitter-typescript"],
});
