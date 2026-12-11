/**
 * The reusable workflows pass `_engine/<engine-dir>/package-lock.json` to `actions/setup-node` as its
 * `cache-dependency-path`. With the default `engine-dir` (".") a naive template yields `_engine/./package-lock.json`,
 * which setup-node refuses ("Relative pathing '.' and '..' is not allowed"). This renders the expression for the
 * default and a nested folder and checks the result has no `.` or `..` segment.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { load } from "js-yaml";

const DIR = join(import.meta.dirname, "..", "..", ".github", "workflows");

interface Step {
  uses?: string;
  with?: Record<string, string>;
}
interface Workflow {
  on?: { workflow_call?: unknown };
  jobs: Record<string, { steps?: Step[] }>;
}

/** The expression the workflows use to join `_engine` and the engine folder without a `.` segment. */
const JOIN = "inputs.engine-dir == '.' && '_engine' || format('_engine/{0}', inputs.engine-dir)";

/** Renders a `${{ … }}` template, understanding only the expressions allowed for this path; any other fails. */
function render(template: string, engineDir: string): string {
  return template.replace(/\$\{\{(.+?)\}\}/g, (_, expression: string) => {
    const trimmed = expression.trim();
    if (trimmed === "inputs.engine-dir") return engineDir;
    if (trimmed === JOIN) return engineDir === "." ? "_engine" : `_engine/${engineDir}`;
    throw new Error(`unsupported expression: ${trimmed}`);
  });
}

const reusable = readdirSync(DIR)
  .filter((file) => file.endsWith(".yml"))
  .map((file) => ({ file, workflow: load(readFileSync(join(DIR, file), "utf8")) as Workflow }))
  .filter(({ workflow }) => workflow.on?.workflow_call !== undefined);

describe("reusable workflows: setup-node cache-dependency-path", () => {
  it("covers the five reusable workflows", () => {
    assert.equal(reusable.length, 5);
  });

  for (const { file, workflow } of reusable) {
    const paths = Object.values(workflow.jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.uses?.startsWith("actions/setup-node@"))
      .map((step) => step.with?.["cache-dependency-path"])
      .filter((path): path is string => path !== undefined);

    for (const [engineDir, expected] of [
      [".", "_engine/package-lock.json"],
      ["packages/engine", "_engine/packages/engine/package-lock.json"],
    ]) {
      it(`${file} renders ${expected} for engine-dir "${engineDir}"`, () => {
        assert.ok(paths.length > 0, "has a setup-node step with a cache-dependency-path");
        for (const path of paths) {
          const rendered = render(path, engineDir);
          assert.equal(rendered, expected);
          assert.ok(!rendered.split("/").some((segment) => segment === "." || segment === ".."));
        }
      });
    }
  }
});
