import type { ServiceCategory } from "../types.js";

/** Packages that mean "this app talks to something outside itself". */
const SERVICES: { match: RegExp; label: string; category: ServiceCategory; only?: RegExp }[] = [
  { match: /^resend$/, label: "Resend", category: "email" },
  { match: /^nodemailer$/, label: "Nodemailer (SMTP)", category: "email" },
  { match: /^@sendgrid\/mail$/, label: "SendGrid", category: "email" },
  { match: /^postmark$/, label: "Postmark", category: "email" },
  { match: /^stripe$/, label: "Stripe", category: "payments" },
  { match: /^@stripe\/stripe-js$/, label: "Stripe (browser)", category: "payments" },
  { match: /^openai$/, label: "OpenAI", category: "ai" },
  { match: /^@anthropic-ai\/sdk$/, label: "Anthropic", category: "ai" },
  { match: /^@mistralai\/mistralai$/, label: "Mistral", category: "ai" },
  { match: /^@google\/(generative-ai|genai)$/, label: "Google Gemini", category: "ai" },
  { match: /^@clerk\//, label: "Clerk", category: "auth" },
  { match: /^next-auth(\/|$)/, label: "NextAuth", category: "auth" },
  { match: /^@auth\//, label: "Auth.js", category: "auth" },
  // The connection, not the query helpers or the table definitions (`drizzle-orm/pg-core`).
  { match: /^drizzle-orm\/(?!.*-core$)/, label: "Drizzle", category: "database" },
  { match: /^postgres$/, label: "PostgreSQL (postgres.js)", category: "database" },
  { match: /^@neondatabase\/serverless$/, label: "Neon", category: "database" },
  { match: /^@planetscale\/database$/, label: "PlanetScale", category: "database" },
  { match: /^@libsql\/client(\/|$)/, label: "Turso (libSQL)", category: "database" },
  { match: /^(better-sqlite3|sqlite3|sqlite|node:sqlite|bun:sqlite)$/, label: "SQLite", category: "database" },
  { match: /^kysely$/, label: "Kysely", category: "database" },
  { match: /^knex$/, label: "Knex", category: "database" },
  // Decorators such as `@Column` describe a table. Only these reach the database.
  { match: /^typeorm$/, label: "TypeORM", category: "database", only: /^(DataSource|Connection|createConnections?|getConnection|getRepository|getCustomRepository|getMongoRepository|getTreeRepository|getManager|Repository|TreeRepository|MongoRepository|EntityManager|QueryRunner|BaseEntity|default|\*)$/ },
  { match: /^sequelize$/, label: "Sequelize", category: "database" },
  { match: /^@mikro-orm\//, label: "MikroORM", category: "database" },
  { match: /^(convex|@convex-dev)\//, label: "Convex", category: "database" },
  { match: /^(mysql|mariadb)$/, label: "MySQL", category: "database" },
  { match: /^mssql$/, label: "SQL Server", category: "database" },
  { match: /^@clickhouse\/client(-web)?$/, label: "ClickHouse", category: "database" },
  { match: /^@google-cloud\/(firestore|datastore)$/, label: "Google Cloud database", category: "database" },
  { match: /^@aws-sdk\/(client-dynamodb|lib-dynamodb|client-rds-data)$/, label: "AWS database", category: "database" },
  { match: /^@vercel\/(kv|edge-config)$/, label: "Vercel KV", category: "database" },
  { match: /^@supabase\//, label: "Supabase", category: "database" },
  { match: /^firebase(-admin)?(\/|$)/, label: "Firebase", category: "database" },
  { match: /^pg$/, label: "PostgreSQL (pg)", category: "database" },
  { match: /^mysql2(\/|$)/, label: "MySQL", category: "database" },
  { match: /^mongoose$/, label: "MongoDB (Mongoose)", category: "database" },
  { match: /^mongodb$/, label: "MongoDB", category: "database" },
  { match: /^redis$|^ioredis$|^@upstash\/redis$/, label: "Redis", category: "database" },
  { match: /^@vercel\/postgres$/, label: "Vercel Postgres", category: "database" },
  { match: /^@vercel\/analytics(\/|$)/, label: "Vercel Analytics", category: "analytics" },
  { match: /^@vercel\/speed-insights(\/|$)/, label: "Vercel Speed Insights", category: "analytics" },
  { match: /^posthog-(js|node)(\/|$)/, label: "PostHog", category: "analytics" },
  { match: /^@aws-sdk\//, label: "AWS", category: "storage" },
  { match: /^@vercel\/blob$/, label: "Vercel Blob", category: "storage" },
  { match: /^cloudinary$/, label: "Cloudinary", category: "storage" },
  { match: /^@sentry\//, label: "Sentry", category: "monitoring" },
  { match: /^twilio$/, label: "Twilio", category: "messaging" },
];

const VALIDATION = /^(zod|yup|joi|valibot|superstruct|class-validator|express-validator|ajv)(\/|$)/;

/** `name` is what the code imports from the package, when that matters. */
export function serviceFor(pkg: string, name?: string): { id: string; label: string; category: ServiceCategory } | null {
  const hit = SERVICES.find((service) => service.match.test(pkg) && (!service.only || name === undefined || service.only.test(name)));
  return hit ? { id: `service:${hit.label}`, label: hit.label, category: hit.category } : null;
}

export function validationFor(pkg: string): string | null {
  return VALIDATION.test(pkg) ? `validation:${pkg.split("/")[0]}` : null;
}
