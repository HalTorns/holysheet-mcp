/**
 * Reconnexion du pont. En WebRTC, Foundry MCP Bridge (0.8.6) se croit toujours
 * connecté après l'arrêt du serveur : on regarde donc le canal lui-même.
 */

const BRIDGE = "foundry-mcp-bridge";
const PERIOD = 5000;
let suspect = 0;
let busy = false;

export async function checkBridge() {
  const bridge = globalThis.foundryMCPBridge;
  if (busy || !bridge || !game.settings.get(BRIDGE, "enabled")) return;
  const socket = bridge.socketBridge;
  if (socket?.isConnected()) {
    if (!socket.webrtc || socket.webrtc.isConnected()) return void (suspect = 0);
    // Le canal WebRTC s'ouvre un peu après la connexion : on attend un second constat.
    if (++suspect < 2) return;
  }
  busy = true;
  try {
    const host = location.protocol === "https:" ? "localhost" : game.settings.get(BRIDGE, "serverHost");
    // Une réponse, même 404, prouve que le serveur tourne : pas de tentative ni de message inutile sinon.
    await fetch(`http://${host}:31416/`, { signal: AbortSignal.timeout(3000) });
    suspect = 0;
    await bridge.restart();
  } catch {
    // Serveur absent : on réessaie au prochain passage.
  } finally {
    busy = false;
  }
}

export function watchBridge() {
  setInterval(checkBridge, PERIOD);
}
