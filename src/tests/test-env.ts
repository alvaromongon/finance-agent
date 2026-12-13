import { execFileSync } from "node:child_process";

// Environment shared by every test file (loaded with --import before each
// one). The engine has no defaults for personal values, so the
// tests give neutral ones; a file that needs them unset clears them itself.
process.env.REFERENCE_TICKER_EUR ||= "EXSA.DE";
process.env.REFERENCE_TICKER_USD ||= "VOO";

// A git hook run from a linked worktree exports GIT_DIR and friends (#215): without clearing them, the git commands of
// a test's throwaway repository act on the real one.
for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split(/\s+/)) {
  if (name) delete process.env[name];
}
