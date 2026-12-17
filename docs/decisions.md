# Design decisions

## The scanner never uses a model

A wrong link is worse than a missing one, because the target reader cannot spot it. Links come only from the syntax tree and framework conventions. Agent text sits in a separate file, is labelled in the UI, and has no way to add a link.

## Link functions, not files

File-level graphs overstate reach: importing one helper would appear to pull in every query in that file. The scanner attributes each usage to its enclosing top-level declaration and follows named imports through barrels. This costs more than regex or import-only parsing, and it is what makes statements like "no known database library is reached on this path" defensible.

## Use ts-morph, not tree-sitter, and do not load dependencies

Resolving names correctly matters more than language coverage. The checker runs with `noResolve` and `noLib`: it binds names within each file, while wiredmap resolves imports itself. Scanning works before `npm install` and ignores `node_modules`.

## Read Python with a JavaScript parser

Calling the `python3` on someone's computer would give the most faithful syntax tree, but it adds a dependency that varies by version. A compiled tree-sitter grammar adds a binary to load. Lezer's Python grammar is plain JavaScript, so `npx` is all it takes. CPython is used where it helps most: as an independent check of the imports, in the evaluation.

## What runs around a request is kept apart

A middleware, a guard or a layout runs on a request without being part of what the route does. Mixing them in would make every route of an app look like it reads the session table. Leaving them out would make "no database" false. They are listed separately, and they count when that claim is made.

Each one keeps the name its framework gives it: middleware, guard, interceptor, pipe, dependency or layout. A guard that a decorator adds under a condition is shown as running for some requests. One that the scan does not find is never reported as removed or absent, because it can be set up in a way the scan does not read.

## A layout is a protection only when it could be one

A layout draws what is around a page, and is also a common place to ask for a session. Counting every layout as a protection raised an alert when a page only changed its frame. Counting none would hide the day when `if (!session) redirect("/login")` goes away.

So a layout counts when its code, or what it runs, holds a name that could be about who may see the page, or when a part of it could not be read. The list of names is wide on purpose: it decides whether someone is told to look, never what is said about the code. The same names tell when a page has to be read.

## "Always" covers every address, not an example

`/blog/[slug]` answers `/blog/hello` and `/blog/public`. A `matcher` that leaves out `/blog/public` protects the first one only, so trying one example address says too much. The scan compares the whole set of addresses of the route with the set that the matcher accepts, and leaves out those that a more precise route answers. What it cannot settle is shown as running for some requests.

## What a function prepares counts for the routes it declares

In `function build() { const store = connect(); router.get("/", () => store.list()) }`, the route shows no database on its own. The local values it uses are followed as code of their own, and one that the caller provides is marked unknown. This can count something that only ran at startup, which is the safer mistake: the other way round, the map would say that a request reaches no database when it does. The server object is the exception, because it leads to every module.

## Two servers can answer the same address

A monorepo holds several servers, and a Next.js app can sit beside an Express one. Each route belongs to the app that serves it, and a prefix, a guard or a middleware counts only for that app. A `fetch` is tied to the server nearest to it, and to a route only when that route answers its method.

## Starting the server is not answering a request

The file that creates an Express or FastAPI app also connects to the database and registers every router. That code runs once. Requests do not go through it, so traces skip it.

## Two states: proven and unknown

Saying "safe" or "unused" by default would claim more than static analysis knows. The absence of a database is only stated when the whole path was traced with nothing left unknown, and it names what was looked for: known database libraries. A database client handed to code the scanner cannot follow counts as unknown, not as absent. Reach labels say "no reference found" rather than "dead code".

## A value kept on the request hides its library

`req.app.locals.db.find()` or `request.app.state.db.find()` names no database, so a missing link there looks exactly like no link. The scanner looks for where that name is set. When every assignment leads to the same library, the link is proven. Otherwise the path is marked unknown. The same goes for a method that hardly anything but a database has, such as `findOne` or `fetchrow`, on a value the caller decides.

## Code registered elsewhere is not absent

`passport.authenticate("local")` runs a strategy declared in another file, and `Container.get("users")` returns an object built somewhere else. Nothing in the route shows what they reach. Packages that work this way are listed, and a path through one is marked unknown. The same goes for `this.load()` or `self.load()` when no class or object of the project has a `load`, for an import whose name cannot be found in the file it points to, for SQL handed to a function the scan does not know, and for a method left to a subclass.

## An incomplete address is not shared

