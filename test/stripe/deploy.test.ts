import { readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { OUTPUT_DIRECTORY, SITE_FILES, publishSite } from "../../scripts/publish-site.mjs";

const root = new URL("../../", import.meta.url);
const rootPath = fileURL(root);

function fileURL(url: URL): string {
  return decodeURIComponent(url.pathname);
}

describe("website billing deploy", () => {
  it("gives the functions their own package, pinned to the same versions", () => {
    const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
    const api = JSON.parse(readFileSync(new URL("api/package.json", root), "utf8"));
    const vercel = JSON.parse(readFileSync(new URL("vercel.json", root), "utf8"));
    expect(pkg.dependencies.stripe).toBe("23.2.0");
    expect(api.dependencies).toEqual(pkg.dependencies);
    expect(api.engines.node).toBe("22.x");
    expect(vercel.installCommand.length).toBeLessThanOrEqual(256);
    expect(vercel.installCommand).toBe("sh scripts/vercel-install.sh");
    const script = readFileSync(new URL("scripts/vercel-install.sh", root), "utf8");
    expect(script).toContain(`stripe@${pkg.dependencies.stripe}`);
    expect(script).toContain(`@supabase/supabase-js@${pkg.dependencies["@supabase/supabase-js"]}`);
    expect(vercel.functions).toBeUndefined();
  });

  it("keeps the functions and their modules in the deployment, and the page scripts self-hosted", () => {
    const ignore = readFileSync(new URL(".vercelignore", root), "utf8")
      .split("\n")
      .map((line) => line.trim());
    for (const blocked of ["api", "site", "api/stripe", "api/package.json"]) {
      expect(ignore).not.toContain(blocked);
    }
    // A bare "package.json" would also hide api/package.json from the upload.
    expect(ignore).toContain("/package.json");
    expect(ignore).not.toContain("package.json");
    const vercel = JSON.parse(readFileSync(new URL("vercel.json", root), "utf8"));
    const csp = vercel.headers
      .flatMap((entry: { headers: Array<{ key: string; value: string }> }) => entry.headers)
      .find((header: { key: string }) => header.key === "content-security-policy");
    expect(csp.value).toContain("script-src 'self'");
    expect(csp.value).toContain("connect-src 'self'");
    expect(csp.value).not.toContain("js.stripe.com");
  });

  it("publishes an allowlist and leaves the routing rules in place", () => {
    const vercel = JSON.parse(readFileSync(new URL("vercel.json", root), "utf8"));
    expect(vercel.buildCommand).toBe("node scripts/publish-site.mjs");
    expect(vercel.outputDirectory).toBe(OUTPUT_DIRECTORY);
    expect(vercel.outputDirectory).not.toBe(".");
    const ignore = readFileSync(new URL(".vercelignore", root), "utf8");
    expect(ignore).toContain("!scripts/publish-site.mjs");
    expect(ignore).toContain("!scripts/vercel-install.sh");
    expect(ignore).toContain("\nsite-dist\n");
    expect(readFileSync(new URL(".gitignore", root), "utf8")).toContain("site-dist/");

    expect(vercel.redirects.map((rule: { source: string }) => rule.source)).toEqual([
      "/",
      "/",
      "/:path*",
      "/:path*",
      "/:path*",
      "/thesis.html",
      "/thesis",
      "/dashboard.html",
      "/dashboard",
      "/site/stripe/:path*",
      "/api/package.json",
      "/api/package-lock.json",
      "/api/_lib/:path*",
      "/api/:path*.mjs",
      "/scripts/vercel-install.sh",
      "/package.json",
      "/package-lock.json",
    ]);
    expect(vercel.redirects.filter((rule: { source: string }) => rule.source === "/thesis" || rule.source === "/dashboard")
      .every((rule: { destination: string; permanent: boolean }) => rule.destination === "/research.html" && rule.permanent)).toBe(true);
    const devHosts = vercel.redirects
      .flatMap((rule: { has?: Array<{ value: string }> }) => rule.has ?? [])
      .map((has: { value: string }) => has.value);
    expect(devHosts).toEqual(["costgrid.dev", "www.costgrid.dev", "costgrid.dev", "www.costgrid.dev", "www.costgrid.org"]);
    expect(vercel.headers.map((entry: { source: string }) => entry.source)).toEqual([
      "/demo/api/(.*)",
      "/(.*)",
      "/vendor/(.*)",
      "/((?!vendor/).*).js",
      "/(.*).css",
      "/(.*).woff2",
      "/(.*).(mp4|webp|jpg|jpeg|png|gif|svg|ico|avif)",
    ]);
  });
});

describe("marketing site publish", () => {
  const outDir = join(rootPath, OUTPUT_DIRECTORY);

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  it("copies the allowlist byte for byte and nothing else", () => {
    publishSite();
    expect(walk(outDir).sort()).toEqual([...SITE_FILES].sort());
    for (const rel of SITE_FILES) {
      const published = readFileSync(join(outDir, rel));
      const source = readFileSync(join(rootPath, rel));
      expect(published.equals(source), rel).toBe(true);
    }
    for (const hidden of [
      "LICENSE",
      "README.md",
      "package.json",
      "vercel.json",
      ".vercelignore",
      "api/stripe/webhook.mjs",
      "api/_lib/clients.mjs",
      "site/stripe/plans.mjs",
      "scripts/vercel-install.sh",
      "scripts/publish-site.mjs",
      "fonts/manrope-latin-400-normal.woff2",
      "costgrid-ui.css",
      "topology.js",
    ]) {
      expect(SITE_FILES, hidden).not.toContain(hidden);
    }
  });

  it("includes every asset the pages request, including the demo snapshots", () => {
    const missing: string[] = [];
    const pages = SITE_FILES.filter((rel) =>
      !rel.startsWith("vendor/") &&
      (rel.endsWith(".html") || rel.endsWith(".css") || rel.endsWith(".js") || rel === "robots.txt" || rel === "sitemap.xml"));
    for (const rel of pages) {
      const text = readFileSync(join(rootPath, rel), "utf8");
      for (const ref of references(text)) {
        const local = localPath(rel, ref);
        if (!local || !isAssetPath(local) || SITE_FILES.includes(local)) continue;
        if (statIsFile(join(rootPath, local))) missing.push(`${rel} -> ${local}`);
      }
    }
    expect(missing).toEqual([]);

    const demoData = readFileSync(join(rootPath, "demo/demo-data.js"), "utf8");
    const snapshots = demoData.slice(demoData.indexOf("const SNAPSHOTS"), demoData.indexOf("};"));
    for (const match of snapshots.matchAll(/:\s*"([^"]+)"/g)) {
      expect(SITE_FILES).toContain(`demo/api/${match[1]}.json`);
    }
    expect(SITE_FILES).toContain("demo/api/statement-2026-08.json");
    expect(SITE_FILES).toContain("demo/api/statement.csv");
    expect(SITE_FILES).toContain("demo/api/statement-2026-08.csv");
  });
});

