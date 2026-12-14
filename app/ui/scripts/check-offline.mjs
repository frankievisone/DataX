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
// The desktop shell: capabilities may grant only these permissions, the CSP may name no
// network origin but the IPC one, and no updater or network plugin may be configured.
const ALLOWED_PERMISSIONS = new Set([
  "core:app:default", "core:event:default", "core:window:default", "dialog:allow-save", "dialog:allow-open",
]);
const tauriDir = join("..", "src-tauri");
let capFiles = [];
try {
  capFiles = readdirSync(join(tauriDir, "capabilities")).filter((f) => f.endsWith(".json"));
} catch {
  /* not present in a UI-only checkout */
}
for (const f of capFiles) {
  const cap = JSON.parse(readFileSync(join(tauriDir, "capabilities", f), "utf8"));
  for (const p of cap.permissions ?? []) {
    const id = typeof p === "string" ? p : p.identifier;
    if (!ALLOWED_PERMISSIONS.has(id)) {
      console.error(`capability ${f} grants ${id}: only ${[...ALLOWED_PERMISSIONS].join(", ")} are allowed`);
      bad++;
    }
  }
  if (cap.remote) {
    console.error(`capability ${f} allows remote URLs`);
    bad++;
  }
}
try {
  const conf = JSON.parse(readFileSync(join(tauriDir, "tauri.conf.json"), "utf8"));
  const csp = conf.app?.security?.csp ?? "";
  if (!csp) {
    console.error("tauri.conf.json has no Content Security Policy");
    bad++;
  }
  for (const m of csp.matchAll(/https?:\/\/[^\s;]+/g)) {
    if (m[0] !== "http://ipc.localhost") {
      console.error(`CSP allows a network origin: ${m[0]}`);
      bad++;
    }
  }
  if (conf.plugins?.updater || conf.bundle?.createUpdaterArtifacts) {
    console.error("tauri.conf.json configures the updater");
    bad++;
  }
  const cargo = readFileSync(join(tauriDir, "Cargo.toml"), "utf8");
  for (const forbidden of ["tauri-plugin-http", "tauri-plugin-updater", "tauri-plugin-shell", "reqwest", "tauri-plugin-websocket", "tauri-plugin-upload"]) {
    if (cargo.includes(forbidden)) {
      console.error(`src-tauri/Cargo.toml depends on ${forbidden}`);
      bad++;
    }
  }
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}

if (bad) {
  console.error(`\n${bad} network reference(s) found. The app must work fully offline.`);
  process.exit(1);
}
console.log(`Offline check passed: no network references; ${capFiles.length} capability file(s) grant no network, shell, opener or updater access.`);
