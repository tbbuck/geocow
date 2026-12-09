#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const PACKAGE_HEADER_RE = /^\[package\][ \t]*$/m;
const NEXT_SECTION_RE = /^\[/gm;
const TOML_VERSION_RE = /^([ \t]*version[ \t]*=[ \t]*")([^"]+)(")/m;
const LOCK_GEOCOW_RE = /(\[\[package\]\]\s*\nname\s*=\s*"geocow"\s*\nversion\s*=\s*")([^"]+)(")/gm;
const JSON_VERSION_RE = /^([ \t]*"version"[ \t]*:[ \t]*")([^"]+)(")/m;

function normalizeExplicitVersion(raw: string): string {
  const ver = raw.startsWith("v") ? raw.slice(1) : raw;
  if (!SEMVER_RE.test(ver)) {
    throw new Error(`invalid semver version: ${JSON.stringify(raw)}`);
  }
  return ver;
}

function findPackageSpan(cargoToml: string): [number, number] {
  const header = PACKAGE_HEADER_RE.exec(cargoToml);
  if (!header) {
    throw new Error("Cargo.toml is missing a [package] section");
  }
  const start = header.index + header[0].length;
  NEXT_SECTION_RE.lastIndex = start;
  const nextSection = NEXT_SECTION_RE.exec(cargoToml);
  const end = nextSection ? nextSection.index : cargoToml.length;
  return [start, end];
}

function readCargoTomlVersion(cargoToml: string): string {
  const [start, end] = findPackageSpan(cargoToml);
  const match = TOML_VERSION_RE.exec(cargoToml.slice(start, end));
  if (!match) {
    throw new Error("Cargo.toml [package] section is missing version");
  }
  return match[2];
}

function readCargoLockVersion(cargoLock: string): string {
  const matches = [...cargoLock.matchAll(LOCK_GEOCOW_RE)];
  if (matches.length !== 1) {
    throw new Error(`expected 1 geocow package entry in Cargo.lock, found ${matches.length}`);
  }
  return matches[0][2];
}

function readWebPackageVersion(packageJson: string): string {
  const data = JSON.parse(packageJson) as { version?: unknown };
  if (typeof data.version !== "string") {
    throw new Error("web/package.json is missing a string version field");
  }
  return data.version;
}

function resolveTargetVersion(
  current: string,
  target: string,
  allowRelative: boolean,
): string {
  if (target === "patch" || target === "minor" || target === "major") {
    if (!allowRelative) {
      throw new Error(`--check requires an explicit version, not ${JSON.stringify(target)}`);
    }
    const match = SEMVER_RE.exec(current);
    if (!match) {
      throw new Error(`current Cargo.toml version is not valid semver: ${JSON.stringify(current)}`);
    }
    if (current.includes("-")) {
      throw new Error(
        `refusing ${target} bump from prerelease version ${JSON.stringify(current)}; pass an explicit version`,
      );
    }
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (target === "major") return `${major + 1}.0.0`;
    if (target === "minor") return `${major}.${minor + 1}.0`;
    return `${major}.${minor}.${patch + 1}`;
  }
  return normalizeExplicitVersion(target);
}

function updateCargoToml(content: string, target: string): string {
  const [start, end] = findPackageSpan(content);
  const section = content.slice(start, end);
  let count = 0;
  const updatedSection = section.replace(
    TOML_VERSION_RE,
    (_m, pre: string, _old: string, post: string) => {
      count += 1;
      return `${pre}${target}${post}`;
    },
  );
  if (count !== 1) {
    throw new Error("failed to update [package] version in Cargo.toml");
  }
  return content.slice(0, start) + updatedSection + content.slice(end);
}

function updateCargoLock(content: string, target: string): string {
  let count = 0;
  const updated = content.replace(
    LOCK_GEOCOW_RE,
    (_m, pre: string, _old: string, post: string) => {
      count += 1;
      return `${pre}${target}${post}`;
    },
  );
  if (count !== 1) {
    throw new Error(`expected 1 geocow package entry in Cargo.lock, updated ${count}`);
  }
  return updated;
}

function updateWebPackageJson(content: string, target: string): string {
  readWebPackageVersion(content);
  let count = 0;
  const updated = content.replace(
    JSON_VERSION_RE,
    (_m, pre: string, _old: string, post: string) => {
      count += 1;
      return `${pre}${target}${post}`;
    },
  );
  if (count !== 1) {
    throw new Error("failed to update version in web/package.json");
  }
  if (readWebPackageVersion(updated) !== target) {
    throw new Error("web/package.json version update did not take effect as expected");
  }
  return updated;
}

function checkVersions(root: string, expected: string): string[] {
  const checks: Array<[string, (content: string) => string]> = [
    ["Cargo.toml", readCargoTomlVersion],
    ["Cargo.lock", readCargoLockVersion],
    ["web/package.json", readWebPackageVersion],
  ];
  const mismatches: string[] = [];
  for (const [rel, reader] of checks) {
    const actual = reader(readFileSync(resolve(root, rel), "utf8"));
    if (actual !== expected) {
      mismatches.push(`${rel}: expected ${expected}, found ${actual}`);
    }
  }
  return mismatches;
}

function main(): number {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      check: { type: "boolean", default: false },
      root: { type: "string", default: "." },
    },
  });

  if (positionals.length !== 1) {
    console.error("usage: node packaging/bump-version.ts [--check] [--root DIR] <version|patch|minor|major>");
    return 1;
  }

  const targetArg = positionals[0];
  const root = resolve(values.root ?? ".");
  const cargoTomlPath = resolve(root, "Cargo.toml");
  const cargoLockPath = resolve(root, "Cargo.lock");
  const webPkgPath = resolve(root, "web", "package.json");

  let resolved: string;
  const cargoToml = readFileSync(cargoTomlPath, "utf8");
  try {
    const current = readCargoTomlVersion(cargoToml);
    resolved = resolveTargetVersion(current, targetArg, !values.check);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (values.check) {
    try {
      const mismatches = checkVersions(root, resolved);
      if (mismatches.length > 0) {
        for (const msg of mismatches) {
          console.error(`version mismatch in ${msg}`);
        }
        return 1;
      }
      console.log(resolved);
      return 0;
    } catch (err) {
      console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  try {
    const cargoLock = readFileSync(cargoLockPath, "utf8");
    const webPkg = readFileSync(webPkgPath, "utf8");

    const newCargoToml =
      readCargoTomlVersion(cargoToml) === resolved ? cargoToml : updateCargoToml(cargoToml, resolved);
    const newCargoLock =
      readCargoLockVersion(cargoLock) === resolved ? cargoLock : updateCargoLock(cargoLock, resolved);
    const newWebPkg =
      readWebPackageVersion(webPkg) === resolved ? webPkg : updateWebPackageJson(webPkg, resolved);

    if (newCargoToml !== cargoToml) writeFileSync(cargoTomlPath, newCargoToml, "utf8");
    if (newCargoLock !== cargoLock) writeFileSync(cargoLockPath, newCargoLock, "utf8");
    if (newWebPkg !== webPkg) writeFileSync(webPkgPath, newWebPkg, "utf8");
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  console.log(resolved);
  return 0;
}

process.exitCode = main();
