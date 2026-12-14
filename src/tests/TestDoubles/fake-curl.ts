// A stand-in for curl: a `curl` on the PATH that only writes down how it was called. Never a real request.
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export interface FakeCurl {
  dir: string;
  /** The PATH that finds this `curl` before the real one. */
  path: string;
  /** The arguments of each call, one line per call. */
  calls(): Promise<string[]>;
}

export async function fakeCurl(): Promise<FakeCurl> {
  const dir = await mkdtemp(join(tmpdir(), "fake-curl-"));
  const log = join(dir, "calls.log");
  await writeFile(log, "");
  await writeFile(
    join(dir, "curl"),
    `#!/bin/sh
echo "$*" | tr '\\n' ' ' >> "${log}"
echo >> "${log}"
`,
  );
  await chmod(join(dir, "curl"), 0o755);
  return {
    dir,
    path: `${dir}${delimiter}${process.env.PATH}`,
    calls: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean),
  };
}
