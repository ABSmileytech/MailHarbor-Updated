import "dotenv/config";
import path from "node:path";
import express from "express";
import { createServer as createViteServer } from "vite";
import { config } from "./src/server/config.ts";
import { createApiApp } from "./src/server/app.ts";
import { closePostgresPool } from "./src/db/index.ts";

async function startServer() {
  const app = createApiApp();

  if (config.apiOnly) {
    app.get("/", (_req, res) => {
      res.json({
        service: "mailharbor-backend",
        status: "ok",
        apiPrefix: "/api",
      });
    });
  } else if (!config.isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  const server = app.listen(config.port, "0.0.0.0", () => {
    console.log(`MailHarbor server listening on http://localhost:${config.port}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      await closePostgresPool();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

startServer().catch((err) => {
  console.error("Failed to start MailHarbor server:", err);
  process.exit(1);
});
