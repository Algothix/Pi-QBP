/**
 * Vercel Serverless Function entrypoint for Pi-QBP Express REST API.
 * Lazy-loads the Express app and surfaces initialization errors cleanly in logs and JSON.
 */

let appPromise = null;

async function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      const { createApp } = await import("../src/server.js");
      return createApp();
    })().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  return appPromise;
}

export default async function handler(req, res) {
  try {
    const app = await getApp();
    return app(req, res);
  } catch (err) {
    console.error("Pi-QBP serverless init/handler error:", err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          error: "Server initialization failed",
          message: err?.message || String(err),
          code: err?.code || null,
        })
      );
    }
  }
}
