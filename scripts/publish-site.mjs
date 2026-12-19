/*
 * Copies the marketing site into site-dist. vercel.json serves only that
 * directory, so a file is public when it is listed here and nowhere else.
 *
 * The /api functions are not part of this copy. Vercel deploys them from the
 * api/ directory at the repo root, and they import site/stripe. Those files
 * stay on the build machine and are not served.
 *
 * The list is the pages, style, scripts, fonts, images and demo fixtures the
 * live site already serves. Root Manrope files are not on the site. The demo
 * keeps its own font files, including Manrope, because those URLs are live.
 */
import { cpSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export const OUTPUT_DIRECTORY = "site-dist";

export const SITE_FILES = [
  "apple-touch-icon.png",
  "auth.js",
  "favicon.ico",
  "hero.js",
  "home-product.css",
  "home-sections.css",
  "home.css",
  "home.js",
  "index.html",
  "og-image.png",
  "privacy.html",
  "research.html",
  "robots.txt",
  "site.css",
  "site.js",
  "sitemap.xml",

  "fonts/LICENSE-plus-jakarta-sans.txt",
  "fonts/LICENSE.txt",
  "fonts/plus-jakarta-sans-latin-400-normal.woff2",
  "fonts/plus-jakarta-sans-latin-500-normal.woff2",
  "fonts/plus-jakarta-sans-latin-600-normal.woff2",
  "fonts/plus-jakarta-sans-latin-700-normal.woff2",
  "fonts/plus-jakarta-sans-latin-800-normal.woff2",

  "media/costgrid-favicon-16.svg",
  "media/costgrid-favicon-32.svg",
  "media/costgrid-favicon-48.svg",
  "media/costgrid-mark-dark.svg",
  "media/costgrid-mark-light-mono.svg",
  "media/costgrid-mark-light.svg",
  "media/hero.mp4",
  "media/hero.webp",

  "vendor/supabase-js-2.117.1.js",

  "demo/api/agents.json",
  "demo/api/history.json",
  "demo/api/models.json",
  "demo/api/overview.json",
  "demo/api/policies.json",
  "demo/api/routing.json",
  "demo/api/savings.json",
  "demo/api/spend-by-agent.json",
  "demo/api/spend-by-department.json",
  "demo/api/spend-by-model.json",
  "demo/api/spend-daily.json",
  "demo/api/statement-2026-08.csv",
  "demo/api/statement-2026-08.json",
  "demo/api/statement.csv",
  "demo/api/statement.json",
  "demo/api/tiers.json",
  "demo/api/topology.json",
  "demo/api/violations.json",
  "demo/app.js",
  "demo/demo-data.js",
  "demo/fonts/LICENSE-plus-jakarta-sans.txt",
  "demo/fonts/LICENSE.txt",
  "demo/fonts/jetbrains-mono-latin-400-normal.woff2",
  "demo/fonts/manrope-latin-400-normal.woff2",
  "demo/fonts/manrope-latin-500-normal.woff2",
  "demo/fonts/manrope-latin-600-normal.woff2",
  "demo/fonts/manrope-latin-700-normal.woff2",
  "demo/fonts/plus-jakarta-sans-latin-400-normal.woff2",
  "demo/fonts/plus-jakarta-sans-latin-500-normal.woff2",
  "demo/fonts/plus-jakarta-sans-latin-600-normal.woff2",
  "demo/fonts/plus-jakarta-sans-latin-700-normal.woff2",
  "demo/fonts/plus-jakarta-sans-latin-800-normal.woff2",
  "demo/gate.js",
  "demo/index.html",
  "demo/styles.css",
  "demo/topology-view.js",
];

const BLOCKED_PREFIXES = [
  "api/",
  "site/",
  "scripts/",
  "packages/",
  "docs/",
  "supabase/",
  "design-system/",
  "test/",
  ".github/",
  "fonts/manrope-",
];

const BLOCKED_EXACT = new Set([
  "LICENSE",
  "README.md",
  "package.json",
  "package-lock.json",
  "vercel.json",
  ".vercelignore",
  ".gitignore",
  "costgrid-ui.css",
  "topology.js",
  "Dockerfile",
  "tsconfig.json",
  "tsconfig.base.json",
  "vitest.config.ts",
  OUTPUT_DIRECTORY,
]);

export function assertSiteFiles(files = SITE_FILES) {
  const seen = new Set();
  for (const rel of files) {
    if (typeof rel !== "string" || rel === "" || rel.startsWith("/") || rel.includes("\\")) {
      throw new Error(`site file must be a relative path: ${rel}`);
    }
    const normal = normalize(rel);
    if (normal !== rel || normal.startsWith("..") || normal.includes("/../")) {
      throw new Error(`site file escapes the repo: ${rel}`);
    }
    if (seen.has(rel)) throw new Error(`site file listed twice: ${rel}`);
    seen.add(rel);
    if (BLOCKED_EXACT.has(rel) || BLOCKED_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
      throw new Error(`site file is not public: ${rel}`);
    }
    const from = join(root, rel);
    let info;
    try {
      info = statSync(from);
    } catch (err) {
      if (err && err.code === "ENOENT") throw new Error(`site file is missing: ${rel}`);
      throw err;
    }
    if (!info.isFile()) throw new Error(`site file is not a file: ${rel}`);
  }
}

export function publishSite() {
  assertSiteFiles();
  const outDir = join(root, OUTPUT_DIRECTORY);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const rel of SITE_FILES) {
    const to = join(outDir, rel);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(root, rel), to, { dereference: true });
  }
  return outDir;
}

function ranAsScript() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (ranAsScript()) {
  const outDir = publishSite();
  console.log(`published ${SITE_FILES.length} files to ${outDir}`);
}
