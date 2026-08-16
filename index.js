/**
 * DSH 插件管理器 — node 半(内嵌后端,随 dsh web 同生共死)。
 *
 * 在宿主 webServer 上注册 /plugin-manager/api/* 路由,浏览器半(client.js)
 * 同源 fetch 即可,不再需要独立的 python 服务。
 *
 * 管理能力:
 *   GET  /plugin-manager/api/state   → { mcp, skills, installedPlugins, plugins, patchFile, ... }
 *   POST /plugin-manager/api/action  → { kind: "mcp-toggle" | "mcp-delete" | "skill-delete"
 *                                             | "plugin-toggle" | "plugin-delete", ... }
 *
 * 插件启停/删除:
 *   - 停止/启用:向 cordis.patch.yml 写入/移除 `- id: <id>` + `disabled: true`
 *     条目,宿主 HMR 监听 patch 文件,实时热生效,无需重启;
 *   - 删除:从 profile package.json 移除依赖与 bundles 条目,清理 patch 条目,
 *     把插件目录移入 ~/.dsh/.trash/plugins/<时间戳>-<名称> 回收站(可恢复)。
 *
 * 所有写操作先备份目标文件(.bak-时间戳),再改文件。
 */
import { readFileSync, writeFileSync, copyFileSync, readdirSync, existsSync, statSync, renameSync, mkdirSync, rmSync, realpathSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const name = "dsh-plugin-manager";
export const inject = ["webServer"];

const HOME = homedir();
const PATCH_FILE = join(HOME, ".dsh/profiles/web/cordis.patch.yml");
const SKILLS_DIR = join(HOME, ".dsh/skills");
const PLUGINS_DIR = join(HOME, ".dsh/profiles/node_modules/@deepseek-ai");
const PROFILE_DIR = join(HOME, ".dsh/profiles/web");
const PROFILE_PKG_FILE = join(PROFILE_DIR, "package.json");
const PROFILE_NM = join(PROFILE_DIR, "node_modules");
const HOIST_NM = join(HOME, ".dsh/profiles/node_modules");
const USER_PLUGINS_DIR = join(HOME, ".dsh/plugins");
const PROFILE_PLUGINS_DIR = join(PROFILE_DIR, "plugins");
const TRASH_ROOT = join(HOME, ".dsh/.trash/plugins");

/* ---------------- 通用小工具 ---------------- */

function timestamp() {
  return new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

function backupFile(file) {
  let dest = file + ".bak-" + timestamp();
  let n = 1;
  while (existsSync(dest)) dest = file + ".bak-" + timestamp() + "-" + n++;
  copyFileSync(file, dest);
}

function readJsonSafe(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function sanitizeName(value) {
  // 包名允许 @scope/name、字母数字、._- ;其他一律拒绝,防路径穿越
  return /^@?[\w.-]+\/[\w.-]+$|^[\w.-]+$/.test(value);
}

/* ---------------- cordis.patch.yml 行级解析 ---------------- */

function parseMcpEntries(text) {
  const lines = text.split("\n");
  const entries = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const m = ln.match(/^    - id: (\S+)\s*$/);
    if (m) {
      if (cur) { cur.end = i; entries.push(cur); }
      cur = { id: m[1], start: i, end: lines.length, disabled: false };
      continue;
    }
    if (cur) {
      if (/^-\s/.test(ln) || (ln && !/^\s/.test(ln))) {
        cur.end = i; entries.push(cur); cur = null; continue;
      }
      if (/^\s+disabled:\s*true\s*$/.test(ln)) { cur.disabled = true; cur.disabledLine = i; }
      for (const key of ["serverName", "transport", "command"]) {
        const mm = ln.match(new RegExp("^\\s+" + key + ":\\s*(.+?)\\s*$"));
        if (mm && !(key in cur)) cur[key] = mm[1].replace(/^['"]|['"]$/g, "");
      }
      const mu = ln.match(/^\s+url:\s*(.+?)\s*$/);
      if (mu && !("url" in cur)) cur.url = mu[1].length > 90 ? mu[1].slice(0, 90) + "…" : mu[1];
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

/**
 * 解析 profile cordis.patch.yml 的顶层条目(`- id: xxx` 打头,列 0)。
 * 每个条目记录起止行、disabled 状态与其余键,供插件启停/删除使用。
 * 嵌套的 MCP 条目(4 空格缩进)不会被误识别为顶层条目。
 */
function parseProfileEntries(text) {
  const lines = text.split("\n");
  const entries = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const m = ln.match(/^- id: (\S+)\s*$/);
    if (m) {
      if (cur) { cur.end = i; entries.push(cur); }
      cur = { id: m[1], start: i, end: lines.length, disabled: false, disabledLine: -1, keys: [] };
      continue;
    }
    if (cur) {
      if (/^-\s/.test(ln) || (ln.trim() !== "" && !/^\s/.test(ln))) {
        cur.end = i; entries.push(cur); cur = null; continue;
      }
      if (/^\s+disabled:\s*true\s*$/.test(ln)) { cur.disabled = true; cur.disabledLine = i; }
      const km = ln.match(/^\s+([\w.-]+):\s*(.*)$/);
      if (km) cur.keys.push(km[1]);
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

function toggleMcp(id, disable) {
  const text = readFileSync(PATCH_FILE, "utf8");
  const e = parseMcpEntries(text).find((x) => x.id === id);
  if (!e) return [false, "找不到插件: " + id];
  if (e.disabled === disable) return [true, "状态未变化"];
  backupFile(PATCH_FILE);
  const lines = text.split("\n");
  if (disable) lines.splice(e.start + 1, 0, "      disabled: true");
  else lines.splice(e.disabledLine, 1);
  writeFileSync(PATCH_FILE, lines.join("\n"));
  return [true, "已" + (disable ? "禁用" : "启用") + " " + id + "(热生效)"];
}

function deleteMcp(id) {
  const text = readFileSync(PATCH_FILE, "utf8");
  const e = parseMcpEntries(text).find((x) => x.id === id);
  if (!e) return [false, "找不到插件: " + id];
  backupFile(PATCH_FILE);
  const lines = text.split("\n");
  lines.splice(e.start, e.end - e.start);
  writeFileSync(PATCH_FILE, lines.join("\n"));
  return [true, "已删除 " + id + "(热生效;配置块上方的注释行会保留)"];
}

/* ---------------- skills ---------------- */

function listSkills() {
  if (!existsSync(SKILLS_DIR)) return [];
  return readdirSync(SKILLS_DIR).sort().flatMap((name) => {
    const d = join(SKILLS_DIR, name);
    if (!statSync(d).isDirectory() || name.startsWith(".trash-")) return [];
    let desc = "";
    const md = join(d, "SKILL.md");
    if (existsSync(md)) {
      try {
        const head = readFileSync(md, "utf8").slice(0, 4000);
        const m = head.match(/^description:\s*(.+)$/m);
        if (m) desc = m[1].trim().replace(/^['"]|['"]$/g, "");
      } catch {}
    }
    return [{ name, desc: desc.length > 160 ? desc.slice(0, 160) + "…" : desc, path: d }];
  });
}

function deleteSkill(name) {
  if (!/^[\w.\-]+$/.test(name)) return [false, "非法名称"];
  const d = join(SKILLS_DIR, name);
  if (!existsSync(d)) return [false, "找不到 skill: " + name];
  const trash = join(SKILLS_DIR, ".trash-" + timestamp() + "-" + name);
  renameSync(d, trash); // 不真删,可恢复
  return [true, "已移除 " + name + "(移入 " + trash.split("/").pop() + ",可手动恢复)"];
}

/* ---------------- 已装插件(启停 / 删除) ---------------- */

/**
 * 从一个 bundle patch(cordis.patch.yml)文本里提取 insert 的 cordis id 列表。
 * 兼容 `- insert:` 块内 4 空格缩进的 `- id: xxx`,以及裸 `- id:` 行。
 */
function parseInsertIds(text) {
  const lines = text.split("\n");
  const ids = [];
  let insertIndent = -1;
  for (const raw of lines) {
    const ln = raw.replace(/\s+$/, "");
    const insert = ln.match(/^(\s*)- insert:\s*$/);
    if (insert) { insertIndent = insert[1].length; continue; }
    if (insertIndent >= 0) {
      const indent = (ln.match(/^(\s*)/) || ["", ""])[1].length;
      if (ln.trim() !== "" && indent <= insertIndent) insertIndent = -1;
      else {
        const m = ln.match(/^\s+-?\s*id:\s*(\S+)\s*$/);
        if (m) ids.push(m[1].replace(/^['"]|['"]$/g, ""));
      }
    } else {
      const m = ln.match(/^\s*- id:\s*(\S+)\s*$/);
      if (m) ids.push(m[1].replace(/^['"]|['"]$/g, ""));
    }
  }
  return [...new Set(ids)];
}

/** 解析依赖名对应的包目录(先 profile node_modules,再 hoisted 顶层)。 */
function resolveDepDir(name) {
  for (const base of [PROFILE_NM, HOIST_NM]) {
    const p = join(base, name);
    try { if (existsSync(p)) return p; } catch {}
  }
  return null;
}

/** 读取一个插件目录的元信息:名称/版本/描述/insert ids/是否链接。 */
function readPluginInfo(dir) {
  const meta = readJsonSafe(join(dir, "package.json"));
  if (!meta) return null;
  let ids = [];
  const patchRel = meta.dsh && meta.dsh.bundle && meta.dsh.bundle.patch;
  if (patchRel) {
    const patchFile = join(dir, patchRel);
    try { if (existsSync(patchFile)) ids = parseInsertIds(readFileSync(patchFile, "utf8")); } catch {}
  }
  let real = dir, isLink = false;
  try {
    isLink = lstatSync(dir).isSymbolicLink();
    real = realpathSync(dir);
  } catch {}
  return {
    name: meta.name || "",
    version: meta.version || "",
    desc: meta.description || "",
    ids,
    isLink,
    location: real,
  };
}

/** 扫描本地插件目录(~/.dsh/plugins、profile/plugins)里未被 package.json 引用的孤儿目录。 */
function listOrphanLocalPlugins(installedNames) {
  const out = [];
  for (const base of [USER_PLUGINS_DIR, PROFILE_PLUGINS_DIR]) {
    if (!existsSync(base)) continue;
    for (const item of readdirSync(base).sort()) {
      const d = join(base, item);
      try {
        if (!statSync(d).isDirectory()) continue;
        const info = readPluginInfo(d);
        if (!info || installedNames.has(info.name)) continue;
        out.push({
          name: info.name,
          version: info.version,
          desc: info.desc,
          ids: info.ids,
          isLink: false,
          installed: false,
          location: realpathSync(d),
          source: "local",
        });
      } catch {}
    }
  }
  return out;
}

function listInstalledPlugins() {
  const manifest = readJsonSafe(PROFILE_PKG_FILE) || {};
  const deps = manifest.dependencies || {};
  const bundles = (manifest.dsh && manifest.dsh.profile && manifest.dsh.profile.bundles) || [];
  const profileText = existsSync(PATCH_FILE) ? readFileSync(PATCH_FILE, "utf8") : "";
  const disabledIds = new Set(parseProfileEntries(profileText).filter((e) => e.disabled).map((e) => e.id));

  const result = [];
  for (const depName of Object.keys(deps).sort()) {
    const dir = resolveDepDir(depName);
    if (!dir) {
      result.push({
        name: depName, version: "", desc: "(包目录未找到,可能尚未 pnpm install)",
        ids: [], isLink: false, installed: true, missing: true, location: join(PROFILE_NM, depName),
        source: "npm", depSpec: deps[depName],
      });
      continue;
    }
    const info = readPluginInfo(dir);
    if (!info) {
      result.push({
        name: depName, version: "", desc: "(package.json 无法读取)",
        ids: [], isLink: false, installed: true, missing: true, location: dir,
        source: "npm", depSpec: deps[depName],
      });
      continue;
    }
    result.push({
      name: info.name,
      version: info.version,
      desc: info.desc,
      ids: info.ids,
      isLink: info.isLink,
      installed: true,
      missing: false,
      location: info.location,
      source: /^(file|link):/.test(deps[depName] || "") ? "local" : "npm",
      depSpec: deps[depName],
      inBundles: bundles.includes(depName),
    });
  }
  for (const p of result) {
    p.disabled = p.ids.length > 0 && p.ids.some((id) => disabledIds.has(id));
  }
  const installedNames = new Set(result.map((p) => p.name));
  return result.concat(listOrphanLocalPlugins(installedNames));
}

/**
 * 停止/启用插件:向 cordis.patch.yml 写入或移除对应 id 的 disabled 条目。
 * 多个 id 全部处理;写入顺序从文件尾部向头部进行,保证行号稳定。
 */
function togglePlugins(ids, disable) {
  if (!ids || !ids.length) return [false, "该插件没有声明 cordis id,无法启停"];
  const text = readFileSync(PATCH_FILE, "utf8");
  const entries = parseProfileEntries(text);
  const lines = text.split("\n");
  const ops = [];

  for (const id of ids) {
    const e = entries.find((x) => x.id === id);
    if (disable) {
      if (!e) ops.push({ type: "append", id });
      else if (!e.disabled) ops.push({ type: "insert-disabled", line: e.start + 1 });
    } else {
      if (!e || !e.disabled) continue; // 无条目或本就启用,无需操作
      const hasOtherKeys = e.keys.some((k) => k !== "disabled");
      if (hasOtherKeys) ops.push({ type: "remove-disabled", line: e.disabledLine });
      else ops.push({ type: "remove-entry", start: e.start, end: e.end }); // 只剩 disabled,整条移除
    }
  }
  if (!ops.length) return [true, "状态未变化(该插件已" + (disable ? "停止" : "启用") + ")"];
  backupFile(PATCH_FILE);

  const appends = ops.filter((o) => o.type === "append");
  const edits = ops.filter((o) => o.type !== "append").sort((a, b) => (b.line ?? b.start) - (a.line ?? a.start));
  for (const op of edits) {
    if (op.type === "remove-disabled") lines.splice(op.line, 1);
    else if (op.type === "insert-disabled") lines.splice(op.line, 0, "  disabled: true");
    else if (op.type === "remove-entry") lines.splice(op.start, op.end - op.start);
  }
  if (appends.length) {
    if (!text.endsWith("\n")) lines.push("");
    for (const op of appends) lines.push("- id: " + op.id, "  disabled: true");
  }
  writeFileSync(PATCH_FILE, lines.join("\n"));
  return [true, "已" + (disable ? "停止" : "启用") + "插件(" + ids.join(", ") + ")(写入 cordis.patch.yml,宿主 HMR 热生效;已开会话请新建以刷新工具)"];
}

/** 把插件目录移入回收站;跨盘失败时返回错误信息。 */
function trashDir(dir, safeName) {
  mkdirSync(TRASH_ROOT, { recursive: true });
  let target = join(TRASH_ROOT, timestamp() + "-" + safeName);
  if (existsSync(target)) target += "-" + Date.now().toString().slice(-4);
  renameSync(dir, target);
  return target;
}

/**
 * 删除插件:清理 patch 条目 → 修改 package.json(依赖 + bundles)→ 目录移入回收站。
 * 先改配置后移文件:即使移动失败,配置层也已自洽(不引用已删插件),重启不会报错。
 */
function deletePlugin(name) {
  if (!sanitizeName(name)) return [false, "非法插件名"];
  const plugin = listInstalledPlugins().find((p) => p.name === name);
  if (!plugin) return [false, "找不到插件: " + name];
  if (!plugin.installed && plugin.location) {
    // 未被引用的本地目录:仅移入回收站
    try {
      const t = trashDir(plugin.location, name.replace(/\//g, "--"));
      return [true, "已把未安装的插件目录移入回收站: " + t];
    } catch (e) {
      return [false, "移动失败(文件可能被占用): " + String(e && e.message || e)];
    }
  }
  if (plugin.missing) return [false, "该插件的包目录未找到,无法删除;请先运行 dsh plugin --profile web install 再试"];

  const manifest = readJsonSafe(PROFILE_PKG_FILE);
  if (!manifest) return [false, "无法读取 " + PROFILE_PKG_FILE];
  const deps = manifest.dependencies || {};
  const bundles = (manifest.dsh && manifest.dsh.profile && manifest.dsh.profile.bundles) || [];
  const depKey = name in deps ? name : plugin.name;
  if (!(depKey in deps)) return [false, "package.json 中未引用该插件,无法删除"];

  const done = [];
  try {
    // 1. 清理 cordis.patch.yml 中该插件的条目(disabled / config)
    if (plugin.ids.length && existsSync(PATCH_FILE)) {
      const text = readFileSync(PATCH_FILE, "utf8");
      const entries = parseProfileEntries(text);
      const kill = entries.filter((e) => plugin.ids.includes(e.id));
      if (kill.length) {
        backupFile(PATCH_FILE);
        const lines = text.split("\n");
        kill.sort((a, b) => b.start - a.start);
        for (const e of kill) lines.splice(e.start, e.end - e.start);
        writeFileSync(PATCH_FILE, lines.join("\n"));
        done.push("patch 条目");
      }
    }
    // 2. 从 package.json 移除依赖与 bundles 条目
    let changedPkg = false;
    if (depKey in deps) { delete deps[depKey]; changedPkg = true; }
    if (bundles.includes(depKey) || bundles.includes(plugin.name)) {
      manifest.dsh.profile.bundles = bundles.filter((b) => b !== depKey && b !== plugin.name);
      changedPkg = true;
    }
    if (changedPkg) {
      backupFile(PROFILE_PKG_FILE);
      writeFileSync(PROFILE_PKG_FILE, JSON.stringify(manifest, null, 2) + "\n");
      done.push("package.json 依赖/bundles 条目");
    }
    // 3. 包目录移入回收站,并摘除 node_modules 里的链接(junction)
    const dir = resolveDepDir(depKey);
    if (dir) {
      let isLink = false, real = dir;
      try { isLink = lstatSync(dir).isSymbolicLink(); real = realpathSync(dir); } catch {}
      if (isLink && real !== dir) {
        const t = trashDir(real, name.replace(/\//g, "--"));
        try { rmSync(dir); } catch {}
        done.push("目录 " + real + " → " + t);
      } else {
        const t = trashDir(dir, name.replace(/\//g, "--"));
        done.push("目录 " + t);
      }
    }
    return [true, "已删除插件 " + name + "(清理 " + done.join("、") + ";全部改动已备份 .bak,目录在 .trash/plugins 可恢复;重启 dsh web 后完全卸载)"];
  } catch (e) {
    return [false, "删除中断(已完成部分: " + (done.join("、") || "无") + "): " + String(e && e.message || e) + "。可用 .bak-* 备份或回收站恢复"];
  }
}

/* ---------------- 内置插件包(只读) ---------------- */

function listBuiltinPlugins() {
  if (!existsSync(PLUGINS_DIR)) return [];
  return readdirSync(PLUGINS_DIR).sort().map((name) => {
    let version = "", desc = "";
    try {
      const meta = JSON.parse(readFileSync(join(PLUGINS_DIR, name, "package.json"), "utf8"));
      version = meta.version || "";
      desc = meta.description || "";
    } catch {}
    return { name, version, desc: desc.length > 110 ? desc.slice(0, 110) + "…" : desc };
  });
}

function getState() {
  const entries = existsSync(PATCH_FILE)
    ? parseMcpEntries(readFileSync(PATCH_FILE, "utf8"))
    : [];
  for (const e of entries) { delete e.start; delete e.end; delete e.disabledLine; }
  return {
    mcp: entries,
    skills: listSkills(),
    installedPlugins: listInstalledPlugins(),
    plugins: listBuiltinPlugins(),
    patchFile: PATCH_FILE,
    skillsDir: SKILLS_DIR,
    profileDir: PROFILE_DIR,
    profilePkgFile: PROFILE_PKG_FILE,
    pluginsDir: USER_PLUGINS_DIR,
    trashDir: TRASH_ROOT,
  };
}

/* ---------------- HTTP ---------------- */

function sendJson(res, code, obj) {
  const data = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": data.length });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

async function handleApi(req, res) {
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/plugin-manager/api/state") {
      return sendJson(res, 200, getState());
    }
    if (req.method === "POST" && url.pathname === "/plugin-manager/api/action") {
      const body = await readBody(req);
      let ok, msg;
      if (body.kind === "mcp-toggle") [ok, msg] = toggleMcp(String(body.id), !!body.disable);
      else if (body.kind === "mcp-delete") [ok, msg] = deleteMcp(String(body.id));
      else if (body.kind === "skill-delete") [ok, msg] = deleteSkill(String(body.name));
      else if (body.kind === "plugin-toggle") {
        const target = listInstalledPlugins().find((p) => p.name === String(body.name));
        if (!target) [ok, msg] = [false, "找不到插件: " + body.name];
        else if (!target.installed) [ok, msg] = [false, "该插件未被 package.json 引用,无法启停"];
        else [ok, msg] = togglePlugins(target.ids, !!body.disable);
      }
      else if (body.kind === "plugin-delete") [ok, msg] = deletePlugin(String(body.name));
      else { ok = false; msg = "未知操作"; }
      return sendJson(res, 200, { ok, message: msg });
    }
    sendJson(res, 404, { ok: false, message: "not found" });
  } catch (e) {
    sendJson(res, 500, { ok: false, message: "出错: " + String(e && e.message || e) });
  }
}

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({ kind: "prefix", path: "/plugin-manager", handler: handleApi }),
    "plugin-manager: api routes");
  ctx.logger?.info?.("plugin-manager: API ready at /plugin-manager/api/*");
}
