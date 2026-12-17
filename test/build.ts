import { execFileSync } from "node:child_process";

/** Builds the program once, before the tests that run it as people do. Built by each of them, it could be read half written. */
export default () => void execFileSync(process.execPath, ["build.mjs"], { stdio: "pipe" });
