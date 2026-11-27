/**
 * npm run docs:generate — writes docs/openapi.json and docs/servicehub.postman_collection.json from the live route table.
 * (Needs the same .env as the server, but never touches the database.)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

await import("../src/app.js"); // registers every route
const { apiRouter } = await import("../src/routes/index.js");
const { buildOpenApi, buildPostman } = await import("../src/docs/openapi.js");

const out = resolve(dirname(fileURLToPath(import.meta.url)), "../docs");
mkdirSync(out, { recursive: true });
const spec = buildOpenApi(apiRouter);
writeFileSync(resolve(out, "openapi.json"), `${JSON.stringify(spec, null, 2)}\n`);
writeFileSync(resolve(out, "servicehub.postman_collection.json"), `${JSON.stringify(buildPostman(spec), null, 2)}\n`);
const count = Object.values(spec.paths as Record<string, object>).reduce((n, p) => n + Object.keys(p).length, 0);
console.info(`Wrote docs/openapi.json and docs/servicehub.postman_collection.json (${count} operations)`);
process.exit(0);
