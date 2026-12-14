// Fails if the built UI (dist/) or the source references anything on the network.
// Allowed: the Tauri IPC origin and XML/SVG namespace identifiers (not fetched).
// Run after `npm run build`: npm run check:offline
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ALLOWED = [
  /^http:\/\/ipc\.localhost/,
  /^https?:\/\/www\.w3\.org\//,       // namespace strings inside React/SVG, never requested
  /^https?:\/\/reactjs\.org\/docs\/error-decoder/, // React's error message text, never requested
  /^https?:\/\/react\.dev\/errors/,
];
const URL_RE = /\bhttps?:\/\/[^\s"'`<>)]+/g;

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(js|mjs|css|html|ts|tsx|json)$/.test(name)) yield p;
  }
}

let bad = 0;
for (const root of ["dist", "src", "index.html"]) {
  let list;
  try {
    list = statSync(root).isDirectory() ? [...files(root)] : [root];
  } catch {
    continue;
  }
  for (const f of list) {
    for (const m of readFileSync(f, "utf8").matchAll(URL_RE)) {
      if (!ALLOWED.some((re) => re.test(m[0]))) {
        console.error(`network reference in ${f}: ${m[0]}`);
        bad++;
      }
    }
  }
}
if (bad) {
  console.error(`\n${bad} network reference(s) found. The app must work fully offline.`);
  process.exit(1);
}
console.log("Offline check passed: no network references.");
