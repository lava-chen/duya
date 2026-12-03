import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    kernel: "src/kernel.ts",
  },
  format: ["esm"],
  platform: "node",
  target: "node22",
  dts: false,
  sourcemap: true,
  clean: true,
  splitting: false,
  // Internal workspace packages are private. Inline them so the published
  // package has no @duya/* runtime dependency.
  noExternal: [/^@duya\//],
});
