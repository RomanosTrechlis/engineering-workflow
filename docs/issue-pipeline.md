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

## What one run of the old process showed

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

## What the first real run showed

Seven issues on an Android app whose full test gate takes 10–30 minutes, measured from the logs at the same list prices.

| | Time | Cost | Tokens |
|---|---|---|---|
| Plan run | 2 min | $0.81 | 2.0M |
| Build run that stopped: a lane went looking for a JDK in WSL | 2h31m | $4.17 | 9.2M |
| Build run that stopped: worktrees cut from the remote branch, not the local base | 5 min | $0.84 | 2.1M |
| Main build run: three lanes merged, one stopped | 3h46m | $19.65 | 45.0M |
| The stopped lane, finished by hand | 56 min | $3.17 | 8.4M |
| Orchestrating session (Sonnet, the whole day) | — | $3.90 | 8.9M |
| **Total** | **7h43m** | **$32.54** | **75.6M** |

What it said:

1. **The design worked where it was meant to.** Orchestration cost $3.90 for the whole day, and each approval took the user a few minutes instead of an hour or more.
2. **Waiting on tests dominated.** Agents spent about 200 minutes waiting on Gradle. The merge step ran the full gate once per lane, which took 117 of the main run's 227 minutes.
3. **Long waits made the 5-minute cache expensive.** Every wait longer than five minutes expired the agent's cache, so its next turn rewrote its whole context. That cost $7.56, 38% of the main run.
4. **Workflow agents start at about 78k tokens,** like full sessions.
5. **The false starts had three causes:** a missing toolchain, worktrees cut from the remote branch instead of the local base, and a launch from outside the repository.

The decisions below marked *(after the first run)* come from these findings.

## What the second real run showed

Sixteen issues on a Go command-line tool, eight of them docs pages, with the gate-per-wave version.

| | Time | Cost | Tokens |
|---|---|---|---|
| Two plan runs (issues were added after the first) | 13 min | $1.41 | 2.5M |
| Build run, wave 1: four lanes, eight issues | 11 min | $3.53 | 9.7M |
| The same run, resumed after a bug | 9 min | $2.12 | 6.4M |
| Second build run: eight docs lanes | 17 min | $8.22 | 20.6M |
| Orchestrating session, pipeline part | — | $1.05 | 3.3M |
| **Total** | **~1 hour** | **$16.33** | **42.5M** |

About $1 per issue, against $5 per issue in the old process.

What it said:

1. **The integration step worked.** It merged each wave and ran the gate once, in about three minutes, on Haiku.
2. **The integrator reported lanes by branch name** ("lane-A" instead of "A"). The script counted them as not merged and skipped every lane that depended on them. The script now accepts both forms.
3. **Agent start-up is now the biggest fixed cost.** 45 agents each started at about 77k tokens, which was $3.94 (26%); siblings sharing the cache saved about as much again. The planner had given each of the eight docs pages its own lane, so the docs alone took 26 agents. It now bundles small docs-only issues, up to four per lane.
4. **A second review can catch what the first missed.** The resume re-ran the wave-1 reviews, and one of them found a real problem that the first review had passed.

## What the third real run showed

Thirty-five issues for a new Go tool, built from an almost empty repository on Windows, with the definition-of-done version. 33 issues merged; one was left out because it needs the network, and one by the user.

| | Time | Cost | Tokens |
|---|---|---|---|
| Plan run | 5 min | $0.63 | 1.0M |
| Six build runs: 22 lanes, 116 agents | 14h15m, about 10h of it waiting | $46.44 | 113.5M |
| Orchestrating session, pipeline part | — | $4.84 | 16.3M |
| **Total** | | **$51.91** | **130.8M** |

About $1.57 per issue. Builds were $20.50, reviews with their fix rounds $18.32, merge conflict resolution $5.27 and integration $2.35.

What it said:

