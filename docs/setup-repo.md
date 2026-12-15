# setup-repo: design notes

This document keeps the reasoning behind the `setup-repo` skill. Change the skill and this file together.

## What it replaces

In the third real `issue-pipeline` run, on a new repository, about 10 of the 14 hours went to waiting for the user, and the build took six runs instead of one. Most of the causes were in the repository, not the workflow:

- **A folder trust prompt at the start of every run.** The repository was new and sat inside a folder that was already trusted. Claude Code saves trust per repository root, and a nested repository needs its own answer, so the first agent of every run waited for one. Overnight, that was a wait of almost eight hours.
- **The worktrees folder wasn't ignored.** `.claude/worktrees/` lives inside the repository. In a repository with no `.gitignore`, it made the checkout look dirty, and the first merge refused to start.
- **Line endings.** On Windows, new worktrees checked files out with CRLF, and gofmt in the gate failed on them.
- **A gate command blocked by the permission check,** because it downloaded code when it ran.

`setup-repo` fixes these once per repository, before the first run.

## Decisions

### A skill, not part of the workflow

Most of the steps need the user: trusting a folder, agreeing to permission rules, deciding on renormalizing line endings. A workflow can't ask, and a trust prompt in a background run is exactly the problem being fixed. So it is a skill that runs in the user's session.

### The user trusts the folder; the skill only checks

Claude Code records trust in `~/.claude.json` as `hasTrustDialogAccepted` under the repository root. The skill reads that and, if it's missing, tells the user to open Claude Code once in the repository and accept the prompt. It never writes the flag itself: trusting a folder lets its settings and hooks run, and that decision stays with the user.

### Narrow permission rules, in the personal settings file

Narrow allow rules are checked before auto mode's classifier and before the default mode asks, so one rule per gate command keeps a run from stopping on its own gate. Broad rules would open far more than the gate, and auto mode drops them anyway. The rules go in `.claude/settings.local.json`, which is personal and ignored, so a repository's clones don't inherit one person's permissions. The skill shows the rules and asks before writing them.

### Built around `dod`, not merged into it

The definition of done is useful without the pipeline's other needs, and `dod` already has its own update mode. `setup-repo` runs `dod` when the repository has no definition of done, then reads its gate to write the permission rules and decide on the cache setting.

### What it leaves out

- **Language `.gitignore` templates.** Those belong to whatever created the project; the skill only adds the Claude Code lines.
- **Pushing or committing.** Like `dod`, it changes files and reports; it commits only when asked.

## Not verified yet

- A real run of the skill.
- That one trust answer for the repository root covers the pipeline's worktrees inside it, so runs no longer wait at a trust prompt.
- The exact form of `~/.claude.json` paths on Windows (`/` or `\`, letter case). The skill compares loosely and asks the user when it can't tell.
