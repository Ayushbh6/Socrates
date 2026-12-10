/** Start Socrates: `pnpm server`, or `pnpm socrates`, which also builds the web app and opens it (architecture/server.md). */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { HOST, resolveConfig } from "./config";
import { buildServer } from "./app";
import { HomeInUseError } from "./home-lock";
import { Runtime, redact } from "./runtime";
import { readSessionSecret, sessionSecret } from "./security";

async function main(): Promise<void> {
  const lifetime = new AbortController();
  let runtime: Runtime | undefined;
  let app: FastifyInstance | undefined;
  let stopping: Promise<void> | undefined;
  const close = () => stopping ??= (async () => {
    // The live hub drains cancellation persistence before the ledger closes.
    try { await app?.close(); } finally { await runtime?.close(); }
  })();
  const stop = () => {
    lifetime.abort();
    // During startup, the catch below owns cleanup after open() unwinds.
    if (app) void close().catch((error) => {
      runtime?.log(`shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const config = resolveConfig();
    try {
      runtime = await Runtime.open(config, { signal: lifetime.signal });
    } catch (error) {
      // Started again while running: hand out the running server's link instead of failing.
      if (error instanceof HomeInUseError && await alreadyRunning(config.home, config.port)) return;
      throw error;
    }
    lifetime.signal.throwIfAborted();
    // Kept in the data folder, so browsers signed in before a restart stay signed in.
    const token = sessionSecret(config.home);
    app = await buildServer({ runtime, token });
    lifetime.signal.throwIfAborted();
    await app.listen({ host: HOST, port: config.port });
    lifetime.signal.throwIfAborted();
    const link = `http://${HOST}:${config.port}/auth?token=${token}`;
    console.log(`Socrates is running. Open ${link}`);
    if (process.argv.includes("--open")) openBrowser(link);
    console.log(`Data: ${config.home}${runtime.setup.length ? `\nSetup needed: ${runtime.setup.join(" ")}` : ""}`);
    const classic = classicData();
    if (classic) console.log(`Socrates 0.1's data is untouched in ${classic}. To open it, run: npx @socrates-ai/cli@0.1.20 --runtime-version v0.1.20`);
  } catch (error) {
    await close();
    if (!lifetime.signal.aborted) {
      const inUse = (error as { code?: string }).code === "EADDRINUSE";
      console.error(inUse ? "The Socrates port is in use. Stop that server or choose another SOCRATES_PORT." : `Socrates could not start: ${redact(error instanceof Error ? error.message : String(error), process.env)}`);
      process.exitCode = 1;
    }
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

/**
 * When this data folder's server answers on this port, print its sign-in link
 * (and open it with --open), so starting Socrates again is a way back in.
 */
async function alreadyRunning(home: string, port: number): Promise<boolean> {
  const token = readSessionSecret(home);
  if (!token) return false;
  const link = `http://${HOST}:${port}/auth?token=${token}`;
  try {
    // The link itself is the check: only the server holding this secret accepts it.
    const login = await fetch(link, { redirect: "manual", signal: AbortSignal.timeout(2_000) });
    if (login.status !== 302) return false;
  } catch {
    return false;
  }
  console.log(`Socrates is already running. Open ${link}`);
  if (process.argv.includes("--open")) openBrowser(link);
  return true;
}

/** Socrates 0.1's data folder, when there is one: this Socrates never reads it, so the user is told where it is. */
function classicData(): string | null {
  return [".Socrates", ".socrates"].map((name) => path.join(homedir(), name)).find((folder) => existsSync(folder)) ?? null;
}

/** Open the link in the default browser; if that fails, the printed link still works. */
function openBrowser(link: string): void {
  const [command, args] = process.platform === "darwin" ? ["open", [link]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", link]] : ["xdg-open", [link]];
  try {
    spawn(command as string, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {}
}

await main();
