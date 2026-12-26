// Test stand-ins for the two ends of the Host handshake (needs npm run build).
import { ensureKey, isNonce, newNonce, proof, PROTOCOL, sameProof } from "../../dist/auth.js";

const next = socket => new Promise((resolve, reject) => {
  socket.once("message", raw => resolve(JSON.parse(raw.toString())));
  socket.once("close", () => reject(new Error("closed during the handshake")));
});

// A Bridge or MCP client proving itself to the Host on an open socket.
export async function handshake(socket, role, key = ensureKey()) {
  const nonce = newNonce(), reply = next(socket);
  socket.send(JSON.stringify({ type: "hello", role, protocol: PROTOCOL, nonce }));
  const challenge = await reply;
  if (!sameProof(challenge.proof, proof(key, "host", role, nonce, challenge.nonce))) throw new Error("bad Host proof");
  socket.send(JSON.stringify({ type: "auth", proof: proof(key, "peer", role, nonce, challenge.nonce) }));
  return socket;
}

// A Host for one client socket: onMessage gets what arrives after the proof.
export function serveHost(socket, onMessage, key = ensureKey()) {
  const hostNonce = newNonce();
  let peer, proven = false;
  socket.on("message", raw => {
    const message = JSON.parse(raw.toString());
    if (proven) return onMessage(message);
    if (message.type === "hello" && isNonce(message.nonce)) {
      peer = message;
      return socket.send(JSON.stringify({ type: "challenge", nonce: hostNonce, proof: proof(key, "host", peer.role, peer.nonce, hostNonce) }));
    }
    proven = sameProof(message.proof, proof(key, "peer", peer.role, peer.nonce, hostNonce));
  });
}
