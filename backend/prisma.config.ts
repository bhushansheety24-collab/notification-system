import 'dotenv/config';
import { defineConfig } from 'prisma/config';

/**
 * Prisma CLI configuration (Prisma 7).
 *
 * Connection URLs live here instead of `schema.prisma`. `.env` is loaded
 * explicitly because the Prisma CLI no longer does it automatically.
 *
 * `datasource` is only registered when `DATABASE_URL` is present so that
 * offline commands (`prisma validate`, `prisma generate`) work in CI before
 * secrets are injected. Commands that touch the database fail with Prisma's
 * own "missing datasource URL" error.
 */
const databaseUrl = process.env.DATABASE_URL;

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  ...(databaseUrl ? { datasource: { url: databaseUrl } } : {}),
});
