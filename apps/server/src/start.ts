/**
 * The entry point: checks the Node version before anything loads `node:sqlite`,
 * which older Node versions lack (they would fail with an unhelpful import error).
 */
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Socrates needs Node 22.13 or later; this is Node ${process.versions.node}. Install a newer Node (https://nodejs.org) and run it again.`);
  process.exit(1);
}
await import("./main");
export {};
