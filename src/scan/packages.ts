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
  { match: /^(libsql|@libsql\/.+|@turso\/.+)$/, label: "Turso (libSQL)", category: "database" },
  { match: /^(better-sqlite3|sqlite3|sqlite|node:sqlite|bun:sqlite)$/, label: "SQLite", category: "database" },
  { match: /^kysely$/, label: "Kysely", category: "database" },
  { match: /^knex$/, label: "Knex", category: "database" },
  // Decorators such as `@Column` describe a table. Only these reach the database.
  { match: /^typeorm$/, label: "TypeORM", category: "database", only: /^(DataSource|Connection|createConnections?|getConnection|getRepository|getCustomRepository|getMongoRepository|getTreeRepository|getManager|Repository|TreeRepository|MongoRepository|EntityManager|QueryRunner|BaseEntity|default|\*)$/ },
  { match: /^sequelize(-typescript)?$/, label: "Sequelize", category: "database" },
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
  { match: /^(couchbase|ottoman)$/, label: "Couchbase", category: "database" },
  { match: /^(cassandra-driver|@datastax\/.+)$/, label: "Cassandra", category: "database" },
  { match: /^neo4j-driver(\/|$)/, label: "Neo4j", category: "database" },
  { match: /^(oracledb|tedious)$/, label: "SQL database", category: "database" },
  { match: /^(pg-promise|slonik|redbean-node|sqlocal|@electric-sql\/pglite|objection|bookshelf|waterline|massive|zapatos|@payloadcms\/db-.+|payload)(\/|$)/, label: "SQL database", category: "database" },
  { match: /^(@typegoose\/typegoose|typegoose|monk|mongoist|papr|@nestjs\/mongoose)$/, label: "MongoDB", category: "database", only: /^(getModelForClass|Model|default|\*|Papr|InjectConnection)$/ },
  { match: /^(dynamoose|dynamodb-toolbox|electrodb|aws-sdk\/clients\/dynamodb)$/, label: "AWS database", category: "database" },
  { match: /^@google-cloud\/(bigquery|spanner|bigtable)$/, label: "Google Cloud database", category: "database" },
  { match: /^(@elastic\/elasticsearch|@opensearch-project\/opensearch|meilisearch|typesense|algoliasearch|@pinecone-database\/pinecone|@qdrant\/(js-client-rest|qdrant-js)|chromadb|weaviate-ts-client|weaviate-client|@zilliz\/milvus2-sdk-node|@lancedb\/lancedb|vectordb)(\/|$)/, label: "Search database", category: "database" },
  { match: /^(influx|@influxdata\/.+|faunadb|fauna|edgedb|gel|surrealdb(\.js)?|@instantdb\/.+|@xata\.io\/client|@tidbcloud\/serverless|arangojs|nano|rethinkdb|duckdb|@duckdb\/.+)$/, label: "Other database", category: "database" },
  { match: /^(lowdb|nedb|nedb-promises|@seald-io\/nedb|pouchdb(-.+)?|level|lmdb|keyv|sql\.js|node-persist|leveldown|classic-level|rxdb|unstorage)(\/|$)/, label: "Local database", category: "database" },
  { match: /^(@redis\/client|@vercel\/functions\/redis|memcached|memjs|valkey|@valkey\/.+|iovalkey)$/, label: "Cache", category: "database" },
  { match: /^(bull|bullmq|bee-queue|agenda|pg-boss|@nestjs\/(bull|bullmq)|amqplib|kafkajs|@aws-sdk\/client-(sqs|sns))$/, label: "Message queue", category: "messaging" },
  { match: /^@vercel\/postgres$/, label: "Vercel Postgres", category: "database" },
  { match: /^@vercel\/analytics(\/|$)/, label: "Vercel Analytics", category: "analytics" },
  { match: /^@vercel\/speed-insights(\/|$)/, label: "Vercel Speed Insights", category: "analytics" },
  { match: /^posthog-(js|node)(\/|$)/, label: "PostHog", category: "analytics" },
  { match: /^(@aws-sdk\/|aws-sdk(\/|$))/, label: "AWS", category: "storage" },
  { match: /^@vercel\/blob$/, label: "Vercel Blob", category: "storage" },
  { match: /^cloudinary$/, label: "Cloudinary", category: "storage" },
  { match: /^@sentry\//, label: "Sentry", category: "monitoring" },
  { match: /^twilio$/, label: "Twilio", category: "messaging" },
];

