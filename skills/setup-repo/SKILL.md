---
name: setup-repo
description: Prepare a repository so issue-pipeline runs finish without stopping for the user. Checks the folder is trusted once, ignores Claude Code's worktrees, keeps line endings LF, writes a definition of done through the dod skill, and adds narrow permission rules for the gate. Use when starting a new repository, before the first issue-pipeline run in a repo, when the planner warns that the repo isn't set up, or when a run stopped on a folder trust prompt, a blocked gate command, untracked .claude files or a formatter failing on line endings.
---

# Set up a repository for issue-pipeline

The pipeline builds each lane in a git worktree under `.claude/worktrees/` inside the repository, runs the gate there with agents nobody is watching, and merges locally. Each of those steps stops a run when the repository isn't ready for it, and a stopped run waits for the user, overnight if need be. This skill removes those causes once per repository. Work from the repository root, and change nothing outside the repository.

## 1. Find the repository

Run `git rev-parse --show-toplevel`.

- Not a git repository: ask the user whether to run `git init` here, and stop if not.
- The current directory isn't the root: work on the root, and tell the user to start pipeline sessions from the root, because the workflow creates its worktrees in the session's repository.

Then run `gh repo view --json nameWithOwner`. The pipeline reads issues with `gh`. If there's no GitHub remote or `gh` isn't signed in, tell the user; signing in is theirs to do.

## 2. Folder trust

Claude Code asks once per repository root whether to trust it, and saves the answer in `~/.claude.json`, under `projects["<path>"]`, as `hasTrustDialogAccepted`. A repository inside a folder that is already trusted, such as a workspaces folder, still needs its own answer. Until it has one, the project's permission rules are ignored, and pipeline agents working in its worktrees can stop at the trust prompt again in every run.

Read `~/.claude.json` and look up the repository root in `projects`. Paths may use `/` or `\`; on Windows, compare without case. If `hasTrustDialogAccepted` isn't `true` there, or you can't tell, the user has to open Claude Code once in the repository root (`cd <root>`, then `claude`, or choose that folder in the desktop app) and answer "Yes, I trust this folder". Put this first in the report. Never edit `~/.claude.json` yourself: trusting a folder is the user's decision.

## 3. Ignore Claude Code's local files

Check each path with `git check-ignore -q <path>`, and add the missing ones to `.gitignore` under a `# Claude Code` comment, creating the file if needed:

```gitignore
# Claude Code
.claude/worktrees/
.claude/settings.local.json
```

Untracked, `.claude/worktrees/` shows up in `git status`, and a `git add -A` in the main checkout would commit the pipeline's worktrees as embedded repositories. `settings.local.json` holds the personal settings from steps 6 and 7.

## 4. Line endings

If `git config core.autocrlf` prints `true` (the Windows default) and no `.gitattributes` sets line endings, new worktrees check files out with CRLF, and formatters in the gate, such as gofmt, Prettier or ktlint, then fail in every lane. Add this to `.gitattributes`:

```gitattributes
* text=auto eol=lf
```

If `git ls-files --eol` shows committed files with `i/crlf`, the change renormalizes them: ask first, and with the user's agreement run `git add --renormalize .` so it lands as one commit. With no such files, just add the line.

## 5. Definition of done

Find the definition of done the way the pipeline does: the `### Definition of done` entry in the `## Agent skills` section of CLAUDE.md or AGENTS.md names the file; without that entry, try `docs/agents/definition-of-done.md`. If there is none, run the dod skill now (`/engineering-workflow:dod`), then continue here. Either way, read its Gate and Slow checks for the next two steps.

## 6. Permission rules for the gate

In auto mode, Claude Code's permission check can block a gate command halfway through a run, and in the default mode every new command asks. Narrow allow rules are checked before either. Propose one rule per gate command, splitting the gate at `&&` and `;`, and one for the targeted tests. For a Go repository, for example:

```json
{
  "permissions": {
    "allow": ["Bash(go vet ./...)", "Bash(go build ./...)", "Bash(go test:*)"]
  }
}
```

- Use exact commands where you can, and a `:*` prefix only for a command that takes arguments, such as targeted tests.
- Never propose broad rules (`Bash(*)`, an interpreter or package manager with a wildcard, `curl`, `git push`), and never change the permission mode. Auto mode drops broad rules anyway.
- If a gate command downloads code when it runs (`go run <module>@<version>`, `npx <package>`), suggest pinning the tool as the dod skill describes, instead of allowing the download.
- Show the rules and ask before writing. Merge them into `.claude/settings.local.json`, keeping what is already there.

## 7. Slow checks

If the definition of done lists slow checks, add `"subagentPromptCacheTtl": "1h"` to `.claude/settings.local.json`, unless it is already set. Pipeline agents otherwise lose their 5-minute prompt cache while they wait on long test runs, and pay to rebuild it after every wait. It needs Claude Code 2.1.242 or later.

## 8. Report

List what you changed, file by file, then what the user still has to do (the trust prompt, signing in to `gh`, a renormalize decision), then anything you skipped and why. Don't commit unless the user asks. If they do, commit `.gitignore`, `.gitattributes`, the definition of done and its CLAUDE.md pointer together, and never `settings.local.json`.
