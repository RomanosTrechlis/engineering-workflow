# From GitHub issues to merged code with parallel agents

This repository turns a batch of GitHub issues into tested, reviewed code merged on a local branch, with one human decision in the middle: approving the plan. Claude Code agents write the tests and the code, other agents review them, and a cheap agent merges each group of finished work after running the project's full test gate. This article explains how the process works, why each part is the way it is, and what it costs, measured from real runs.

## Where it started

The first version was a set of habits, not a tool. Issues were split as small as possible. For each issue, one Claude Code session wrote the tests, a second implemented the change and a third reviewed it. An orchestrator session relayed problems between them, revived sessions that stalled, archived the finished ones and merged the work.

One round of four issues on a Go command-line tool cost $20.30 at API list prices and took 3 hours 41 minutes. Two hours 52 minutes of that was waiting for the user. The orchestrator was driven over Remote Control, where it can only start a new session in a turn that began with a user message, so every handoff from tests to implementation to review stopped until someone typed "go". The changes themselves were tiny: the implementations came to a few lines each, and each still went through three sessions and three handoffs. The orchestrator cost as much as all eleven worker sessions together, because it was also the design conversation and re-read up to 360k tokens of it on every step.

The model was not the problem. The handoffs and the waiting were.

## The process now

It runs in six steps. The first three happen once per repository or once per batch; the last three are one command and one approval.

### 1. Prepare the repository once

The `setup-repo` skill gets a repository ready for runs that nobody watches:

- It checks that Claude Code trusts the repository's folder. A repository inside an already trusted folder still needs its own answer, and until it has one, agents working in it can stop at a trust prompt in every run.
- It adds `.claude/worktrees/` to `.gitignore`, because the pipeline builds in git worktrees inside the repository.
- On Windows, it adds a `.gitattributes` that keeps line endings LF, so formatters such as gofmt don't fail in fresh worktrees.
- It writes a definition of done, through the `dod` skill, if there is none.
- It proposes narrow permission rules for the gate's commands, so the permission check doesn't block one halfway through a run.

### 2. Write small issues

