# issue-pipeline: design notes

This document keeps the reasoning behind the `issue-pipeline` workflow: the process it replaced, what a measured run showed, and why each part of the workflow is the way it is. Change the workflow and this file together.

## The process it replaced

1. Create GitHub issues, each the smallest possible change.
2. Ask which issues can run in parallel.
3. For each issue, start a separate session that writes the tests (Sonnet 5.5, high effort, auto-compact at 400k tokens).
4. When it finishes, start a session that implements the issue.
5. Then start a session that reviews it.
6. An orchestrator session relays problems between these sessions and revives them when needed.
7. The orchestrator archives finished sessions and merges finished issues.

## What one measured run showed

One round of four issues (three code changes, one docs change) on a Go command-line tool, measured from the Claude Code session logs (`.jsonl` files). Costs are API list prices at the time of writing (December 2026). Sonnet 5.5 per million tokens: $2 input, $10 output, $0.10 cache read, $2.50 for a 5-minute cache write, $4 for a 1-hour cache write. Opus 5.5 costs twice as much on every line. On a subscription these are not what you pay, but they show where the usage goes.

| | Cost | Tokens |
|---|---|---|
| 11 worker sessions (Sonnet 5.5, high) | $10.25 | ~25M |
| Orchestrator (Opus 5.5, xhigh) | $10.04 | ~16M |
| **Round total** | **$20.30** | **~41M** |

What the numbers said:

1. **The round was mostly waiting.** Each code issue needed 19–34 minutes of session time, but the round took 3 hours 41 minutes, and 2 hours 52 minutes of that was waiting for the user. While the user drives the orchestrator over Remote Control, it can only start a new session in a turn that began with a user message. Each handoff (tests → implement → review) therefore stopped until the user typed "go".
2. **Every session started at about 80k tokens** before reading a file: about 9k of skill listings, 6k of MCP server instructions, 5k of deferred tool names, 5k injected by plugin start-up hooks, and 59 tool definitions loaded in full. Cache writes were 56% of the workers' cost, cache reads 22% and output 21%. High effort was not the expensive part.
3. **The orchestrator cost as much as all eleven workers.** It was also the design session, on Opus at xhigh effort, so every launch, relay and check re-read 150–360k tokens of design discussion. It compacted twice. Resuming it the next morning to merge cost about $2 just to rebuild its cache.
4. **The changes were tiny.** The implement sessions' own line counts were +3/−1, +6/−6 and +6/−4, each through three sessions and three handoffs.
5. **Tests, not the model, took most of the session time.** For example, one review spent 3.5 minutes in the model and 15.6 minutes running tools.
6. **Review earned its place.** All four reviews found something that needed fixing.
7. **The 400k auto-compact setting never mattered.** No worker went past 178k tokens.

## Decisions

### A workflow, so the plan lives in code

