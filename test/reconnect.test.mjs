import assert from "node:assert/strict";
import { checkBridge } from "../scripts/reconnect.mjs";

let enabled = true, serverUp = false, restarts = 0, probes = 0;
globalThis.location = { protocol: "https:" };
globalThis.game = { settings: { get: () => enabled } };
globalThis.fetch = async (url) => {
  probes++;
  assert.equal(url, "http://localhost:31416/");
  if (!serverUp) throw new TypeError("refused");
};
const state = { socket: true, channel: true };
const socketBridge = { isConnected: () => state.socket, webrtc: { isConnected: () => state.channel } };
globalThis.foundryMCPBridge = { socketBridge, restart: async () => { restarts++; state.socket = state.channel = true; } };

await checkBridge();
assert.equal(probes, 0, "connecté : rien à faire");
state.channel = false;
await checkBridge();
assert.equal(probes, 0, "canal en cours d'ouverture : on attend");
await checkBridge();
assert.deepEqual([probes, restarts], [1, 0], "serveur absent : pas de relance");
serverUp = true;
await checkBridge();
assert.equal(restarts, 1, "serveur revenu : relance");
state.socket = state.channel = false;
await Promise.all([checkBridge(), checkBridge()]);
assert.equal(restarts, 2, "une seule relance à la fois");
enabled = false;
state.socket = false;
await checkBridge();
assert.equal(restarts, 2, "pont désactivé : on respecte le réglage");
console.log("OK");
