// Vrai serveur MCP + vrai code Theater, Foundry simulé.
// node test/bridge.test.mjs <chemin de mcp-server/dist/index.js> <dossier de holysheet-theater>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [server, theaterDir] = process.argv.slice(2);
const T = "holysheet-theater";
const clone = (v) => (v === undefined ? v : structuredClone(v));

/* ---------- Foundry simulé ---------- */
const values = { [`${T}.elements`]: [], [`${T}.troupes`]: [], [`${T}.groups`]: [], [`${T}.portraitHeight`]: 4, [`${T}.elementHeight`]: 2, "foundry-mcp-bridge.allowWriteOperations": true };
const settings = new Map(Object.keys(values).map((id) => {
  const [namespace, key] = id.split(".");
  return [id, { namespace, key, scope: "world", type: Object }];
}));
const makeDoc = (data) => ({
  flags: {},
  getFlag(m, k) { return this.flags[m]?.[k]; },
  async setFlag(m, k, v) { (this.flags[m] ??= {})[k] = clone(v); },
  ...data
});
const collection = (list) => ({ contents: list, get: (id) => list.find((x) => x.id === id), filter: (f) => list.filter(f) });
const aria = makeDoc({ id: "a1", name: "Aria" });
const tiles = [];
const files = { "": [], worlds: [] };
const dirs = new Set(["worlds"]);
const uploaded = {};
let ready;
Object.assign(globalThis, {
  CONFIG: { queries: {} },
  Hooks: { once: (_n, fn) => (ready = fn) },
  ui: { notifications: { info() {}, warn() {} } },
  fromUuid: async (uuid) => (uuid === "Actor.a1" ? aria : null),
  game: {
    user: { isGM: true }, users: collection([{ id: "u1", name: "Joueur" }]), actors: collection([aria]),
    system: { id: "holysheet" }, world: { id: "w" }, modules: new Map([[T, { active: true }], ["foundry-mcp-bridge", { active: true }]]),
    i18n: { localize: (k) => k, format: (k) => k },
    settings: { settings, get: (m, k) => values[`${m}.${k}`], set: async (m, k, v) => (values[`${m}.${k}`] = clone(v)) }
  },
  canvas: {
    stage: { pivot: { x: 1000, y: 1000 } }, dimensions: { size: 100, width: 4000, height: 3000 }, tiles: { placeables: [] },
    scene: {
      name: "Scène", tiles: collection(tiles),
      createEmbeddedDocuments: async (_t, data) => data.map((d, i) => {
        const tile = makeDoc({ ...d, id: `t${tiles.length + i}`, async update(c) { this.texture.src = c["texture.src"]; for (const k of ["expression", "variant"]) if (c[`flags.${T}.${k}`]) this.flags[T][k] = c[`flags.${T}.${k}`]; } });
        tiles.push(tile);
        return tile;
      })
    }
  },
  foundry: {
    utils: { deepClone: clone, randomID: () => Math.random().toString(36).slice(2), getRoute: (p) => pathToFileURL(join(theaterDir, p.split(`${T}/`)[1])).href },
    canvas: { loadTexture: async () => ({ width: 300, height: 400 }) },
    applications: { api: { DialogV2: {} }, apps: { FilePicker: { implementation: {
      browse: async (_s, d) => {
        if (d && !dirs.has(d)) throw new Error(`no dir ${d}`);
        return { dirs: [...dirs].filter((x) => x.split("/").slice(0, -1).join("/") === d), files: files[d] ?? [] };
      },
      createDirectory: async (_s, d) => dirs.add(d),
      upload: async (_s, d, file) => {
        const path = `${d}/${file.name}`;
        (files[d] ??= []).push(path);
        uploaded[path] = Buffer.from(await file.arrayBuffer());
        return { path };
      }
    } } } }
  }
});
await import("../scripts/main.mjs");
ready();

/* ---------- Serveur MCP ---------- */
const mcp = spawn(process.execPath, [server], { env: { ...process.env, FOUNDRY_BIND_ADDRESS: "127.0.0.1" }, stdio: ["pipe", "pipe", "ignore"] });
const waiting = new Map();
let buffer = "";
let nextId = 1;
mcp.stdout.on("data", (d) => {
  buffer += d;
  for (let i; (i = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(i + 1)) {
    const m = JSON.parse(buffer.slice(0, i));
    waiting.get(m.id)?.(m.result);
  }
});
const rpc = (method, params) => new Promise((resolve) => {
  waiting.set(nextId, resolve);
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }) + "\n");
});
const call = async (name, args) => {
  const { content: [{ text }], isError } = await rpc("tools/call", { name, arguments: args });
  if (isError) throw new Error(text);
  return JSON.parse(text);
};

