// Minify styles.css for distribution only: the repository keeps the commented
// source. Usage: node scripts/minify-css.mjs <out-dir>
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { transformSync } from "esbuild";

const outDir = process.argv[2] ?? ".";
const source = readFileSync("styles.css", "utf8");
const { code } = transformSync(source, { loader: "css", minify: true });
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "styles.css"), code);
console.log(
  `styles.css: ${source.length} -> ${code.length} chars (${(
    100 - (code.length / source.length) * 100
  ).toFixed(1)}% smaller)`
);