1. **Most of the time was waiting for the user.** The first agent of each of the six build runs waited for a folder trust prompt: 75 minutes, 38 minutes, and 7h55m overnight. The repository was new and sat inside a folder that was already trusted, and a nested repository needs its own answer.
2. **It took six runs instead of one**, for four reasons:
   - The first merge refused to start, because the untracked `.claude/` folder (where the worktrees live) made the checkout look dirty in a repository with no `.gitignore`. Every lane after the first was skipped.
   - In a new repository the planner's files are guesses. Two lanes whose guessed files didn't overlap conflicted, and the run had no way to resolve a conflict, so it skipped the 16 lanes behind one of them. The orchestrating session merged that lane by hand, then made the next lanes run one at a time to be safe.
   - Four builders stopped because a test they had written first was wrong, and the rules forbade changing it.
   - The permission check blocked a gate command that downloads code when it runs (`go run <module>@<version>`).
3. **Resolving conflicts in the run works.** At the user's request, the orchestrating session wrapped the workflow in a script that sends a failed merge to a resolver agent, then to an independent check. It landed five of five failed merges at about $1 each, and the check caught a real bug in one resolution.
4. **The plan was too long to pass as args.** At 49 KB it would have meant retyping about 13k tokens, so the orchestrating session generated a wrapper from the plan run's output file instead.
5. **The chain was 11 lanes deep.** To avoid conflicts, the planner made lanes wait for each other when they only added to the same lists, so most of the run went one lane at a time.
6. **The definition of done carried through.** The gate and its seven rules reached every builder and reviewer, the gate's glossary check caught a forbidden word, and the after-push checks were posted on their issues at close.
7. **Reviews still earned their place:** 15 of the 22 lanes needed a fix round.

The decisions below marked *(after the third run)* come from these findings.

## What the fourth real run showed

Two milestones of a new Go and Postgres project on Windows, built with the *(after the third run)* version and a repository prepared by `setup-repo`.

| | Milestone 1 | Milestone 2 |
|---|---|---|
| Issues merged | 36 of 37 | 39 of 39 |
| Build runs | 1 | 2 |
| Build time | 1h35m | 2h57m |
| Cost, with planning and the orchestrating session | $27.88 | $38.67 |
| Per issue | $0.77 | $0.99 |

What it said:

1. **No agent waited for the user.** Every agent started as soon as it was queued, against about 10 hours of waiting in the third run.
2. **Resolving merges in the run works.** 21 lanes went to a resolver and 20 landed; the last one landed in the next run.
3. **Builders corrected their own wrong tests** 8 times instead of stopping. The only lane that stopped needed a tool that doesn't exist yet.
4. **The replan after the first wave helped**, and its warnings predicted what went wrong next:
   - Lanes running side by side each added the next migration number: four lanes added `0012`, and later two added `0016`. The gate failed, the merge step couldn't tell which lane to drop, so it merged none, and seven lanes went through the resolver one at a time.
   - Three lanes ran beside the lane that was creating the files they edited, and all three conflicted.
5. **A flaky gate costs a whole run.** The Postgres tests sometimes failed to start their Docker containers when too many test packages ran at once, and passed on a rerun or with fewer packages at a time. One resolver stopped on it, which skipped the eight lanes behind it and took a second run; in that run, four lanes went to a resolver only to rerun the gate.
6. **Closing issues was a manual step:** the orchestrating session closed 75 issues one by one with `gh` after the push.
7. **Small leftovers:** builders left behind the branch their worktree was created on (23 after one run), and the first wrapper script failed to start without its `meta` header.

The decisions below marked *(after the fourth run)* come from these findings.

## What the runs of 15 and 16 December showed

Eight batches over two days on three repositories: four more milestones of the fourth run's project, two small batches of a Go tool, and a .NET and Go service. The milestones after the first two used the *(after the fourth run)* version. Costs come from the `run-stats` skill, at API list prices, for agents only.

| Batch | Issues merged | Build runs | Build time | Cost | Per issue |
|---|---|---|---|---|---|
| Go and Postgres, milestone 1 | 36 of 37 | 1 | 1h35m | $23.61 | $0.66 |
| Go and Postgres, milestone 2 | 39 of 39 | 2 | 2h57m | $33.69 | $0.86 |
| Go and Postgres, milestone 3 | 12 of 12 | 3 | 1h34m | $16.87 | $1.41 |
| Go and Postgres, milestones 4 and 5 | 24 of 24 | 1 | 2h22m | $33.59 | $1.40 |
| Go and Postgres, milestone 6 | 18 of 18 | 1 | 3h07m | $31.80 | $1.77 |
| Go tool, two batches | 5 of 5 | 2 | 1h42m | $9.38 | $1.88 |
| .NET and Go service | 0 of 3 | 2 | 2h24m | $9.57 | — |

