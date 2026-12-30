export { connectOwnedStdioPreflight } from "./owned-stdio.mjs";
export { actorBudget, approveTrap, denyTrap, observeActor, observeActorTree, readActorSnapshot } from "./ws.mjs";
import net from "node:net";
import { KernelClient, connectWsClient } from "./ws.mjs";

/** Connect to `duya-kerneld` control plane over a Unix domain socket. */
export async function connectClient(socketPath) {
  const transport = new UdsTransport(socketPath);
  const client = new KernelClient(transport);
  await client._connect();
  return client;
}

export { KernelClient, connectWsClient };

class UdsTransport {
  constructor(socketPath) {
    this._socketPath = socketPath;
    this._socket = null;
    this._parts = [];
  }

  async connect(onFrame, onClose) {
    await new Promise((resolve, reject) => {
      const sock = net.createConnection(this._socketPath, () => resolve());
      sock.once("error", reject);
      this._socket = sock;
    });
    this._socket.setEncoding("utf8");
    this._socket.on("data", (chunk) => {
      // Scan each chunk once, even for multi-megabyte snapshots.
      let start = 0;
      let nl;
      while ((nl = chunk.indexOf("\n", start)) !== -1) {
        let line = chunk.slice(start, nl);
        start = nl + 1;
        if (this._parts.length) {
          this._parts.push(line);
          line = this._parts.join("");
          this._parts.length = 0;
        }
        if (!line.trim()) continue;
        try {
          onFrame(JSON.parse(line));
        } catch {
          // Ignore malformed lines
        }
      }
      if (start < chunk.length) this._parts.push(chunk.slice(start));
    });
    this._socket.on("close", () => onClose());
  }

  send(frame) {
    return new Promise((resolve, reject) => {
      this._socket.write(`${JSON.stringify(frame)}\n`, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  close() {
    this._socket?.end();
  }
}
