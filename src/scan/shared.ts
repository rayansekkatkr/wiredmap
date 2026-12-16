/** Names that suggest a database handle, for values the code does not settle. */
export const DATABASE_NAME = /(db|database|mongo|sql|postgres|prisma|knex|redis|pool|conn|connection|session_?maker|repository|repo|dao)$/i;

/** The note for a value kept on the app or the request, when what it is could not be read. */
export const SHARED_STATE = (name: string) => `${name} is set elsewhere, and what it holds could not be settled`;
