import { defineConfig } from "vitest/config";

/** `npm run test:browser`: opens a real map in a real browser. Kept apart because it needs Chrome. */
export default defineConfig({ test: { include: ["test/browser/*.ts"], testTimeout: 60_000, hookTimeout: 120_000 } });
