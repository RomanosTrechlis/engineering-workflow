export const meta = {
  name: 'issue-pipeline',
  description: 'Run GitHub issues through tests-first builds and independent reviews in parallel lanes, then merge them locally, resolving merge conflicts on the way. Start it from the repository root, after /engineering-workflow:setup-repo has prepared the repo once. Two runs: first with args {issues: [numbers]} (or {label} or {milestone}) to get a lane plan and any warnings to show the user; then, once the user approves it, with args {plan} set to that plan to build, review and merge. Never pushes or closes issues.',
}

const MODEL = 'sonnet'
const GATE_MODEL = 'haiku' // the gate agent mostly waits on long test runs; keep the context it re-sends small and cheap
const MAX_PARALLEL_LANES = 4 // lanes share one machine's CPU for builds and tests
const MAX_FIX_ROUNDS = 2

const str = { type: 'string' }
const strs = { type: 'array', items: str }

const PLAN_SCHEMA = {
  type: 'object',
  required: ['repo_root', 'base', 'targeted_tests', 'quick_checks', 'full_gate', 'done_rules', 'warnings', 'lanes', 'left_out'],
  properties: {
    repo_root: str,
    base: str,
    targeted_tests: str,
    quick_checks: str,
    full_gate: str,
    done_rules: strs,
    warnings: strs,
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
              required: ['number', 'title', 'what_to_build', 'criteria', 'out_of_scope', 'after_push'],
              properties: { number: { type: 'integer' }, title: str, what_to_build: str, criteria: strs, out_of_scope: strs, after_push: strs },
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

// A lane's reviews also say, criterion by criterion, whether it is met: after the push, Claude ticks
// the confirmed ones in the issue's own checklist.
const LANE_REVIEW_SCHEMA = {
  type: 'object',
  required: ['verdict', 'findings', 'criteria'],
  properties: {
    ...REVIEW_SCHEMA.properties,
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        required: ['issue', 'criterion', 'met', 'evidence'],
        properties: { issue: { type: 'integer' }, criterion: str, met: { type: 'boolean' }, evidence: str },
      },
    },
  },
}

const MERGE_SCHEMA = {
  type: 'object',
  required: ['merged', 'failed'],
  properties: {
    merged: strs,
    failed: { type: 'array', items: { type: 'object', required: ['lane', 'reason'], properties: { lane: str, reason: str } } },
  },
}

const RESOLVE_SCHEMA = {
  type: 'object',
  required: ['status', 'worktree', 'commit', 'tests', 'notes'],
  properties: { status: { type: 'string', enum: ['done', 'stopped'] }, worktree: str, commit: str, tests: str, notes: str },
}

const RESOLVE_WAVE_SCHEMA = {
  type: 'object',
  required: ['status', 'worktree', 'commit', 'merged', 'stopped', 'tests', 'notes'],
  properties: {
    ...RESOLVE_SCHEMA.properties,
    merged: strs,
    stopped: { type: 'array', items: { type: 'object', required: ['lane', 'reason'], properties: { lane: str, reason: str } } },
  },
}

const LAND_SCHEMA = { type: 'object', required: ['merged', 'notes'], properties: { merged: { type: 'boolean' }, notes: str } }

const REPLAN_SCHEMA = {
  type: 'object',
  required: ['lanes', 'warnings'],
  properties: {
    lanes: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'issues', 'files', 'blocked_by_lanes', 'docs_only'],
        properties: { id: str, issues: { type: 'array', items: { type: 'integer' } }, files: strs, blocked_by_lanes: strs, docs_only: { type: 'boolean' } },
      },
    },
    warnings: strs,
  },
}

// Shared by the planner and the replan step.
const LANE_RULES = `- Issues that change the same code share a lane, ordered blockers first.
- Bundle tiny related issues into one lane: a lane should be one change a reviewer can read in about five minutes.
- Bundle docs-only issues too: put up to four docs-only issues that block nothing in this batch into one lane, grouped by topic, even when they edit different files. Give a docs page its own lane only when it is large. Every lane starts a builder and a reviewer, and often a fix and a recheck, each costing about 77k tokens before it reads a file.
- blocked_by_lanes lists the lanes holding issues that block this lane's issues, and any lane that rewrites the same functions or types, so the two never run side by side.
- Lanes that only add entries to the same list, registry, command table or test fixture list may run in parallel: the run resolves those merge conflicts. Don't chain lanes for that, because every link in the chain costs a wave.
- Lanes that change the existing text of the same docs page, rather than only adding a new section, table row or list item, share a lane or are chained: sentences added to the same paragraph conflict, and every conflict costs a resolution with a full gate run.
- When lanes that run side by side each add a numbered file, such as a database migration or an ADR, give each lane its own numbers: put the exact new file names in its files, counting on from the highest number in the code now.`

