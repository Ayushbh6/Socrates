// Builds the npm package: the server and every @socrates/* workspace package in
// one ES module (third-party packages stay npm dependencies), plus the built web app.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("..", import.meta.url));
const root = path.resolve(cli, "../..");
const dist = path.join(cli, "dist");

rmSync(dist, { recursive: true, force: true });
execFileSync("pnpm", ["--filter", "@socrates/web", "build"], { cwd: root, stdio: "inherit" });

await build({
  entryPoints: [path.join(root, "apps/server/src/main.ts")],
  outfile: path.join(dist, "server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
  // Workspace packages are bundled from source; everything else is installed by npm.
  plugins: [{
    name: "externals",
    setup(b) {
      b.onResolve({ filter: /^[^./]/ }, (args) => (args.path.startsWith("@socrates/") ? undefined : { path: args.path, external: true }));
    },
  }],
  banner: { js: "import { createRequire as __socratesRequire } from 'node:module'; const require = __socratesRequire(import.meta.url);" },
});

const web = path.join(root, "apps/web/dist");
if (!existsSync(path.join(web, "index.html"))) throw new Error("The web app did not build.");
cpSync(web, path.join(dist, "web"), { recursive: true });
console.log("Built", path.relative(root, dist));
