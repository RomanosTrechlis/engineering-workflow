# engineering-workflow

A Claude Code plugin with skills and subagents for running software work: planning it, building it in parallel and reviewing it.

## What's inside

| | What it does |
|---|---|
| `issue-pipeline` skill | Takes existing GitHub issues, groups them into parallel lanes, and runs each lane through a tests-first builder and an independent reviewer, then merges the lanes locally. |
| `issue-builder` agent | Implements one lane in its own git worktree: failing tests first, then the code. |
| `issue-reviewer` agent | Reviews one lane's diff against its issues, read-only. |

The reasoning behind each skill lives in [`docs/`](docs/), starting with [`docs/issue-pipeline.md`](docs/issue-pipeline.md).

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

Start a new session (or run `/reload-plugins`) and check that it loaded:

```bash
claude plugin details engineering-workflow
```

If the install fails because you have no GitHub SSH key, set `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` and try again.

### Updates

The plugin has no `version`, so installs follow the repository's commits. To pick up changes:

```
/plugin marketplace update engineering-workflow
```

or turn on auto-update for the marketplace under **Marketplaces** in `/plugin`.

## Requirements

- Claude Code with plugin support
- `git` and the GitHub CLI (`gh`), signed in to the account that owns the issues
- Python 3 (the planning script uses only the standard library)

## Using issue-pipeline

1. Write the issues. In the session where you discussed the design, `/to-tickets` from Matt Pocock's skills breaks the plan into issues with acceptance criteria and "Blocked by" lists, which is what the pipeline reads. Any issue with an `## Acceptance criteria` checklist works.
2. Open a **new** session in the repository. Sonnet is enough for the orchestrator, and a fresh session keeps every orchestration step cheap.
3. Ask for the run, for example:

   ```
   /engineering-workflow:issue-pipeline 36 39 41
   ```

   or just "run issues 36, 39 and 41 through the pipeline".
4. Approve the lane plan. The skill builds, reviews and merges every lane into your local base branch without asking again, then asks once before pushing and closing the issues.

## Repository layout

```
.claude-plugin/
  marketplace.json      the marketplace, listing this repo as its one plugin
  plugin.json           the plugin manifest
skills/<skill>/         one folder per skill: SKILL.md plus its scripts
agents/<agent>.md       subagents, available as engineering-workflow:<agent>
docs/<skill>.md         the reasoning behind each skill
```

## Adding a skill

1. Add `skills/<name>/SKILL.md`, with any scripts or reference files beside it.
2. Put subagents the skill needs in `agents/`.
3. Write `docs/<name>.md`: what the skill replaces, the decisions and why, and what is not verified yet.
4. Add a row to the table at the top of this README.
5. Run `claude plugin validate .` before you push.