What they said:

1. **The fourth run's changes worked.** With a replan before every wave, the planner reserved migration numbers per lane, and no migrations collided again (seven merges in milestone 2 needed resolving for that). With the gate running two test packages at a time, Docker stopped failing. GitHub closed issues from their `Closes #n` lines, and all 11 resolutions of 16 December landed.
2. **Cost per issue rose** from about $0.70 to $1.40–1.77. The later milestones had bigger issues and more second fix rounds, with findings that were real bugs. Replans added $1.50–2.20 per batch.
3. **A run that could never merge built for hours.** In the .NET and Go service, a modified tracked file blocked the merge after 55 minutes of building, and in the second run the gate needed an SDK that wasn't installed, found after 89 minutes. The plan had warned about both.
4. **A sign-in expired in the middle of a run.** One builder ended with "401 OAuth access token has expired", its lane counted as stopped, the six lanes behind it were skipped, and the milestone took two more runs.
5. **A session outside the repository.** A build run failed at once because its session's folder wasn't a git repository, although the plan run from the same session had passed: the planner had moved into the repository to look for it. Another batch from such a session waited 35 minutes before its first agents started.
6. **Half of the resolutions were only two lanes adding lines** to the same list, mostly a docs page listing packages, at about $1 each.
7. **Four of the eleven replans in two milestones** came before a wave of a single lane, where nothing can collide.
8. **Leftover worktrees and branches** from earlier runs had to be removed by hand before later runs.
9. **Issues were closed by hand anyway:** the orchestrating session checked which issues were still open seconds after the push, before GitHub had processed it.
10. **Acceptance-criteria checklists stayed unticked** in the issues, although every lane's review had checked them.

The decisions below marked *(after 16 December)* come from these findings.

## What the first wave of 17 December showed

One more milestone of the Go and Postgres project, with the *(after 16 December)* version. These notes cover its first wave, read from the agents' logs while the run went on.

| Step | Time |
|---|---|
| Preflight: one gate run on the base | 14m |
| Five builds | 2m to 27m |
| Merge step | 14m |
| Three resolutions, one after another | 72m |

What it said:

1. **The gate takes about 14 minutes**, not the five the preflight decision assumed: Go tests 6.0 minutes, back-office tests 1.3, web 0.6, and the project's public-copy check 6.0. That check builds a copy of the repository without its private parts and runs the whole Go suite on it a second time.
2. **The wave ran the gate about ten times:** in the preflight, twice in the merge step (with a failing lane and without it), once or twice in each resolution, and once in each resolution's check. Merging and resolving took about 1h26m; the slowest build took 27 minutes.
3. **Two lanes conflicted in docs.** Lanes C and F added sentences to the same paragraphs as lane A, on a page listing packages and in an experiment's flag table and caveats, and C also in one spot of a Go file. The merge step was right not to keep both sides: the base part of those conflicts wasn't empty.
4. **One lane failed only on quick checks.** Lane E had no conflict. The gate's word check flagged "vertical" in a CSS property, and the public-copy check flagged a test that named a pack left out of the public copy. Builders ran only targeted tests, so both turned up at the merge, and a one-word fix took a 24-minute resolution. To get past the word check, the resolver also swapped the CSS property for one that behaves differently in older browsers.
5. **The preflight and the add-only rule did what they were meant to.** The base was clean and passed, and the three real conflicts went to resolvers.
6. **A lane stopped on a missing tool**, as it should: it needed the official LinkML tool, which isn't installed.

The decisions below marked *(after 17 December)* come from these findings.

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

*(After the third run)* Lanes that only add entries to the same list, registry, docs page or test fixture list no longer wait for each other: the run resolves those conflicts, and in the third run that kind of ordering made the chain 11 waves deep. Lanes that rewrite the same functions or types still wait.

*(After 17 December)* Except docs pages: lanes that change the existing text of the same page share a lane or wait for each other. Two of the three conflicts in the first wave of 17 December were sentences added to the same paragraph, and every conflict costs a resolution with a full gate run. Lanes that only add a section, a table row or a list item still run side by side.

