---
name: dod
description: Create or update a repository's definition of done, the file that tells agents which commands must pass before a merge, which checks only run after a push, and which other rules count as done. Walks through the repo, times the gate commands, asks only what it can't work out, then writes the file and points CLAUDE.md at it. Use when the user asks for a definition of done, a DoD, a merge gate or done criteria for a repo, or when issue-pipeline warns that a repo has no definition of done.
---

# Definition of done

Write one file that says what "done" means in this repository, in the format the `issue-pipeline` workflow reads. The pipeline takes its full test gate, its after-push checks and its done rules from this file instead of guessing them from CLAUDE.md and the CI config. A wrong gate either lets broken work merge or makes every lane fail, so the commands in the file must be ones you have actually run.

## 1. Find the file

Look in CLAUDE.md, or AGENTS.md if that is the one the repo has, for the `## Agent skills` section that `/setup-matt-pocock-skills` writes.

- If the section has a `### Definition of done` entry, that entry names the file. Read it and work in **update mode**: keep the user's wording, and change only what no longer matches the repo.
- Otherwise the file goes in the folder where the section's other entries live (usually `docs/agents/`), as `definition-of-done.md`. With no section at all, use `docs/agents/definition-of-done.md`.
- Never put it in `.claude/agents/`: Claude Code loads every `.md` file there as a subagent definition.

## 2. Draft from the repository

Read before asking, so the user only answers what the repo can't tell you:

- CLAUDE.md or AGENTS.md, README and CONTRIBUTING
- CI config: `.github/workflows/`, `.gitlab-ci.yml` and the like. Note what runs on pull requests, on which operating systems, and which jobs need secrets or deploy something.
- Build and task files: `package.json` scripts, Makefile, Gradle files, `go.mod`, `pyproject.toml`, and so on
- Lint, format and pre-commit config, the pull request template, CHANGELOG

From these, draft four lists:

- **Gate**: the local commands that must pass before a merge, in the order to run them. Usually the local version of what CI runs on a pull request.
- **Slow checks**: gate commands that take more than about five minutes. Step 3 decides which they are.
- **After push**: checks that can only run on CI, in a pull request or on another operating system, such as an OS matrix, jobs that need secrets, or deploy previews.
- **Rules**: everything else done requires, such as updating docs when behaviour changes, a CHANGELOG entry, updated screenshots or a migration.

## 3. Run and time the gate

Run each gate command once from the repository root, with a clean working tree on the base branch. Record whether it passed and how long it took.

- Skip anything that deploys, publishes, writes outside the repository or needs credentials. It belongs under After push, or the user decides.
- If a toolchain is missing, don't install it. Note it and ask the user.
- A command that downloads code each time it runs, such as `go run <module>@<version>`, `npx <package>`, `uvx` or `pipx run`, makes the gate depend on the network, and Claude Code's permission check can block it in the middle of a pipeline run. Suggest pinning the tool in the repository instead: for Go 1.24 or later, `go get -tool <module>@<version>` and then `go tool <name>` in the gate; for Node, a devDependency run through a package script; for Python, a pinned dev requirement. Change the gate only if the user agrees.
- A command that fails on a clean base branch must not go into the gate unnoticed, because every pipeline lane would then fail. Show the error and ask whether the check is broken right now, needs an environment fix, or should stay out.
- Commands over about five minutes go under Slow checks. If there are any, tell the user that workflow agents lose their 5-minute prompt cache during such waits, and that `"subagentPromptCacheTtl": "1h"` in the repo's `.claude/settings.local.json` avoids paying to rebuild it.

## 4. Ask only what is left

Ask one question at a time, leading with your recommended answer so the user can accept it in a word. Typical questions:

- Is this check required before every merge, or only before a release?
- Can this job run locally, or only on CI?
- Do docs and CHANGELOG updates count as part of done, and for which changes?
- A command failed on the base branch. Keep it in the gate, fix it first, or leave it out?

Don't ask what the repository already answers, and stop once all four lists are settled. In update mode, ask only about what changed since the file was written.

## 5. Write the file

Use exactly these headings, because the pipeline's planner reads them:

```markdown
# Definition of done

## Gate
Commands that must pass before merging, in order:
- `<command>`

## Slow checks
Part of the gate, but take more than about five minutes:
- `<command>` (about <n> min)

## After push
Checked on CI or in a pull request, not locally:
- <check>

## Rules
- <rule>
```

- Gate and Slow checks hold commands only, ready to copy and paste, with no preconditions or prose.
- Leave a section empty rather than dropping it: `- None`.
- Rules are short imperative lines, one rule per line.

## 6. Point CLAUDE.md at it

In the `## Agent skills` section of CLAUDE.md, or AGENTS.md if that is the file the repo has, add or update this entry. Never create the second file when one of them exists.

```markdown
### Definition of done

`<path to the file>`: the merge gate, after-push checks and done rules that agents follow.
```

If there is no `## Agent skills` section, add one with just this entry. The pipeline finds the file through this pointer, so the file can live in any folder.

## 7. Report

Tell the user the file's path, the gate with each command's time, the slow checks, the after-push checks, the rules, and anything left unresolved. Don't commit unless they ask.
