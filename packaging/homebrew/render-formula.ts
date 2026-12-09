#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const BOTTLE_TAG_RE = /^[a-z0-9_]+$/;
const SAFE_CELLAR_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;
const SAFE_BASENAME_RE = /^[A-Za-z0-9._-]+$/;

const DEFAULT_CELLARS = new Set([
  "/opt/homebrew/Cellar",
  "/usr/local/Cellar",
  "/home/linuxbrew/.linuxbrew/Cellar",
]);

interface BottleEntry {
  tag: string;
  cellar: string;
  sha256: string;
  filename: string;
  localFilename: string;
}

interface BottleJsonTag {
  filename: string;
  local_filename: string;
  sha256: string;
  cellar?: string;
}

interface BottleJsonFile {
  [formulaName: string]: {
    bottle: {
      root_url: string;
      cellar?: string;
      rebuild?: number;
      tags: Record<string, BottleJsonTag>;
    };
  };
}

function validateSha256(value: string, label: string): string {
  if (!SHA256_RE.test(value)) {
    throw new Error(`invalid ${label} sha256: ${JSON.stringify(value)}`);
  }
  return value.toLowerCase();
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function validateCellar(rawCellar: string): string {
  const cellar = rawCellar.replace(/^:/, "");
  if (cellar === "any" || cellar === "any_skip_relocation") {
    return cellar;
  }
  if (!SAFE_CELLAR_PATH_RE.test(cellar) || cellar.split("/").includes("..")) {
    throw new Error(`unsafe bottle cellar: ${JSON.stringify(rawCellar)}`);
  }
  return cellar;
}

function validateBasename(name: string, label: string): string {
  if (!SAFE_BASENAME_RE.test(name) || name === "." || name === "..") {
    throw new Error(`unsafe bottle ${label}: ${JSON.stringify(name)}`);
  }
  return name;
}

function loadBottles(
  bottlesDir: string,
  expectedRootUrl: string,
): {
  rootUrl: string;
  rebuild: number;
  entries: BottleEntry[];
} {
  const jsonPaths = readdirSync(bottlesDir)
    .filter((name) => name.endsWith(".bottle.json"))
    .sort()
    .map((name) => join(bottlesDir, name));

  if (jsonPaths.length === 0) {
    throw new Error(`no *.bottle.json files found in ${bottlesDir}`);
  }

  let rootUrl: string | undefined;
  let rebuild: number | undefined;
  const entriesByTag = new Map<string, BottleEntry>();

  for (const jsonPath of jsonPaths) {
    const data = JSON.parse(readFileSync(jsonPath, "utf8")) as BottleJsonFile;
    for (const formulaData of Object.values(data)) {
      const bottle = formulaData.bottle;
      const entryRoot = bottle.root_url;
      const entryRebuild = Number(bottle.rebuild ?? 0);

      if (entryRoot !== expectedRootUrl) {
        throw new Error(
          `unexpected bottle root_url: expected ${expectedRootUrl}, got ${entryRoot}`,
        );
      }

      if (rootUrl === undefined) {
        rootUrl = entryRoot;
      } else if (rootUrl !== entryRoot) {
        throw new Error(`inconsistent bottle root_url: ${rootUrl} vs ${entryRoot}`);
      }

      if (rebuild === undefined) {
        rebuild = entryRebuild;
      } else if (rebuild !== entryRebuild) {
        throw new Error(`inconsistent bottle rebuild: ${rebuild} vs ${entryRebuild}`);
      }

      const defaultCellar = bottle.cellar ?? "";
      for (const [tag, tagInfo] of Object.entries(bottle.tags)) {
        if (!BOTTLE_TAG_RE.test(tag)) {
          throw new Error(`unsafe bottle tag: ${JSON.stringify(tag)}`);
        }
        const rawCellar = String(tagInfo.cellar ?? defaultCellar);
        if (!rawCellar) {
          throw new Error(`missing cellar for tag ${JSON.stringify(tag)} in ${jsonPath}`);
        }
        const cellar = validateCellar(rawCellar);
        const sha256 = validateSha256(tagInfo.sha256, `bottle ${tag}`);
        const filename = validateBasename(tagInfo.filename, "filename");
        const localFilename = validateBasename(tagInfo.local_filename, "local_filename");
        entriesByTag.set(tag, {
          tag,
          cellar,
          sha256,
          filename,
          localFilename,
        });
      }
    }
  }

  if (rootUrl === undefined || entriesByTag.size === 0) {
    throw new Error(`no bottle tag entries found in ${bottlesDir}`);
  }

  const entries = [...entriesByTag.keys()]
    .sort()
    .map((tag) => entriesByTag.get(tag) as BottleEntry);

  return { rootUrl, rebuild: rebuild ?? 0, entries };
}

function prepareBottleUploads(
  bottlesDir: string,
  uploadDir: string,
  entries: BottleEntry[],
): void {
  mkdirSync(uploadDir, { recursive: true });
  for (const entry of entries) {
    const src = join(bottlesDir, entry.localFilename);
    if (!existsSync(src) || !statSync(src).isFile()) {
      throw new Error(`missing local bottle archive: ${src}`);
    }
    const actualSha = sha256File(src);
    if (actualSha !== entry.sha256) {
      throw new Error(
        `checksum mismatch for ${src}: expected ${entry.sha256}, got ${actualSha}`,
      );
    }
    copyFileSync(src, join(uploadDir, entry.filename));
  }
}

function formatCellar(rawCellar: string): string | null {
  const cellar = rawCellar.replace(/^:/, "");
  if (DEFAULT_CELLARS.has(cellar)) {
    return null;
  }
  if (cellar === "any" || cellar === "any_skip_relocation") {
    return `:${cellar}`;
  }
  return `"${cellar}"`;
}

function renderBottleBlock(rootUrl: string, rebuild: number, entries: BottleEntry[]): string {
  const formattedCellars = entries.map((e) => formatCellar(e.cellar));
  const cellarPrefixes = formattedCellars
    .filter((c): c is string => c !== null)
    .map((c) => `cellar: ${c}, `);
  const tagCol = cellarPrefixes.reduce((max, p) => Math.max(max, p.length), 0);
  const maxTagLen = entries.reduce((max, e) => Math.max(max, e.tag.length), 0);
  const digestCol = tagCol + maxTagLen + 2;

  const lines = ["  bottle do", `    root_url "${rootUrl}"`];
  if (rebuild > 0) {
    lines.push(`    rebuild ${rebuild}`);
  }
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const cellarTok = formattedCellars[i];
    const prefix = cellarTok !== null ? `cellar: ${cellarTok},` : "";
    const tagPart = `${entry.tag}:`;
    lines.push(
      `    sha256 ${prefix.padEnd(tagCol)}${tagPart.padEnd(digestCol - tagCol)}"${entry.sha256}"`,
    );
  }
  lines.push("  end");
  return lines.join("\n");
}