Two routers can both hold `/{id}` while the start of their addresses is computed at runtime. Merging them would drop a route, so each keeps its own entry, shown as `…/{id}` with its file. A request cannot be proven to reach an address whose start is missing.

## Explanations are tied to a file hash

When a file changes, its old explanation is dropped instead of quietly becoming wrong, and the agent only rereads what changed. Groups and requests carry a hash of all the files behind them, however deep, for the same reason. The guards, middleware and layouts around a request count as files behind it. The overview follows the list of pages, routes with their methods, tables and services instead, because hashing every file would ask for a new one after each typo. Text about a deleted file is dropped with a message rather than refused, so deleting a file never blocks the map.

## Reduce the drawing, and say so

Drawing every connection makes an unreadable graph past a few blocks. Views cap the blocks, show neighbours as whole groups, and keep the strongest wires. The legend states how many connections were left out, and the full list stays in the details panel.

## A very long request shows the shortest way

In a few large projects, one request can go through thousands of functions. Listing them all made maps of 200 MB that nobody could read. Past a limit, the map shows the shortest way to each table and service, and states how many functions there are. What the request reaches is still computed on the whole path.

## npm has a README of its own

The README on GitHub uses alerts, diagrams and images for two themes, which npm does not render. npm also records the README it finds before it packs the files, so swapping files during packing does not change what the site shows. The release script publishes from a folder of its own instead.

## A repository is not trusted

People scan code they did not write. A repository can name programs in its Git settings, commit a link that leads out of its folder, or prepare a `.wiredmap` folder that points elsewhere. The scan turns those settings off, does not follow those links, and replaces a file instead of writing through it. Credentials are taken out as the files are written, at one place, so that a new field cannot bring one in.

## Two versions are read in the same way

`wiredmap diff` copies both versions, even the one on disk, to a private temporary folder, scans each copy, and deletes them. Scanning the project in place on one side only would compare a folder that holds `node_modules` and local files with one that does not, and differences in the reading would look like changes. The files of a commit are taken straight from what Git stores. `git checkout`, `git worktree` and `git archive` would change the repository, or run the filters that it names. A project that is large in one version counts as large in both, so that its tests are left out of both or neither.

## The diff reports what is found, not what was done

A scan misses things, so something seen in one version only is "found" or "no longer found". It is never "removed". Each line carries whether the version that does not show it could be read in full. This works both ways: something found for the first time may have been there all along, in a part that could not be read.

What is compared carries no line number. The order in which middlewares, guards and dependencies run is compared, because a guard can rely on what another one prepared. The order of anything else is not. A guard is known by its role and its name, a request by its server, method and address, a table by its package and name. Names are followed through the renames that Git recognises. A function whose name says that it decides who may go on, such as `requireUser`, is followed as well, because many apps protect a route that way. That is a guess from a name, and the diff says so.

The comparison reads every link that the scan found, and not the map. On a request that goes through a lot of code, the map draws the shortest way to each table and leaves the others out, so a new write to a table that was already read could be missing from it.

"Runs for some requests" is not enough to compare two versions, since `/blog/admin` and `/blog/public` are both a part of `/blog/[slug]`. The graph keeps the patterns, and the diff works out whether both choose the same addresses of that route.

Conditions written inside a handler are not compared, because telling a change of rule from a change of style needs a reader. The diff lists the code to read instead: handlers that changed, and functions behind a request that use a table and changed, since an owner is most often checked where the row is loaded. Listing every function that changed would repeat the Git diff.

A report never says that a project is the same as before. It says that no difference was found in what could be compared, and how many requests that was. When no request is found at all, the result is `inconclusive`, because a wrong folder or a framework that is not read would otherwise look like a clean review. What a reviewer must not miss comes first and is never folded: protections that are no longer found, new requests that reach data with no protection recognised, then code to read. When a list is too long to be explained, the rest keeps its names.

## A report on a pull request trusts no name

Whoever opens a pull request chooses the names of its files, routes and functions, and `diff.md` is read by people with more rights than them. Every name is therefore written as code, where Markdown gives it no meaning: it cannot add a link, mention someone, hide text or close a section. The GitHub Action that posts it lives in a repository of its own, because GitHub Marketplace asks for that, and it holds no logic about architecture. All the wording is here, where it is tested.

## The report cannot phone home

The map bundles its libraries and fonts into one file, and a Content-Security-Policy blocks network access. A report people may share should not depend on trusting the tool's authors.
