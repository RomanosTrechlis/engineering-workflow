# run-stats: design notes

This document keeps the reasoning behind the `run-stats` skill and its script. Change them and this file together.

## What it replaces

After each real pipeline run, the run's cost and time were worked out by hand from the session logs: deduplicating requests, pricing each kind of token, and matching agents to lanes and waves. The script does the same arithmetic, so the summary at the end of every run can carry measured numbers.

## Decisions

### Measured after the run, not estimated before it

An estimate at planning time was considered and dropped. Across four real runs, cost per issue ranged from $0.66 to $1.57 and time per wave from about 12 to 25 minutes, so an honest estimate is a range of about two to one, too wide to decide anything with. Measured numbers after the run are exact, and comparing runs shows what changes help.

### A script, not an agent

The numbers come from adding up usage fields, which a script does exactly and an agent can get wrong. The skill tells Claude where to find the logs and how to present the result; the script does the counting.

### What it counts

- **Requests once each.** One request is logged as several lines with the same `requestId`; the last one carries its usage.
- **Prices per kind of token:** input, 5-minute and 1-hour cache writes, cache reads and output, at API list prices. Haiku 5.5 costs five times as much for a prompt over 100,000 tokens, and the script prices each request by its own prompt size.
- **Waves by time.** The waves of one run follow each other, so an agent belongs to the latest wave of its run that started before it. That puts a wave's merge, resolutions and replan in the wave they follow.
- **Lanes across runs.** When a batch takes more than one build run, a lane's costs are added up across runs, and its status is the last run's.
- **Lanes per batch.** Each plan run starts a new batch. When a report covers more than one batch, lanes are keyed `<batch>/<lane>`, because every batch names its lanes A, B, C again.
- **Steps for a whole wave.** The merge step, and since 17 December the resolution of a wave's failed lanes (`resolve wave 2`, `check merge wave 2`, `land wave 2`), count per step and per wave but belong to no lane.
- **Waiting.** The time an agent spent queued before it started, when more than a minute, from the run's own record.

### What it leaves out

- **The session that started the runs.** Its log mixes the run with everything else said in it, such as design work, tickets and triage, so its share can't be separated reliably.
- **Billing.** On a subscription, the dollar figure is what the same tokens would cost on the API: useful to compare runs, not a bill.

### Agent time starts at the agent's first real line *(after 16 December)*

An agent's log opens with the session's attachments, stamped with the session's time, which can be hours before the agent ran. Counting from them inflated agent time (110 hours for one 2h22m run) and merged every wave into one. The script now skips those lines when it times an agent.

### Tokens and cost per model, by kind of token *(after 17 December)*

The pipeline runs two models on purpose: Sonnet for planning, building, review and resolution, Haiku for merging, the preflight check and cleanup. The report shows both models' tokens and, for each, what its input, cache writes, cache reads and output cost. On the five Go and Postgres batches (129 issues, $139.56) Sonnet took 99% of the cost and Haiku $0.94, and cache writes were about half of Sonnet's share: 29M written tokens cost $72, more than the $34 for 344M read tokens. That is where to look for savings, not at the merge model.

Messages Claude Code writes itself, with the model `<synthetic>` (an API error, for example), are skipped: no request was made, and they showed up as an empty model row.

### Lanes keyed by batch *(after 17 December)*

The first report over all five batches added up every batch's lane A into one lane, and so on, which showed $4.50 per merged issue instead of $1.08. Lanes are now keyed by batch when a report covers more than one.

## Not verified yet

- The prices. They are the API list prices as of December 2026, kept in one table at the top of the script; Opus 5.5's cache-read price was not checked against Anthropic's pricing page.
- Runs started through hand-written wrapper scripts that return their own result format: the script still counts their agents and waves, but finds no lane statuses.

It was checked against the two ontology batches, where it matched the hand analysis within a few cents, once the corrected Haiku 5.5 price is applied to both.
