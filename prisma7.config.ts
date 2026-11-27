import "dotenv/config";

import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma",

  migrations: {
    path: "prisma/migrations",
  },

  datasource: {
    // Migrations need a DIRECT connection on pooled hosts (Neon: the host without "-pooler"). Set MIGRATE_DATABASE_URL for that; the app itself keeps using DATABASE_URL.
    url: process.env["MIGRATE_DATABASE_URL"] || process.env["DATABASE_URL"],
  },
});