/** Names that suggest a database handle, for values the code does not settle. */
export const DATABASE_NAME = /(db|database|mongo|sql|postgres|prisma|knex|redis|pool|conn|connection|session_?maker|repository|repo|dao)$/i;

/** Names that say what they hold, in `db.books.find()` or `userRepository.list()`. */
export const DATABASE_HANDLE = /^(_?(db|dbs|database|prisma|knex|mongo|mongodb|mongoose|redis|sql|pg|postgres|couchbase|firestore|supabase|orm|em|entity_?manager|conn|connection|cursor|collection|db_?(client|session|conn|connection|pool)|session_?maker))$|(Repository|Repositories|Repo|Dao|DAO|DB|Db|Database|Collection|Model)$|_(db|database|repository|repo|dao|collection|model)$/;

/** The note for a value kept on the app or the request, when what it is could not be read. */
export const SHARED_STATE = (name: string) => `${name} is set elsewhere, and what it holds could not be settled`;

/**
 * Packages that run or hand back code the project registered with them somewhere else: logins, containers and event buses.
 * A call to one does not say what it leads to.
 */
const REGISTRIES =
  /^(passport(-.+)?|@nestjs\/(passport|cqrs|event-emitter|microservices)|typedi|tsyringe|inversify|awilix(-.+)?|bottlejs|injection-js|node-dependency-injection|events|node:events|eventemitter[23]|mitt|emittery|event-dispatch|dependency_injector|punq|lagom|injector|fastapi_injector|kink|dishka|wireup|svcs|blinker|pydispatch|pyee|fastapi_events)(\/|\.|$)/;
export const isRegistry = (pkg: string) => REGISTRIES.test(pkg);
export const REGISTRY_NOTE = (pkg: string) => `${pkg.split("/").slice(0, pkg.startsWith("@") ? 2 : 1).join("/")} runs or hands back code registered elsewhere, which is not followed from here`;
