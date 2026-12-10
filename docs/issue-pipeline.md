# issue-pipeline: design notes

This document keeps the reasoning behind the `issue-pipeline` skill: the workflow it replaced, what a measured run showed, and why each part of the skill is the way it is. Change the skill and this file together.

## The workflow it replaced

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

### Lanes instead of one session per issue

A lane is one branch in its own git worktree, worked by one builder and then one reviewer. Issues that touch the same files share a lane, because running them in parallel would only produce merge conflicts, and sharing saves a builder and a reviewer start-up. Issues that don't share files still get lanes of their own, so parallelism is kept where it is real. Issues can stay as small as you like for tracking; the fixed cost is paid per lane, not per issue.

### Subagents instead of separate sessions

Separate sessions had to be started by the orchestrator, which Remote Control only allows in a turn the user started. Subagents need no such approval, so the whole round runs from the one message where the user approves the plan.

Subagents also write to the 5-minute prompt cache ($2.50 per million on Sonnet 5.5) where the separate sessions wrote to the 1-hour cache ($4).

Anthropic's October 2026 guidance on folding subagents into a single agent loop keeps subagents for two cases this skill relies on: parallel tasks that need fresh context windows they can throw away, and independent verification. Planning and merging stay in one session, as that guidance recommends.

The trade-offs:
- The subagents belong to the orchestrator session. If that session or the computer stops, every lane stops.
- There is no separate session per issue to open and talk to. Messages to a builder go through the orchestrator.

### Tests and implementation in one builder

The builder commits failing tests first, then the code. The commit order keeps the tests-first discipline, while one builder instead of two saves a cold start and a second read of the same code. The builder may not change the tests from its first commit; if one is wrong, it stops and reports. Docs-only issues skip the tests.

### A separate, read-only reviewer

The reviewer starts fresh, sees only the issues, the diff and the builder's report, and has no edit tools. That separation is what makes the review independent. After a fix round it checks only its own findings instead of reviewing everything again.

### Fix rounds go back to the same builder

Because subagents use the 5-minute cache, a builder's cache has usually expired by the time the review is in. Messaging the same builder costs one rebuild of its context, which is still cheaper than a new builder reading the code again, and it keeps what the builder learned. After two fix rounds the lane stops and the user decides.

### Lean subagents

The agent files list only the tools each subagent needs (six for the builder, four for the reviewer). The aim is a much smaller starting context than the 80k of a full session. This has not been measured yet.

### A small, separate orchestrator

The design discussion and the orchestration live in different sessions. Design (and /to-tickets) happens where the discussion is. The pipeline runs in a fresh session, on Sonnet, that holds only the plan and reports. Reports are capped at 150 words (builder) and 200 words (reviewer), and the orchestrator waits for notifications instead of polling.

### Two approvals, both where they are cheap

The user approves the lane plan once, before any work starts. That is the cheapest point to catch a wrong plan. The second approval comes before anything leaves the machine: pushing and closing issues. Local merges in between need no approval, because each one is tested and easy to undo.

### Splitting issues is a different skill

Splitting needs the design discussion and the user's judgment, so it belongs in the design session. The `to-tickets` skill (from Matt Pocock's skills) already does it. The two skills only need to agree on what an issue contains:

- acceptance criteria, which become the builder's tests;
- which issues block it, which sets the order inside and between lanes;
- whether it is docs-only, which skips the tests (the pipeline infers this).

`to-tickets` leaves file paths out on purpose, because they go stale, so the pipeline finds the files when it plans.

### Plumbing in a script

`scripts/issues.py` reads the issues through GitHub's REST API, pulls out What to build, the acceptance criteria and the blocked-by list (from the issue body or from GitHub's issue dependencies), orders them blockers first and reports problems. It runs without spending model tokens and gives the same answer every time.

## Expected effect

An estimate, not a measurement: the measured requests of the round above, recomputed with the skill's changes. Workers start at 35k tokens (if the lean agents work) or 80k (if they don't), pay 5-minute cache prices, skip one cold start per issue and get a second, findings-only review. The orchestrator is modelled as about 50 Sonnet requests at about 100k tokens of context.

| | Measured | Estimated with the skill |
|---|---|---|
| Workers | $10.25 | $6.30–8.90 |
| Orchestrator | $10.04 | ~$1.50 |
| **Total** | **$20.30** | **~$8–10.50** |
| Tokens | ~41M | ~21–33M |
| Wall time for the round | 3h41m | ~45–55 min |
| User approvals | 3 "go"s and a merge | plan, then push |

## Not verified yet

- How small the lean subagents' starting context really is.
- Whether background subagents report back to the orchestrator correctly while the user is on Remote Control.
- Reading GitHub's native issue dependencies (`/issues/{n}/dependencies/blocked_by`) on a real repository.
- A full end-to-end run.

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
