import express from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { buildServer } from "../server";

// MCP SSE transport (spec 2024-11-05): client opens GET /sse (stream + gets a
// sessionId), then POSTs messages to /messages?sessionId=...
export function startSse(
  port: number,
  token = process.env.MCP_SSE_TOKEN ?? "",
  host = process.env.MCP_SSE_HOST || "127.0.0.1",
) {
  if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) {
    throw new Error("Set MCP_SSE_TOKEN to a randomly generated secret of at least 32 characters.");
  }

  const app = express();
  const transports = new Map<string, SSEServerTransport>();
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const expected = digest(token);
  app.use((req, res, next) => {
    const authorization = req.get("authorization") ?? "";
    const provided = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(authorization)?.[1];
    if (!provided || !timingSafeEqual(digest(provided), expected)) {
      res.set("WWW-Authenticate", 'Bearer realm="tokenistt-mcp"');
      res.status(401).json({ error: "A valid MCP bearer token is required." });
      return;
    }
    next();
  });

  app.get("/sse", async (_req, res) => {
    const transport = new SSEServerTransport("/messages", res);
    transports.set(transport.sessionId, transport);
    res.on("close", () => transports.delete(transport.sessionId));
    try {
      const server = buildServer();
      await server.connect(transport);
    } catch {
      transports.delete(transport.sessionId);
      if (!res.headersSent) res.status(500);
      res.end();
    }
  });

  app.post("/messages", async (req, res) => {
    const sessionId = req.query.sessionId;
    const transport = typeof sessionId === "string" ? transports.get(sessionId) : undefined;
    if (!transport) {
      res.status(400).json({ error: "unknown sessionId" });
      return;
    }
    await transport.handlePostMessage(req, res);
  });

  return app.listen(port, host, () =>
    console.error(`Tokenistt MCP server (SSE) listening on ${host}:${port}`),
  );
}
