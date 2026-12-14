// A stand-in for the GitHub CLI: a `gh` on the PATH that writes down how it was called and answers the two reads of
// the example scripts (the current repository and the list of workflows). It does not run `--jq`, so it answers a read
// only when called with the flags and the filter that give that answer, and fails otherwise. Never the real GitHub.
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/** The filter that turns the list of workflows into one `<file> <state>` line each. */
const WORKFLOW_FILTER = `.[] | "\\(.path | split("/") | last) \\(.state)"`;

export interface FakeGh {
  dir: string;
  /** The PATH that finds this `gh` before the real one. */
  path: string;
  /** The arguments of each call, in order. */
  calls(): Promise<string[]>;
}

/** `workflows` maps each installed workflow file to its state (`active`, `disabled_manually`…). */
export async function fakeGh(currentRepository: string, workflows: Record<string, string>): Promise<FakeGh> {
  const dir = await mkdtemp(join(tmpdir(), "fake-gh-"));
  const log = join(dir, "calls.log");
  const list = Object.entries(workflows).map(([file, state]) => `${file} ${state}\n`);
  await writeFile(log, "");
  await writeFile(join(dir, "workflows"), list.join(""));
  await writeFile(join(dir, "filter"), WORKFLOW_FILTER);
  await writeFile(
    join(dir, "gh"),
    `#!/bin/sh
echo "$*" >> "${log}"
refuse() {
  echo "fake gh: unexpected call: $*" >&2
  exit 1
}
case "$1 $2" in
  "repo view")
    [ "$*" = "repo view --json nameWithOwner --jq .nameWithOwner" ] || refuse "$*"
    echo "${currentRepository}"
    ;;
  "workflow list")
    case "$*" in
      "workflow list --repo "*" --all --limit 200 --json path,state --jq $(cat "${join(dir, "filter")}")") ;;
      *) refuse "$*" ;;
    esac
    cat "${join(dir, "workflows")}"
    ;;
esac
`,
  );
  await chmod(join(dir, "gh"), 0o755);
  return {
    dir,
    path: `${dir}${delimiter}${process.env.PATH}`,
    calls: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean),
  };
}
