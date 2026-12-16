/** Shapes of common credentials. Each starts at the start of a word, so that `task-management-page` is not one. */
export const SECRET_SHAPES = new RegExp(
  [
    "(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}", // Stripe
    "sk-(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{16,}", // OpenAI, Anthropic
    "(?:re|whsec)_(?=[A-Za-z0-9_]*[0-9])[A-Za-z0-9_]{16,}", // Resend, webhooks
    "gh[opsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}",
    "xox[abprs]-[A-Za-z0-9-]{10,}", // Slack
    "(?:AKIA|ASIA)[0-9A-Z]{12,}|AIza[A-Za-z0-9_-]{30,}", // AWS, Google
    "eyJ[A-Za-z0-9_-]{20,}\\.[A-Za-z0-9_-]{10,}", // JSON web tokens
    "[0-9]{8,10}:[A-Za-z0-9_-]{35}", // Telegram
  ]
    .map((shape) => `(?<![A-Za-z0-9])(?:${shape})`)
    // `user:password` before a host. The password can hold `@` or `/`, and `host:8080/` is not one.
    .concat("(?<=[A-Za-z][A-Za-z0-9+.-]*://)[^\\s/@:\"'\\\\]*:(?![0-9]{1,5}[/?#])[^\\s\"'\\\\]+(?=@)")
    .join("|")
);
const EVERY_SECRET = new RegExp(SECRET_SHAPES.source, "g");
/** Addresses and names copied from the code, without anything that looks like a credential. */
export const withoutSecrets = (text: string) => text.replace(EVERY_SECRET, "***");
/** Removes `user:password@` from an address. What is left can be recognised like any other. */
export const withoutLogin = (address: string) => address.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/i, "$1");

/** Names that suggest a database handle, for values the code does not settle. */
export const DATABASE_NAME = /(db|database|mongo|sql|postgres|prisma|knex|redis|pool|conn|connection|session_?maker|repository|repo|dao)$/i;

/** Names that say what they hold, in `db.books.find()` or `userRepository.list()`. */
export const DATABASE_HANDLE = /^(_?(db|dbs|database|prisma|knex|mongo|mongodb|mongoose|redis|sql|pg|postgres|couchbase|firestore|supabase|orm|em|entity_?manager|conn|connection|cursor|collection|db_?(client|session|conn|connection|pool)|session_?maker))$|(Repository|Repositories|Repo|Dao|DAO|DB|Db|Database|Collection|Model)$|_(db|database|repository|repo|dao|collection|model)$/;

/** A folder called `test` can hold real code, such as exams. These are the files in one that code outside tests leads to. */
export function testsUsedByApp(importGraph: Map<string, Set<string>>, isTest: (path: string, isUsed: boolean) => boolean): Set<string> {
  const used = new Set<string>();
  const queue = [...importGraph.keys()].filter((path) => !isTest(path, false));
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    for (const target of importGraph.get(path) ?? []) {
      // What its own name says stays true: `cart.test.ts` is a test wherever it is imported.
      if (used.has(target) || !isTest(target, false) || isTest(target, true)) continue;
      used.add(target);
      queue.push(target);
    }
  }
  return used;
}

/** The folder a server lives in, from the file that creates it: `services/shop/src/app.ts` gives `services/shop`. */
export function appFolder(file: string): string {
  const folders = file.split("/").slice(0, -1);
  const inner = folders.findIndex((folder) => /^(src|app|pages|lib|source)$/.test(folder));
  return (inner === -1 ? folders : folders.slice(0, inner)).join("/");
}

/** The note for a value kept on the app or the request, when what it is could not be read. */
export const SHARED_STATE = (name: string) => `${name} is set elsewhere, and what it holds could not be settled`;

/**
 * Packages that run or hand back code the project registered with them somewhere else: logins, containers and event buses.
 * A call to one does not say what it leads to.
 */
const REGISTRIES =
  /^(passport(-.+)?|@nestjs\/(passport|cqrs|event-emitter|microservices)|typedi|tsyringe|inversify|awilix(-.+)?|bottlejs|injection-js|node-dependency-injection|events|node:events|eventemitter[23]|mitt|emittery|event-dispatch|dependency_injector|punq|lagom|injector|fastapi_injector|kink|dishka|wireup|svcs|blinker|pydispatch|pyee|fastapi_events)(\/|\.|$)/;
/** Reading every metric runs the collectors that other files registered, and these can query a database. Counting does not. */
export const METRICS_PACKAGE = "prom-client";
const METRICS_PAGE: Record<string, RegExp> = { [METRICS_PACKAGE]: /^(metrics|getMetricsAsJSON)$/, prometheus_client: /(^|\.)(generate_latest|make_asgi_app|make_wsgi_app)$/ };
/** `name` is what is used from the package, such as `metrics` in `register.metrics()`. */
export const isRegistry = (pkg: string, name?: string | null) => REGISTRIES.test(pkg) || (METRICS_PAGE[pkg.split(".")[0] as string]?.test(name ?? "") ?? false);
export const REGISTRY_NOTE = (pkg: string) => `${pkg.split("/").slice(0, pkg.startsWith("@") ? 2 : 1).join("/")} runs or hands back code registered elsewhere, which is not followed from here`;
