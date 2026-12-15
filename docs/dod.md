# dod: design notes

This document keeps the reasoning behind the `dod` skill. Change the skill and this file together.

## What it replaces

Without a definition of done, `issue-pipeline`'s planner pieced each repository's full test gate together from CLAUDE.md, the README and the CI config on every plan run. In the two real runs, that gave different answers on different days, put preconditions into the test commands, and missed a screenshot check that one issue depended on. Nothing said which criteria could only be checked on CI, so those criteria stalled lanes.

`dod` writes that knowledge down once per repository, in a file the planner reads.

## Decisions

### A skill, not a workflow

A workflow can't ask anything once it is running: it pauses only for permission prompts and usage limits. Writing a definition of done needs a few answers that only the user has, such as whether a check is required before every merge or only before a release. As a workflow that would take two runs and two approvals around a conversation, and timing the gate commands can't run in parallel anyway, because they share one machine. A skill does it in one sitting.

### Read first, run second, ask last

The skill drafts from the repository, then runs and times every gate command, and only then asks questions. Questions are the expensive part for the user, and most answers are already in the CI config. Running the commands is what makes the gate trustworthy: a gate command that fails on a clean base branch would make every pipeline lane fail, so the skill stops and asks instead of writing it in.

### Timing decides the slow checks

Any command over about five minutes is listed under Slow checks, with its time. That is also the point where workflow agents start losing their 5-minute prompt cache, so the skill suggests the 1-hour cache setting there and nowhere else.

### Pin tools that the gate downloads

In the third real pipeline run, the gate ran a linter with `go run <module>@<version>`, which downloads code each time it runs. Claude Code's permission check blocked it once in the middle of the run, and the merge waited for the user. The skill now suggests pinning such tools in the repository (`go get -tool` and `go tool <name>` for Go, a devDependency for Node, a pinned dev requirement for Python), so the gate no longer fetches code. It changes the gate only if the user agrees, because pinning adds a dependency to the repository.

### A fixed format

The file always has the same four headings: Gate, Slow checks, After push and Rules. The planner reads them by name, so a free-form document would bring the guessing back. Empty sections stay, with `- None`, so that "nothing here" can't be confused with "forgot to say".

### Found through a pointer, not a fixed path

Matt Pocock's setup writes an `## Agent skills` section into CLAUDE.md that tells his skills where each agent doc lives, and his skills follow those pointers instead of hard-coded paths. `dod` adds a `### Definition of done` entry to that section, and the planner follows it, falling back to `docs/agents/definition-of-done.md`. So each repository can keep the file wherever it keeps its other agent docs.

`.claude/agents/` is the one place it must not go: Claude Code loads every `.md` file there as a subagent definition.

### Update mode

When the file exists, the skill keeps the user's wording, times the commands again and asks only about what changed. A definition of done drifts as CI changes, and re-running the skill is cheaper than re-writing the file.

## Not verified yet

- A run of the skill since it started suggesting pinned tools. It has run once on a real repository, where the gate it wrote worked through a 35-issue pipeline run.
- That the planner reliably follows the CLAUDE.md pointer and reads the four headings as intended. It did in the one run so far.
