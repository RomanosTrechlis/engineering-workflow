---
name: run-stats
description: Report what issue-pipeline runs took, from their logs - build time, waiting, agent time, tokens and API-equivalent cost, in total, per merged issue, per model, per step, per wave and per lane. Use when an issue-pipeline build run finishes, or when the user asks what a pipeline run cost, how long it took, or where its time or money went.
---

# Run stats

Report what one or more issue-pipeline runs took, from the logs Claude Code keeps for every workflow run. The bundled script does the arithmetic, so the numbers are measured, never estimated.

## 1. Find the runs' transcript folders

Each workflow run has a transcript folder, `<session>/subagents/workflows/wf_<id>`, under `~/.claude/projects/`. The Workflow tool prints it as "Transcript dir" when a run starts.

- After a build run in this session, use that run's folder, and the plan run's folder too, so planning is counted.
- If the batch took more than one build run (a rerun with the remaining plan), pass every run's folder: lanes that span runs are added up.
- Several batches can go in one report. Each plan run starts a new batch, and lanes are then shown as `<batch>/<lane>`, because lane letters repeat from batch to batch.
- For an earlier run, look in `~/.claude/projects/<project>/<session>/workflows/` for the `wf_*.json` files, and pick runs by their time and `workflowName`. A run started through a generated wrapper script has the wrapper's name; its folder still holds every agent.

## 2. Run the script

```
node <this skill's folder>/scripts/run-stats.mjs <folder> [<folder> ...]
```

It reads only, and prints Markdown: a summary, tokens per model, cost per model split by kind of token (input, cache writes, cache reads, output), then tables per step, per wave and per lane.

## 3. Report

Show the summary lines, the cost-per-model table and the per-wave table. Show the per-step and per-lane tables when the user asks, or when something stands out, and say what: a lane that cost more than twice the median, a step that took most of the money (resolutions, fix rounds), a cheap model that cost more than cents, a wave much slower than the rest, or agents that waited to start.

Say plainly what the numbers leave out: the session that started the runs isn't counted, and the cost is what the tokens would cost at API list prices. On a subscription it is an equivalent for comparing runs, not a bill.

If the script's prices look out of date (for example, a model it doesn't know), say so rather than guessing a correction.
