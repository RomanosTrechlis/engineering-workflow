#!/usr/bin/env python3
"""Collect GitHub issues for issue-pipeline planning and print them as JSON.

Usage (from the repo root):
  python issues.py 31 32 33            # these issues
  python issues.py --label ready-for-agent
  python issues.py --milestone "Precision"
  python issues.py --repo owner/name 31 32
  python issues.py --self-test

Uses only the REST API through `gh api`, so it needs the GitHub CLI, signed in.
Prints: {"repo", "order", "issues": [...], "problems": [...]}
"""
import argparse
import json
import re
import subprocess
import sys
from urllib.parse import quote


def gh(path):
    r = subprocess.run(["gh", "api", path], capture_output=True, text=True, encoding="utf-8")
    if r.returncode:
        raise RuntimeError((r.stderr or r.stdout).strip() or f"gh api {path} failed")
    return json.loads(r.stdout)


def current_repo():
    r = subprocess.run(["git", "remote", "get-url", "origin"], capture_output=True, text=True)
    m = re.search(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?\s*$", r.stdout)
    if not m:
        sys.exit("Can't tell the GitHub repo from `git remote get-url origin`; pass --repo owner/name.")
    return m.group(1)


def section(body, title):
    """Text under a '## <title>' heading, up to the next '## ' heading; None if absent."""
    m = re.search(rf"^##[ \t]*{title}[ \t]*\r?$(.*?)(?=^##[ \t]|\Z)", body or "", re.M | re.S | re.I)
    return m.group(1) if m else None


def criteria(body):
    s = section(body, "Acceptance criteria")
    return [] if s is None else [c.strip() for c in re.findall(r"^\s*[-*]\s*\[[ xX]\]\s*(.+?)\s*$", s, re.M)]


def blocked_by_in_body(body):
    """Issue numbers under '## Blocked by' ('#12' or '.../issues/12'); None if no such section."""
    s = section(body, "Blocked by")
    return None if s is None else sorted({int(n) for n in re.findall(r"(?:#|/issues/)(\d+)", s)})


def docs_only_hint(issue):
    labels = {l.lower() for l in issue["labels"]}
    return bool(labels & {"docs", "documentation"}) or issue["title"].lower().startswith(("docs:", "docs(", "doc:"))


def dependency_order(issues):
    """Numbers in an order where every in-batch blocker comes first. Raises on a cycle."""
    nums = {i["number"] for i in issues}
    deps = {i["number"]: [b for b in i["blocked_by"] if b in nums] for i in issues}
    order, state = [], {}

    def visit(n, path):
        if state.get(n) == "done":
            return
        if state.get(n) == "open":
            raise ValueError("blocking cycle: " + " -> ".join(f"#{x}" for x in path + [n]))
        state[n] = "open"
        for d in deps[n]:
            visit(d, path + [n])
        state[n] = "done"
        order.append(n)

    for n in sorted(nums):
        visit(n, [])
    return order


def simplify(raw, repo):
    body = raw.get("body") or ""
    issue = {
        "number": raw["number"],
        "title": raw["title"],
        "state": raw["state"],
        "labels": [l["name"] for l in raw.get("labels", [])],
        "what_to_build": (section(body, "What to build") or "").strip() or None,
        "criteria": criteria(body),
    }
    blocked = blocked_by_in_body(body)
    source = "body"
    if blocked is None:
        try:
            blocked = sorted(d["number"] for d in gh(f"repos/{repo}/issues/{raw['number']}/dependencies/blocked_by"))
            source = "github"
        except (RuntimeError, ValueError, KeyError, TypeError):
            blocked, source = [], "unknown"
    issue["blocked_by"], issue["blocked_by_source"] = blocked, source
    issue["docs_only_hint"] = docs_only_hint(issue)
    if issue["what_to_build"] is None:
        issue["body"] = body[:3000]  # not a /to-tickets issue: keep the text so the plan can use it
    return issue


def collect(repo, numbers, label, milestone):
    if numbers:
        raws = [gh(f"repos/{repo}/issues/{n}") for n in numbers]
    else:
        # shortcut: first 100 open issues only; add pagination if a batch ever gets bigger
        q = f"repos/{repo}/issues?state=open&per_page=100"
        if label:
            q += f"&labels={quote(label)}"
        if milestone:
            ms = [m for m in gh(f"repos/{repo}/milestones?state=all&per_page=100") if m["title"] == milestone]
            if not ms:
                sys.exit(f"No milestone named {milestone!r} in {repo}.")
            q += f"&milestone={ms[0]['number']}"
        raws = [r for r in gh(q) if "pull_request" not in r]  # this endpoint also lists PRs
    issues = [simplify(r, repo) for r in raws]

    problems = []
    nums = {i["number"] for i in issues}
    for i in issues:
        if i["state"] != "open":
            problems.append(f"#{i['number']} is {i['state']}")
        if not i["criteria"] and not i["docs_only_hint"]:
            problems.append(f"#{i['number']} has no acceptance criteria")
        if i["blocked_by_source"] == "unknown":
            problems.append(f"#{i['number']}: couldn't read GitHub's blocked-by links; treated as unblocked")
        for b in i["blocked_by"]:
            if b not in nums:
                state = gh(f"repos/{repo}/issues/{b}")["state"]
                if state == "open":
                    problems.append(f"#{i['number']} is blocked by #{b}, which is open and not in this batch")
    try:
        order = dependency_order(issues)
    except ValueError as e:
        order, problems = [], problems + [str(e)]
    return {"repo": repo, "order": order, "issues": issues, "problems": problems}


def self_test():
    body = (
        "## Parent\n#30\n\n## What to build\nSkip reserved words.\n\n"
        "## Acceptance criteria\n\n- [ ] `func` is not flagged in Go\n- [x] `type` still flagged in docs\n\n"
        "## Blocked by\n\n- #31\n- https://github.com/o/r/issues/32\n"
    )
    assert section(body, "What to build").strip() == "Skip reserved words."
    assert criteria(body) == ["`func` is not flagged in Go", "`type` still flagged in docs"]
    assert blocked_by_in_body(body) == [31, 32]
    assert blocked_by_in_body("## Blocked by\nNone (can start immediately)\n") == []
    assert blocked_by_in_body("no sections here") is None
    assert criteria("## Acceptance criteria\r\n- [ ] works with CRLF\r\n") == ["works with CRLF"]
    assert docs_only_hint({"labels": ["Documentation"], "title": "x"})
    assert docs_only_hint({"labels": [], "title": "docs: sync SPEC"})
    assert not docs_only_hint({"labels": ["bug"], "title": "fix scan"})
    issues = [{"number": 3, "blocked_by": [1, 2]}, {"number": 2, "blocked_by": [1]}, {"number": 1, "blocked_by": [99]}]
    assert dependency_order(issues) == [1, 2, 3]
    try:
        dependency_order([{"number": 1, "blocked_by": [2]}, {"number": 2, "blocked_by": [1]}])
        raise AssertionError("cycle not detected")
    except ValueError as e:
        assert "cycle" in str(e)
    print("self-test passed")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("numbers", nargs="*", type=int)
    p.add_argument("--repo")
    p.add_argument("--label")
    p.add_argument("--milestone")
    p.add_argument("--self-test", action="store_true")
    a = p.parse_args()
    if a.self_test:
        return self_test()
    if not (a.numbers or a.label or a.milestone):
        p.error("give issue numbers, --label or --milestone")
    json.dump(collect(a.repo or current_repo(), a.numbers, a.label, a.milestone), sys.stdout, indent=1, ensure_ascii=False)
    print()


if __name__ == "__main__":
    main()
