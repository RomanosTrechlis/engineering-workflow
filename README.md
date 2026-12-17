# engineering-workflow

A Claude Code plugin with workflows and skills for running software work: planning it, building it in parallel and reviewing it.

For how the whole process works, why it is built this way, what it costs and where it falls short, read [the article](docs/article.md).

## What's inside

| | What it does |
|---|---|
| `issue-pipeline` workflow | Takes existing GitHub issues, groups them into parallel lanes, and runs each lane through a tests-first builder and an independent reviewer, then merges the lanes into your local branch, resolving merge conflicts on the way. |
| `setup-repo` skill | Gets a repository ready for pipeline runs that don't stop for you: checks the folder is trusted, ignores Claude Code's worktrees, keeps line endings LF, writes the definition of done (through `dod`) and adds narrow permission rules for the gate. |
| `dod` skill | Walks through a repository, times its test commands, asks what it can't work out, and writes the definition of done that `issue-pipeline` reads. |
| `run-stats` skill | Reports what pipeline runs took, from their logs: build time, waiting, agent time, tokens and API-equivalent cost, in total, per merged issue, per model, per step, per wave and per lane. |

The reasoning behind each workflow and skill lives in [`docs/`](docs/): [`docs/issue-pipeline.md`](docs/issue-pipeline.md), [`docs/setup-repo.md`](docs/setup-repo.md), [`docs/dod.md`](docs/dod.md) and [`docs/run-stats.md`](docs/run-stats.md).

## Install

The repository is both the plugin and a plugin marketplace that lists it.

In a Claude Code session:

```
/plugin marketplace add RomanosTrechlis/engineering-workflow
/plugin install engineering-workflow@engineering-workflow
```

Or from a shell:

```bash
claude plugin marketplace add RomanosTrechlis/engineering-workflow
claude plugin install engineering-workflow@engineering-workflow
```

Start a new session (or run `/reload-plugins`). If the install fails because you have no GitHub SSH key, set `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` and try again.

### Updates

The plugin has no `version`, so installs follow the repository's commits. To pick up changes:

```
/plugin marketplace update engineering-workflow
```

or turn on auto-update for the marketplace under **Marketplaces** in `/plugin`.

## Requirements