const deadline = setTimeout(() => { console.error("délai dépassé"); mcp.stdin.end(); process.exitCode = 1; setTimeout(() => process.exit(1), 1000); }, 60000);
let ws;
let biggest = 0;
try {
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  const names = (await rpc("tools/list", {})).tools.map((t) => t.name);
  for (const n of ["upload-file", "module-data", "theater"]) assert(names.includes(`holysheet-${n}`));

  ws = new WebSocket("ws://127.0.0.1:31415/foundry-mcp");
  ws.onmessage = async ({ data }) => {
    biggest = Math.max(biggest, data.length);
    const { id, data: q } = JSON.parse(data);
    let reply;
    try { reply = { success: true, data: await CONFIG.queries[q.method](q.data) }; }
    catch (e) { reply = { success: false, error: e.message }; }
    ws.send(JSON.stringify({ type: "mcp-response", id, data: reply }));
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

  // Envoi d'image en morceaux
  const local = join(mkdtempSync(join(tmpdir(), "hmcp-")), "neutral.png");
  const bytes = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7) % 256));
  writeFileSync(local, bytes);
  const targetPath = "worlds/w/aria/neutral.png";
  const { path } = await call("holysheet-upload-file", { localPath: local, targetPath });
  assert.equal(path, targetPath);
  assert(uploaded[path].equals(bytes));
  assert(biggest < 65536, `message de ${biggest} octets`);
  await assert.rejects(call("holysheet-upload-file", { localPath: local, targetPath }), /existe déjà/);
  await assert.rejects(call("holysheet-upload-file", { localPath: local, targetPath: "worlds/../x.png" }), /invalide/);
  await assert.rejects(call("holysheet-upload-file", { localPath: local, targetPath: "modules/a/x.png" }), /interdite/);
  await assert.rejects(call("holysheet-upload-file", { localPath: server, targetPath: "worlds/x.js" }), /Unsupported/);

  // Theater
  await assert.rejects(call("holysheet-theater", { action: "set-images", target: "Aria", images: { sad: path } }), /neutral/);
  await call("holysheet-theater", { action: "set-images", target: "Aria", images: { neutral: path } });
  await call("holysheet-theater", { action: "set-images", target: "Aria", images: { sad: "sad.png" } });
  assert.deepEqual([aria.flags[T].set.images.neutral, aria.flags[T].set.images.sad], [path, "sad.png"]);
  const { element } = await call("holysheet-theater", { action: "save", kind: "element", name: "Porte", variants: [{ id: "normal", src: "p.png" }, { name: "Ouverte", src: "o.png" }] });
  await call("holysheet-theater", { action: "save", kind: "troupe", name: "Héros", actors: ["Aria"] });
  await call("holysheet-theater", { action: "save", kind: "group", name: "Entrée", actors: ["Aria"], elements: ["Porte"] });
  await call("holysheet-theater", { action: "save", kind: "group", target: "Entrée", name: "Hall" });
  assert.deepEqual(values[`${T}.groups`].map(({ id, ...g }) => g), [{ name: "Hall", actors: ["a1"], elements: [element.id] }]);
  const placed = await call("holysheet-theater", { action: "place", kind: "group", target: "Hall" });
  assert.equal(placed.tiles.length, 2);
  await call("holysheet-theater", { action: "set-state", target: placed.tiles[0], state: "sad" });
  await call("holysheet-theater", { action: "set-state", target: placed.tiles[1], state: "Ouverte" });
  assert.deepEqual(tiles.map((t) => t.texture.src), ["sad.png", "o.png"]);
  assert.equal((await call("holysheet-theater", { action: "list" })).tiles.length, 2);

  // Réglages, flags, protections
  const set = await call("holysheet-module-data", { action: "set-setting", moduleId: T, key: "portraitHeight", value: 6 });
  assert.deepEqual(set, { previous: 4, value: 6 });
  await call("holysheet-module-data", { action: "set-flag", moduleId: T, uuid: "Actor.a1", key: "note", value: "x" });
  assert.equal((await call("holysheet-module-data", { action: "get-flags", moduleId: T, uuid: "Actor.a1" })).note, "x");
  await assert.rejects(call("holysheet-module-data", { action: "set-setting", moduleId: "foundry-mcp-bridge", key: "allowWriteOperations", value: true }), /à la main/);
  values["foundry-mcp-bridge.allowWriteOperations"] = false;
  await assert.rejects(call("holysheet-module-data", { action: "set-setting", moduleId: T, key: "portraitHeight", value: 5 }), /désactivée/);
  await assert.rejects(CONFIG.queries["holysheet-mcp.theater"]({ action: "list" }, { user: { isGM: false } }), /Réservé/);
  console.log("OK");
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  ws?.close();
  // Le module garde une minuterie de 5 min : on sort dès que le serveur est arrêté.
  mcp.on("exit", () => process.exit());
  mcp.stdin.end();
}