const REPORT = 'Report in the structured format only: no diffs, no logs.'
const DENIED = 'If a command is denied by permissions, never rephrase it or route around it: stop and report the command.'
const NO_INSTALL = 'If a command needs a toolchain that is missing here (a JDK, an SDK, a compiler, a service), stop at once and report it. Never install toolchains or move to another environment such as WSL or Docker: that is the user\'s call.'
const ENV_RETRY = 'If the gate fails because something in the environment did not start or could not be reached (a container, a database, a service, the network) rather than on a test assertion, run it once more before treating it as a failure.'
const WAITING = 'When a command runs for minutes, wait for it with one blocking command per check, for as long as your tool allows, instead of short polls: every check after a few idle minutes re-sends your whole context.'

// An agent that ends with no result (an API or sign-in error, or no worktree) gets one more try.
async function call(prompt, opts) {
  const first = await agent(prompt, opts)
  if (first != null) return first
  log(`${opts.label} ended without a result; trying once more`)
  return agent(prompt, { ...opts, label: `${opts.label} (retry)` })
}

const A = args || {}

// ---------- First run: plan ----------

if (!A.plan) {
  const which = A.issues ? `issues ${A.issues.map(n => '#' + n).join(', ')}`
    : A.label ? `the open issues labelled "${A.label}"`
    : A.milestone ? `the open issues in milestone "${A.milestone}"`
    : null
  if (!which) return { error: 'Give args {issues: [numbers]}, {label} or {milestone}.' }

  const plan = await call(
    `Plan an issue pipeline run for ${which}. Change nothing: read only.

0. Before anything else, and without changing directory, run \`git rev-parse --show-toplevel\` and \`pwd\`. If this isn't a git repository, or the directory you started in isn't its top level, set repo_root to "" and stop: the build run makes its worktrees in the session's folder, so anywhere else it fails or waits for a trust prompt. Never cd elsewhere to look for the repository. Otherwise set repo_root to that path.
1. Read each issue with \`gh issue view <n> --json number,title,body,labels,state,comments\` (for a label or milestone, list them first with \`gh issue list\`).
   - If a comment starts with "## Agent Brief" (written by triage), the newest such comment is the contract: take What to build from its desired behaviour, the acceptance criteria and the out-of-scope list from it. The body is background.
   - Otherwise use the body. What to build: the "## What to build" section, or a one-paragraph summary of the body. Acceptance criteria: the checklist under "## Acceptance criteria" (or "## Done when"). Out of scope: an "Out of scope" list, if any.
   - after_push: move every criterion that can only be checked on CI, in a pull request, on another operating system or after a release out of the criteria and into after_push. Also add the definition of done's after-push checks (step 6) that apply to the issue.
   - Blocked by: issue numbers under "## Blocked by"; if there is no such section, try \`gh api repos/{owner}/{repo}/issues/<n>/dependencies/blocked_by --jq '.[].number'\`, and if that fails treat it as unblocked.
   - Docs-only: the change touches only docs, comments or text, no behaviour.
2. Leave an issue out, with the reason, if it is closed, has no acceptance criteria and isn't docs-only, is blocked by an open issue outside this batch, or carries the triage label needs-triage, needs-info, ready-for-human or wontfix. If an issue has no ready-for-agent label, keep it but add a warning.
3. For each remaining issue, find the files it will likely touch by searching the code.
4. Group the issues into lanes, ids "A", "B", "C", …:
${LANE_RULES}
5. base: the current branch (\`git branch --show-current\`).
6. Tests and the definition of done. Find the definition of done: the "### Definition of done" entry in the "## Agent skills" section of CLAUDE.md or AGENTS.md names the file; without that entry, try docs/agents/definition-of-done.md. If the file exists, it is authoritative: full_gate is its "## Gate" commands followed by its "## Slow checks" commands, the after-push checks are its "## After push" items, and done_rules are its "## Rules". Otherwise work these out from CLAUDE.md, the README and CI config, set done_rules to [], and add a warning that the repo has no definition of done and that /engineering-workflow:setup-repo writes one.
   - targeted_tests: how to run only the tests for one module, class or test name. Builders use this.
   - quick_checks: the commands of the full gate that check without running a test suite, such as formatting, vet, lint, and word or reference checks, each taking seconds or a minute. Builders run them, so a lane fails one in its own worktree instead of at the merge. "" if there are none.
   - full_gate: the full check this repo requires before merging (full test suite, lint, slow suites). It runs once per wave.
   Commands only: no preconditions in these fields.
7. warnings: everything the user must know or do before the build run, such as the local base branch being behind its remote, open pull requests that overlap a lane, repo rules this pipeline bends (for example local merges instead of pull requests), or a missing toolchain. Check that the targeted test command can run here at all. If \`git check-ignore -q .claude/worktrees/x\` fails, warn that the repo isn't set up for pipeline runs and that /engineering-workflow:setup-repo prepares it.`,
    { label: 'planner', phase: 'Plan', model: MODEL, effort: 'high', schema: PLAN_SCHEMA },
  )
  if (!plan) return { error: 'The planner stopped without a plan.' }
  if (!plan.repo_root) return { error: 'Not started from the root of a git repository. Start the session in the repository root and plan again.' }
  return {
    mode: 'plan',
    plan,
    next: 'First show the user the warnings and help settle them; if one says the repo is not set up, offer to run /engineering-workflow:setup-repo before building. Then show the lanes as one table (lane, issues, files, blocked by, docs-only), the left-out issues with reasons, and that the run replans the remaining lanes before each wave, from the code merged so far. If the user approves, run issue-pipeline again by name with args {plan: <this plan object, with any changes they asked for>}. If the plan is too large to type out reliably, generate a wrapper script from this run\'s output file instead, so nothing is retyped: `export const meta = { name: \'issue-pipeline-build\', description: \'Runs issue-pipeline with the approved plan\' }` on its first line, then `return await workflow(\'engineering-workflow:issue-pipeline\', { plan: <the plan> })`. Never copy this script itself, because a copy misses plugin fixes. That run builds, reviews, resolves merge conflicts and merges every lane into the local base branch without needing the user; it never pushes or closes issues.',
  }
}

