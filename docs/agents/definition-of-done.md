# Definition of done

## Gate
Commands that must pass before merging, in order:
- `node tests/issue-pipeline.test.mjs workflows/issue-pipeline.js`
- `node tests/run-stats.test.mjs`
- `claude plugin validate .`

## Slow checks
Part of the gate, but take more than about five minutes:
- None

## After push
Checked on CI or in a pull request, not locally:
- Update an installed copy from GitHub (`claude plugin marketplace update engineering-workflow`, then `claude plugin update engineering-workflow@engineering-workflow`), start a new session, and check that every workflow and skill appears as `/engineering-workflow:<name>`.

## Rules
- Change a workflow or skill together with its `docs/<name>.md`: the decision, the reason, and what is not verified yet.
- Give new workflow logic, and any script a skill bundles, a test in `tests/<name>.test.mjs`; for a workflow, one that fails on the previous script and passes on the new one.
- Keep `export const meta` as the first statement of a workflow, with literal values only.
- For a new workflow or skill, add a row to the README table and a section to `docs/article.md`; for a new workflow or bundled script, also add its test command to the Gate above.
- Keep `docs/article.md` current: when a workflow or skill changes, update its section there, and any step, decision, cost figure, pro or con, or unproven item the change affects. A new real run's measured numbers go into its cost table.
- Keep `version` out of `.claude-plugin/plugin.json`, so installs follow commits; the validator's version warning is expected.