- Claude Code with [dynamic workflows](https://code.claude.com/docs/en/workflows) (a paid plan; on Pro, turn on the Dynamic workflows row in `/config`)
- `git` and the GitHub CLI (`gh`), signed in to the account that owns the issues

## Using issue-pipeline

Plugin workflows are named after the plugin, so the command is `/engineering-workflow:issue-pipeline`. A workflow can't stop to ask you anything once it runs, so the pipeline runs twice: once to plan, once to build.

0. **Set up the repository, once.** Run `/engineering-workflow:setup-repo` in a session started in the repository's root folder. It checks that Claude Code trusts the folder (if not, it tells you to accept the trust prompt once), adds `.claude/worktrees/` to `.gitignore`, keeps line endings LF, writes the definition of done if there is none, and proposes permission rules for the gate. Without this, a run can stop at a trust prompt or a blocked gate command and wait for you.
1. **Write the issues.** In the session where you discussed the design, `/to-tickets` from Matt Pocock's skills breaks the plan into issues with acceptance criteria and "Blocked by" lists, which is what the pipeline reads. Any issue with an `## Acceptance criteria` checklist works.
2. **Plan.** Open a new session in the repository's root folder (Sonnet is enough) and run:

   ```
   /engineering-workflow:issue-pipeline 36 39 41
   ```

   A planner reads the issues and returns the lanes, plus any warnings to settle first, such as your local branch being behind its remote. Nothing is changed. Claude shows you the warnings and the plan.
3. **Build.** Approve the plan, or ask for changes to it. Claude runs the workflow again with the plan, and from there it needs nothing from you. It first checks that your checkout is clean and the gate passes on the base (unless it already passed on that commit), and builds nothing if not. Builders and reviewers run only the tests for what they change, plus the gate's quick checks such as lint; the full test gate runs once per wave of lanes, before they merge into your local branch. The lanes of a wave that conflict go to one resolver agent and an independent check instead of being dropped. After every wave that merged something, the run replans the remaining lanes from the real code, so lanes that would collide (the same new files, the same migration number) are chained, bundled or numbered apart. If something only you can fix stops a lane, such as a denied command, the result includes the remaining plan to run again. At the end, the run removes the worktrees and branches it no longer needs.
4. **Push.** Claude summarises the run, with what it took from `/engineering-workflow:run-stats` (time, cost, per issue, per wave), and asks once before pushing. Each issue's commits end with `Closes #n`, so the push to the default branch closes the issues. If you'd rather review a pull request, Claude opens one whose description has a `Closes #n` line for every issue it closes. After the push, Claude ticks each issue's acceptance criteria that the review confirmed.

Run `/workflows` at any time to watch the lanes.

### Issues and the definition of done

The planner takes each issue's contract from the newest `## Agent Brief` comment that Matt Pocock's `/triage` writes, or else from the body's "What to build", "Acceptance criteria" and "Blocked by" sections. It leaves out issues labelled `needs-triage`, `needs-info`, `ready-for-human` or `wontfix`. Criteria that can only be checked on CI, in a pull request or on another OS are not tested locally: they come back after the run as checks to post on the issue when it closes.

Each repository can describe what "done" means in a definition-of-done file. Run `/engineering-workflow:dod` in the repository to write it: the skill drafts it from the repo, times the test commands and asks you only what it can't work out. It puts the file next to the other agent docs (`docs/agents/definition-of-done.md` by default) and adds a pointer to it in CLAUDE.md's `## Agent skills` section, which the planner follows. When the file exists, the planner uses it instead of guessing from CLAUDE.md and the CI config. Its format:

```markdown
# Definition of done

## Gate
Commands that must pass before merging, in order:
- `go vet ./...`
- `go test ./...`

## Slow checks
Part of the gate, but take more than about five minutes:
- `./gradlew :app:verifyRoborazziDebug`

## After push
Checked on CI or in a pull request, not locally:
- Linux CI passes

## Rules
- Update the docs page when a command's behaviour changes.
- Add a CHANGELOG entry for user-visible changes.
```

### Slow test suites

If a repository's tests take more than about five minutes, add this to its `.claude/settings.local.json` (`setup-repo` does it when the definition of done lists slow checks):

```json
{ "subagentPromptCacheTtl": "1h" }
```

Workflow agents otherwise lose their prompt cache during long test runs and pay to rebuild it. [`docs/issue-pipeline.md`](docs/issue-pipeline.md) has the numbers.

### A shorter command

To run it as plain `/issue-pipeline`, copy the script into your personal workflows folder:

```bash
mkdir -p ~/.claude/workflows && cp workflows/issue-pipeline.js ~/.claude/workflows/
```

That copy doesn't update with the plugin; copy it again after you pull changes.

## Repository layout

```
.claude-plugin/
  marketplace.json      the marketplace, listing this repo as its one plugin
  plugin.json           the plugin manifest
workflows/<name>.js     one script per workflow, run as /engineering-workflow:<name>
skills/<name>/SKILL.md  one folder per skill, run as /engineering-workflow:<name>
skills/<name>/scripts/  scripts a skill runs, such as run-stats.mjs
tests/<name>.test.mjs   tests for each workflow (with a fake agent()) and each skill script
docs/<name>.md          the reasoning behind each workflow and skill
```

## Adding a workflow or skill

1. Add `workflows/<name>.js`, starting with `export const meta = { name, description }` (plain literals only), or `skills/<name>/SKILL.md` with `name` and `description` frontmatter. Use a skill when the job needs to ask the user questions partway through: a workflow can't.
2. For a workflow, add `tests/<name>.test.mjs` and run it with `node tests/<name>.test.mjs workflows/<name>.js`.
3. Write `docs/<name>.md`: what it replaces, the decisions and why, and what is not verified yet.
4. Add a row to the table at the top of this README.
5. Run `claude plugin validate .` before you push.
