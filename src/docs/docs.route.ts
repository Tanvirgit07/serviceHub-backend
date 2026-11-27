import { Router } from "express";
import { env } from "../config/env.js";
import { buildOpenApi } from "./openapi.js";

/** /api/v1/docs (Swagger UI) and /api/v1/openapi.json — on in development, off in production unless ENABLE_API_DOCS=true. */
export const createDocsRouter = (apiRoot: object) => {
  const router = Router();
  if (!env.monitoring.docsEnabled) return router;
  let cache: unknown;
  router.get("/openapi.json", (_req, res) => { res.json((cache ??= buildOpenApi(apiRoot))); });
  router.get("/docs", (_req, res) => {
    // the Swagger UI bundle comes from a CDN, so this one page gets its own, slightly wider, Content-Security-Policy
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com; style-src 'self' 'unsafe-inline' https://unpkg.com; img-src 'self' data: https:; connect-src 'self'");
    res.type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ServiceHub API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.17.14/swagger-ui.css"></head><body><div id="ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script>
<script>window.ui = SwaggerUIBundle({ url: "openapi.json", dom_id: "#ui", deepLinking: true, persistAuthorization: true, tryItOutEnabled: true });</script></body></html>`);
  });
  return router;
};
