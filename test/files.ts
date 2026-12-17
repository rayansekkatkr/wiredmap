import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";

export type Files = Record<string, string>;
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** An empty folder that is deleted once the tests are done. */
export function emptyFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "wiredmap-"));
  dirs.push(dir);
  return dir;
}
export function write(files: Files, dir = emptyFolder()): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