// ---------- Second run: build, review, merge ----------

const plan = A.plan
if (!plan.repo_root || !plan.full_gate || !plan.targeted_tests || !Array.isArray(plan.done_rules)) {
  return { error: 'This plan is missing fields that the build run needs (repo_root, full_gate, targeted_tests or done_rules), so it comes from an older version of the workflow. Plan again.' }
}
const base = plan.base
const root = plan.repo_root

const list = xs => (xs || []).map(x => '- ' + x).join('\n')
const doneRules = plan.done_rules.length ? `\nThis repo's definition of done also requires:\n${list(plan.done_rules)}` : ''

function issuesText(lane, withRules = true) {
  return lane.issues.map(i => [
    `#${i.number} ${i.title}`,
    `What to build: ${i.what_to_build}`,
    `Acceptance criteria:\n${list(i.criteria) || '- (docs-only)'}`,
    i.out_of_scope && i.out_of_scope.length ? `Out of scope (do not change):\n${list(i.out_of_scope)}` : '',
    i.after_push && i.after_push.length ? `Checked after push, not here (do not write tests for these):\n${list(i.after_push)}` : '',
  ].filter(Boolean).join('\n')).join('\n\n') + (withRules ? doneRules : '')
}

const closes = lane => lane.issues.map(i => `Closes #${i.number}`).join('\n')
const quick = plan.quick_checks ? ` Then run the quick checks, and fix what they find: ${plan.quick_checks}` : ''
// The commit the full gate last passed on. A run whose base is still that commit skips the preflight gate.
const GATE_MARK = `${root}/.claude/worktrees/gate-passed`