Lanes run in waves: a lane starts once every lane it is blocked by has merged, and is skipped if one of them didn't merge, with the lane it waits for named however far down the chain. At most four lanes build at once, because every lane runs tests on the same machine. They run as a pool: the next lane starts as soon as any running lane finishes, instead of waiting for the slowest of a group of four.

### Pass the plan in, never copy the script

In both real runs, the orchestrating session copied the workflow script and pasted the plan into the copy instead of passing it as `args`. The copy missed a plugin fix made in the meantime, and resuming it repeated finished work, because a resume replays only an unchanged script. The plan run's instructions to Claude now say to pass the plan in `args` and run the workflow by name.

*(After the third run)* A plan of 49 KB is too long to retype into `args`. The instructions now allow a two-line wrapper, generated from the plan run's output file, that calls the workflow by name. That keeps plugin fixes, which a copy of the script would miss.

### Merge conflicts are resolved in the run *(after the third run)*

A lane that passed review but failed to merge, through a conflict or a failing gate, used to be dropped with every lane behind it. Now a resolver agent merges it onto the current base in a worktree of its own, keeping the behaviour and tests of both sides, and runs the gate. A separate agent checks the resolution with `git show --remerge-diff`, with up to two rework rounds, and a Haiku agent then fast-forwards the base. Lanes are resolved one at a time, because each lands on the base the next one starts from.

*(After 17 December)* The lanes that fail to merge in one wave are resolved together, by one resolver in one worktree. It merges them in order, resolves each, drops a lane it can't resolve correctly, and runs the gate once on the result. One check then reviews every resolution with each merge commit's remerge-diff. It runs targeted tests and the quick checks but not the gate, which has just passed on that commit; a rework still runs the whole gate. Resolving one lane at a time ran the gate twice per lane, which took about 24 minutes a lane on 17 December. The price: a check that still fails after two reworks now holds back every lane of that resolution, not one.

Two failures are left for the user: a permission denial, which only the user can lift, and a checkout that isn't clean. The integration agent marks them with a `permission denied:` or `precondition:` reason so the script can tell them apart.

### Builders may correct a wrong test of their own *(after the third run)*

The tests-first rule said a builder must never change the tests it wrote first, so that it can't weaken them to make its code pass. In the third run, four builders stopped over tests that were plainly wrong, such as tests misquoting messages that existed before the lane, and each stop cost another run. A builder may now correct such a test in its own `test: correct …` commit and say what was wrong. It still must not weaken a criterion, and the reviewer checks every such commit against the issue.

### Replanning before every wave *(after the fourth run)*

The plan guesses which files each lane will touch, and the guesses go stale as lanes merge. After every wave that merged something, while more than one lane is left, a replan agent looks at the code merged so far and regroups the lanes that haven't run: same issues, new files, order and grouping. It chains or bundles lanes that would edit the same new code, and gives lanes that run side by side their own numbers for numbered files such as migrations; builders use exactly those file names. Because the issues don't change, it needs no approval. The script checks the result, which must cover every remaining issue exactly once with valid lane ids; otherwise the lanes stay as they were.

*(After 16 December)* It replans only before a wave that will run two or more lanes side by side: a lone lane can't collide with anything, and four of eleven replans in two milestones were spent before such waves.

A replan costs about $0.45–0.55 and 2 minutes, so about $3 for a seven-wave run. In the fourth run, the collisions that replans before each wave would have caught cost about $6 in resolutions and much of a second run. *(After the third run, the run replanned only once, after its first wave, and only for a new repository.)*

### Issues close through `Closes #n` *(after the fourth run)*

Each builder ends the commit that completes an issue with a `Closes #n` line, and every lane's merge commit, the pipeline's equivalent of merging a pull request, ends with one such line per issue. GitHub and GitLab close an issue when a commit with that line reaches the default branch, so pushing closes the merged issues with no agent closing them one by one. When the user wants a pull request instead, its description gets a `Closes #n` line for every issue, one line each, because each keyword closes only the issue it names.

Closing issues after each wave was the alternative. It was dropped because nothing has been pushed at that point: the issues would be closed while the code exists only on one machine, and stay closed if the push never happens.

