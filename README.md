<div align="center">

<a href="https://rayansekkatkr.github.io/wiredmap/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/rayansekkatkr/wiredmap/main/docs/images/banner-dark.png">
    <img src="https://raw.githubusercontent.com/rayansekkatkr/wiredmap/main/docs/images/banner-light.png" alt="wiredmap: see what a pull request changes in your app. And a map of the whole app, with a line of code behind every solid wire." width="100%">
  </picture>
</a>

<br><br>

[![npm](https://img.shields.io/npm/v/@rayansekkat/wiredmap?color=0d7671&label=npm)](https://www.npmjs.com/package/@rayansekkat/wiredmap)
[![CI](https://github.com/rayansekkatkr/wiredmap/actions/workflows/ci.yml/badge.svg)](https://github.com/rayansekkatkr/wiredmap/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/@rayansekkat/wiredmap?color=0d7671)](https://nodejs.org/)
[![License](https://img.shields.io/npm/l/@rayansekkat/wiredmap?color=0d7671)](https://github.com/rayansekkatkr/wiredmap/blob/main/LICENSE)

**[Website](https://rayansekkatkr.github.io/wiredmap/)** ·
**[Live map](https://rayansekkatkr.github.io/wiredmap/demo/)** ·
**[Review guide](https://rayansekkatkr.github.io/wiredmap/review-ai-pull-requests/)** ·
[Quick start](#quick-start) ·
[What you get](#what-you-get) ·
[Frameworks](#supported-frameworks) ·
[Accuracy](#accuracy) ·
[Limits](#current-limits)

</div>

**See what a pull request changes in your app.** A diff shows which lines changed. wiredmap tells you what that means: which routes appear or go, which guard no longer runs around them, and which tables and services they now reach. Each point comes with its file and line.

It can also draw a map of the whole app, where every solid wire points to the line of code that proves it. When the scan cannot prove a link, the map says so.

It reads **Next.js**, **Express**, **NestJS** and **FastAPI** projects. The analysis uses no AI and never runs your code.

## Quick start

You need Node.js 20 or later, even for a Python project. There is nothing to configure, and the project's own dependencies do not need to be installed.

See what your branch changes, compared with `main`:

```bash
cd /path/to/your-project
npx @rayansekkat/wiredmap diff main
```

To get the same report on every pull request, add the [GitHub Action](#on-each-pull-request).

Map the whole app, then open `.wiredmap/map.html` in a browser:

```bash
npx @rayansekkat/wiredmap map .
```

[![Following a request on the map, from the route to the email service](https://raw.githubusercontent.com/rayansekkatkr/wiredmap/main/docs/images/demo.gif)](https://rayansekkatkr.github.io/wiredmap/demo/)

> [!TIP]
> Add `.wiredmap` to your project's `.gitignore`, or pass `--out` to write somewhere else.

### Add explanations with your coding agent

wiredmap ships as an [Agent Skill](https://agentskills.io/), so it works with agents that support that format. Copy `skills/wiredmap` into your agent's skills folder and ask it to map your project. The agent will:

1. Run the scan.
2. Read `.wiredmap/explain-todo.json`, which lists only what has no up-to-date explanation.
3. Read those files and write `.wiredmap/explanations.json`.
4. Build the map and report what is worth checking.

No API key is involved: wiredmap never calls a model itself. Your agent does that part.

## Why

With a coding agent, you can merge a pull request, or ship a working app with 150 files, without knowing what is in it:

- Is every route still behind the same guard?
- What does the new route reach?
- Where does the payment logic live?
- What happens when someone submits this form?
- Is this table still used?
- Which outside services does the app depend on?

Reading every file is slow, and a diagram drawn by a language model can look convincing while showing links that do not exist. People who did not write the code are the least able to catch that kind of mistake.

wiredmap keeps facts and explanations apart.

| Part | Job | Can it be wrong? |
|---|---|---|
| **Scanner** | Reads the syntax tree and records each link with its file and line. Uses no AI. | It can miss links. They then show up as unknown or absent, and the accuracy checks measure this. |
| **Coding agent** | Reads the files and explains in plain language what they do. | Yes. Its text is labelled as AI-written, is tied to one version of each file, and cannot add or change a link. |
| **Map** | Shows both in a single local HTML file. | It never upgrades a possible link to a proven one. |

## What you get

### Compare two versions

`wiredmap diff` says what a change does to the app, rather than to its lines: which requests appear or go, which guard or middleware no longer runs around them, and which tables and services they now reach.

```bash
npx @rayansekkat/wiredmap diff              # What you have not committed yet
npx @rayansekkat/wiredmap diff main         # Everything since you left main
npx @rayansekkat/wiredmap diff v1.2 v1.3    # Two releases
```

```
Compared HEAD (36fbb11) with working tree: 3 requests before, 4 after, 3 file(s) changed.

Protections and middleware to check
  ! requireAdmin (middleware) is no longer found around 2 requests: DELETE /orders/:id, PUT /orders/:id
      it was at src/orders.js:7, 8

Requests added
  + POST /refunds  src/refunds.js:7
      MongoDB (Mongoose), Stripe, writes Order; behind requireUser

Services
  + Stripe

Requests to read: their own code changed, and a condition written there is not compared
  ~ GET /orders  src/orders.js:5
```

Moving code to another place or file, and renaming a file or a route parameter, are not reported as changes. The result also goes to `.wiredmap/diff.json`, for a script or a CI job. Your files, your index and your branches are left as they are: both versions are copied to a temporary folder, which is deleted at the end.

[What to check in a pull request written by an AI agent](https://rayansekkatkr.github.io/wiredmap/review-ai-pull-requests/) goes through this report, line by line.

#### On each pull request

The [Wiredmap action](https://github.com/rayansekkatkr/wiredmap-action) writes this comparison on pull requests, and keeps it up to date:

```yaml
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  wiredmap:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: rayansekkatkr/wiredmap-action@v1
```

It reads the code of the pull request without running it, and needs no account or API key.

> [!IMPORTANT]
> "No longer found" is not "removed". A protection can be set up in a way the scan does not read, and the diff says so when part of the code could not be read. Treat each line as a place to look, with the file and line to start from.

### Application map

The first view shows the whole app in a few blocks: screens, API routes, app logic, database, outside services, and scripts. Open a block to see its groups, then open a group to see its files. Each view stays small: it caps the number of blocks, shows neighbours as whole groups, and states how many weaker connections were left out.

### Follow a request

Pick a page or API route to see the path the code takes, down to the tables and services it reaches. Each wire carries the line number that proves it. The map shows every way the code can go, as it is written: one side of an `if` may not run, and calls made together have no order.

![A traced API route, with evidence for each link](https://raw.githubusercontent.com/rayansekkatkr/wiredmap/main/docs/images/request-flow.png)

In this example, the scan proves that `POST /api/contact` validates its input with zod, builds two versions of an email, and sends it through Resend. It also finds no known database library on this path, with nothing left unknown, and that nothing in the repository calls the route.

### Plain-language explanations

Each file, group and request can carry a short explanation written by your coding agent, for someone who cannot read code. When a file changes, its old explanation is dropped instead of quietly becoming wrong, and so is the text of every group and request that goes through it, including the guards, middleware and layouts around a request.

### Worth checking

The scan lists what deserves a second look:

- Tables that no page or API route reaches
- API routes with no proven caller
- Pages with no proven link pointing to them
- Files that nothing refers to

These are leads, not verdicts. An outside client or a link built at runtime is invisible to the scan, so "no proven caller" never means "unused".

## Supported frameworks

| Framework | Routes | What runs around a route | Tables |
|---|---|---|---|
| Next.js, App Router | `app/` pages and API routes | Layouts, and `middleware` or `proxy` with its `matcher` | Prisma, TypeORM, Mongoose |
| Next.js, Pages Router | `pages/` and `pages/api/` | `_app`, and `middleware` or `proxy` | Prisma, TypeORM, Mongoose |
| Express | `app.get(...)`, `router.route(...)`, routers mounted with `use` | Middleware registered before the route | Prisma, TypeORM, Mongoose |
| NestJS | Controllers, inherited or behind a decorator of your own, global prefix, versions | Middleware, guards, interceptors and pipes, each under its own name | Prisma, TypeORM, Mongoose |
| FastAPI | `@router.get(...)`, `include_router`, `add_api_route` | Middleware and shared dependencies | SQLAlchemy, SQLModel |

A map names each protection as the code declares it. One that is missing from the map is not proof that the request is open: it can be set up in a way the scan does not read.

Other databases, such as Drizzle, Supabase, Django models, MongoDB drivers or asyncpg, appear as a service rather than table by table. One repository can hold a TypeScript front end and a Python back end: a `fetch` in one is linked to the route in the other. Other JavaScript, TypeScript and Python projects still get their files, links and services, without routes to follow.

## Accuracy

Accuracy is measured on real projects, and CI fails if it regresses.

| Compared with | Result |
|---|---|
| Routes documented by the authors of 6 back ends | **261 of 261** found |
| Tables and services reached, checked by hand on 5 back ends | **47 of 47** traces right |
| Imports read by TypeScript's own parser, on 2 Next.js projects | **100%** and **99.6%** recall, **100%** precision |

> [!NOTE]
> Read these numbers as a regression baseline, not a general accuracy claim. The samples are small, and part of them were written while the scanner was being built. Well-known examples also tend to be tidier than most code.

<details>
<summary><b>Full results and how they are checked</b></summary>

**Next.js**, against hand-written expectations and TypeScript itself:

```bash
npm run eval -- <path-to-repo> [truth-file.json]
```

| Check | [portfolio2](https://github.com/rayansekkatkr/portfolio2) (66 files) | [rayan-studio](https://github.com/rayansekkatkr/rayan-studio) (300 files) |
|---|---|---|
| Hand-written links to data, services, validation and routes | 12 of 12 found, 0 invented | Not annotated |
| Hand-written expectations for request traces and leads | 40 of 40 | Not annotated |
| Imports compared with TypeScript's `preProcessFile` | 100% recall, 100% precision | 99.6% recall, 100% precision |
| Proven links whose cited line contains the claimed name | 179 of 179 | 1,909 of 1,912 |

**Back ends**, on projects by other authors at a fixed commit:

```bash
npm run eval:frameworks
```

| Project | Routes the authors document | Traces checked by hand |
|---|---|---|
| [full-stack-fastapi-template](https://github.com/fastapi/full-stack-fastapi-template) (FastAPI, SQLModel) | 23 of 23 found | 15 of 15 |
| [fastapi-realworld-example-app](https://github.com/nsidnev/fastapi-realworld-example-app) (FastAPI, asyncpg) | 19 of 19 found | |
| [node-express-boilerplate](https://github.com/hagopj13/node-express-boilerplate) (Express, Mongoose) | 13 of 13 found | |
| [node-express-realworld-example-app](https://github.com/gothinkster/node-express-realworld-example-app) (Express, Prisma) | 19 of 19 found | 11 of 11 |
| [nestjs-realworld-example-app](https://github.com/lujakob/nestjs-realworld-example-app) (NestJS, TypeORM) | No list to compare with | 11 of 11 |
| [prisma-examples](https://github.com/prisma/prisma-examples), `orm/nest` (NestJS, Prisma) | 9 of 9 found | |
| [polar](https://github.com/polarsource/polar), `server` (FastAPI, SQLAlchemy, 2,566 files) | 178 of 178 found | |
| [pymongo-fastapi-crud](https://github.com/mongodb-developer/pymongo-fastapi-crud) (FastAPI, MongoDB) | No list to compare with | 5 of 5 |
| [mern-stack-example](https://github.com/mongodb-developer/mern-stack-example) (Express, MongoDB) | No list to compare with | 5 of 5 |

The documented routes come from API clients, OpenAPI files, Swagger comments, a Postman collection and README files, not from wiredmap. On the first five projects with such a list, the scan finds three more routes, all of them in the code. Polar documents its public API only, so its other routes are not counted either way. A trace counts as right when it reaches exactly the tables, with exactly the operations, or exactly the services that the source shows. Python imports are also compared with CPython's own parser: both agree on every import of the two FastAPI projects.

A test suite also covers deliberate traps in [`test/fixtures/trap-app`](https://github.com/rayansekkatkr/wiredmap/tree/main/test/fixtures/trap-app): queries inside strings and comments, a local variable shadowing the database client, computed model access, barrel files, type-only imports, and a committed `.env` file. A second fixture, [`claims-app`](https://github.com/rayansekkatkr/wiredmap/tree/main/test/fixtures/claims-app), holds paths that reach a database in ways that are easy to miss. There is one more for each framework, and [`regressions.test.ts`](https://github.com/rayansekkatkr/wiredmap/blob/main/test/regressions.test.ts), [`campaign.test.ts`](https://github.com/rayansekkatkr/wiredmap/blob/main/test/campaign.test.ts), [`audit.test.ts`](https://github.com/rayansekkatkr/wiredmap/blob/main/test/audit.test.ts), [`review.test.ts`](https://github.com/rayansekkatkr/wiredmap/blob/main/test/review.test.ts), [`tables.test.ts`](https://github.com/rayansekkatkr/wiredmap/blob/main/test/tables.test.ts) and [`diff.test.ts`](https://github.com/rayansekkatkr/wiredmap/blob/main/test/diff.test.ts) keep the patterns that a new project once got wrong.

The scanner also ran on more than 150 other open-source repositories, to look for crashes and for requests wrongly said to reach no database. They have no list of right answers, so they are not part of the results above.

The map itself is opened in Chrome by CI, which follows requests in it and checks that it raises no error, asks the network for nothing, and shows code from the project as text only.

The check on cited lines confirms that a line mentions the claimed name, which is weaker than confirming the whole link.

</details>

## Privacy and safety

- **Your code never runs.** It is parsed, not executed or imported. Programs that a repository names in its own Git settings do not run either.
- **Your project is only read.** Output goes to `.wiredmap` or to the folder you choose, and never through a link found there.
- **Links out of the project are not followed.** A folder replaced by a link to somewhere else is left out.
- **Secrets are skipped.** `.env` files and private keys are never read, even when committed. Text shaped like a credential, or an address with a password in it, is taken out of every file the scan writes.
- **Values are not stored.** The scan keeps environment variable names only, and strips query strings from URLs.
- **The map contains no source code.** Line references link to GitHub at the scanned commit. Files with uncommitted changes get no link, because their lines may differ.
- **The map cannot call out.** Libraries and fonts are bundled into the file, and its Content-Security-Policy blocks network requests.
- **Agent text is checked.** `render` drops explanations for anything outside the scan, and refuses text shaped like a credential.

Explanations and file paths do end up in `map.html`, so read it before sharing it.

## Current limits

- Parallel and intercepting routes in the Next.js App Router are reported as not analysed.
- Fastify, Hono, Koa, Flask and Django routes are not read.
- GraphQL resolvers, queues and scheduled jobs are followed for reach, but not shown as requests.
- Raw SQL is not parsed. In Python, rows loaded through a relationship, and changes saved only by `commit()`, are not tied to a table.
- When NestJS could inject one of several classes, both stay possible.
- An address built at runtime is left out, and the map says how many are. The same goes for routes on an object the scan cannot read, and for those that a library adds on its own, such as the login routes of FastAPI Users.
- What a function prepares before it declares a route counts for that route, such as a client or settings read once at startup. A request can then be shown to reach a service that only the startup used.
- What a table runs on its own is not followed, such as a Mongoose `pre("remove")` hook, a TypeORM subscriber or a database trigger. A model handed to a general function, such as `paginate(User)`, is noted as unknown.
- "Runs for some requests" means that at least one address of the route escapes the protection, or that the scan could not rule it out. With the `matcher` `/((?!blog/public).*)`, `/blog/[slug]` is one of these routes, because `/blog/public` belongs to it. Conditions written inside the middleware itself are not read.
- When several schemas of a monorepo have a table of the same name, the one a query uses is told by the client that the code imports, then by the package or folder it is in. When that does not settle it, the map says so.
- Next.js Server Actions are followed from the pages that use them, but not shown as requests of their own.
- `diff` compares what runs around a request, in which order and for which addresses, which functions with a name such as `requireUser` its code leads to, and what it reaches. It does not compare a condition written in the code, such as a test on the owner of a row. For that reason it lists, to be read, the handlers and exported Server Actions whose own code changed, and the functions behind a request that use a table and changed. A condition in any other function is not listed. A protection can also keep its name and lose its effect, so read those whose code changed.
- In a page or a layout, `diff` looks for names that could be about who may see it, such as `auth`, `session` or `redirect`. When one appears or goes, it says where to look, and not what the condition does. A layout in which no such name is found is listed as a layout, and not as a protection.
- "No protection recognised" goes by roles and names. A public page has none, and a middleware with a name that says nothing, such as `handle`, is not counted as one.
- `diff` reads both versions, so it takes about twice as long as a scan. It keeps a copy of both in a temporary folder while it runs.
- `.vue`, `.svelte` and `.astro` files are not read.
- A Prisma client passed to other code is followed into parameters typed as a Prisma client. Elsewhere it is noted as unknown.
- Code registered by name, as with Passport strategies, TypeDI containers or event listeners, is noted as unknown.
- In a monorepo, packages of the same workspace are followed only when the folder you scan contains them.
- Links built at runtime stay possible or unknown.
- When two functions answer the same method and address, for example for two API versions, only the first is shown. The map says how many are left out.
- A value kept on the request, such as `req.db`, is followed when every assignment leads to the same library. Otherwise the path is marked unknown.
- A 300-file project takes a few seconds to scan, and one with 2,500 files about half a minute. The largest tried so far, with more than 5,000 files, take up to six minutes and make maps of up to 140 MB, which are heavy to open.
- Above 3,000 files in one language, test files are left out. A project that needs more memory than the computer has is refused, with smaller folders to scan instead.
- A request that goes through more than 300 functions shows only the shortest way to each table and service.

## Reference

<details>
<summary><b>Commands and options</b></summary>

| Command | What it does |
|---|---|
| `npx @rayansekkat/wiredmap scan [path]` | Analyses the project and writes `graph.json` and `explain-todo.json`. |
| `npx @rayansekkat/wiredmap render [path]` | Validates `explanations.json` and writes `map.html`. |
| `npx @rayansekkat/wiredmap map [path]` | Runs `scan`, then `render`. |

Options:

- `--out <dir>` sets the output folder. The default is `<path>/.wiredmap`.
- `--language <code>` sets the language for new explanations. The default is `en`.
- `--version` prints the version.

`wiredmap diff [from] [to]` compares your last commit with your files as they are, or the commits, branches and tags you give. `--path <folder>` chooses a folder, such as one app of a monorepo, and `--out` works as above. When two branches went separate ways, the comparison starts at their last common commit, so that work done on the other branch is not shown as missing. `--direct` compares them as they are.

`--markdown` also writes the result to `diff.md`, with links to the lines on GitHub. This is what the [GitHub Action](#on-each-pull-request) puts on pull requests, and it works in any other CI. Most of them fetch a single commit by default, so ask yours for the whole history to have an earlier version to compare with.

The command succeeds whether or not there are differences. To decide on them in a script, read `status` in `diff.json`: `changes`, `to-read` when only the code of handlers or functions changed, `no-changes`, or `inconclusive` when no request was found, which says nothing about the project. `summary` holds the numbers.

Exit codes: `0` success, `1` invalid input, `2` usage error.

</details>

<details>
<summary><b>Output files</b></summary>

| File | Written by | Contents |
|---|---|---|
| `graph.json` | Scanner | Files, functions, routes, models, services, links, unknowns, request traces, groups and leads. |
| `explain-todo.json` | Scanner | What still needs an explanation. |
| `explanations.json` | Your agent | Plain-language text, tied to a hash of each file. |
| `map.html` | Renderer | The interactive map, as one self-contained file. |

</details>

<details>
<summary><b>How a scan works</b></summary>

```mermaid
flowchart LR
    A[Project files] --> B[Scanner]
    B --> C[graph.json]
    C --> D[explain-todo.json]
    D --> E[Coding agent]
    A --> E
    E --> F[explanations.json]
    C --> G[Renderer]
    F --> G
    G --> H[map.html]
```

If a route imports one helper from a file, it does not inherit the database queries of that file's other functions. This is what makes a statement like "no known database library is reached on this path" defensible. The scanner attributes each usage to its enclosing top-level declaration, then follows those links from each route's entry point.

Working on the syntax tree also removes a whole class of false positives. For example, code samples stored inside a string, such as blog post content in a seed file, are correctly ignored. A text search would report them as real queries and imports.

</details>

<details>
<summary><b>What the scanner reads</b></summary>

Files come from `git ls-files`, including new files you have not committed yet, or from a walk that respects `.gitignore` when there is no Git repository. The scanner then reads:

| Source | What it learns |
|---|---|
| `app/` and `pages/` folder conventions | Pages, API routes and their HTTP methods, layouts, metadata routes, and route groups such as `(legacy)` |
| Calls and decorators of Express, NestJS and FastAPI | The full address of each route, through every router it is mounted on |
| `this.users.find()`, `Depends(get_db)` | Injected services, followed method by method |
| Imports and exports | Links between functions, followed through barrel files and path aliases such as `@/lib/...`. CommonJS `require` and Python imports work the same way |
| JSX and call sites | Which function calls or shows what, and on which line |
| `prisma/*.prisma` and client calls | Tables, and which function reads or writes them, such as `prisma.blogPost.findMany()`. Clients generated into your project (the Prisma 7 default) are followed too |
| TypeORM entities, Mongoose, SQLAlchemy and SQLModel models | The same, such as `select(User)` or `this.users.save()` |
| Known packages | Outside services such as Resend, Stripe, OpenAI or Clerk, databases reached through Drizzle, Neon, Supabase or Kysely, and validation libraries such as zod |
| `fetch`, axios, `<Link>`, `router.push`, `redirect` | Calls to your own routes, with their HTTP method, and to outside hosts |
| `process.env.NAME` | The names of the settings each path reads |

</details>

<details>
<summary><b>What proven, possible and unknown mean</b></summary>

| State | Meaning | Example |
|---|---|---|
| **Proven** (solid wire) | Read directly from the code or a framework convention. | `fetch("/api/contact")` |
| **Possible** (dashed wire) | The code hints at a link it cannot confirm. | ``fetch(`${BASE}/api/health`)`` |
| **Unknown** (note) | The scan knows it cannot tell. | `fetch(url)`, `prisma[name].findMany()`, raw SQL tables |

"No known database library is reached" only appears when the whole path was traced, nothing on it was left unknown, and no layout around the page is proven to reach a database. Databases are recognised through the tables above and a fixed list of libraries in [`packages.ts`](https://github.com/rayansekkatkr/wiredmap/blob/main/src/scan/packages.ts), so one reached through any other library is missed.

</details>

<details>
<summary><b>How files are grouped</b></summary>

Groups come from fixed rules, so the same project always gives the same result:

1. Pages and API routes are grouped by the first named segment of their URL, so `/blog/[slug]` joins `blog`. In a back end, a folder or file named after that segment joins it too, so `services/user.service.ts` joins `users`.
2. `components/<name>/` and `lib/<name>/` join the group called `<name>`.
3. A file in a generic folder joins a feature of the same name, so `lib/validations/contact.ts` joins `contact`.
4. Database clients and schemas form `Database`. Scripts and config files get their own groups.
5. Anything else stays `Unclassified`. A visible gap is more honest than a confident wrong guess.

</details>

## Contributing

Bug reports are welcome, above all a link on the map that is wrong or missing. [Open an issue](https://github.com/rayansekkatkr/wiredmap/issues) with the few lines of code that cause it.

To work on wiredmap itself:

```bash
git clone https://github.com/rayansekkatkr/wiredmap
cd wiredmap
npm ci
npm run typecheck   # Strict TypeScript
npm test            # Test suite
npm run build       # Builds dist/
npm run test:browser   # Opens a map in Chrome. WIREDMAP_BROWSER names another browser
node dist/cli.js map /path/to/project
npm run eval -- <path-to-repo> eval/portfolio2.truth.json
npm run eval:frameworks   # Fetches nine public projects
npm run check-package   # Installs the package in an empty folder and runs it. With -- --published, the one on npm
npm run release -- --dry-run   # Shows what would be published, without --dry-run it publishes
```

npm shows its own README, kept in [`docs/npm/README.md`](https://github.com/rayansekkatkr/wiredmap/blob/main/docs/npm/README.md). Use `npm run release` rather than `npm publish`, which would send this one.

The truth file is pinned to one commit of `portfolio2`, and the check stops if the repository is at another commit. CI fetches that exact commit. See [`.github/workflows/ci.yml`](https://github.com/rayansekkatkr/wiredmap/blob/main/.github/workflows/ci.yml).

The reasoning behind the main choices is in [`docs/decisions.md`](https://github.com/rayansekkatkr/wiredmap/blob/main/docs/decisions.md).

<details>
<summary><b>Project structure</b></summary>

```
src/
  cli.ts            Command-line interface
  types.ts          The graph format shared by the scanner and the map
  explain.ts        Lists missing explanations and validates agent text
  render.ts         Builds the single-file HTML page
  pack.ts           Stores once what several requests share
  versions.ts       Copies two versions out of Git, without touching the project
  snapshot.ts       Reduces a scan to what two versions are compared on
  diff.ts           Compares two versions
  diffText.ts       Says the result in the terminal
  diffMarkdown.ts   Writes it for a pull request
  scan/
    files.ts        Finds files, skips secrets, reads Git information
    next.ts         Next.js conventions and route matching
    server.ts       Express and NestJS routes
    shared.ts       Values kept on the app or the request
    orm.ts          TypeORM and Mongoose rules
    tables.ts       Tells apart the tables of several services
    addresses.ts    Compares sets of addresses
    python.ts       FastAPI routes, SQLAlchemy tables and Python links
    pythonTree.ts   Reads the Python syntax tree
    prismaSchema.ts Reads models from Prisma schemas
    packages.ts     Known outside services and validation libraries
    analyze.ts      Syntax tree analysis: the links and their evidence
    trace.ts        Request traces, reachability and leads
    modules.ts      Layers and grouping rules
    index.ts        Runs the full scan
viewer/             The map interface (React Flow and dagre)
skills/wiredmap/    The Agent Skill
test/               Test suite and fixtures
website/            The page at rayansekkatkr.github.io/wiredmap
demo/               Builds that page and the live map beside it
eval/               Accuracy checks and hand-written expectations
docs/decisions.md   Why the project is built this way
docs/npm/README.md  The README shown on npm
scripts/            Publishes the package with that README, and tests it once installed
```

</details>

## Roadmap

- Show a comparison of two versions on the map
- Import SARIF from security scanners and show findings on the map
- Trace Supabase table access

## Related projects

Other tools also map codebases, and some may suit you better. Understand-Anything, for example, offers guided tours and semantic search. This list comes from their documentation, not from side-by-side testing.

- [Understand-Anything](https://github.com/Lum1104/Understand-Anything): knowledge graph with plain-English explanations and guided tours
- [GitNexus](https://github.com/abhigyanpatwari/GitNexus): knowledge graph and impact analysis for coding agents
- [CodeBoarding](https://github.com/CodeBoarding/CodeBoarding): architecture diagrams from static analysis and language models
- [Noodles](https://github.com/unslop-xyz/noodles): interactive call graph diagrams for AI-generated code
- [CodeBread](https://github.com/honow48-tech/CodeBread): map from files and functions to routes and database tables
- [GitDiagram](https://github.com/ahmedkhaleel2004/gitdiagram): architecture diagrams from any GitHub repository

wiredmap focuses on one thing: every link on the map can be traced to a line of code, and accuracy is checked in CI.

## License

[MIT](https://github.com/rayansekkatkr/wiredmap/blob/main/LICENSE)