async function runLane(lane) {
  const branch = `lane-${lane.id}`
  const brief = `Lane ${lane.id}. Base branch: ${base}. Targeted tests: ${plan.targeted_tests}\nLikely files: ${lane.files.join(', ')}\n\n${issuesText(lane)}`

  const build = await call(
    `You implement the GitHub issues below, test-first, in this worktree, one issue at a time in the order given.

0. This worktree may have been created from another commit. Start the lane from the local base: \`git switch -c ${branch} ${base}\` (if ${branch} already exists, switch to it and rebase it on ${base}). Delete the branch this worktree was created on, which is now unused: \`git branch -d @{-1}\` (ignore it if that fails). Then check that the targeted test command runs at all here, on one small existing test. ${NO_INSTALL}
1. Read only what the issues need: CLAUDE.md, then the likely files. Search before opening whole files. If the likely files name new numbered files, such as migrations, use exactly those names: lanes running beside this one use the next numbers.
2. ${lane.docs_only ? 'This lane is docs-only: skip tests.' : 'Turn each acceptance criterion into a test. Run them and confirm they fail for the expected reason, not a compile or setup error. Commit: `test: <issue title> (#n)`.'}
3. Make the smallest change that ${lane.docs_only ? 'does what the issues ask' : 'makes those tests pass. Never change or delete a test from step 2 to make the code pass: they are the agreed spec. If one turns out to be wrong (it contradicts the issue, the spec or behaviour that existed before this lane), correct it in its own commit, \`test: correct <what> (#n)\`, and say in notes what was wrong. Never weaken what a criterion asks; if a criterion itself is wrong, stop and set status "stopped" with the reason'}. Commit: \`<type>: <issue title> (#n)\`. End the message of the commit that completes each issue with a line \`Closes #n\`, so the issue closes when the commit reaches the default branch.
4. ${lane.docs_only ? 'Check links and examples you touched.' : 'Run the targeted tests for every module you changed. Do not run the full gate or slow suites: the merge step runs them once for the whole wave.'}${quick} ${WAITING}

In your report: status "done" or "stopped", the branch (${branch}), the worktree's absolute path, commit subjects, test commands with pass/fail counts, and in notes anything you couldn't do or did differently from the issues. ${REPORT}

${brief}`,
    { label: `build ${lane.id}`, phase: 'Build', model: MODEL, effort: 'high', isolation: 'worktree', schema: BUILD_SCHEMA },
  )
  if (!build || build.status !== 'done') return { lane: lane.id, status: 'stopped', reason: build ? build.notes : 'the builder ended without a result twice: an API or sign-in error, or no worktree could be made (see its log)' }

  const reviewBrief = `Worktree: ${build.worktree} (cd there for every command and use absolute paths). Branch: ${build.branch}. Base: ${base}. Targeted tests: ${plan.targeted_tests}
Builder's report: commits ${build.commits.join('; ')}. Tests: ${build.tests}. Notes: ${build.notes}

${issuesText(lane)}`

  let review = await call(
    `You review one branch against the GitHub issues it implements. You never edit files: you are the independent second look.

1. Read the issues and \`git diff ${base}...${build.branch}\`. Open other files only where the diff needs context.
2. Check that every acceptance criterion is met and has a test that would fail without the change; that nothing was built the issues don't ask for and nothing listed as out of scope was changed; that the definition of done's rules are followed; that any \`test: correct\` commit is backed by the issue and weakens no criterion; that each issue's completing commit ends with \`Closes #n\`; and that edge cases, error handling and existing callers are covered.
3. Run only targeted tests for what you doubt. The full gate runs later, once per wave. ${NO_INSTALL}

Verdict PASS or FIX. Each finding: file:line and the change needed. No praise, no summary. Also report every acceptance criterion of every issue, worded as in the issue: met or not, and the evidence, such as the test that checks it. ${REPORT}

${reviewBrief}`,
    { label: `review ${lane.id}`, phase: 'Review', model: MODEL, effort: 'high', schema: LANE_REVIEW_SCHEMA },
  )

  for (let round = 1; review && review.verdict === 'FIX' && round <= MAX_FIX_ROUNDS; round++) {
    const findings = review.findings.map((f, n) => `${n + 1}. ${f}`).join('\n')
    const fix = await call(
      `You continue lane ${lane.id}. Work in ${build.worktree} on branch ${build.branch} (cd there for every command). A reviewer found the problems below. Fix them as new commits (never amend) and rerun the targeted tests they touch.${quick} Do not change the agreed tests unless a finding says one is wrong. ${NO_INSTALL} ${WAITING} ${REPORT}

Findings:
${findings}

${issuesText(lane)}`,
      { label: `fix ${lane.id} (${round})`, phase: 'Build', model: MODEL, effort: 'high', schema: BUILD_SCHEMA },
    )
    if (!fix || fix.status !== 'done') return { lane: lane.id, status: 'stopped', reason: fix ? fix.notes : 'the fix stopped' }
    review = await call(
      `Recheck lane ${lane.id}. Work in ${build.worktree} (cd there for every command). Check only whether these earlier findings are fixed by the new commits (${fix.commits.join('; ')}), and whether the fixes broke anything nearby. Do not review the rest again. Verdict PASS or FIX, with any finding still open. ${REPORT}

Earlier findings:
${findings}

Report every acceptance criterion again, met or not, with its evidence: keep the earlier review's answer for a criterion the fixes didn't touch, and check again those it found not met.
Earlier review's criteria:
${(review.criteria || []).map(c => `- #${c.issue} ${c.criterion}: ${c.met ? 'met' : 'not met'} (${c.evidence})`).join('\n')}`,
      { label: `recheck ${lane.id} (${round})`, phase: 'Review', model: MODEL, effort: 'high', schema: LANE_REVIEW_SCHEMA },
    )
  }

  if (!review) return { lane: lane.id, status: 'stopped', reason: 'the reviewer stopped' }
  if (review.verdict !== 'PASS') return { lane: lane.id, status: 'stopped', reason: `still failing review after ${MAX_FIX_ROUNDS} fix rounds: ${review.findings.join(' | ')}` }
  return { lane: lane.id, status: 'ready', branch: build.branch, worktree: build.worktree, commits: build.commits, criteria: review.criteria || [] }
}

// Lanes that passed review but failed to merge (a conflict, or a gate failure) go to one resolver
// together, which merges them in order onto the base and runs the full gate once. An independent
// check of the resolutions, with up to MAX_FIX_ROUNDS reworks, comes before they land. One gate run
// for all of them, where one resolution per lane ran it twice per lane: a gate run can take a quarter
// of an hour. Returns the lanes that landed, and why each other one did not.
async function resolveWave(failing) {
  const name = `resolve-wave-${wave}`
  const ids = failing.map(o => o.lane)
  const context = `Repository: ${root}. Base: ${base}. Targeted tests: ${plan.targeted_tests}
Full gate: ${plan.full_gate}

${failing.map(o => `Lane ${o.lane}:\n${issuesText(byId[o.lane], false)}`).join('\n\n')}${doneRules}`
  const fail = why => ({ landed: [], why: Object.fromEntries(ids.map(id => [id, why])) })
  const first = await call(
    `Merge the lanes below, which failed to merge, onto ${base} together. Never push and never move ${base}. ${DENIED}

1. In ${root}: if a ${name} worktree or branch is left from an earlier attempt, remove it (\`git worktree remove --force\`, \`git branch -D ${name}\`).
2. \`git worktree add "${root}/.claude/worktrees/${name}" -b ${name} ${base}\`, and work only there (cd there for every command).
3. Merge each lane in the order given with \`git -c merge.conflictStyle=diff3 merge --no-ff <branch>\` and the merge message given for it. Resolve every conflict so that the behaviour and tests of both sides survive: read what each side meant (git log, the issues) before choosing. Look also for conflicts git did not report, where both sides changed the same behaviour in different places. If a lane failed on the gate and not on a conflict, fix the cause in its merge. Never weaken a test. If you can't resolve a lane correctly, \`git merge --abort\`, report it as stopped with the reason, and go on with the next.
4. Then run the full gate once, on the result of all the merges, until it passes. ${ENV_RETRY} If a failure comes from one lane and you can't fix it correctly, rebuild ${name} from ${base} without that lane, report it as stopped, and run the gate again. ${WAITING} ${NO_INSTALL}

Report the worktree's absolute path, the last commit, the lanes merged there (bare ids, such as "C"), the lanes stopped with the reason, the gate result, and in notes each conflict and how you resolved it. Status "stopped" if no lane could be merged correctly. ${REPORT}

Lanes, in this order:
${failing.map(o => `- lane ${o.lane}: branch ${o.branch}, which passed review on its own. Why it did not merge: ${o.reason}. End its merge message with:\n${closes(byId[o.lane])}`).join('\n')}

${context}`,
    { label: `resolve wave ${wave}`, phase: 'Resolve', model: MODEL, effort: 'high', schema: RESOLVE_WAVE_SCHEMA },
  )
  if (!first || first.status !== 'done') return fail(first ? first.notes : 'the resolver stopped')
  const laneId = x => String(x).replace(/^lane[- ]/i, '')
  const resolved = ids.filter(id => (first.merged || []).map(laneId).includes(id))
  if (!resolved.length) return fail(first.notes || 'the resolver merged no lane')
  const stopped = Object.fromEntries((first.stopped || []).map(x => [laneId(x.lane), x.reason]))
  const branches = failing.filter(o => resolved.includes(o.lane)).map(o => o.branch)
  const worktree = first.worktree
  let head = first.commit
  let notes = first.notes
  let tests = first.tests
  let check
  for (let round = 0; ; round++) {
    check = await call(
      `Review the merge resolutions of lanes ${resolved.join(', ')}. You never edit files. Worktree: ${worktree} (cd there for every command). The resolver merged them onto ${base}, up to ${head}.
Check each merge commit (\`git log --merges --format=%H ${base}..${head}\`) with \`git show --remerge-diff <commit>\` and the diffs against both parents, and any commit the resolver added (\`git log --no-merges ${base}..${head} --not ${branches.join(' ')}\`): no behaviour, test or fixture of either side may be lost or weakened, each resolution must be correct, and the definition of done must be met.
The full gate already passed on ${head}: ${tests}. Don't run it again. Run the targeted tests for the code the conflicts and fixes touched.${quick} ${NO_INSTALL} ${WAITING}
Resolver's notes: ${notes}

Verdict PASS or FIX. Each finding: file:line and the change needed. ${REPORT}

${context}`,
      { label: `check merge wave ${wave}`, phase: 'Review', model: MODEL, effort: 'high', schema: REVIEW_SCHEMA },
    )
    if (!check || check.verdict === 'PASS' || round === MAX_FIX_ROUNDS) break
    const redo = await call(
      `Fix these review findings on the merge resolutions in ${worktree} (cd there for every command) as new commits, never amending, then run the full gate. Never push and never move ${base}. ${ENV_RETRY} ${DENIED} ${WAITING} ${REPORT}

Findings:
${check.findings.map((f, n) => `${n + 1}. ${f}`).join('\n')}

${context}`,
      { label: `redo merge wave ${wave} (${round + 1})`, phase: 'Resolve', model: MODEL, effort: 'high', schema: RESOLVE_SCHEMA },
    )
    if (!redo || redo.status !== 'done') return fail(redo ? redo.notes : 'the rework stopped')
    head = redo.commit
    tests = redo.tests
    notes = `${notes}\nRework: ${redo.notes}`
  }
  if (!check) return fail('the resolution reviewer stopped')
  if (check.verdict !== 'PASS') return fail(`the resolution still fails review: ${check.findings.join(' | ')}`)
  const land = await call(
    `In ${root}: check that ${base} is checked out and \`git status --porcelain --untracked-files=no\` is empty, then run \`git merge --ff-only ${name}\`. Never push and never force. If it succeeds, write the commit ${base} now points to into ${GATE_MARK} (\`git rev-parse HEAD > "${GATE_MARK}"\`), then remove the ${name} worktree and branch, and the worktrees (\`git worktree remove\`) and branches (\`git branch -d\`) of the merged lanes: ${failing.filter(o => resolved.includes(o.lane)).map(o => `${o.branch} in ${o.worktree}`).join(', ')}. ${DENIED} Report whether ${base} now contains ${head}. ${REPORT}`,
    { label: `land wave ${wave}`, phase: 'Merge', model: GATE_MODEL, effort: 'medium', schema: LAND_SCHEMA },
  )
  if (!land || !land.merged) return fail(land ? land.notes : 'the landing agent stopped')
  return { landed: resolved, why: Object.fromEntries(ids.filter(id => !resolved.includes(id)).map(id => [id, stopped[id] || 'the resolver did not merge it'])) }
}

// Before building anything: a lane can only merge if the checkout is clean and the gate passes on
// the base, so check both first, instead of finding out after hours of building.
const PREFLIGHT_SCHEMA = { type: 'object', required: ['ok', 'reason'], properties: { ok: { type: 'boolean' }, reason: str } }
const pre = await call(
  `Check that this pipeline run can merge, before anything is built. Repository: ${root}. Base: ${base}. Never push, never change ${base}, never install anything. ${DENIED}

1. In ${root}: check that ${base} is checked out and \`git status --porcelain --untracked-files=no\` is empty (untracked files don't matter). If not, stop: ok false, naming the changed files.
2. If ${GATE_MARK} exists and holds the commit ${base} points to (\`git rev-parse ${base}\`), the full gate already passed on exactly this code: skip steps 3 and 4, ok true, and say in reason that the gate was skipped.
3. Make a worktree of ${base}: \`git worktree add --detach "${root}/.claude/worktrees/preflight" ${base}\`, after removing a leftover one with \`git worktree remove --force\`. Run the full gate there: ${plan.full_gate}
   ${ENV_RETRY} ${WAITING}
4. Remove the worktree. If the gate passed, write that commit into ${GATE_MARK}.

ok true if the checkout was clean and the gate passed or was skipped. Otherwise ok false, and in reason what failed: the changed files, or the failing command with its first error lines and whether a toolchain or service is missing or tests fail. ${REPORT}`,
  { label: 'preflight', phase: 'Plan', model: GATE_MODEL, effort: 'medium', schema: PREFLIGHT_SCHEMA },
)
if (!pre || !pre.ok) {
  return {
    mode: 'run',
    base,
    lanes: [],
    error: `Nothing was built: ${pre ? pre.reason : 'the preflight check ended without a result'}`,
    remaining_plan: { ...plan, warnings: [], left_out: [] },
    next: 'Tell the user why the run did not start and what to fix: commit or stash the changed files, install the missing toolchain or service, or fix the gate on the base. Once it is fixed, run issue-pipeline again with args {plan: remaining_plan}, through a generated wrapper if it is too large to type.',
  }
}

// Lanes run in waves: a lane starts once every lane it is blocked by has merged.
let lanes = plan.lanes
let byId = Object.fromEntries(lanes.map(l => [l.id, l]))
const results = {}
const merged = new Set()
const replanWarnings = []
let wave = 0

// The plan guessed which files each lane touches. After every wave that merged something, a look at
// the real code regroups the lanes that haven't run: lanes that would collide (the same new files,
// the same migration number) get chained, bundled or numbered apart. Same issues, so no approval.
async function replan() {
  const done = lanes.filter(l => l.id in results)
  const rest = lanes.filter(l => !(l.id in results))
  if (!rest.length) return
  const r = await call(
    `Replan the rest of an issue pipeline run. Change nothing: read only. Repository: ${root}. Base: ${base}.
The plan guessed which files each lane touches, and lanes have merged into ${base} since: look at what they changed (\`git log --stat\` on ${base}) and search the code to find the files each remaining issue will really touch. Lanes that would run side by side must not collide: chain or bundle lanes that would edit the same new code, and number new numbered files apart.

Finished lanes (blocked_by_lanes may name them; don't reuse their ids): ${done.map(l => `${l.id} (${results[l.id].status}): ${l.issues.map(i => '#' + i.number).join(', ')}`).join('; ')}

Remaining lanes, as planned:
${rest.map(l => `- ${l.id}, blocked by [${l.blocked_by_lanes.join(', ')}], files ${l.files.join(', ')}\n${l.issues.map(i => `  #${i.number} ${i.title}: ${i.what_to_build}`).join('\n')}`).join('\n')}

Regroup the remaining issues into lanes, each issue exactly once and in blocker-first order inside its lane, by these rules:
${LANE_RULES}
Return each lane's id, issue numbers, files, blocked_by_lanes and docs_only, and a warning for anything the plan got wrong. ${REPORT}`,
    { label: 'replan', phase: 'Plan', model: MODEL, effort: 'high', schema: REPLAN_SCHEMA },
  )
  const issueBy = Object.fromEntries(rest.flatMap(l => l.issues).map(i => [i.number, i]))
  const ids = r ? r.lanes.map(l => l.id) : []
  const nums = r ? r.lanes.flatMap(l => l.issues) : []
  const known = new Set([...done.map(l => l.id), ...ids])
  const valid = r && ids.length && new Set(ids).size === ids.length && ids.every(id => !(id in results))
    && nums.length === Object.keys(issueBy).length && new Set(nums).size === nums.length && nums.every(n => n in issueBy)
    && r.lanes.every(l => l.blocked_by_lanes.every(b => known.has(b) && b !== l.id))
  if (!valid) {
    log('Replan skipped: its lanes did not cover the remaining issues exactly once, so the original lanes stay.')
    return
  }
  lanes = [...done, ...r.lanes.map(l => ({ id: l.id, issues: l.issues.map(n => issueBy[n]), files: l.files, blocked_by_lanes: l.blocked_by_lanes, docs_only: l.docs_only }))]
  byId = Object.fromEntries(lanes.map(l => [l.id, l]))
  replanWarnings.push(...r.warnings)
  log(`Replanned: ${r.lanes.map(l => `${l.id} [${l.issues.map(n => '#' + n).join(' ')}]`).join(', ')}`)
}

const pendingIds = () => lanes.map(l => l.id).filter(id => !(id in results))

while (pendingIds().length) {
  // Skip every lane behind one that did not merge, however far down the chain.
  for (let grew = true; grew;) {
    grew = false
    for (const id of pendingIds()) {
      const bad = byId[id].blocked_by_lanes.find(b => b in results && !merged.has(b))
      if (bad) { results[id] = { lane: id, status: 'skipped', reason: `waits for lane ${bad}, which did not merge` }; grew = true }
    }
  }
  const runnable = pendingIds().filter(id => byId[id].blocked_by_lanes.every(b => merged.has(b)))
  if (!runnable.length) {
    for (const id of pendingIds()) results[id] = { lane: id, status: 'skipped', reason: 'blocked by a lane that never became ready (check blocked_by_lanes for a cycle)' }
    break
  }
  wave++
  log(`Wave ${wave}: lanes ${runnable.join(', ')}`)

  // A pool: the next lane starts as soon as any running lane finishes, not when a whole group has.
  const outcomes = []
  let nextLane = 0
  const worker = async () => {
    while (nextLane < runnable.length) outcomes.push(await runLane(byId[runnable[nextLane++]]))
  }
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_LANES, runnable.length) }, worker))
  outcomes.sort((a, b) => runnable.indexOf(a.lane) - runnable.indexOf(b.lane)) // merge in plan order
  for (const o of outcomes) results[o.lane] = o

  const toMerge = outcomes.filter(o => o.status === 'ready')
  if (toMerge.length) {
    const integration = `integrate-wave-${wave}`
    const m = await call(
      `Integrate wave ${wave} into ${base}. Repository: ${root}. Never push.

Lanes, in this order:
${toMerge.map(o => `- lane ${o.lane}: branch ${o.branch}, worktree ${o.worktree}, issues ${byId[o.lane].issues.map(i => '#' + i.number).join(' ')}`).join('\n')}

1. In ${root}: check that ${base} is checked out and \`git status --porcelain --untracked-files=no\` is empty (untracked files such as .claude/worktrees don't matter). If not, stop and report every lane as failed with a reason that starts "precondition:".
2. Create the integration worktree: \`git worktree add "${root}/.claude/worktrees/${integration}" -b ${integration} ${base}\`.
3. In it, merge each lane branch in order with \`git -c merge.conflictStyle=diff3 merge --no-ff <branch>\`, with a merge message that names the lane and ends with one \`Closes #n\` line for each of its issues. If it conflicts, look at each conflict: when the base part of every one (between \`|||||||\` and \`=======\`) is empty, both sides only added lines, as in a list, a table or a registry. Then keep both sides, this branch's lines after the ones already there, \`git add\` the files and commit the merge. Otherwise run \`git merge --abort\`, mark that lane failed ("merge conflict in <files>") and go on.
4. Run the full gate once, in the integration worktree: ${plan.full_gate}
   ${WAITING} ${NO_INSTALL}
5. If the gate passes: in ${root}, \`git merge --ff-only ${integration}\`, and write the commit ${base} now points to into ${GATE_MARK} (\`git rev-parse HEAD > "${GATE_MARK}"\`). Then remove the integration worktree and branch, and for each merged lane its worktree (\`git worktree remove\`) and branch (\`git branch -d\`).
6. If the gate fails: ${ENV_RETRY} If it still fails: if the failing tests clearly come from one lane's changes, mark that lane failed with the failing test names, rebuild the integration branch from ${base} without it, and run the gate once more. If that fails too, or the cause isn't clear, merge nothing and mark every remaining lane failed with the failing test names. Leave failed lanes' branches and worktrees in place, and remove the integration worktree and branch.
If a command is denied by permissions, never rephrase it or route around it: stop, and mark every lane not yet in ${base} failed with a reason that starts "permission denied:" and names the command.

Report the lane ids merged into ${base} (the bare ids, such as "A", not branch names) and, for the rest, why not. ${REPORT}`,
      { label: `integrate wave ${wave}`, phase: 'Merge', model: GATE_MODEL, effort: 'medium', schema: MERGE_SCHEMA },
    )
    // The agent sometimes reports branch names ("lane-A") instead of ids ("A").
    const laneId = x => String(x).replace(/^lane[- ]/i, '')
    if (m) m.merged = (m.merged || []).map(laneId)
    const failed = Object.fromEntries(((m && m.failed) || []).map(f => [laneId(f.lane), f.reason]))
    for (const o of toMerge) {
      if (m && m.merged.includes(o.lane)) { merged.add(o.lane); o.status = 'merged' }
      else { o.status = 'not merged'; o.reason = failed[o.lane] || (m ? 'the integration agent did not report it' : 'the integration agent stopped') }
    }
    // Permission denials and a dirty checkout are the user's to fix, so they are never resolved.
    const failing = toMerge.filter(o => m && o.status === 'not merged' && !/^(permission denied|precondition)/i.test(o.reason))
    if (failing.length) {
      const res = await resolveWave(failing)
      for (const o of failing) {
        if (res.landed.includes(o.lane)) { merged.add(o.lane); o.status = 'merged'; o.resolved = true }
        else o.reason = `${o.reason}; resolving it failed: ${res.why[o.lane]}`
      }
    }
  }
  // Replan only before a wave that runs lanes side by side: a lone lane can't collide with anything.
  const nextWave = pendingIds().filter(id => byId[id].blocked_by_lanes.every(b => merged.has(b)))
  if (outcomes.some(o => o.status === 'merged') && nextWave.length > 1) await replan()
}