`issue-pipeline` is a Claude Code [dynamic workflow](https://code.claude.com/docs/en/workflows): a JavaScript script that a runtime executes in the background. The script, not a conversation, decides what runs next, and intermediate results stay in script variables. The session that starts it only ever receives the final result.

This removes the most expensive part of the measured run. The orchestrator no longer re-reads a growing conversation on every launch, relay and check: those are now plain code at no token cost. A workflow run is also resumable within its session, and it shows every lane's progress in `/workflows`.

The trade-offs:
- A workflow can't stop to ask the user anything. Every approval has to happen between runs.
- The agents belong to the session that started the run. If that session or the computer stops, the run stops; it can be relaunched from its saved results in the same session.
- Plugin workflows are named after the plugin: `/engineering-workflow:issue-pipeline`. A copy in `~/.claude/workflows/` runs as plain `/issue-pipeline` but doesn't update with the plugin.

### Two runs: plan, then build

Because a run can't pause for approval, the pipeline runs twice. The first run (`args: {issues}`, `{label}` or `{milestone}`) has one read-only planner agent and returns the lane plan. The user approves or edits it in conversation, and the second run (`args: {plan}`) builds, reviews and merges. The plan is the cheapest point to catch a mistake, so it keeps its human check.

### Lanes instead of one session per issue

A lane is one branch in its own git worktree, worked by one builder and then one reviewer. Issues that touch the same files share a lane, because running them in parallel would only produce merge conflicts, and sharing saves a builder and a reviewer start-up. Issues that don't share files still get lanes of their own, so parallelism is kept where it is real. Issues can stay as small as you like for tracking; the fixed cost is paid per lane, not per issue.

Lanes run in waves: a lane starts once every lane it is blocked by has merged, and is skipped if one of them didn't merge. At most four lanes build at once, because every lane runs the test suite on the same machine.

### Agents instead of separate sessions

Separate sessions had to be started by the orchestrator, which Remote Control only allows in a turn the user started. Workflow agents need no such approval, so the whole build runs from the one message that approves the plan.

Workflow agents also write to the 5-minute prompt cache ($2.50 per million on Sonnet 5.5) where the separate sessions wrote to the 1-hour cache ($4), and agents with the same model, effort and working directory can share each other's cached prefix.

Anthropic's October 2026 guidance on folding subagents into a single agent loop keeps subagents for two cases this workflow relies on: parallel tasks that need fresh context windows they can throw away, and independent verification.

### Tests and implementation in one builder

The builder commits failing tests first, then the code. The commit order keeps the tests-first discipline, while one builder instead of two saves a cold start and a second read of the same code. The builder may not change the tests from its first commit; if one is wrong, it stops and the lane stops. Docs-only lanes skip the tests.

### A separate, read-only reviewer

The reviewer starts fresh and sees only the issues, the diff and the builder's report. It is told never to edit. That separation is what makes the review independent.

### Fix rounds

When the reviewer says FIX, a new agent applies the findings in the same worktree, and a recheck agent checks only those findings instead of reviewing everything again. Workflow agents can't be messaged after they finish, and with a 5-minute cache a revived builder would have had to rebuild its context anyway. After two fix rounds the lane stops and the user decides.

### Structured results

Every agent returns JSON in a fixed shape (status, branch, worktree, verdict, findings). The script branches on those fields, so a builder's prose can't be misread as a pass, and nothing long ever reaches the session.

### Merging

After each wave, one merge agent merges the lanes that passed, one at a time: rebase in the lane's worktree, run the tests, merge with `--no-ff`, remove the worktree. A lane that conflicts or fails is left unmerged with the reason. Local merges need no approval, because each is tested and easy to undo. Pushing and closing issues happen only after the run, when the user says yes.

### Splitting issues is a different tool

Splitting needs the design discussion and the user's judgment, so it belongs in the design session. The `to-tickets` skill (from Matt Pocock's skills) already does it. The pipeline only needs each issue to carry:

- acceptance criteria, which become the builder's tests;
- which issues block it, which sets the order inside and between lanes;
- whether it is docs-only, which skips the tests (the planner infers this).

`to-tickets` leaves file paths out on purpose, because they go stale, so the planner finds the files itself.

### What was dropped from the skill version

An earlier version was a skill with two plugin subagents and a Python planning script. The workflow replaced it:

- The orchestration moved from Claude's context into the script.
- The planning script became the planner agent, because a workflow script can't run commands and a plugin workflow has no reliable path to a bundled script.
- The two subagent files became prompts inside the script. That also dropped their restricted tool lists, since no option for limiting a workflow agent's tools was found. How big an agent's starting context is now needs measuring.

## Expected effect

An estimate, not a measurement: the measured requests of the round above, recomputed for the workflow. Workers pay 5-minute cache prices, skip one cold start per issue, and get a findings-only recheck after each fix. Their starting context is taken as 35k–80k tokens, because it hasn't been measured. The orchestrating session only starts two runs and reads two results.

| | Measured | Estimated with the workflow |
|---|---|---|
| Workers | $10.25 | $6.30–8.90 |
| Orchestration | $10.04 | under $0.50 |
| **Total** | **$20.30** | **~$7–9.50** |
| Wall time for the round | 3h41m | ~45–55 min, plus the time to approve the plan |
| User approvals | 3 "go"s and a merge | plan, then push |

## Not verified yet

- A real run of the workflow on a repository: so far only its control flow is tested, with a fake `agent()` (`tests/issue-pipeline.test.mjs`).
- How big a workflow agent's starting context is.
- That the plugin workflow registers as `/engineering-workflow:issue-pipeline` in every Claude Code surface, including the desktop app.
- Reading GitHub's native issue dependencies (`/issues/{n}/dependencies/blocked_by`) on a real repository.

## How to measure a run

Claude Code keeps one `.jsonl` file per session under `~/.claude/projects/<project folder>/`, with subagents under `<session id>/subagents/`. Each assistant line carries a `usage` object. One request can span several lines with the same `requestId`, so count each `requestId` once.

Per request, the cost is:

```
input_tokens × input price
+ cache_creation.ephemeral_5m_input_tokens × 5-minute write price
+ cache_creation.ephemeral_1h_input_tokens × 1-hour write price
+ cache_read_input_tokens × cache read price
+ output_tokens × output price
```

The first request of a session shows its starting context. A request whose cache read drops to less than half of the previous request's context, with a large cache write, is a cache miss (the session was idle past its cache lifetime). Gaps of more than 5 minutes between requests are waiting, not work. Sessions that end cleanly also write a `cost-state` line with total API time and total tool time.
