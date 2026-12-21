#!/usr/bin/env python3
"""Fail when a branch lowers the quality bar instead of meeting it.

Compares HEAD with its merge base and flags, in the lines the branch adds or removes:
- skipped or focused tests (xUnit/NUnit/MSTest, node:test, Jest/Vitest/Mocha), including a plain
  `[Fact]`/`[Theory]` switched to a custom one such as `[CiOnlyFact]`, which may set `Skip`;
- deleted tests (more test declarations removed than added across the diff, so moves pass);
- coverage or load-test thresholds made looser, or removed, including SLO constants in test files
  (`p95Ms`, `maxErrorRate`, `objective`); package versions and lock files are not thresholds;
- new suppressions outside test files (compiler/analyzer warnings, linters, type checks, coverage
  exclusions); in tests they are often the test itself, e.g. `@ts-expect-error` in a type test.

A commit trailer `Lowered-bar: <reason>` accepts the findings: the check passes and prints them,
and agent workflows treat the PR as one only the owner may merge.

Usage: lowered-bar.py [--base <ref>]   (default: $LOWERED_BAR_BASE or origin/main)
Exit codes: 0 clean or accepted, 1 findings, 2 git or usage error. Python 3.9+, stdlib only.
"""
import argparse
import os
import re
import subprocess
import sys
from dataclasses import dataclass

SKIPPED = [re.compile(p) for p in (
    r"\[\s*(\w*Fact|\w*Theory|InlineData|Test|TestCase|TestMethod|DataTestMethod)\b[^\]]*\bSkip\s*=",
    r"\[\s*(Ignore|Explicit)\b",
    r"\b(it|test|describe|suite|context)\.(skip|only|todo)\s*\(",
    r"(?<![\w.$])(xit|xtest|xdescribe|fit|ftest|fdescribe)\s*\(",
    r"\{[^}]*\b(skip|only|todo)\s*:\s*(true|['\"`])",
    r"\bt\.(skip|todo)\s*\(",
)]
SUPPRESSION = [re.compile(p) for p in (
    r"#pragma\s+warning\s+disable",
    r"\[\s*(assembly\s*:\s*)?SuppressMessage\b",
    r"<NoWarn>",
    r"\[\s*ExcludeFromCodeCoverage",
    r"ReSharper\s+disable",
    r"eslint-disable",
    r"@ts-(ignore|expect-error|nocheck)",
    r"\b(c8|istanbul|v8)\s+ignore\b",
)]
TEST_DECLARATION = re.compile(r"\[\s*(\w*Fact|\w*Theory|Test|TestCase|TestMethod|DataTestMethod)\b|^\s*(it|test)(\.(skip|only|todo))?\s*\(")
TEST_PATH = re.compile(r"(^|/)(tests?|__tests__|spec)/|\.Tests?/|\.(test|spec)\.[cm]?[jt]sx?$|Tests?\.cs$")
THRESHOLD = re.compile(r"(?i)coverage|threshold|p\(\d+\)\s*<|\brate\s*<")
# SLO constants in test files (k6 `p95Ms: 50`, `maxErrorRate: 0.001`, xUnit `objective: ...`): upper bounds.
SLO_CONSTANT = re.compile(r"(?i)\b(p\d{2,3}(ms)?|\w*error_?rate|objective)\s*[:=]")
# A package version whose name happens to contain "coverage" or "threshold" is not a threshold.
DEPENDENCY = re.compile(r"<Package(Version|Reference)\b|^\s*\"[^\"]+\"\s*:\s*\"[\^~<>=v]*\d[\w.+-]*\"\s*,?\s*$")
PLAIN_TEST_ATTRIBUTE = re.compile(r"^\s*\[\s*(Fact|Theory)\s*\]")
CUSTOM_TEST_ATTRIBUTE = re.compile(r"^\s*\[\s*\w+(Fact|Theory)\b")
NUMBER = re.compile(r"\d+(?:\.\d+)?")
IGNORED_PATH = re.compile(r"\.md$|(^|/)lowered[-_]bar\.py$|"
                          r"(^|/)(packages\.lock\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$")
TRAILER = re.compile(r"^Lowered-bar:\s*(\S.*?)\s*$", re.MULTILINE)
HELP = ("Fix the code instead of lowering the bar. If the owner agrees the bar must move, add a\n"
        "'Lowered-bar: <reason>' trailer to a commit of the branch; agents then leave the merge to the owner.")


@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    kind: str
    text: str


@dataclass
class Change:
    path: str
    hunk: int
    line: int
    text: str


def parse(diff_text: str) -> tuple[list[Change], list[Change]]:
    """Split a unified diff into removed and added lines, with their file, hunk and line number."""
    removed: list[Change] = []
    added: list[Change] = []
    path, hunk, old, new, in_hunk = "", 0, 0, 0, False
    for raw in diff_text.splitlines():
        if raw.startswith("diff --git "):
            path, in_hunk = raw.split(" b/", 1)[-1], False
            continue
        header = re.match(r"@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", raw)
        if header:
            old, new, in_hunk, hunk = int(header[1]), int(header[2]), True, hunk + 1
            continue
        if not in_hunk or IGNORED_PATH.search(path):
            continue
        if raw.startswith("+"):
            added.append(Change(path, hunk, new, raw[1:]))
            new += 1
        elif raw.startswith("-"):
            removed.append(Change(path, hunk, old, raw[1:]))
            old += 1
        elif raw.startswith(" "):
            old, new = old + 1, new + 1
    return removed, added