// Worktrees and branches left behind pile up across runs (on Windows a removal fails while a file is open).
const CLEANUP_SCHEMA = { type: 'object', required: ['removed', 'left'], properties: { removed: strs, left: strs } }
const keep = lanes.filter(l => l.id in results && !merged.has(l.id)).map(l => `lane-${l.id}`)
const cleanup = await call(
  `Clean up after an issue pipeline run in ${root}. Never push, never change ${base}, never force-delete a branch. ${DENIED}
Keep these branches and their worktrees, which hold work that didn't merge: ${keep.join(', ') || 'none'}.

1. List the worktrees (\`git worktree list\`) and branches. Only these belong to the pipeline: branches named lane-*, integrate-wave-*, resolve-* and worktree-wf_*, and worktrees in ${root}/.claude/worktrees whose folder is named wf_*, integrate-wave-*, resolve-* or preflight. Leave every other branch and worktree alone.
2. Remove each pipeline worktree that isn't kept (\`git worktree remove\`, which refuses one with uncommitted changes: leave such a worktree), then delete the pipeline branches that aren't kept with \`git branch -d\`, which refuses a branch that isn't merged into ${base}: leave such a branch.
3. \`git worktree prune\`.

Report what you removed, and what you left, each with its reason (unmerged commits, uncommitted changes, a file in use). ${REPORT}`,
  { label: 'cleanup', phase: 'Merge', model: GATE_MODEL, effort: 'medium', schema: CLEANUP_SCHEMA },
)

