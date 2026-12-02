#!/usr/bin/env node
/**
 * Minimal compliant stdio MCP JSON-RPC 2.0 server for testing `mcp-bridge-ts`.
 * Exposes `math_add` and `echo_text`.
 */
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "demo-mcp-server", version: "0.1.0" },
      },
    });
  } else if (req.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          {
            name: "math_add",
            description: "Add two numbers a and b",
            inputSchema: {
              type: "object",
              properties: {
                a: { type: "number" },
                b: { type: "number" },
              },
              required: ["a", "b"],
            },
          },
          {
            name: "echo_text",
            description: "Echo a text string",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
      },
    });
  } else if (req.method === "tools/call") {
    const { name, arguments: args } = req.params ?? {};
    if (name === "math_add") {
      const sum = Number(args?.a ?? 0) + Number(args?.b ?? 0);
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: String(sum) }],
          structuredContent: { sum },
        },
      });
    } else if (name === "echo_text") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: String(args?.text ?? "") }],
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `unknown tool ${name}` },
      });
    }
  }
});