function renderFormula(opts: {
  repo: string;
  version: string;
  sourceSha256: string;
  webSha256: string;
  bottleBlock?: string;
}): string {
  const tag = `v${opts.version}`;
  const parts = [
    "class Geocow < Formula",
    '  desc "ETRS89 and British National Grid (OSTN15) CLI, HTTP API and web map"',
    '  homepage "https://geocow.uk"',
    `  url "https://github.com/${opts.repo}/archive/refs/tags/${tag}.tar.gz"`,
    `  sha256 "${opts.sourceSha256}"`,
    '  license all_of: ["MIT", "BSD-2-Clause"]',
  ];
  if (opts.bottleBlock !== undefined) {
    parts.push("", opts.bottleBlock);
  }
  parts.push(
    "",
    '  depends_on "pkgconf" => :build',
    '  depends_on "rust" => :build',
    '  depends_on "proj"',
    "",
    '  resource "web" do',
    `    url "https://github.com/${opts.repo}/releases/download/${tag}/geocow-web-${tag}.tar.gz"`,
    `    sha256 "${opts.webSha256}"`,
    "  end",
    "",
    "  def install",
    '    system "cargo", "install", *std_cargo_args',
    '    (pkgshare/"OSTN15_NTv2").install "OSTN15_NTv2/OSTN15_NTv2_OSGBtoETRS.gsb",',
    '                                     "OSTN15_NTv2/LICENCE.md"',
    '    resource("web").stage { (pkgshare/"web").install Dir["*"] }',
    "  end",
    "",
    "  test do",
    '    require "net/http"',
    '    require "uri"',
    "",
    '    assert_match version.to_s, shell_output("#{bin}/geocow --version")',
    "",
    '    output = pipe_output("#{bin}/geocow transform --to 27700", "POINT(-1.5 52.4)\\n")',
    '    assert_match "POINT(434115.", output',
    "",
    "    port = free_port",
    '    pid = spawn("#{bin}/geocow", "serve", "--bind", "127.0.0.1:#{port}")',
    "    begin",
    '      uri = URI("http://127.0.0.1:#{port}/api/health")',
    "      health = nil",
    "      50.times do",
    "        health = Net::HTTP.get(uri)",
    '        break if health.strip == "ok"',
    "",
    "        sleep 0.1",
    "      rescue Errno::ECONNREFUSED",
    "        sleep 0.1",
    "      end",
    '      assert_equal "ok", health&.strip',
    "",
    '      index = Net::HTTP.get(URI("http://127.0.0.1:#{port}/"))',
    '      assert_match "<title>geocow", index',
    "    ensure",
    "      if pid",
    "        begin",
    '          Process.kill("TERM", pid)',
    "          Process.wait(pid)",
    "        rescue Errno::ESRCH, Errno::ECHILD",
    "          nil",
    "        end",
    "      end",
    "    end",
    "  end",
    "end",
    "",
  );
  return parts.join("\n");
}

