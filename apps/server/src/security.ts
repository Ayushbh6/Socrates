import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import { writePrivateFile } from "./private-file";

/** The version's session cookie. Browser cookies are shared across ports on the same host. */
export const SESSION_COOKIE = "socrates_v2_session";

/** How long a browser stays signed in: 400 days, the longest browsers keep a cookie. */
const SESSION_MAX_AGE = 400 * 24 * 60 * 60;

/** The file in the data folder that keeps the secret between launches. */
export const SESSION_FILE = "session.key";

/** What a browser without the session is told, on the page and in the API error. */
export const SIGN_IN_MESSAGE = "Open the link Socrates printed when it started, or run socrates in a terminal (pnpm socrates in a source checkout), which opens Socrates signed in. If Socrates is already running, that prints the link again.";

/** A fresh random secret. */
export function sessionToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The secret kept in the data folder, or null when there is none yet or it is malformed. */
export function readSessionSecret(home: string): string | null {
  try {
    const secret = readFileSync(path.join(home, SESSION_FILE), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(secret) ? secret : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The session secret for this launch: the one kept in the data folder, so a
 * browser signed in before a restart stays signed in, or a new one saved
 * there (owner-only) when the file is missing. Deleting the file signs every
 * browser out at the next start.
 */
export function sessionSecret(home: string): string {
  const kept = readSessionSecret(home);
  const file = path.join(home, SESSION_FILE);
  if (kept) {
    chmodSync(file, 0o600);
    return kept;
  }
  const secret = sessionToken();
  writePrivateFile(file, `${secret}\n`);
  return secret;
}

export function sameSecret(given: string | undefined, token: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookie(request: FastifyRequest, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

/** The session from the cookie, or a bearer header for scripts. */
export function authorized(request: FastifyRequest, token: string): boolean {
  const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  return sameSecret(cookie(request, SESSION_COOKIE), token) || sameSecret(bearer, token);
}

/**
 * Every request (architecture/server.md, "Security"): the Host must be this
 * server's own address, so a site cannot reach it through a rebound domain;
 * a browser Origin must be this server, so another tab cannot drive it; and
 * everything but /api/health and the /auth link needs the session.
 */
export function guard(port: number, token: string) {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const origins = hosts.map((h) => `http://${h}`);
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!hosts.includes(request.headers.host ?? "")) return refuse(request, reply, 403, "forbidden_host", "Open Socrates at 127.0.0.1 or localhost.");
    const origin = request.headers.origin;
    if (origin !== undefined && !origins.includes(origin)) return refuse(request, reply, 403, "forbidden_origin", "Requests from other sites are refused.");
    if (request.headers["sec-fetch-site"] === "cross-site") return refuse(request, reply, 403, "forbidden_origin", "Requests from other sites are refused.");
    const route = request.url.split("?")[0];
    if (route === "/api/health" || route === "/auth") return;
    if (!authorized(request, token)) return refuse(request, reply, 401, "unauthorized", SIGN_IN_MESSAGE);
  };
}

/**
 * Refuse and close the connection. A refused WebSocket upgrade is never
 * handed to the WebSocket server, so its socket must be ended here, or it
 * would stay open and keep the server from shutting down.
 */
function refuse(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
  if (request.headers.upgrade) reply.raw.once("finish", () => request.raw.socket.destroy());
  // A browser opening the page gets a page, not JSON.
  if (wantsPage(request)) return reply.code(status).header("connection", "close").type("text/html; charset=utf-8").send(page(code, message));
  return reply.code(status).header("connection", "close").send(problem(code, message));
}

/** A browser opening a page, rather than a script or the web app's own requests. */
export function wantsPage(request: FastifyRequest): boolean {
  return request.method === "GET" && !request.headers.upgrade && (request.headers.accept ?? "").includes("text/html");
}

/**
 * The page a browser gets in place of the app when it is refused: styled like
 * the app (light or dark, following the system), with no script and nothing
 * from the server but the fixed message.
 */
export function page(code: string, message: string): string {
  const title = code === "unauthorized" ? "Sign in to Socrates" : "Socrates can't open here";
  const body = code === "unauthorized"
    ? message.replace("run socrates", "run <code>socrates</code>").replace("pnpm socrates", "<code>pnpm socrates</code>")
    : message;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Socrates</title>
<style>
:root{color-scheme:light dark;--bg:#f7f6f3;--card:#fff;--text:#1f1d1a;--muted:#6b665e;--line:#e4e0d8;--code:#f0ede7}
@media (prefers-color-scheme:dark){:root{--bg:#161514;--card:#1f1e1c;--text:#ece9e3;--muted:#a19b91;--line:#34322e;--code:#2a2826}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
main{max-width:30rem;margin:1.5rem;padding:2rem 2.25rem;background:var(--card);border:1px solid var(--line);border-radius:14px}
h1{margin:0 0 .75rem;font-size:1.25rem;font-weight:600}p{margin:0;color:var(--muted)}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);padding:.1rem .35rem;border-radius:5px;color:var(--text)}
</style>
<main><h1>${title}</h1><p>${body}</p></main></html>`;
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE}`;
}

export function problem(code: string, message: string) {
  return { error: { code, message } };
}