function walk(dir: string, prefix = ""): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) found.push(...walk(full, rel));
    else found.push(rel);
  }
  return found;
}

function statIsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function references(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/https:\/\/costgrid\.org(\/[^\s"'<>)]*)/g)) found.push(match[0]);
  for (const match of text.matchAll(/[`"']([^`"'\n]+)[`"']/g)) {
    const value = match[1];
    if (value.length > 300 || value.includes(" ") || value.includes("${")) continue;
    found.push(value);
  }
  return found;
}

function isAssetPath(rel: string): boolean {
  return /\.(html|css|js|mjs|json|csv|png|svg|webp|mp4|ico|woff2|txt|xml)$/.test(rel);
}

function localPath(fromFile: string, raw: string): string | null {
  let ref = raw.trim();
  if (
    ref === "" ||
    ref.startsWith("data:") ||
    ref.startsWith("mailto:") ||
    ref.startsWith("tel:") ||
    ref.startsWith("#") ||
    ref.startsWith("javascript:")
  ) {
    return null;
  }
  if (ref.startsWith("https://costgrid.org")) ref = ref.slice("https://costgrid.org".length) || "/";
  else if (ref.startsWith("http://") || ref.startsWith("https://") || ref.startsWith("//")) return null;
  ref = ref.split("#")[0].split("?")[0];
  if (!ref || ref.startsWith("/api/") || ref === "/api") return null;
  const directory = ref.endsWith("/");
  const dir = fromFile.includes("/") ? fromFile.slice(0, fromFile.lastIndexOf("/")) : "";
  let rel = ref.startsWith("/") ? ref.slice(1) : posixJoin(dir, ref);
  rel = rel.replace(/\/+$/, "");
  if (directory) return rel === "" ? "index.html" : `${rel}/index.html`;
  if (rel === "." || rel === "..") return "index.html";
  if (rel.startsWith("../")) return null;
  return rel;
}

function posixJoin(dir: string, ref: string): string {
  const parts = `${dir}/${ref}`.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return stack.join("/");
}