function main(): number {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    options: {
      repo: { type: "string" },
      version: { type: "string" },
      "source-sha256": { type: "string" },
      "web-sha256": { type: "string" },
      output: { type: "string" },
      "bottles-dir": { type: "string" },
      "prepare-upload": { type: "string" },
    },
  });

  try {
    const repo = values.repo ?? "";
    if (!REPO_RE.test(repo)) {
      throw new Error(`invalid --repo ${JSON.stringify(repo)}; expected OWNER/REPO`);
    }
    const rawVersion = values.version ?? "";
    const version = rawVersion.startsWith("v") ? rawVersion.slice(1) : rawVersion;
    if (!SEMVER_RE.test(version)) {
      throw new Error(`invalid --version ${JSON.stringify(rawVersion)}`);
    }
    const sourceSha256 = validateSha256(values["source-sha256"] ?? "", "source");
    const webSha256 = validateSha256(values["web-sha256"] ?? "", "web");
    const output = values.output ?? "";
    if (!output) {
      throw new Error("missing --output");
    }

    let bottleBlock: string | undefined;
    if (values["bottles-dir"] !== undefined) {
      const bottlesDir = resolve(values["bottles-dir"]);
      const expectedRootUrl = `https://github.com/${repo}/releases/download/v${version}`;
      const { rootUrl, rebuild, entries } = loadBottles(bottlesDir, expectedRootUrl);
      if (values["prepare-upload"] !== undefined) {
        prepareBottleUploads(bottlesDir, resolve(values["prepare-upload"]), entries);
      }
      bottleBlock = renderBottleBlock(rootUrl, rebuild, entries);
    } else if (values["prepare-upload"] !== undefined) {
      throw new Error("--prepare-upload requires --bottles-dir");
    }

    const rendered = renderFormula({
      repo,
      version,
      sourceSha256,
      webSha256,
      bottleBlock,
    });

    const outPath = resolve(output);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, rendered, "utf8");
    return 0;
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

process.exitCode = main();