### A second gate run for environment failures *(after the fourth run)*

When the gate fails because a container, database, service or the network didn't start, rather than on a test assertion, the merge step, the resolver and its check run the gate once more before blaming any lane. A flaky environment otherwise costs a resolution per lane, or a whole run when a resolver gives up.

### Builders delete their worktree's first branch *(after the fourth run)*

Claude Code creates each builder's worktree on a branch of its own, which the builder leaves for `lane-<id>`. The builder now deletes that branch with `git branch -d @{-1}`, so runs stop leaving dozens of them behind.

### A preflight check before building *(after 16 December)*

A build run starts with one Haiku agent that checks the base checkout has no changes to tracked files and runs the full gate on the base, in a worktree of its own. If either fails, nothing is built: the run returns the reason and the whole plan as `remaining_plan`. This costs one gate run, about five minutes for the project above, and would have saved the .NET and Go service's 2.5 hours of building lanes that could never merge. It also stops the merge step from blaming lanes for a gate that already fails on the base.

*(After 17 December)* On 17 December the gate took 14 minutes, not five. Whenever the gate passes and the base moves to that commit (in the preflight, the merge step or a landing), the run writes the commit to `.claude/worktrees/gate-passed`. A preflight whose base is still that commit skips the gate, so a batch started after the last one, with no new commits, starts building at once. A change outside the repository, such as a new toolchain version, goes unnoticed then; the merge step's gate still runs.

### One more try for an agent that ends without a result *(after 16 December)*

Every agent call goes through one helper: an agent that ends with no result, such as after an API or sign-in error, is started once more, with "(retry)" in its label. A lane is marked stopped only after both tries, with a reason that says so, instead of "the builder stopped".

### Two lanes adding lines to the same place merge in the merge step *(after 16 December)*

The merge step merges with `merge.conflictStyle=diff3`. When the base part of every conflict is empty, both sides only added lines, as in a list, a table or a registry: the Haiku agent keeps both, the earlier lane's lines first, and the gate then runs as usual. Only other conflicts go to the resolver, which costs about $1 each.

### Cleaning up at the end of a run *(after 16 December)*

A last Haiku agent removes the pipeline's own worktrees and branches (`lane-*`, `integrate-wave-*`, `resolve-*`, `worktree-wf_*` and the preflight worktree), keeping those of lanes that didn't merge, and runs `git worktree prune`. It uses `git worktree remove` and `git branch -d`, which refuse a worktree with uncommitted changes and a branch that isn't merged, and it leaves every other branch and worktree alone. What it couldn't remove, such as a worktree with a file in use on Windows, comes back as `left_over`.

### Ticking acceptance criteria *(after 16 December)*

A lane's review now reports every acceptance criterion as met or not, with its evidence, and a recheck updates those answers. The result carries the final answers per lane. After the push, the orchestrating session ticks the met criteria in each issue's own checklist, in the description or a comment such as the Agent Brief, and lists them as a ticked checklist in a pull request when there is one. Unmet criteria stay unticked, and after-push checks keep their own checklist comment.

### Waiting before checking which issues are still open *(after 16 December)*

GitHub closes issues from `Closes #n` lines within about a minute of a push. The orchestrating session now waits a minute before checking, and closes by hand only what is still open.

### Restarting with the remaining plan *(after the third run)*

When lanes don't merge, the result carries `remaining_plan`: the plan without the merged lanes, which are also removed from every `blocked_by_lanes`. Once the user has fixed the cause, the next run takes it as it is. Merged lanes aren't rebuilt, and stopped lanes continue from their branches. In the third run the orchestrating session rebuilt such plans by hand five times.

### Set the repository up first *(after the third run)*

The `setup-repo` skill prepares a repository once: folder trust, ignoring `.claude/worktrees/`, LF line endings, a definition of done and narrow permission rules for the gate (see [`setup-repo.md`](setup-repo.md)). As a safety net, the merge check now ignores untracked files, and the planner warns when `.claude/worktrees/` isn't ignored.

### Cache lifetime for slow test suites

