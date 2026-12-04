import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const rootDir = resolve(import.meta.dir, "..");
const outDir = resolve(rootDir, "dist/public");

mkdirSync(outDir, { recursive: true });

const result = await Bun.build({
  entrypoints: [resolve(rootDir, "src/board/main.tsx")],
  outdir: outDir,
  naming: "app.js",
  target: "browser",
  minify: true,
  sourcemap: "linked",
});

if (!result.success) {
  console.error("[omaslate] Board build failed:");
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

const staticCopies: Array<[string, string]> = [
  ["src/board/index.html", "index.html"],
  ["src/board/manifest.webmanifest", "manifest.webmanifest"],
  ["src/board/styles.css", "app.css"],
  ["src/board/faces/airport.css", "faces/airport.css"],
  ["src/board/faces/omarchy.css", "faces/omarchy.css"],
  ["assets/icon.svg", "icon.svg"],
  ["assets/apple-touch-icon.png", "apple-touch-icon.png"],
  ["assets/icon-192.png", "icon-192.png"],
  ["assets/icon-512.png", "icon-512.png"],
  [
    "node_modules/@fontsource/barlow-condensed/files/barlow-condensed-latin-500-normal.woff2",
    "fonts/barlow-condensed-500.woff2",
  ],
  [
    "node_modules/@fontsource/barlow-condensed/files/barlow-condensed-latin-600-normal.woff2",
    "fonts/barlow-condensed-600.woff2",
  ],
  [
    "node_modules/@fontsource/barlow-condensed/files/barlow-condensed-latin-700-normal.woff2",
    "fonts/barlow-condensed-700.woff2",
  ],
  [
    "node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2",
    "fonts/jetbrains-mono-400.woff2",
  ],
  [
    "node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-600-normal.woff2",
    "fonts/jetbrains-mono-600.woff2",
  ],
  [
    "node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-700-normal.woff2",
    "fonts/jetbrains-mono-700.woff2",
  ],
];

for (const [srcRel, destRel] of staticCopies) {
  const destPath = resolve(outDir, destRel);
  mkdirSync(dirname(destPath), { recursive: true });
  copyFileSync(resolve(rootDir, srcRel), destPath);
}

const versionedAssets = [
  "app.js",
  "app.css",
  "faces/airport.css",
  "faces/omarchy.css",
] as const;

const buildHash = createHash("sha256");
for (const relPath of versionedAssets) {
  buildHash.update(relPath);
  buildHash.update("\0");
  buildHash.update(readFileSync(resolve(outDir, relPath)));
  buildHash.update("\0");
}
const buildId = buildHash.digest("hex").slice(0, 12);

writeFileSync(resolve(outDir, "build-id.txt"), `${buildId}\n`, "utf8");

const indexPath = resolve(outDir, "index.html");
let indexHtml = readFileSync(indexPath, "utf8");

const assetReplacements: Array<[string, string]> = [
  ['href="/app.css"', `href="/app.css?v=${buildId}"`],
  ['href="/faces/airport.css"', `href="/faces/airport.css?v=${buildId}"`],
  ['href="/faces/omarchy.css"', `href="/faces/omarchy.css?v=${buildId}"`],
  ['src="/app.js"', `src="/app.js?v=${buildId}"`],
];

for (const [needle, stamped] of assetReplacements) {
  if (!indexHtml.includes(needle)) {
    throw new Error(
      `[omaslate] Expected ${needle} in src/board/index.html for build-id stamping`,
    );
  }
  indexHtml = indexHtml.replace(needle, stamped);
}

if (!indexHtml.includes("</head>")) {
  throw new Error("[omaslate] Expected </head> in src/board/index.html");
}
indexHtml = indexHtml.replace(
  /(\n?)([ \t]*)<\/head>/,
  `$1$2  <meta name="omaslate-build-id" content="${buildId}" />\n$2</head>`,
);

writeFileSync(indexPath, indexHtml, "utf8");

console.log(
  `[omaslate] Built Board PWA into ${outDir} (buildId=${buildId}, ${result.outputs.length} bundle output${result.outputs.length === 1 ? "" : "s"}, ${staticCopies.length} static assets)`,
);