/** The same idea for Python, where the import name can differ from the package name. */
const PYTHON_SERVICES: typeof SERVICES = [
  // `Column` and `select` describe tables and queries. Only these reach the database.
  { match: /^(sqlalchemy|sqlmodel)(\.|$)/, label: "SQLAlchemy", category: "database", only: /^(create_engine|create_async_engine|engine_from_config|Engine|AsyncEngine|Connection|AsyncConnection|Session|AsyncSession|sessionmaker|async_sessionmaker|scoped_session|async_scoped_session)$/ },
  { match: /^prisma(\.|$)/, label: "Prisma", category: "database" },
  { match: /^(flask_sqlalchemy|advanced_alchemy|fastcrud)(\.|$)/, label: "SQLAlchemy", category: "database" },
  { match: /^(edgy|saffier)(\.|$)/, label: "SQL database", category: "database" },
  { match: /^(clickhouse_driver|asynch|neomodel|sqlite_utils|lmdb)(\.|$)/, label: "Other database", category: "database" },
  { match: /^(psycopg|psycopg2|psycopg_pool|asyncpg|aiopg)(\.|$)/, label: "PostgreSQL", category: "database" },
  { match: /^(pymysql|aiomysql|MySQLdb|mysql)(\.|$)/, label: "MySQL", category: "database" },
  { match: /^(sqlite3|aiosqlite)(\.|$)/, label: "SQLite", category: "database" },
  { match: /^(pymongo|motor|beanie|odmantic|mongoengine)(\.|$)/, label: "MongoDB", category: "database" },
  { match: /^(redis|aioredis)(\.|$)/, label: "Redis", category: "database" },
  { match: /^aiosql(\.|$)/, label: "SQL files (aiosql)", category: "database" },
  { match: /^databases(\.|$)/, label: "SQL (databases)", category: "database" },
  { match: /^peewee(\.|$)/, label: "Peewee", category: "database" },
  { match: /^django\.(db|shortcuts|contrib\.(auth|sessions))(\.|$)/, label: "Django ORM", category: "database" },
  { match: /^tortoise(\.|$)/, label: "Tortoise ORM", category: "database" },
  { match: /^ormar(\.|$)/, label: "ormar", category: "database" },
  { match: /^pony(\.|$)/, label: "Pony ORM", category: "database" },
  { match: /^couchbase(\.|$)/, label: "Couchbase", category: "database" },
  { match: /^(asyncmy|pymssql|pyodbc|aioodbc|cx_Oracle|oracledb|dataset|records|gino|piccolo|fastapi_sqlalchemy|fastapi_async_sqlalchemy)(\.|$)/, label: "SQL database", category: "database" },
  { match: /^(umongo|bunnet|mongoz|pymongo_inmemory)(\.|$)/, label: "MongoDB", category: "database" },
  { match: /^(pynamodb|aiodynamo)(\.|$)/, label: "AWS database", category: "database" },
  { match: /^google\.cloud\.(firestore|bigquery|spanner|datastore|bigtable|ndb)(\.|$)/, label: "Google Cloud database", category: "database" },
  { match: /^(snowflake|databricks|influxdb|influxdb_client|edgedb|gel|surrealdb|arango)(\.|$)/, label: "Other database", category: "database" },
  { match: /^(tinydb|sqlitedict|diskcache|lancedb)(\.|$)/, label: "Local database", category: "database" },
  { match: /^(redis_om|aredis|coredis|valkey|pymemcache|aiomcache|aiocache|fastapi_cache)(\.|$)/, label: "Cache", category: "database" },
  { match: /^duckdb(\.|$)/, label: "DuckDB", category: "database" },
  { match: /^clickhouse_connect(\.|$)/, label: "ClickHouse", category: "database" },
  { match: /^cassandra(\.|$)/, label: "Cassandra", category: "database" },
  { match: /^neo4j(\.|$)/, label: "Neo4j", category: "database" },
  { match: /^(supabase)(\.|$)/, label: "Supabase", category: "database" },
  { match: /^(firebase_admin)(\.|$)/, label: "Firebase", category: "database" },
  { match: /^(elasticsearch|elasticsearch_dsl|opensearchpy|qdrant_client|pinecone|chromadb|weaviate|pymilvus|meilisearch|typesense|algoliasearch)(\.|$)/, label: "Search database", category: "database" },
  { match: /^stripe(\.|$)/, label: "Stripe", category: "payments" },
  { match: /^openai(\.|$)/, label: "OpenAI", category: "ai" },
  { match: /^anthropic(\.|$)/, label: "Anthropic", category: "ai" },
  { match: /^mistralai(\.|$)/, label: "Mistral", category: "ai" },
  { match: /^google\.(genai|generativeai)(\.|$)/, label: "Google Gemini", category: "ai" },
  { match: /^resend(\.|$)/, label: "Resend", category: "email" },
  { match: /^sendgrid(\.|$)/, label: "SendGrid", category: "email" },
  { match: /^(smtplib|aiosmtplib|emails|fastapi_mail)(\.|$)/, label: "Email (SMTP)", category: "email" },
  { match: /^(boto3|aioboto3|botocore)(\.|$)/, label: "AWS", category: "storage" },
  { match: /^google\.cloud\.storage(\.|$)/, label: "Google Cloud Storage", category: "storage" },
  { match: /^sentry_sdk(\.|$)/, label: "Sentry", category: "monitoring" },
  { match: /^posthog(\.|$)/, label: "PostHog", category: "analytics" },
  { match: /^twilio(\.|$)/, label: "Twilio", category: "messaging" },
  { match: /^slack_sdk(\.|$)/, label: "Slack", category: "messaging" },
  { match: /^(celery|aio_pika|pika|kafka|aiokafka|arq|rq|dramatiq|taskiq|huey|confluent_kafka|nats)(\.|$)/, label: "Message queue", category: "messaging" },
];

