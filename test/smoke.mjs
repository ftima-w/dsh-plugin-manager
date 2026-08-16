// Smoke test for dsh-plugin-manager node half — runs against a sandboxed fake
// DSH home (USERPROFILE is redirected), so real ~/.dsh is never touched.
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import assert from "node:assert";

const sandbox = join(tmpdir(), "dsh-pm-smoke-" + Date.now());
const HOME = join(sandbox, "home");
const PATCH = join(HOME, ".dsh/profiles/web/cordis.patch.yml");
const PKG = join(HOME, ".dsh/profiles/web/package.json");
const NM = join(HOME, ".dsh/profiles/web/node_modules");
const USR = join(HOME, ".dsh/plugins");
const TRASH = join(HOME, ".dsh/.trash/plugins");

// ---- fixture ----
mkdirSync(NM, { recursive: true });
mkdirSync(join(USR, "alpha"), { recursive: true });
mkdirSync(join(USR, "orphan"), { recursive: true });
mkdirSync(join(NM, "bravo"), { recursive: true });

writeFileSync(PATCH, "# patch\n- id: bravo-id\n  disabled: true\n- id: charlie-id\n  config:\n    x: 1\n".replace(/\n/g, "\n"));
writeFileSync(PKG, JSON.stringify({
  name: "dsh-profile-web",
  dependencies: {
    "alpha": "link:../plugins/alpha",
    "bravo": "^1.0.0"
  },
  dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "alpha", "bravo"] } }
}, null, 2));
writeFileSync(join(USR, "alpha", "package.json"), JSON.stringify({ name: "alpha", version: "1.0.0", description: "test alpha", dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
writeFileSync(join(USR, "alpha", "cordis.patch.yml"), "- insert:\n    - id: alpha-id\n      name: alpha\n");
writeFileSync(join(USR, "orphan", "package.json"), JSON.stringify({ name: "orphan", version: "0.0.1", dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
writeFileSync(join(USR, "orphan", "cordis.patch.yml"), "- insert:\n    - id: orphan-id\n");
writeFileSync(join(NM, "bravo", "package.json"), JSON.stringify({ name: "bravo", version: "2.0.0", description: "test bravo", dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
writeFileSync(join(NM, "bravo", "cordis.patch.yml"), "- insert:\n    - id: bravo-id\n      name: bravo\n");
symlinkSync(join(USR, "alpha"), join(NM, "alpha"), "junction");

// ---- load module under sandboxed home ----
process.env.USERPROFILE = HOME;
const mod = await import(pathToFileURL(join(import.meta.dirname, "..", "index.js")).href);

let handler = null;
const ctx = {
  effect: (fn) => { fn(); return () => {}; },
  logger: { info: () => {} },
  webServer: { register: (spec) => { handler = spec.handler; } },
};
mod.apply(ctx);
assert.ok(handler, "handler registered");

// fake req/res
function api(method, path, body) {
  return new Promise((resolve) => {
    const chunks = [];
    const req = {
      method,
      url: path,
      on(ev, cb) { if (ev === "data") chunks.cb = cb; if (ev === "end") req.endCb = cb; if (ev === "error") req.errCb = cb; },
    };
    const res = {
      writeHead(code, headers) { this.code = code; this.headers = headers; },
      end(data) { resolve({ code: this.code, json: JSON.parse(data.toString("utf8")) }); },
    };
    handler(req, res);
    if (body) { chunks.cb(Buffer.from(JSON.stringify(body))); req.endCb(); } else req.endCb();
  });
}

// 1. state lists installed plugins with correct disabled flags
let st = await api("GET", "/plugin-manager/api/state");
assert.equal(st.code, 200);
const byName = Object.fromEntries(st.json.installedPlugins.map((p) => [p.name, p]));
assert.ok(byName.alpha && byName.bravo && byName.orphan, "all plugins listed");
assert.equal(byName.alpha.ids.join(","), "alpha-id");
assert.equal(byName.alpha.disabled, false);
assert.equal(byName.alpha.source, "local");
assert.equal(byName.bravo.disabled, true, "bravo disabled via existing patch entry");
assert.equal(byName.orphan.installed, false);
console.log("state OK:", st.json.installedPlugins.map((p) => p.name + (p.disabled ? "(stopped)" : "") + (p.installed ? "" : "(orphan)")).join(", "));

// 2. stop alpha (no entry yet -> append)
let r = await api("POST", "/plugin-manager/api/action", { kind: "plugin-toggle", name: "alpha", disable: true });
assert.equal(r.json.ok, true, "stop alpha: " + r.json.message);
let patch = readFileSync(PATCH, "utf8");
assert.match(patch, /^- id: alpha-id\n  disabled: true$/m, "alpha disabled entry appended");
st = await api("GET", "/plugin-manager/api/state");
assert.equal(st.json.installedPlugins.find((p) => p.name === "alpha").disabled, true);
console.log("stop alpha OK:", r.json.message);

// 3. start bravo (entry has only disabled -> whole entry removed)
r = await api("POST", "/plugin-manager/api/action", { kind: "plugin-toggle", name: "bravo", disable: false });
assert.equal(r.json.ok, true, "start bravo: " + r.json.message);
patch = readFileSync(PATCH, "utf8");
assert.ok(!/bravo-id/.test(patch), "bravo entry removed entirely");
console.log("start bravo OK:", r.json.message);

// 4. start alpha again (entry has only disabled -> removed)
r = await api("POST", "/plugin-manager/api/action", { kind: "plugin-toggle", name: "alpha", disable: false });
assert.equal(r.json.ok, true, "start alpha: " + r.json.message);
patch = readFileSync(PATCH, "utf8");
assert.ok(!/alpha-id/.test(patch), "alpha entry removed entirely");
console.log("start alpha OK:", r.json.message);

// 5. idempotent
r = await api("POST", "/plugin-manager/api/action", { kind: "plugin-toggle", name: "alpha", disable: false });
assert.equal(r.json.ok, true, "start alpha again (no-op): " + r.json.message);

// 6. stop a plugin whose id has a config block (charlie doesn't exist -> use bravo-config case)
//    simulate: add config entry for alpha-id, then stop -> disabled line inserted into existing entry
writeFileSync(PATCH, "- id: alpha-id\n  config:\n    x: 1\n");
r = await api("POST", "/plugin-manager/api/action", { kind: "plugin-toggle", name: "alpha", disable: true });
assert.equal(r.json.ok, true);
patch = readFileSync(PATCH, "utf8");
assert.match(patch, /^- id: alpha-id\n  disabled: true\n  config:/m, "disabled inserted into existing config entry");
// and start again keeps config
r = await api("POST", "/plugin-manager/api/action", { kind: "plugin-toggle", name: "alpha", disable: false });
patch = readFileSync(PATCH, "utf8");
assert.match(patch, /^- id: alpha-id\n  config:/m);
assert.ok(!/disabled/.test(patch));
console.log("toggle with config block OK");

// 7. delete bravo (npm-style real dir): package.json cleaned + dir trashed
r = await api("POST", "/plugin-manager/api/action", { kind: "plugin-delete", name: "bravo" });
assert.equal(r.json.ok, true, "delete bravo: " + r.json.message);
const pkg = JSON.parse(readFileSync(PKG, "utf8"));
assert.ok(!("bravo" in pkg.dependencies), "bravo dep removed");
assert.ok(!pkg.dsh.profile.bundles.includes("bravo"), "bravo bundle removed");
assert.ok(!existsSync(join(NM, "bravo")), "bravo dir moved away");
assert.ok(readdirSync(TRASH).some((d) => d.endsWith("-bravo")), "bravo in trash");
console.log("delete bravo OK:", r.json.message);

// 8. delete alpha (link dep): target dir trashed + junction removed
r = await api("POST", "/plugin-manager/api/action", { kind: "plugin-delete", name: "alpha" });
assert.equal(r.json.ok, true, "delete alpha: " + r.json.message);
assert.ok(!existsSync(join(USR, "alpha")), "alpha target dir moved away");
assert.ok(!existsSync(join(NM, "alpha")), "alpha junction removed");
assert.ok(readdirSync(TRASH).some((d) => d.endsWith("-alpha")), "alpha in trash");
console.log("delete alpha OK:", r.json.message);

// 9. delete orphan local dir
r = await api("POST", "/plugin-manager/api/action", { kind: "plugin-delete", name: "orphan" });
assert.equal(r.json.ok, true, "delete orphan: " + r.json.message);
assert.ok(!existsSync(join(USR, "orphan")), "orphan dir moved away");
console.log("delete orphan OK:", r.json.message);

// 10. backups exist
const bak = readdirSync(join(HOME, ".dsh/profiles/web")).filter((f) => f.includes(".bak-"));
assert.ok(bak.length >= 3, "backups created: " + bak.length);
console.log("backups OK:", bak.length);

console.log("\nALL SMOKE TESTS PASSED ✅");
rmSync(sandbox, { recursive: true, force: true });
