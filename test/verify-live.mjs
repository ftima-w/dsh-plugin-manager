// Read-only validation of the live node half against the REAL ~/.dsh home.
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const mod = await import(pathToFileURL(join(process.env.USERPROFILE, ".dsh/plugins/dsh-plugin-manager/index.js")).href);
let handler = null;
mod.apply({
  effect: (fn) => { fn(); return () => {}; },
  logger: { info: () => {} },
  webServer: { register: (spec) => { handler = spec.handler; } },
});
const res = await new Promise((resolve) => {
  const req = { method: "GET", url: "/plugin-manager/api/state", on(ev, cb) { if (ev === "end") req.end = cb; if (ev === "error") req.err = cb; } };
  handler(req, { writeHead(c, h) { this.c = c; }, end(d) { resolve({ code: this.c, json: JSON.parse(d.toString("utf8")) }); } });
  req.end();
});
console.log("code:", res.code);
for (const p of res.json.installedPlugins) {
  console.log(`- ${p.name} v${p.version} ids=[${p.ids.join(",")}] disabled=${p.disabled} installed=${p.installed} source=${p.source} isLink=${p.isLink}`);
  console.log(`  ${p.location}`);
}
console.log("builtin packages:", res.json.plugins.length);
