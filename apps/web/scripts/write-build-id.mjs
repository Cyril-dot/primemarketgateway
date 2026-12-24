/* Writes apps/web/public/build.json with the current build id
 * (git sha, else the Vercel commit sha, else a timestamp).
 * Runs from the `prebuild` hook, so every deploy ships a fresh
 * id that the BuildWatcher can compare against in the browser.
 * Never fails the build: on any error it writes a timestamp id. */
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";

let id = process.env.VERCEL_GIT_COMMIT_SHA ?? "";
if (!id) {
  try {
    id = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    id = "";
  }
}
if (!id) id = String(Date.now());

writeFileSync(new URL("../public/build.json", import.meta.url), JSON.stringify({ build: id }));
console.log(`build id: ${id}`);
