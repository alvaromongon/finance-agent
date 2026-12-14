// A stand-in for npm: an `npm` on the PATH that writes down where and how it was called and leaves a `node_modules/`,
// as `npm ci` does, also when told to fail halfway. Never the real registry.
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export interface FakeNpm {
  dir: string;
  /** The PATH that finds this `npm` before the real one. */
  path: string;
  /** One `<folder> <arguments>` line per call, in order. */
  calls(): Promise<string[]>;
}

export async function fakeNpm({ fails = false } = {}): Promise<FakeNpm> {
  const dir = await mkdtemp(join(tmpdir(), "fake-npm-"));
  const log = join(dir, "calls.log");
  await writeFile(log, "");
  await writeFile(
    join(dir, "npm"),
    `#!/bin/sh
echo "$(pwd -P) $*" >> "${log}"
mkdir -p node_modules
exit ${fails ? 1 : 0}
`,
  );
  await chmod(join(dir, "npm"), 0o755);
  return {
    dir,
    path: `${dir}${delimiter}${process.env.PATH}`,
    calls: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean),
  };
}
