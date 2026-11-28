// Files of the vault that are not state, for the flows that list a folder, put a text in a prompt or write a report. Part of
// the storage layer (`state-boundary.test.ts`): a flow never imports `node:fs` itself. No engine config, so that a module
// that only needs a file (the market fixtures) does not load it.
import { cp, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readTextFile } from "./utils/fs-text.js";

/** The names in a folder, none when it does not exist: for the flows that list what the vault holds (theses, logs). */
export async function listFolder(path: string): Promise<string[]> {
  return readdir(path).catch(() => [] as string[]);
}

/** The text of a file, or "" when it cannot be read: for the flows that put what is in the vault in a prompt. */
export async function readTextOrEmpty(path: string): Promise<string> {
  return readTextFile(path).catch(() => "");
}

/** Writes a file the engine generates for the owner to read (a report, a chart, a thesis); its folder is created. */
export async function writeGeneratedFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, "utf8");
}

/** A new temporary vault with a copy of the files of `from` (the demo starts from the example brain): returns its path. */
export async function copyToTemporaryVault(from: string, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await cp(from, dir, { recursive: true });
  return dir;
}
