// Sets the release version in package.json, package-lock.json and the Python
// package, which must agree for the release workflow (and build-wheels.py).
// Plain X.Y.Z only: an npm prerelease (0.2.0-rc.1) is not a valid wheel version.
//
//   bun run scripts/set-version.ts 0.1.2

import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2]?.replace(/^v/, "");
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("usage: bun run scripts/set-version.ts <major.minor.patch>");
  process.exit(1);
}

const edit = (file: string, change: (text: string) => string) => {
  const before = readFileSync(file, "utf8");
  const after = change(before);
  if (after === before) throw new Error(`${file}: version not found or already ${version}`);
  writeFileSync(file, after);
  console.log(`${file}  ${version}`);
};

edit("package.json", (t) => t.replace(/^(  "version": )"[^"]+"/m, `$1"${version}"`));
// The lock file has the root version twice: at the top and under packages[""].
edit("package-lock.json", (t) => {
  const lock = JSON.parse(t);
  lock.version = version;
  lock.packages[""].version = version;
  return JSON.stringify(lock, null, 2) + "\n";
});
edit("python/langfuse_lite/__init__.py", (t) => t.replace(/^__version__ = "[^"]+"/m, `__version__ = "${version}"`));
