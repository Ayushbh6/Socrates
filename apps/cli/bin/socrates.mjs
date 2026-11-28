#!/usr/bin/env node
// Socrates 2: checks Node before loading anything that needs it, then starts the
// local server and opens it in the browser (--no-open to only print the link).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  process.exit(0);
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(`Usage: socrates [--no-open]

Starts Socrates on http://127.0.0.1:4200 and opens it in your browser.
  --no-open   only print the link
Environment: SOCRATES_HOME (data folder, default ~/.socrates-v2), SOCRATES_PORT (default 4200).
Socrates 0.1: npx @socrates-ai/cli@0.1.20 --runtime-version v0.1.20`);
  process.exit(0);
}

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Socrates needs Node.js 22.13 or later (it uses node:sqlite); this is ${process.versions.node}. Install the current LTS from https://nodejs.org and run it again.`);
  process.exit(1);
}

process.env.SOCRATES_WEB_ROOT ??= fileURLToPath(new URL("../dist/web", import.meta.url));
if (!args.includes("--no-open") && !process.argv.includes("--open")) process.argv.push("--open");
process.removeAllListeners("warning");
process.on("warning", (warning) => { if (warning.name !== "ExperimentalWarning") console.warn(warning); });
await import("../dist/server.mjs");