const VALIDATION = /^(zod|yup|joi|valibot|superstruct|class-validator|express-validator|ajv)(\/|$)/;

/** `typeorm` in `typeorm/repository/Repository`, and `@nestjs/typeorm` in `@nestjs/typeorm/dist`. */
export const packageRoot = (pkg: string): string => pkg.split("/").slice(0, pkg.startsWith("@") ? 2 : 1).join("/");

/** `name` is what the code imports from the package, when that matters. */
export function serviceFor(pkg: string, name?: string): { id: string; label: string; category: ServiceCategory } | null {
  const find = (wanted: string) => SERVICES.find((service) => service.match.test(wanted) && (!service.only || name === undefined || service.only.test(name)));
  const inside = find(pkg) ? undefined : find(packageRoot(pkg));
  // A file inside a database library still is that library. For the others, it can be a helper that contacts nothing.
  const hit = find(pkg) ?? (inside?.category === "database" ? inside : undefined);
  return hit ? { id: `service:${hit.label}`, label: hit.label, category: hit.category } : null;
}

export function pythonServiceFor(pkg: string, name?: string): { id: string; label: string; category: ServiceCategory } | null {
  const hit = PYTHON_SERVICES.find((service) => service.match.test(pkg) && (!service.only || name === undefined || service.only.test(name)));
  return hit ? { id: `service:${hit.label}`, label: hit.label, category: hit.category } : null;
}

export function validationFor(pkg: string): string | null {
  return VALIDATION.test(pkg) ? `validation:${pkg.split("/")[0]}` : null;
}