Workflow agents keep their prompt cache for five minutes, so any wait longer than that makes the next turn rewrite the agent's whole context. In the Android run, those rewrites were 38% of the main run's cost. Claude Code's `subagentPromptCacheTtl` setting keeps the cache for an hour instead. That makes cache writes dearer ($4 instead of $2.50 per million on Sonnet 5.5), but long waits no longer throw the cache away.

So set `"subagentPromptCacheTtl": "1h"` in the settings of repositories whose test runs take more than about five minutes, and leave fast repositories on the default. It is a Claude Code setting, not something a workflow script can choose per agent.

### Agents instead of separate sessions

Separate sessions had to be started by the orchestrator, which Remote Control only allows in a turn the user started. Workflow agents need no such approval, so the whole build runs from the one message that approves the plan.

Workflow agents also write to the 5-minute prompt cache ($2.50 per million on Sonnet 5.5) where the separate sessions wrote to the 1-hour cache ($4), and agents with the same model, effort and working directory can share each other's cached prefix. The catch, seen in the first run: a wait longer than five minutes expires the cache, so slow test runs are now kept out of the builders (see Merging).

Anthropic's October 2026 guidance on folding subagents into a single agent loop keeps subagents for two cases this workflow relies on: parallel tasks that need fresh context windows they can throw away, and independent verification.

### Tests and implementation in one builder

The builder commits failing tests first, then the code. The commit order keeps the tests-first discipline, while one builder instead of two saves a cold start and a second read of the same code. The builder may not change the tests from its first commit; if one is wrong, it stops and the lane stops. Docs-only lanes skip the tests.

### A separate, read-only reviewer

The reviewer starts fresh and sees only the issues, the diff and the builder's report. It is told never to edit. That separation is what makes the review independent.

### Fix rounds

When the reviewer says FIX, a new agent applies the findings in the same worktree, and a recheck agent checks only those findings instead of reviewing everything again. Workflow agents can't be messaged after they finish, and with a 5-minute cache a revived builder would have had to rebuild its context anyway. After two fix rounds the lane stops and the user decides.

### Structured results

Every agent returns JSON in a fixed shape (status, branch, worktree, verdict, findings). The script branches on those fields, so a builder's prose can't be misread as a pass, and nothing long ever reaches the session.

### Merging: one gate per wave, on a cheap agent *(after the first run)*

Builders and reviewers run only targeted tests, for the modules they changed. The full gate (the whole test suite, lint, slow suites) runs once per wave, in one integration step:

1. A Haiku agent creates an integration branch from the local base in its own worktree.
2. It merges every lane that passed review into that branch.
3. It runs the full gate once.
4. If the gate passes, the base branch fast-forwards to the integration branch and the lane worktrees are removed.
5. If the gate fails and one lane is clearly the cause, that lane is dropped and the gate runs once more. Otherwise nothing merges, and the failing tests are reported.

In the first run, the merge step ran the full gate once per lane and the builders ran it too. That cost two hours and most of the cache rewrites. Now the long waits happen once per wave, in the smallest and cheapest context.

*(After 17 December)* The plan also carries `quick_checks`: the gate's commands that run in seconds without a test suite, such as formatting, vet, lint and word checks. Builders and fix rounds run them before they finish, so a lane fixes a flagged word in its own worktree instead of in a resolution after the merge. The planner picks them from the gate. A check that runs a test suite stays out, even when part of it is quick. Local merges still need no approval, because each one is tested and easy to undo. Pushing and closing issues happen only after the run, when the user says yes.

### Lanes start from the local base *(after the first run)*

Workflow worktrees can be created from the remote's branch rather than the local base, which stopped one run. The builder now starts its lane branch with `git switch -c lane-<id> <base>`. Worktrees share the repository's branches, so the local base is always reachable from them. Lanes in later waves therefore build on the lanes merged before them, even though nothing has been pushed.

### Stop instead of installing *(after the first run)*

One builder spent over two hours trying to find a JDK and Android SDK in WSL. Every agent now checks first that the test command runs at all. If a toolchain is missing, it stops and reports. It never installs toolchains or moves to another environment, because that is the user's decision.

### Warnings, and the repository root *(after the first run)*

The planner had put preconditions, such as "the local base is 68 commits behind" or "an open PR overlaps two lanes", into the test commands, so every builder received them. They now go in a separate `warnings` list that Claude shows the user before the plan. The test commands are split into `targeted_tests` (for builders and reviewers) and `full_gate` (for the integration step).

