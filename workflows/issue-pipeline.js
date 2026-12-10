export const meta = {
  name: 'issue-pipeline',
  description: 'Run GitHub issues through tests-first builds and independent reviews in parallel lanes, then merge them locally. Two runs: first with args {issues: [numbers]} (or {label} or {milestone}) to get a lane plan to show the user; then, once the user approves it, with args {plan} set to that plan to build, review and merge. Never pushes or closes issues.',
}

const MODEL = 'sonnet'
const MAX_PARALLEL_LANES = 4 // each lane runs the test suite; more at once just fights over the CPU
const MAX_FIX_ROUNDS = 2

const str = { type: 'string' }
const strs = { type: 'array', items: str }

const PLAN_SCHEMA = {
  type: 'object',
  required: ['base', 'test_commands', 'lanes', 'left_out'],
  properties: {
    base: str,
    test_commands: str,
    lanes: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'issues', 'files', 'blocked_by_lanes', 'docs_only'],
        properties: {
          id: str,
          issues: {
            type: 'array',
            items: {
              type: 'object',
              required: ['number', 'title', 'what_to_build', 'criteria'],
              properties: { number: { type: 'integer' }, title: str, what_to_build: str, criteria: strs },
            },
          },
          files: strs,
          blocked_by_lanes: strs,
          docs_only: { type: 'boolean' },
        },
      },
    },
    left_out: {
      type: 'array',
      items: { type: 'object', required: ['number', 'reason'], properties: { number: { type: 'integer' }, reason: str } },
    },
  },
}

const BUILD_SCHEMA = {
  type: 'object',
  required: ['status', 'branch', 'worktree', 'commits', 'tests', 'notes'],
  properties: {
    status: { type: 'string', enum: ['done', 'stopped'] },
    branch: str,
    worktree: str,
    commits: strs,
    tests: str,
    notes: str,
  },
}

const REVIEW_SCHEMA = {
  type: 'object',
  required: ['verdict', 'findings'],
  properties: { verdict: { type: 'string', enum: ['PASS', 'FIX'] }, findings: strs },
}

const MERGE_SCHEMA = {
  type: 'object',
  required: ['merged', 'failed'],
  properties: {
    merged: strs,
    failed: { type: 'array', items: { type: 'object', required: ['lane', 'reason'], properties: { lane: str, reason: str } } },
  },
}

const A = args || {}

// ---------- First run: plan ----------

if (!A.plan) {
  const which = A.issues ? `issues ${A.issues.map(n => '#' + n).join(', ')}`
    : A.label ? `the open issues labelled "${A.label}"`
    : A.milestone ? `the open issues in milestone "${A.milestone}"`
    : null
  if (!which) return { error: 'Give args {issues: [numbers]}, {label} or {milestone}.' }

  const plan = await agent(
    `Plan an issue pipeline run for ${which} in this repository. Change nothing: read only.

1. Read each issue with \`gh issue view <n> --json number,title,body,labels,state\` (for a label or milestone, list them first with \`gh issue list\`).
   - What to build: the "## What to build" section, or a one-paragraph summary of the body if there is none.
   - Acceptance criteria: the checklist under "## Acceptance criteria".
   - Blocked by: issue numbers under "## Blocked by"; if there is no such section, try \`gh api repos/{owner}/{repo}/issues/<n>/dependencies/blocked_by --jq '.[].number'\`, and if that fails treat it as unblocked.
   - Docs-only: the change touches only docs, comments or text, no behaviour.
2. Leave an issue out, with the reason, if it is closed, has no acceptance criteria and isn't docs-only, or is blocked by an open issue outside this batch.
3. For each remaining issue, find the files it will likely touch by searching the code.
4. Group the issues into lanes, ids "A", "B", "C", …:
   - Issues that touch the same files share a lane, ordered blockers first.
   - Bundle tiny related issues into one lane: a lane should be one change a reviewer can read in about five minutes.
   - Different lanes must not touch the same files.
   - blocked_by_lanes lists the lanes holding issues that block this lane's issues.
5. base: the current branch (\`git branch --show-current\`). test_commands: how this repo runs its tests (check CLAUDE.md, the README and CI config), including any slow suite to run only once at the end.`,
    { label: 'planner', phase: 'Plan', model: MODEL, effort: 'high', schema: PLAN_SCHEMA },
  )
  if (!plan) return { error: 'The planner stopped without a plan.' }
  return {
    mode: 'plan',
    plan,
    next: 'Show the user the lanes as one table (lane, issues, files, blocked by, docs-only) and the left-out issues with reasons. If they approve, run issue-pipeline again with args {plan: <this plan object, with any changes they asked for>}. That run builds, reviews and merges every lane into the local base branch; it never pushes or closes issues.',
  }
}