def _matches(change: Change, patterns: list[re.Pattern]) -> bool:
    return any(p.search(change.text) for p in patterns)


def _deleted_tests(removed: list[Change], added: list[Change]) -> list[Finding]:
    def declarations(changes: list[Change]) -> list[Change]:
        return [c for c in changes if TEST_PATH.search(c.path) and TEST_DECLARATION.search(c.text)]

    gone, new = declarations(removed), declarations(added)
    if len(gone) <= len(new):
        return []
    findings = []
    for path in dict.fromkeys(c.path for c in gone):
        lost = [c for c in gone if c.path == path]
        if len(lost) > sum(c.path == path for c in new):
            findings.append(Finding(path, lost[0].line, "deleted test", f"{len(lost)} test(s) removed"))
    return findings


def _looser(old_line: str, new_line: str) -> bool:
    """True when a number in the line moved in the direction that relaxes the bound it sets."""
    old_numbers, new_numbers = list(NUMBER.finditer(old_line)), NUMBER.findall(new_line)
    for match, new_value in zip(old_numbers, new_numbers):
        before, after = float(match[0]), float(new_value)
        upper_bound = re.search(r"<=?\s*$", old_line[:match.start()]) or SLO_CONSTANT.search(old_line[:match.start()])
        if (upper_bound and after > before) or (not upper_bound and after < before):
            return True
    return False


def _lowered_thresholds(removed: list[Change], added: list[Change]) -> list[Finding]:
    def candidates(changes: list[Change]) -> list[Change]:
        return [c for c in changes if NUMBER.search(c.text) and not DEPENDENCY.search(c.text) and (
            THRESHOLD.search(c.text) or (TEST_PATH.search(c.path) and SLO_CONSTANT.search(c.text)))]

    def template(change: Change) -> str:
        return NUMBER.sub("#", change.text.strip())

    findings, pool = [], candidates(added)
    for old in candidates(removed):
        same_hunk = [c for c in pool if (c.path, c.hunk) == (old.path, old.hunk)]
        twin = next((c for c in same_hunk if template(c) == template(old)), None) or \
            next((c for c in same_hunk if len(NUMBER.findall(c.text)) == len(NUMBER.findall(old.text))), None)
        if twin is None:
            findings.append(Finding(old.path, old.line, "lowered threshold", f"removed: {old.text.strip()}"))
            continue
        pool.remove(twin)
        if _looser(old.text, twin.text):
            findings.append(Finding(twin.path, twin.line, "lowered threshold",
                                    f"{old.text.strip()} -> {twin.text.strip()}"))
    return findings


def _switched_to_custom_attribute(removed: list[Change], added: list[Change]) -> list[Finding]:
    """A plain [Fact]/[Theory] replaced, in the same hunk, by a custom one that may skip the test."""
    plain = {(c.path, c.hunk) for c in removed if PLAIN_TEST_ATTRIBUTE.search(c.text)}
    return [Finding(c.path, c.line, "skipped test", f"{c.text.strip()} replaces a plain test attribute")
            for c in added if (c.path, c.hunk) in plain and CUSTOM_TEST_ATTRIBUTE.search(c.text)
            and not _matches(c, SKIPPED)]


def find(diff_text: str) -> list[Finding]:
    removed, added = parse(diff_text)
    findings = [Finding(c.path, c.line, "skipped test", c.text.strip()) for c in added if _matches(c, SKIPPED)]
    findings += _switched_to_custom_attribute(removed, added)
    findings += [Finding(c.path, c.line, "suppression", c.text.strip()) for c in added
                 if _matches(c, SUPPRESSION) and not TEST_PATH.search(c.path)]
    findings += _deleted_tests(removed, added)
    findings += _lowered_thresholds(removed, added)
    return findings


def trailers(log_text: str) -> list[str]:
    return TRAILER.findall(log_text)


def _git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default=os.environ.get("LOWERED_BAR_BASE", "origin/main"))
    args = parser.parse_args(argv)
    try:
        merge_base = _git("merge-base", args.base, "HEAD").strip()
        diff_text = _git("diff", "-U0", "--find-renames", "--no-color", "--no-ext-diff", merge_base, "HEAD")
        reasons = trailers(_git("log", "--format=%B%x00", f"{merge_base}..HEAD"))
    except subprocess.CalledProcessError as error:
        print(f"lowered-bar: git failed: {error.stderr.strip() or error}", file=sys.stderr)
        return 2
    findings = find(diff_text)
    annotate = os.environ.get("GITHUB_ACTIONS") == "true"
    level = "warning" if reasons else "error"
    for f in findings:
        print(f"{f.path}:{f.line}: {f.kind}: {f.text}")
        if annotate:
            print(f"::{level} file={f.path},line={f.line},title=Lowered bar ({f.kind})::{f.text}")
    if not findings:
        print(f"lowered-bar: no lowered bar against {args.base}.")
        return 0
    if reasons:
        for reason in reasons:
            print(f"lowered-bar: {len(findings)} finding(s) accepted by Lowered-bar trailer: {reason}")
        return 0
    print(f"lowered-bar: {len(findings)} finding(s) against {args.base}.\n{HELP}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
