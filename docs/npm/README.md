[![wiredmap: see how your AI-built app is actually wired](https://raw.githubusercontent.com/rayansekkatkr/wiredmap/main/docs/images/banner-light.png)](https://rayansekkatkr.github.io/wiredmap/)

# wiredmap

[![version](https://img.shields.io/npm/v/@rayansekkat/wiredmap?color=0d7671&label=npm)](https://www.npmjs.com/package/@rayansekkat/wiredmap) [![CI](https://github.com/rayansekkatkr/wiredmap/actions/workflows/ci.yml/badge.svg)](https://github.com/rayansekkatkr/wiredmap/actions/workflows/ci.yml) [![License](https://img.shields.io/npm/l/@rayansekkat/wiredmap?color=0d7671)](https://github.com/rayansekkatkr/wiredmap/blob/main/LICENSE)

Turns a **Next.js**, **Express**, **NestJS** or **FastAPI** project into an interactive map: what the app is made of, and what happens on each route, down to the tables and services it reaches. Every solid wire points to the file and line that proves it. When the scan cannot prove a link, the map says so.

**[Open the live map](https://rayansekkatkr.github.io/wiredmap/demo/)**, with nothing to install.

[![Following a request on the map](https://raw.githubusercontent.com/rayansekkatkr/wiredmap/main/docs/images/demo.gif)](https://rayansekkatkr.github.io/wiredmap/demo/)

## Use it

You need Node.js 20 or later, even for a Python project. There is nothing to configure, and the project's own dependencies do not need to be installed.

```bash
cd /path/to/your-project
npx @rayansekkat/wiredmap map .
```

Open `.wiredmap/map.html` in a browser, and add `.wiredmap` to your `.gitignore`.

The other commands work the same way, with `npx @rayansekkat/` in front, or on their own after `npm install -g @rayansekkat/wiredmap`.

| Command | What it does |
|---|---|
| `wiredmap map [path]` | Scans the project and builds the map |
| `wiredmap scan [path]` | Writes `graph.json`, and lists what has no explanation yet |
| `wiredmap render [path]` | Builds `map.html` from the scan and the explanations |
| `wiredmap diff [from] [to]` | Compares two versions: requests, protections, tables and services. Without a version, your last commit with your files as they are. `--markdown` also writes a report for a pull request |

`--out <dir>` changes the output folder. `--language <code>` sets the language of new explanations.

## What it reads

| Framework | Routes | Tables |
|---|---|---|
| Next.js, App Router and Pages Router | Pages, API routes and middleware | Prisma, TypeORM, Mongoose |
| Express | Routers, at any depth, and middleware | Prisma, TypeORM, Mongoose |
| NestJS | Controllers, guards, interceptors, pipes and injected services | Prisma, TypeORM, Mongoose |
| FastAPI | Routers, at any depth, and `Depends` | SQLAlchemy, SQLModel |

Other databases and outside services, such as MongoDB, Redis, Stripe or OpenAI, appear as services.

## Private by design

- Your code is parsed, never run, and the project is only read.
- The scan uses no AI and no API key, and sends nothing anywhere.
- `.env` files and private keys are never read, and text shaped like a credential is left out of the map.
- The map is one HTML file that cannot reach the network.

## Plain-language explanations

The package includes an [Agent Skill](https://agentskills.io/) in `skills/wiredmap`. Copy it into your coding agent's skills folder, and the agent can write a short explanation of each file and request. The map labels that text as AI-written, and it can never add a link.

## Learn more

- [Full documentation](https://github.com/rayansekkatkr/wiredmap#readme)
- [How accuracy is measured](https://github.com/rayansekkatkr/wiredmap#accuracy), on real projects by other authors
- [Current limits](https://github.com/rayansekkatkr/wiredmap#current-limits)
- [Report a wrong or missing link](https://github.com/rayansekkatkr/wiredmap/issues)

MIT licensed.