Issues come from a design discussion, broken into small tickets with acceptance criteria and their blocking links (Matt Pocock's `to-tickets` skill does this), then triaged into an agent brief per issue (his `triage` skill). The pipeline treats the newest "Agent Brief" comment as the contract for an issue. Issues without acceptance criteria are left out of a run, with the reason.

### 3. Say what "done" means

The `dod` skill writes one file per repository with four parts: the gate (the commands that must pass before anything merges), slow checks, checks that can only happen after a push, and rules for every change. It runs and times each gate command on a clean checkout before writing it down, and asks the user what it can't work out. The planner reads this file, and every builder and reviewer gets its rules.

### 4. Plan

`/engineering-workflow:issue-pipeline` with a list of issues, a label or a milestone starts a plan run. One agent reads the issues, looks at the code and groups the issues into lanes: a lane is one or more issues that a single builder handles, in order. Lanes that depend on each other wait for each other; the rest run side by side, in waves. The plan comes back with warnings, such as a missing toolchain or a local branch behind its remote, and the user approves it or asks for changes. That approval is the one human step.

### 5. Build

A second run takes the approved plan and needs nothing more from the user:

1. A preflight agent checks that the checkout has no uncommitted changes to tracked files and that the full gate passes on the base, unless it already passed on that exact commit. If either fails, nothing is built.
2. Each lane gets a builder in its own git worktree. The builder turns every acceptance criterion into a test, checks that the test fails for the right reason, makes the smallest change that passes it, and runs only the tests for what it touched, plus the gate's quick checks such as formatting, lint and word checks.
3. A separate reviewer reads the diff against the issue. It never edits files. It checks every criterion, reports each as met or not with its evidence, and either passes the lane or lists findings. A fix agent addresses findings, a recheck confirms them, and after two rounds a lane that still fails stops.
4. When every lane of a wave is done, a merge agent on Haiku merges the lanes into an integration branch, runs the full gate once and fast-forwards the base.
5. The lanes of a wave that conflict go to one resolver agent together, which merges them and runs the gate once. A second agent checks every resolution against both sides, and a third lands them. Conflicts where both sides only added lines, as in a list of packages, the merge agent resolves itself.
6. Before a wave that runs two or more lanes side by side, a replan agent looks at the code merged so far and regroups the lanes that haven't run, so that lanes about to edit the same new files don't run together and new migrations get different numbers.
7. At the end, a cleanup agent removes the worktrees and branches the run no longer needs.

### 6. Push and close

The run never pushes. Claude summarises it, with measured time and cost from the `run-stats` skill, and asks once before pushing. Every commit that completes an issue ends with `Closes #n`, so the push to the default branch closes the issues. After the push, Claude ticks the acceptance criteria the reviews confirmed in each issue's own checklist, and posts the after-push checks, such as "passes on CI", as a checklist comment to verify later.

## The workflow and the skills

The repository is a Claude Code plugin with one workflow and three skills. Each has its own design notes in this folder, with every decision and the run behind it.

### `issue-pipeline`, the workflow

This is the pipeline itself: steps 4 and 5 above, and the instructions Claude follows for step 6.

- **Run it** from the repository's root folder: `/engineering-workflow:issue-pipeline` with issue numbers, a label or a milestone. That is the plan run. Once you approve the plan, Claude starts the build run with it.
- **It needs** issues with acceptance criteria, `gh` signed in to the repository's GitHub, and ideally a repository prepared by `setup-repo`.
- **It produces** the lanes merged into your local base branch, with a merge commit per lane that lists `Closes #n` for each of its issues. Its result gives each lane's status, the reason for anything that didn't merge, each acceptance criterion's answer from the review, the checks to run after the push, anything the cleanup couldn't remove, and a remaining plan to run again when lanes didn't merge.
- **It never** pushes, closes issues, installs a toolchain, or works around a command the permission check denied.
- **Its agents:** the planner, the builders, reviewers, fix agents, resolvers and replan agents run on Sonnet at high effort. The merge, landing, preflight and cleanup agents run on Haiku, because they mostly wait on commands. At most four lanes build at once, since they share one machine, and a lane gets at most two fix rounds.
- **What it costs:** $0.66 to $1.77 per issue in the measured runs, and 12 to 35 minutes per wave.

Design notes: [`issue-pipeline.md`](issue-pipeline.md).

### `setup-repo`

Prepares a repository once, so pipeline runs don't stop for the user: step 1 above.

- **Run it** once per repository, in a session started in its root folder: `/engineering-workflow:setup-repo`. Run it again when a run stopped on a trust prompt, a blocked gate command, untracked `.claude` files or a formatter failing on line endings.
- **It checks** that the folder is a git repository's root, that `gh` can see the repository, and whether Claude Code has saved a trust answer for the folder. It only reads that answer; if there is none, it tells you to open Claude Code there once and accept.
- **It changes** `.gitignore` (adding `.claude/worktrees/` and `.claude/settings.local.json`), adds a `.gitattributes` for LF line endings on Windows (asking first if committed files would be converted), runs `dod` when there is no definition of done, and writes the permission rules you approve into `.claude/settings.local.json`, with the longer prompt-cache setting if the gate has slow checks.
- **It never** changes Claude Code's own settings or permission mode, proposes broad permission rules, or commits unless you ask.

Design notes: [`setup-repo.md`](setup-repo.md).

### `dod`

Writes or updates a repository's definition of done: step 3 above.

- **Run it** with `/engineering-workflow:dod`, or let `setup-repo` run it.
- **It reads** the repository first (CLAUDE.md, the README, CI configuration, build and lint files) and drafts four lists: the gate, slow checks, after-push checks and rules. Then it runs and times each gate command on a clean base branch, and asks only what the repository can't answer, one question at a time.
- **It writes** `docs/agents/definition-of-done.md`, or wherever the repository's agent docs live, with fixed headings the planner reads, and points CLAUDE.md at it. In a repository that already has one, it keeps your wording and changes only what no longer matches.
- **It never** installs a missing toolchain, puts a command that fails on the base branch into the gate without asking, or puts the file in `.claude/agents/`, where Claude Code would load it as a subagent.
- **It also suggests** pinning tools that the gate downloads each time it runs, because the permission check can block such a download in the middle of a run.

Design notes: [`dod.md`](dod.md).

### `run-stats`

Reports what pipeline runs took, from their logs: part of step 6 above.

- **Run it** with `/engineering-workflow:run-stats`, or let the pipeline's final summary run it. It takes the transcript folders of one or more runs, so a batch that needed more than one build run is reported as one.
- **It reports** build time, planning time, time agents waited to start, agent time, tokens and cost, in total and per merged issue, then tokens and cost per model, split by kind of token, and tables per step, per wave and per lane. Several batches can go in one report.
- **It works** with a bundled Node script that reads the logs and prices every request's tokens at API list prices, so the numbers are counted, never estimated. It changes nothing.
- **It leaves out** the session that started the runs, whose log mixes the run with design and other work. On a subscription, its dollar figures are an equivalent for comparing runs, not a bill.

Design notes: [`run-stats.md`](run-stats.md).

## Why it works this way

### A script runs the process, not a conversation

The pipeline is a Claude Code dynamic workflow: a JavaScript file that starts agents and decides what happens next from their structured results. An orchestrating conversation had to read every result and decide by itself, re-reading its whole history each time. A script costs nothing per decision, never forgets a step, and can be tested. Its control flow is checked with a fake agent in `tests/issue-pipeline.test.mjs`, and every new rule gets a test that fails on the old script.

The price is that a workflow can't ask anything once it has started. Anything that needs the user goes before the run (the plan) or after it (the push).

### Lanes instead of one agent per issue

Every agent starts at about 77k tokens of Claude Code's own context before it reads a single file. With three sessions per issue, that fixed cost added up fast. A lane bundles issues that change the same code, or small related ones, so one builder and one reviewer handle them together. Small docs-only issues are bundled up to four per lane, after a run where the planner gave eight docs pages a lane each and they took 26 agents.

### Tests and code from one builder, review from another

Writing the tests and the code in one agent saves a handoff and keeps the reason for each test in the same context as the code. The independence goes to review instead: the reviewer is a separate agent that only reads. A builder may correct a test of its own that turns out to be wrong, in its own `test: correct` commit, and the reviewer checks that it weakens no criterion. Before that rule, four builders in one run stopped over tests they had plainly got wrong, and each stop cost a new run.

### Targeted tests in lanes, the full gate once per wave

Builders and reviewers run only the tests for what they changed. The full gate runs once per wave, on the merged result, so it also catches lanes that break each other. On an Android project whose gate takes 10 to 30 minutes, running it once per lane had taken 117 of a run's 227 minutes. The merge agent mostly waits on tests, so it runs on Haiku, the cheapest model.

### Conflicts are resolved inside the run

At first, a lane that failed to merge was dropped, and every lane behind it was skipped. In one run a single conflict skipped 16 lanes. Now a resolver merges the lane onto the current base, a separate agent checks the resolution with `git show --remerge-diff`, and only then does it land. In the runs since, 20 of 21 resolutions landed, and in an earlier run one of the checks caught a real bug in a resolution. Only failures the user has to fix, such as a denied command or an uncommitted change, are left alone.

Resolutions used to go one lane at a time, and each ran the full gate twice: once in the resolver and once in the check. On a project whose gate takes 14 minutes, three conflicting lanes took 72 minutes after a 14-minute merge. Now the failed lanes of a wave go to one resolver, which runs the gate once on all of them, and the check runs only the tests the conflicts touched. Two of those three conflicts were sentences added to the same docs paragraph, so lanes that change the same docs text now wait for each other, and the third lane only failed a word check its builder never ran, so builders now run the gate's quick checks.

### Replanning as the code takes shape

The plan has to guess which files each lane will touch, and in a new repository those guesses are poor. In one batch, four lanes running side by side each added the next database migration, all numbered 0012, and the gate failed on all of them. Replanning before each wave of parallel lanes fixed that: the replan agent sees the real code and gives each lane its own numbers. Since then no migrations have collided. Each replan costs about 50 cents, so it is skipped before a wave of a single lane, where nothing can collide.

### Check first, retry once, clean up

Each of these came from a run that went wrong. A batch on a .NET and Go service built for two and a half hours before finding out that the checkout had an uncommitted change and the gate needed an SDK that wasn't installed; the preflight check now finds both in minutes. A builder died when its sign-in expired in the middle of a run, and six lanes behind it were skipped; an agent that ends without a result now gets one more try. Worktrees and branches from earlier runs had to be deleted by hand; the cleanup agent now removes them.

### One definition of done per repository

Without it, the planner guessed the gate from the README and CI files, and each repository's rules (commit prefixes, which docs to update, what never to weaken) lived only in a person's head. Written down once, they reach every builder and reviewer, and the plan says plainly when a repository has none.

### Measured after, not estimated before

An estimate of time and cost at planning time was considered and dropped. Across real runs, the cost per issue ranged from $0.66 to $1.77 and the time per wave from about 12 to 35 minutes, so an honest estimate is a range of about two to one, too wide to decide anything with. The `run-stats` skill reports the measured numbers after each run instead, per issue, per wave and per lane.

## What it costs

These figures come from the Claude Code session logs, priced at API list prices for the tokens used. On a subscription they are not a bill, but they show where the usage goes.

| Run | Project | Issues merged | Time | Cost | Per issue |
|---|---|---|---|---|---|
| The old process | Go command-line tool | 4 | 3h41m, 2h52m of it waiting | $20.30 | $5.08 |
| First workflow run | Android app | 7 | 7h43m | $32.54 | $4.65 |
| Second | Go command-line tool | 16 | about 1h | $15.85 | $0.99 |
| Third | New Go tool, almost empty repository | 33 | 14h15m, about 10h of it waiting | $49.51 | $1.50 |
| Fourth, milestone 1 | Go and Postgres service | 36 | 1h35m | $23.61 | $0.66 |
| Fourth, milestone 2 | Same | 39 | 2h57m | $33.69 | $0.86 |
| Milestones 3 to 6 | Same | 54 | 7h03m | $82.26 | $1.52 |

The first four rows include the orchestrating session's share; the rest count the planning and build agents only. The workflow agents were recounted with the `run-stats` script at December 2026 prices. The design notes have the second run at $16.33 and the third at $51.91: they priced the Haiku merge agents ten times too high, and counted a slightly different slice of the third run's orchestrating session.

In a typical batch, the builders take 40% to 55% of the cost, reviews with their fix rounds about a third, and conflict resolution and replanning most of the rest. The merge agents cost cents. Every fix in the "why" section above shows up somewhere in this table: the third run's ten hours of waiting were trust prompts, and the first workflow run spent 38% of its main run rebuilding prompt caches that expired while agents waited on slow tests.

The same runs by model, in tokens and cost:

| Run | Opus 5.5 | Sonnet 5.5 | Haiku 5.5 |
|---|---|---|---|
| The old process | about 16M, $10.04 | about 25M, $10.25 | none |
| First workflow run | none | 75.6M, $32.54 | none |
| Second | none | 40.7M, $15.80 | 1.8M, $0.05 |
| Third | 2.8M, $0.70 | 120.3M, $48.51 | 9.0M, $0.30 |
| Fourth, milestone 1 | none | 76.4M, $23.46 | 5.3M, $0.15 |
| Fourth, milestone 2 | none | 96.3M, $33.36 | 10.3M, $0.33 |
| Milestones 3 to 6 | none | 203.8M, $81.80 | 15.9M, $0.46 |

Opus only shows up where the design session did the orchestrating: half the old process, and $0.70 for launching the third run's plan from the design session. Once orchestration became a script, almost everything ran on Sonnet. Haiku took the merges, for under half a dollar even across the 54 issues of milestones 3 to 6. The first workflow run used Sonnet for every agent, its merges included.

The five Go and Postgres batches, split by kind of token:

| Model | Agents | Tokens | Cache writes | Cache reads | Output | Cost |
|---|---|---|---|---|---|---|
| Sonnet 5.5 | 359 | 376.5M | 28.9M, $72.36 | 344.3M, $34.43 | 3.2M, $31.82 | $138.63 (99%) |
| Haiku 5.5 | 63 | 31.5M | 4.8M, $0.61 | 26.6M, $0.27 | 133k, $0.07 | $0.94 (1%) |

Fresh input is almost nothing (7,000 tokens over 129 issues), because every agent's prompt goes through the cache. Moving more steps to the cheap model would save little. Half the bill is cache writes: every token an agent adds to its context is written to the cache once and read back on each later request, and an agent that reads the code and runs the tests adds a lot. Fewer agents per issue, or smaller contexts, is where a real saving would have to come from.

## The good

- It is fast once it starts. One batch of 36 issues merged in 95 minutes of build time with no input from the user once it started, and the same project took 129 issues through in five batches over two days.
- It costs a fraction of the old process: from about $5 per issue to between $0.66 and $1.77.
- Every change is tests first and reviewed by a separate agent, and the reviews keep finding real bugs: a login page that still said "You are logged in" after logging out, an approval escalation that could get stuck forever, a diff mode that counted renamed files wrongly. Between 30% and 44% of first reviews asked for fixes.
- The user's part is small and predictable: prepare the repository once, approve a plan, approve a push.
- The process is written down as code, tested, and measured. A decision can be traced to the run that caused it, and its effect checked in the next run's numbers.
- Issues close themselves from their commits, with their acceptance criteria ticked and their after-push checks listed.

## The bad

- It needs work up front. Without small issues that have acceptance criteria, and without a definition of done, the planner has little to go on. Issues without criteria are left out.
- Parallel lanes conflict. Resolving a conflict costs about $1, and in one batch, before replanning, 15 of 21 lanes needed one.
- A slow gate makes everything after the build slow. The full gate runs at least once per wave, and on one project a single run takes 14 minutes, half of it a check that runs the whole test suite a second time on a public copy of the repository.
- The environment is fragile. Missing SDKs, Docker failing to start containers under load, expired sign-ins and trust prompts have all stopped runs. The preflight check and the retry catch some of these, but they can't fix the machine.
- Cost per issue grows with the size of the issues. On the same project it went from $0.66 to $1.77 as the milestones moved from its first packages to API and restructuring work, with more second fix rounds.
- An agent reviews an agent. The reviewer is the same model as the builder, so a blind spot they share passes review. Tests and the gate are the only other line of defence.
- Merges happen locally, so there is no pull request per issue and no per-issue review thread on GitHub. The history is in the commits, the merge messages and the issue comments.
- Large plans are awkward to hand over. A 49 KB plan can't reasonably be retyped as an argument, so it goes through a small generated wrapper script.
- It depends on Claude Code features that are still changing: dynamic workflows, worktree isolation, prompt-cache settings, even the log format. The logs changed between two days' runs, and `run-stats`, tested on the older ones, miscounted agent time on the newer ones until it was fixed.
- Windows adds its own friction: line endings, file locks that stop a worktree from being removed, and gates written for a POSIX shell.
- On a subscription, the cost shows up as usage limits rather than money, and a long batch can use a lot of them.

## What isn't proven yet

The latest changes (resolving a wave's failed lanes together, checks without a second gate run, quick checks in the lanes, skipping a gate that already passed, and keeping lanes that edit the same docs text apart) are tested only with a fake agent. So is the retry. Whether one resolver handles several conflicting lanes as well as one, whether a retried agent gets through after an expired sign-in, and whether the cheap merge agent ever keeps both sides of a real conflict will only show in the next real runs. In the first real run with the preflight check and the add-only rule, both did what they were meant to. The design notes for each part, with every measured run, are in [`issue-pipeline.md`](issue-pipeline.md), [`setup-repo.md`](setup-repo.md), [`dod.md`](dod.md) and [`run-stats.md`](run-stats.md).