const notMerged = lanes.filter(l => !merged.has(l.id))
return {
  mode: 'run',
  base,
  lanes: lanes.map(l => ({
    ...results[l.id],
    issues: l.issues.map(i => i.number),
    after_push: l.issues.filter(i => i.after_push && i.after_push.length).map(i => ({ issue: i.number, checks: i.after_push })),
  })),
  ...(replanWarnings.length ? { replan_warnings: replanWarnings } : {}),
  ...(cleanup && cleanup.left.length ? { left_over: cleanup.left } : {}),
  ...(notMerged.length ? {
    remaining_plan: { ...plan, warnings: [], left_out: [], lanes: notMerged.map(l => ({ ...l, blocked_by_lanes: l.blocked_by_lanes.filter(b => !merged.has(b)) })) },
  } : {}),
  next: 'Summarise per lane for the user: issues, status, which lanes needed a merge resolved, and the reason for anything not merged; mention replan_warnings if any, and left_over: worktrees or branches the cleanup could not remove. Then run /engineering-workflow:run-stats on this run\'s transcript folder (with the plan run\'s, and earlier build runs\' of the same batch) and include its summary and per-wave table. If remaining_plan is present, say what the user must fix first (a permission, a toolchain, a decision); once it is fixed, run issue-pipeline again with args {plan: remaining_plan} (through a generated wrapper if it is too large to type): merged lanes are not rebuilt, and stopped lanes continue from their branches. Then ask once before pushing. Every merged issue has a `Closes #n` line in its commits, so pushing the base to the default branch closes it. GitHub does that within about a minute of the push: wait a minute before checking which merged issues are still open, and close by hand only those. If the user wants a pull request instead, or the repo requires one, push the base to a new branch and open one pull request into the default branch whose description has a `Closes #n` line for every merged issue, one line each, because GitHub and GitLab close only the issue each keyword names. Never close or edit a parent issue. After the push, tick in each merged issue the acceptance criteria its lane\'s review found met (its criteria), wherever the issue keeps its checklist: the description, or a comment such as the Agent Brief (edit a comment with \`gh api -X PATCH repos/{owner}/{repo}/issues/comments/<id> -f body=...\`). Change nothing else in the text, and leave unmet criteria unticked and say which. In a pull request, list each issue\'s criteria as a ticked checklist in the description. Then post each issue\'s after_push checks on it as a checklist comment, and open a follow-up issue for any check that then fails.',
}
