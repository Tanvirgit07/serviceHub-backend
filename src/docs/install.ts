import { installRouteRegistry } from "./registry.js";

/** Imported FIRST by app.ts: ES modules evaluate their imports in order, so this runs before any router is created. */
installRouteRegistry();