The planner also checks that it was started from the repository's root. The build run refuses a plan without these fields, so a plan from the older version can't run.

### Issues: triage briefs, out of scope, after-push checks

The two real runs showed that issue quality now limits the pipeline: criteria under different headings or only in a comment, criteria that can only be checked on CI, and issues with open design questions. The pipeline now leans on Matt Pocock's triage instead of inventing its own format:

- **The triage brief is the contract.** Triage posts its "## Agent Brief" as a comment on purpose and treats it as authoritative. The planner reads comments and uses the newest brief when there is one. Otherwise it uses the body, accepting "Done when" as well as "Acceptance criteria".
- **Out of scope travels with the issue.** The brief's out-of-scope list goes to the builder ("do not change") and to the reviewer, who flags any change to it.
- **After-push checks are separated.** A criterion that can only be checked on CI, in a pull request or on another OS would otherwise stall a lane. The planner moves such criteria to `after_push`, builders don't test them, and the run returns them so that they can be posted as a checklist when the issue closes.
- **Triage labels are respected.** Issues labelled `needs-triage`, `needs-info`, `ready-for-human` or `wontfix` are left out. Issues without `ready-for-agent` still run, with a warning.

### A definition of done per repository

The planner used to work out each repository's full gate from CLAUDE.md and the CI config, and once missed a screenshot check. When a repository has a definition-of-done file, written by the `dod` skill and found through the `### Definition of done` pointer in CLAUDE.md (falling back to `docs/agents/definition-of-done.md`), the planner takes the gate, the slow checks, the after-push checks and the other rules from it. The other rules, such as docs and changelog updates, go to every builder and reviewer. Without the file, the planner warns.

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

## Expected effect of the changes after the first run

An estimate, not a measurement, for a run like the first one:

- **About 1h20m less.** The builders no longer wait on full gates, and wave 1 runs one gate instead of one per lane.
- **About $5–6 less.** Most of the $7.56 of cache rewrites came from builders and merges waiting on long test runs. Those waits now happen once per wave, in a small Haiku context.
- **Neither false start would recur.** The base-branch problem is fixed, and a missing toolchain now stops a lane within minutes.

## Expected effect of the changes after the third run

An estimate, not a measurement, for a run like the third one:

- **One build run instead of six.** With the repository trusted once, its first agents shouldn't wait at a trust prompt at all. *(The fourth run confirmed it: no agent waited.)*
- **About $2 less** in rebuilt lanes that had stopped, and no hand-built plans in the orchestrating session.
- **More lanes side by side, and more resolutions.** A shorter chain runs more lanes in parallel; each conflict that causes costs about $1 to resolve.

## Expected effect of the changes after 17 December

An estimate, not a measurement, for a wave like the first one of 17 December:

- **About 40 minutes of merging instead of 86.** Lane E would have fixed its flagged word in its own lane. C and F would go to one resolver with one gate run, about 20 minutes, and a check without a gate run, a few minutes, after the 14-minute merge step.
- **14 minutes less at the start** of a batch started on the commit the previous batch ended on.
- **Fewer docs conflicts**, at the price of an extra wave where two lanes change the same docs text.

## Not verified yet

- A real run of this version. The run of 17 December used the *(after 16 December)* version; the *(after 17 December)* changes are tested only with a fake `agent()` (`tests/issue-pipeline.test.mjs`).
- Whether one resolver handles several conflicting lanes as well as one, and how often a failing check now holds back lanes that were fine.
- Whether the planner picks quick checks that really take seconds.
- Whether the Haiku merge step ever keeps both sides of a real conflict. On 17 December it rightly sent three real conflicts on; the gate still runs after it, and a mistake there sends the lane to the resolver.
- Whether a retried agent gets through after a sign-in error: that depends on whether Claude Code has refreshed its sign-in by then.
- That ticking criteria in place keeps the rest of an issue's text exactly as it was. The orchestrating session edits the description or comment; nothing checks it.

## How to measure a run

The `run-stats` skill does this for issue-pipeline runs (see [`run-stats.md`](run-stats.md)). The method below is what it does, and what to do by hand for any other session.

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
