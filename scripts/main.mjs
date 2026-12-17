/**
 * Holysheet MCP — gestionnaires supplémentaires pour Foundry MCP Bridge.
 * Le pont exécute toute fonction de CONFIG.queries dans l'onglet du MJ.
 */

import { watchBridge } from "./reconnect.mjs";

const BRIDGE = "foundry-mcp-bridge";
const THEATER = "holysheet-theater";
const PROTECTED = ["core", BRIDGE, "holysheet-mcp"];
const uploads = new Map();

const clone = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

function assertWrite() {
  if (!game.settings.get(BRIDGE, "allowWriteOperations")) throw new Error("Écriture désactivée dans les réglages de Foundry MCP Bridge");
}

/** Id exact, sinon nom exact et unique. */
function pick(list, ref, label) {
  const found = list.filter((x) => x.id === ref);
  const matches = found.length ? found : list.filter((x) => x.name === ref);
  if (matches.length !== 1) throw new Error(`${label} « ${ref} » : ${matches.length ? "plusieurs résultats, utilise l'id" : "introuvable"}`);
  return matches[0];
}

/* ---------------- Fichiers ---------------- */

function checkPath(path) {
  const parts = String(path).split("/");
  if (parts.length < 2 || parts.some((p) => !p || p.startsWith(".") || /[\\:?#%]/.test(p))) throw new Error(`Chemin invalide : ${path}`);
  if (["modules", "systems"].includes(parts[0].toLowerCase())) throw new Error("Écriture interdite dans modules/ et systems/");
  return { dir: parts.slice(0, -1).join("/"), name: parts.at(-1) };
}

async function ensureDir(FP, dir) {
  let current = "";
  for (const part of dir.split("/")) {
    const parent = current;
    current = current ? `${current}/${part}` : part;
    const { dirs } = await FP.browse("data", parent);
    if (!dirs.some((d) => decodeURIComponent(d) === current)) await FP.createDirectory("data", current);
  }
}

async function upload({ uploadId, index, total, chunk, path, type, overwrite }) {
  assertWrite();
  const { dir, name } = checkPath(path);
  if (!uploads.has(uploadId)) {
    uploads.set(uploadId, []);
    setTimeout(() => uploads.delete(uploadId), 5 * 60 * 1000);
  }
  const parts = uploads.get(uploadId);
  parts[index] = chunk;
  if (index < total - 1) return { received: index + 1 };

  uploads.delete(uploadId);
  if (Object.keys(parts).length !== total) throw new Error("Morceaux manquants, recommence l'envoi");
  const bytes = Uint8Array.from(atob(parts.join("")), (c) => c.charCodeAt(0));

  const FP = foundry.applications.apps.FilePicker.implementation;
  await ensureDir(FP, dir);
  const { files } = await FP.browse("data", dir);
  if (!overwrite && files.some((f) => decodeURIComponent(f).split("/").at(-1) === name)) throw new Error(`${path} existe déjà (overwrite pour le remplacer)`);
  const response = await FP.upload("data", dir, new File([bytes], name, { type }), {}, { notify: false });
  if (!response?.path) throw new Error("Foundry a refusé le fichier");
  return { path: response.path, size: bytes.length };
}

/* ---------------- Réglages et flags ---------------- */

async function moduleData({ action, moduleId, key, uuid, value }) {
  if (moduleId !== game.system.id && !game.modules.get(moduleId)?.active) throw new Error(`${moduleId} n'est pas un module actif ni le système du monde`);

  if (action === "list-settings") {
    return [...game.settings.settings.values()]
      .filter((s) => s.namespace === moduleId)
      .map((s) => ({
        key: s.key,
        name: s.name ? game.i18n.localize(s.name) : null,
        scope: s.scope,
        type: s.type?.name ?? null,
        choices: clone(s.choices),
        value: clone(game.settings.get(moduleId, s.key))
      }));
  }

  if (action === "set-setting") {
    assertWrite();
    if (PROTECTED.includes(moduleId)) throw new Error(`Les réglages de ${moduleId} se changent à la main`);
    const setting = game.settings.settings.get(`${moduleId}.${key}`);
    if (!setting) throw new Error(`Réglage inconnu : ${moduleId}.${key}`);
    if (setting.scope !== "world") throw new Error(`${key} n'est pas un réglage de monde`);
    if (value === undefined) throw new Error("value manquant");
    const previous = clone(game.settings.get(moduleId, key));
    await game.settings.set(moduleId, key, value);
    return { previous, value: clone(game.settings.get(moduleId, key)) };
  }

  const doc = await fromUuid(uuid);
  if (!doc) throw new Error(`Document introuvable : ${uuid}`);
  if (action === "get-flags") return clone(doc.flags?.[moduleId]);
  if (action === "set-flag") {
    assertWrite();
    if (!key || value === undefined) throw new Error("key et value sont obligatoires");
    const previous = clone(doc.getFlag(moduleId, key));
    await doc.setFlag(moduleId, key, value);
    return { previous, value: clone(doc.getFlag(moduleId, key)) };
  }
  throw new Error(`Action inconnue : ${action}`);
}

/* ---------------- Theater ---------------- */

async function theater({ action, kind, target, name, images, variants, players, actors, elements, x, y, state }) {
  if (!game.modules.get(THEATER)?.active) throw new Error("Holysheet Theater n'est pas actif dans ce monde");
  const load = (file) => import(foundry.utils.getRoute(`modules/${THEATER}/scripts/${file}.mjs`));
  const [consts, sets, els, stage] = await Promise.all(["constants", "sets", "elements", "stage"].map(load));
  const setting = (key) => foundry.utils.deepClone(game.settings.get(THEATER, key) ?? []);
  const actorIds = (refs = []) => refs.map((ref) => pick(game.actors.contents, ref, "Acteur").id);
  const elementIds = (refs = []) => refs.map((ref) => pick(els.getElements(), ref, "Élément").id);

  if (action === "list") {
    return {
      expressions: consts.EXPRESSIONS.map((e) => e.id),
      actors: sets.listSetActors().map((a) => ({ id: a.id, name: a.name, images: sets.getImages(a) })),
      elements: els.getElements(),
      troupes: setting("troupes"),
      groups: setting("groups"),
      tiles: (canvas.scene?.tiles.contents ?? []).filter(stage.isTheaterTile)
        .map((t) => ({ id: t.id, name: stage.tileName(t), x: t.x, y: t.y, flags: clone(t.flags[THEATER]) }))
    };
  }
  assertWrite();

  if (action === "set-images") {
    const actor = pick(game.actors.contents, target, "Acteur");
    const unknown = Object.keys(images ?? {}).filter((k) => !consts.EXPRESSIONS.some((e) => e.id === k));
    if (unknown.length) throw new Error(`Expressions inconnues : ${unknown.join(", ")}`);
    const previous = clone(sets.getImages(actor));
    const merged = { ...previous, ...images };
    if (!merged.neutral) throw new Error("L'image neutral est obligatoire");
    await sets.saveSet(actor, merged);
    return { previous, images: clone(sets.getImages(actor)) };
  }

  if (action === "save" && kind === "element") {
    const element = target ? pick(els.getElements(), target, "Élément") : els.newElement();
    const previous = target ? clone(element) : null;
    if (name) element.name = name;
    for (const v of variants ?? []) {
      const existing = element.variants.find((e) => e.id === v.id || e.name === v.name);
      if (existing) Object.assign(existing, v);
      else element.variants.push({ id: foundry.utils.randomID(), ...v });
    }
    if (players) element.players = players.map((ref) => pick(game.users.contents, ref, "Joueur").id);
    if (!element.name || !els.isUsable(element)) throw new Error("Il faut un nom et une image pour la variante de base (id normal)");
    if (element.variants.some((v) => !v.name)) throw new Error("Chaque variante doit avoir un nom");
    await els.saveElement(element);
    return { previous, element };
  }

  if (action === "save" && (kind === "troupe" || kind === "group")) {
    const key = `${kind}s`;
    const list = setting(key);
    const entry = target ? pick(list, target, kind) : { id: foundry.utils.randomID() };
    const previous = target ? clone(entry) : null;
    if (name) entry.name = name;
    if (!entry.name) throw new Error("name est obligatoire");
    if (kind === "troupe") entry.members = actors ? actorIds(actors) : entry.members ?? [];
    else {
      entry.actors = actors ? actorIds(actors) : entry.actors ?? [];
      entry.elements = elements ? elementIds(elements) : entry.elements ?? [];
    }
    if (!target) list.push(entry);
    await game.settings.set(THEATER, key, list);
    return { previous, [kind]: entry };
  }

  if (action === "place") {
    if (!canvas.scene) throw new Error("Aucune scène affichée");
    const point = { x: x ?? canvas.stage.pivot.x, y: y ?? canvas.stage.pivot.y };
    let placed;
    if (kind === "actor") placed = await stage.placeActor(actorIds([target])[0], point);
    else if (kind === "element") placed = await stage.placeElement(elementIds([target])[0], point);
    else if (kind === "troupe") {
      const troupe = pick(setting("troupes"), target, "Troupe");
      placed = await stage.placeTroupe(troupe.members, point, troupe.name);
    } else if (kind === "group") placed = await stage.placeGroup(pick(setting("groups"), target, "Groupe"), point);
    else throw new Error("kind doit être actor, element, troupe ou group");
    const tiles = [placed].flat().filter(Boolean).map((t) => t.id);
    if (!tiles.length) throw new Error("Rien à poser : il manque les images de base");
    return { scene: canvas.scene.name, tiles };
  }

  if (action === "set-state") {
    const tile = canvas.scene?.tiles.get(target);
    if (!stage.isTheaterTile(tile)) throw new Error(`Tuile Theater introuvable sur la scène affichée : ${target}`);
    const isElement = stage.isElementTile(tile);
    const options = isElement ? els.availableVariants(stage.tileElement(tile)) : sets.availableExpressions(stage.tileActor(tile));
    const option = options.find((o) => o.id === state || o.name === state);
    if (!option) throw new Error(`État indisponible. Choix : ${options.map((o) => o.id).join(", ")}`);
    await (isElement ? stage.applyVariant : stage.applyExpression)(tile, option.id);
    return { tile: tile.id, state: option.id };
  }
  throw new Error(`Action ou kind inconnu : ${action} ${kind ?? ""}`);
}

Hooks.once("ready", () => {
  for (const [key, handler] of Object.entries({ upload, moduleData, theater })) {
    // Un joueur peut appeler une query via User#query : Foundry passe alors un contexte, que le pont n'envoie pas.
    CONFIG.queries[`holysheet-mcp.${key}`] = async (data, context) => {
      if (!game.user.isGM || (context !== undefined && !context?.user?.isGM)) throw new Error("Réservé au MJ");
      return handler(data);
    };
  }
  if (game.user.isGM) watchBridge();
});