// ---------- Second run: build, review, merge ----------

const plan = A.plan
const base = plan.base

function issuesText(lane) {
  return lane.issues.map(i =>
    `#${i.number} ${i.title}\nWhat to build: ${i.what_to_build}\nAcceptance criteria:\n${i.criteria.map(c => '- ' + c).join('\n') || '- (docs-only)'}`,
  ).join('\n\n')
}

const REPORT = 'Report in the structured format only: no diffs, no logs.'

async function runLane(lane) {
  const brief = `Lane ${lane.id}. Base branch: ${base}. Test commands: ${plan.test_commands}\nLikely files: ${lane.files.join(', ')}\n\n${issuesText(lane)}`

  const build = await agent(
    `You implement the GitHub issues below, test-first, in this worktree, one issue at a time in the order given.
If the worktree is on a detached HEAD, first create the branch lane-${lane.id}.

1. Read only what the issues need: CLAUDE.md, then the likely files. Search before opening whole files.
2. ${lane.docs_only ? 'This lane is docs-only: skip tests.' : 'Turn each acceptance criterion into a test. Run them and confirm they fail for the expected reason, not a compile or setup error. Commit: `test: <issue title> (#n)`.'}
3. Make the smallest change that ${lane.docs_only ? 'does what the issues ask' : 'makes those tests pass. Do not change or delete the tests from step 2; they are the agreed spec. If one is wrong, stop and set status "stopped" with the reason'}. Commit: \`<type>: <issue title> (#n)\`.
4. ${lane.docs_only ? 'Check links and examples you touched.' : 'Run the package tests, then the full suite once. Run any slow suite once, at the end.'}

In your report: status "done" or "stopped", the branch, the worktree's absolute path, commit subjects, test commands with pass/fail counts, and in notes anything you couldn't do or did differently from the issues. ${REPORT}

${brief}`,
    { label: `build ${lane.id}`, phase: 'Build', model: MODEL, effort: 'high', isolation: 'worktree', schema: BUILD_SCHEMA },
  )
  if (!build || build.status !== 'done') return { lane: lane.id, status: 'stopped', reason: build ? build.notes : 'the builder stopped' }

  const reviewBrief = `Worktree: ${build.worktree} (cd there for every command and use absolute paths). Branch: ${build.branch}. Base: ${base}.
Builder's report: commits ${build.commits.join('; ')}. Tests: ${build.tests}. Notes: ${build.notes}

${issuesText(lane)}`

  let review = await agent(
    `You review one branch against the GitHub issues it implements. You never edit files: you are the independent second look.

1. Read the issues and \`git diff ${base}...${build.branch}\`. Open other files only where the diff needs context.
2. Check that every acceptance criterion is met and has a test that would fail without the change; that nothing was built the issues don't ask for; and that edge cases, error handling and existing callers are covered.
3. Run only targeted tests for what you doubt. The builder already ran the full suite; rerun a slow suite only if the diff touches what it measures.

Verdict PASS or FIX. Each finding: file:line and the change needed. No praise, no summary. ${REPORT}

${reviewBrief}`,
    { label: `review ${lane.id}`, phase: 'Review', model: MODEL, effort: 'high', schema: REVIEW_SCHEMA },
  )

  for (let round = 1; review && review.verdict === 'FIX' && round <= MAX_FIX_ROUNDS; round++) {
    const findings = review.findings.map((f, n) => `${n + 1}. ${f}`).join('\n')
    const fix = await agent(
      `You continue lane ${lane.id}. Work in ${build.worktree} on branch ${build.branch} (cd there for every command). A reviewer found the problems below. Fix them as new commits (never amend), rerun the affected tests, and report. Do not change the agreed tests unless a finding says one is wrong. ${REPORT}

Findings:
${findings}

${issuesText(lane)}`,
      { label: `fix ${lane.id} (${round})`, phase: 'Build', model: MODEL, effort: 'high', schema: BUILD_SCHEMA },
    )
    if (!fix || fix.status !== 'done') return { lane: lane.id, status: 'stopped', reason: fix ? fix.notes : 'the fix stopped' }
    review = await agent(
      `Recheck lane ${lane.id}. Work in ${build.worktree} (cd there for every command). Check only whether these earlier findings are fixed by the new commits (${fix.commits.join('; ')}), and whether the fixes broke anything nearby. Do not review the rest again. Verdict PASS or FIX, with any finding still open. ${REPORT}

Earlier findings:
${findings}`,
      { label: `recheck ${lane.id} (${round})`, phase: 'Review', model: MODEL, effort: 'high', schema: REVIEW_SCHEMA },
    )
  }

  if (!review) return { lane: lane.id, status: 'stopped', reason: 'the reviewer stopped' }
  if (review.verdict !== 'PASS') return { lane: lane.id, status: 'stopped', reason: `still failing review after ${MAX_FIX_ROUNDS} fix rounds: ${review.findings.join(' | ')}` }
  return { lane: lane.id, status: 'ready', branch: build.branch, worktree: build.worktree, commits: build.commits }
}

// Lanes run in waves: a lane starts once every lane it is blocked by has merged.
const byId = Object.fromEntries(plan.lanes.map(l => [l.id, l]))
const results = {}
const merged = new Set()
let pending = plan.lanes.map(l => l.id)
let wave = 0

while (pending.length) {
  const ready = pending.filter(id => byId[id].blocked_by_lanes.every(b => merged.has(b)))
  const blocked = pending.filter(id => byId[id].blocked_by_lanes.some(b => b in results && !merged.has(b)))
  for (const id of blocked) results[id] = { lane: id, status: 'skipped', reason: 'a lane it depends on did not merge' }
  const runnable = ready.filter(id => !(id in results))
  if (!runnable.length) {
    for (const id of pending.filter(id => !(id in results))) results[id] = { lane: id, status: 'skipped', reason: 'blocked by a lane that never became ready (check blocked_by_lanes for a cycle)' }
    break
  }
  wave++
  log(`Wave ${wave}: lanes ${runnable.join(', ')}`)

  const outcomes = []
  for (let i = 0; i < runnable.length; i += MAX_PARALLEL_LANES) {
    const group = runnable.slice(i, i + MAX_PARALLEL_LANES)
    outcomes.push(...await Promise.all(group.map(id => runLane(byId[id]))))
  }
  for (const o of outcomes) results[o.lane] = o

  const toMerge = outcomes.filter(o => o.status === 'ready')
  if (toMerge.length) {
    const m = await agent(
      `Merge these finished lanes into ${base} in this checkout, one at a time, in this order. Never push.

${toMerge.map(o => `- lane ${o.lane}: branch ${o.branch}, worktree ${o.worktree}`).join('\n')}

For each lane:
1. In its worktree: \`git rebase ${base}\`, then run the tests (${plan.test_commands}). If the rebase conflicts, run \`git rebase --abort\`; if tests fail, stop there. Either way, leave that lane unmerged with the reason and go on to the next one.
2. In this checkout, on ${base}: \`git merge --no-ff <branch>\`.
3. \`git worktree remove <worktree>\` and \`git branch -d <branch>\`.

Report the lane ids you merged and, for the rest, why not. ${REPORT}`,
      { label: `merge wave ${wave}`, phase: 'Merge', model: MODEL, effort: 'medium', schema: MERGE_SCHEMA },
    )
    const failed = Object.fromEntries(((m && m.failed) || []).map(f => [f.lane, f.reason]))
    for (const o of toMerge) {
      if (m && m.merged.includes(o.lane)) { merged.add(o.lane); o.status = 'merged' }
      else { o.status = 'not merged'; o.reason = failed[o.lane] || (m ? 'the merge agent did not report it' : 'the merge agent stopped') }
    }
  }
  pending = pending.filter(id => !(id in results))
}

return {
  mode: 'run',
  base,
  lanes: plan.lanes.map(l => ({ ...results[l.id], issues: l.issues.map(i => i.number) })),
  next: 'Summarise per lane for the user: issues, status, and the reason for anything not merged. Then ask once before pushing and closing the merged issues; never close or edit a parent issue.',
}
