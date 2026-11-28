import "./docs/install.js"; // FIRST: starts recording every route (API docs + route audit) before any router exists
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { env } from "./config/env.js";
import { corsOptions } from "./config/cors.js";
import errorMiddleware from "./middlewares/error.middleware.js";
import notFoundMiddleware from "./middlewares/notFound.middleware.js";
import requestId from "./middlewares/requestId.middleware.js";
import requestLogger from "./middlewares/requestLogger.middleware.js";
import router, { apiRouter } from "./routes/index.js";
import { createDocsRouter } from "./docs/docs.route.js";
import { apiRateLimiter } from "./middlewares/rateLimit.middleware.js";

const app = express();

// Behind a reverse proxy / load balancer set TRUST_PROXY=1 so rate limiting sees the real client IP.
if (env.trustProxy > 0) app.set("trust proxy", env.trustProxy);

app.use(requestId);
app.use(requestLogger);
app.use(helmet());
app.use(cors(corsOptions));
// The payment webhook is signed over the exact bytes the gateway sent, so keep them for that route only.
const keepRaw = (req: express.Request, buf: Buffer) => { if (req.originalUrl.startsWith("/api/v1/payments/webhook") || req.originalUrl.startsWith("/api/v1/payments/sslcommerz")) req.rawBody = buf; };
app.use(express.json({ limit: "1mb", verify: (req, _res, buf) => keepRaw(req as express.Request, buf) }));
// SSLCOMMERZ posts its IPN and the browser return as form fields
app.use(express.urlencoded({ extended: false, limit: "1mb", verify: (req, _res, buf) => keepRaw(req as express.Request, buf) }));

app.get("/", (_req, res) => {
  res.json({
    success: true,
    message: "Backend server is running",
  });
});

app.use("/api/v1", createDocsRouter(apiRouter)); // Swagger UI + openapi.json (off in production unless ENABLE_API_DOCS=true)
app.use("/api/v1", apiRateLimiter, router);

app.use(notFoundMiddleware);
app.use(errorMiddleware);

export default app;
