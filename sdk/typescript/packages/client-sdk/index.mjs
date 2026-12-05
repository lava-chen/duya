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
    this._buffer = "";
  }

  async connect(onFrame, onClose) {
    await new Promise((resolve, reject) => {
      const sock = net.createConnection(this._socketPath, () => resolve());
      sock.once("error", reject);
      this._socket = sock;
    });
    this._socket.setEncoding("utf8");
    this._socket.on("data", (chunk) => {
      this._buffer += chunk;
      let nl;
      while ((nl = this._buffer.indexOf("\n")) !== -1) {
        const line = this._buffer.slice(0, nl);
        this._buffer = this._buffer.slice(nl + 1);
        if (!line.trim()) continue;
        try {
          onFrame(JSON.parse(line));
        } catch {
          // Ignore malformed lines
        }
      }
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
