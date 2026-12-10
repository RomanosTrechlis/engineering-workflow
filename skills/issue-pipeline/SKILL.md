---
name: issue-pipeline
description: Run existing GitHub issues through tests-first implementation and an independent review, using Sonnet subagents in parallel git worktrees, then merge them locally. Use whenever the user asks to implement, start, run or continue a set of issues, a milestone or the ready-for-agent issues, including right after /to-tickets.
---

# Issue pipeline

Takes issues that already exist (usually from /to-tickets) and runs them in parallel **lanes**. A lane is one branch in its own worktree, worked by one builder subagent (tests first, then code) and then one reviewer subagent. Issues that touch the same files share a lane, because running them side by side would only produce merge conflicts.

Why it is built this way (the full reasoning is in `docs/issue-pipeline.md` in the plugin's repository):
- Everything starts in the turn where the user approves the plan, and subagents need no further approval. No stage waits for the user to come back and say "go".
- Builders and reviewers start in fresh, small context windows and never see the design discussion.
- This session only ever holds the plan and short reports, so each orchestration turn stays cheap.

The subagents come with this plugin as `engineering-workflow:issue-builder` and `engineering-workflow:issue-reviewer`. Their files set the model (Sonnet), the effort (high) and, for the builder, a worktree of its own, so you only choose the agent and write its brief. Paths below starting with `<skill>` are relative to this skill's base directory.

## 0. Setup

1. If this session already holds a long design or grilling discussion, say so and suggest the user start a new session in the repo (Sonnet is enough to orchestrate) and ask there. Every orchestration turn re-reads this session's context, so a long one makes every step expensive.
2. Check that the Agent tool lists `engineering-workflow:issue-builder` and `engineering-workflow:issue-reviewer`. If it doesn't, the plugin isn't loaded in this session: ask the user to run `/reload-plugins` or start a new session, and stop.

## 1. Plan the lanes

1. From the repo root, run `python <skill>/scripts/issues.py` with the issue numbers, `--label <label>` or `--milestone "<title>"` (use `python3` if `python` isn't found). It prints JSON: each issue's title, What to build, acceptance criteria, blocked-by numbers, a docs-only hint, plus `order` (blockers first) and `problems`.
2. For each issue, find the files it will likely touch by searching the code. Issues from /to-tickets don't name files on purpose, because paths go stale.
3. Group the issues into lanes:
   - Issues touching the same files go in one lane, in `order`.
   - Bundle tiny related issues into one lane. Aim for one change a reviewer can read in about 5 minutes: every lane pays the same fixed cost (a builder and a reviewer starting up) whatever its size.
   - Different lanes must not touch the same files.
   - A lane whose issues are blocked by another lane's issues waits until that lane is merged.
   - Leave out issues the script lists under `problems` as closed, without acceptance criteria, or blocked by an open issue outside the batch. Show them in the plan with the reason.
4. Show the plan as one short table: lane, issues, files, blocked by, docs-only. Ask the user once to approve it, and say what approving means: run every lane, merge the lanes whose review passes into the local base branch, and start waiting lanes as their blockers merge. Pushing and closing issues will need a second yes.

## 2. Run the lanes

In the turn the user approves, start every lane that isn't waiting, at most 4 at once:

1. Start an `engineering-workflow:issue-builder` subagent in the background. Brief it with the issue numbers and titles, What to build, the acceptance criteria, the docs-only flag, the files from the plan and the repo's test commands. Leave out the design discussion; it only costs tokens.
2. When a builder reports, start an `engineering-workflow:issue-reviewer` subagent in the background. Brief it with the issue texts, the base branch, the lane branch, the worktree path and the builder's report.
3. If the reviewer says FIX, send its findings to the same builder with SendMessage. Subagents use a 5-minute prompt cache, so this usually costs one rebuild of the builder's context; that is still cheaper than a new builder reading the code again. Start a new builder on the same branch only if the old one can't be reached. When the builder reports back, send the same reviewer the new commit range and ask it to check only its findings. After two fix rounds, stop the lane and tell the user why.
4. Don't poll; the subagents notify you when they finish. Keep one task per lane in the task list and update it as stages finish.

## 3. Merge

When a lane's review says PASS:

1. In the lane's worktree: `git rebase <base>`, then run the full test suite. In the main checkout: `git merge --no-ff <lane-branch>`. One lane at a time, so every merge is tested on top of the previous one.
2. `git worktree remove <path>` and `git branch -d <lane-branch>`.
3. Start any waiting lane whose blockers are now all merged.
4. When every lane is merged or stopped, give the user one summary: per lane the issues, commits, review findings fixed, and anything left open. Then ask once before pushing and closing the issues on GitHub. Never close or edit a parent issue.

## Reports

Subagent reports land in this session and are re-read on every later turn, so the agent files cap them at 150 words (builder) and 200 words (reviewer). Don't paste diffs or logs into this session; read them from git when you need them.
