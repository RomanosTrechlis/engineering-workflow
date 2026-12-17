// Checks the control flow of workflows/issue-pipeline.js with a fake agent().
// Run: node tests/issue-pipeline.test.mjs workflows/issue-pipeline.js
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const src = readFileSync(process.argv[2], 'utf8').replace('export const meta =', 'const meta =')
const AsyncFunction = (async () => {}).constructor
const run = (agent, args) => new AsyncFunction('agent', 'log', 'args', src)(agent, () => {}, args)

const lane = (id, blocked = []) => ({ id, issues: [{ number: id.charCodeAt(0), title: 't' + id, what_to_build: 'w', criteria: ['c'] }], files: ['f' + id], blocked_by_lanes: blocked, docs_only: false })
const plan = lanes => ({ repo_root: '/repo', base: 'main', targeted_tests: 'go test ./pkg/...', full_gate: 'go test ./...', done_rules: [], warnings: [], lanes, left_out: [] })

// Fake agent: behaviour per label; records the order of labels.
function fake(scriptIn) {
  // The preflight check passes and the cleanup removes nothing, unless a test says otherwise.
  const script = { preflight: { ok: true, reason: '' }, cleanup: { removed: [], left: [] }, ...scriptIn }
  const calls = []
  const agent = async (prompt, opts) => {
    calls.push(opts.label)
    const f = script[opts.label] ?? script[opts.label.split(' ')[0]]
    return typeof f === 'function' ? f(prompt, opts) : f
  }
  return { agent, calls }
}
const built = id => ({ status: 'done', branch: 'lane-' + id, worktree: '/w/' + id, commits: ['c'], tests: 'ok', notes: '' })
const mergeAll = (p) => ({ merged: [...p.matchAll(/- lane (\w+):/g)].map(m => m[1]), failed: [] })

// 1. Plan mode returns the plan and never builds.
{
  const P = plan([lane('A')])
  const { agent, calls } = fake({ planner: P })
  const r = await run(agent, { issues: [1, 2] })
  assert.equal(r.mode, 'plan'); assert.deepEqual(r.plan, P); assert.deepEqual(calls, ['planner'])
  assert.ok((await run(agent, {})).error)
  // Not started from a repository root: an error, no plan.
  const outside = fake({ planner: { ...P, repo_root: '' } })
  assert.match((await run(outside.agent, { issues: [1] })).error, /root of a git repository/)
  // A plan from the older version (no full_gate) is refused before any agent starts.
  const old = fake({})
  const { full_gate, ...oldPlan } = plan([lane('A')])
  assert.match((await run(old.agent, { plan: oldPlan })).error, /older version/); assert.equal(old.calls.length, 0)
}

// 2. Two independent lanes pass and merge in one wave; B waits for A.
{
  const { agent, calls } = fake({ build: (p, o) => built(o.label.split(' ')[1]), review: { verdict: 'PASS', findings: [] }, integrate: mergeAll })
  const r = await run(agent, { plan: plan([lane('A'), lane('C'), lane('B', ['A'])]) })
  assert.deepEqual(r.lanes.map(l => l.status), ['merged', 'merged', 'merged'])
  assert.ok(calls.indexOf('build B') > calls.indexOf('integrate wave 1'), 'B must start after A merged')
}

// 3. A fix round that passes; then a lane that never passes stops after two rounds.
{
  let reviews = 0
  const { agent, calls } = fake({
    build: (p, o) => built(o.label.split(' ')[1]),
    fix: built('A'),
    review: (p, o) => o.label === 'review A' ? { verdict: 'FIX', findings: ['x.go:1 bad'] } : { verdict: 'FIX', findings: ['y'] },
    recheck: (p, o) => o.label.startsWith('recheck A') ? { verdict: 'PASS', findings: [] } : { verdict: 'FIX', findings: ['still y'] },
    integrate: mergeAll,
  })
  const r = await run(agent, { plan: plan([lane('A'), lane('Z')]) })
  const by = Object.fromEntries(r.lanes.map(l => [l.lane, l]))
  assert.equal(by.A.status, 'merged')
  assert.equal(by.Z.status, 'stopped'); assert.match(by.Z.reason, /2 fix rounds/)
  assert.equal(calls.filter(c => c.startsWith('fix Z')).length, 2)
}

// 4. A failed merge skips the lane that depends on it; a stopped builder stops its lane.
{
  const { agent } = fake({
    build: (p, o) => o.label === 'build S' ? { ...built('S'), status: 'stopped', notes: 'test was wrong' } : built(o.label.split(' ')[1]),
    review: { verdict: 'PASS', findings: [] },
    integrate: { merged: [], failed: [{ lane: 'A', reason: 'rebase conflict' }] },
  })
  const r = await run(agent, { plan: plan([lane('A'), lane('S'), lane('B', ['A'])]) })
  const by = Object.fromEntries(r.lanes.map(l => [l.lane, l]))
  assert.equal(by.A.status, 'not merged'); assert.match(by.A.reason, /^rebase conflict/)
  assert.equal(by.S.status, 'stopped'); assert.equal(by.S.reason, 'test was wrong')
  assert.equal(by.B.status, 'skipped')
}

// 5. A cycle ends instead of looping forever.
{
  const { agent, calls } = fake({})
  const r = await run(agent, { plan: plan([lane('A', ['B']), lane('B', ['A'])]) })
  assert.deepEqual(r.lanes.map(l => l.status), ['skipped', 'skipped']); assert.deepEqual(calls, ['preflight', 'cleanup'])
}

// 6. More than 4 ready lanes run in groups of 4.
{
  let live = 0, peak = 0
  const { agent } = fake({
    build: async (p, o) => { live++; peak = Math.max(peak, live); await new Promise(r => setTimeout(r, 5)); live--; return built(o.label.split(' ')[1]) },
    review: { verdict: 'PASS', findings: [] }, integrate: mergeAll,
  })
  const r = await run(agent, { plan: plan(['A', 'B', 'C', 'D', 'E', 'F'].map(id => lane(id))) })
  assert.equal(peak, 4); assert.ok(r.lanes.every(l => l.status === 'merged'))
}

// 7. One integration (full gate) per wave, on the cheap model; lanes start from the local base.
{
  const seen = []
  const { agent, calls } = fake({
    build: (p, o) => { seen.push(p); return built(o.label.split(' ')[1]) },
    review: { verdict: 'PASS', findings: [] },
    integrate: (p, o) => { assert.equal(o.model, 'haiku'); assert.match(p, /go test \.\/\.\.\./); return mergeAll(p) },
  })
  await run(agent, { plan: plan([lane('A'), lane('B'), lane('C')]) })
  assert.equal(calls.filter(c => c.startsWith('integrate')).length, 1)
  assert.ok(seen.every(p => /git switch -c lane-[ABC] main/.test(p)))
  assert.ok(seen.every(p => !p.includes('go test ./...')), 'builders get targeted tests, not the full gate')
}

// 8. The integrator may report branch names ("lane-A"): they still count as merged, and a failed lane keeps its reason.
{
  const { agent } = fake({
    build: (p, o) => built(o.label.split(' ')[1]),
    review: { verdict: 'PASS', findings: [] },
    integrate: { merged: ['lane-A'], failed: [{ lane: 'lane-C', reason: 'merge conflict' }] },
  })
  const r = await run(agent, { plan: plan([lane('A'), lane('C'), lane('B', ['A'])]) })
  const by = Object.fromEntries(r.lanes.map(l => [l.lane, l]))
  assert.equal(by.A.status, 'merged'); assert.match(by.C.reason, /^merge conflict/)
  assert.notEqual(by.B.status, 'skipped', 'B depends on A, which merged')
}

// 9. Lanes run as a pool: a fifth lane starts as soon as any of the first four finishes, not after the slowest.
{
  const events = []
  const { agent } = fake({
    build: async (p, o) => {
      const id = o.label.split(' ')[1]
      events.push('start ' + id)
      await new Promise(r => setTimeout(r, id === 'A' ? 60 : 5))
      events.push('end ' + id)
      return built(id)
    },
    review: { verdict: 'PASS', findings: [] }, integrate: mergeAll,
  })
  const r = await run(agent, { plan: plan(['A', 'B', 'C', 'D', 'E'].map(id => lane(id))) })
  assert.ok(events.indexOf('start E') < events.indexOf('end A'), 'E must not wait for the slowest lane A')
  assert.deepEqual(r.lanes.map(l => l.status), ['merged', 'merged', 'merged', 'merged', 'merged'])
}

// 10. Out of scope, after-push checks and the definition of done reach the builder and reviewer;
//     after-push checks come back in the result; a plan without done_rules is refused.
{
  const prompts = {}
  const { agent } = fake({
    build: (p, o) => { prompts.build = p; return built('A') },
    review: (p, o) => { prompts.review = p; return { verdict: 'PASS', findings: [] } },
    integrate: mergeAll,
  })
  const L = lane('A')
  L.issues[0] = { ...L.issues[0], criteria: ['parses CRLF'], out_of_scope: ['the CLI flags'], after_push: ['passes on Linux CI'] }
  const P = { ...plan([L]), done_rules: ['update CHANGELOG.md'] }
  const r = await run(agent, { plan: P })
  for (const k of ['build', 'review']) {
    assert.match(prompts[k], /Out of scope \(do not change\):\n- the CLI flags/)
    assert.match(prompts[k], /Checked after push, not here[^\n]*\n- passes on Linux CI/)
    assert.match(prompts[k], /definition of done also requires:\n- update CHANGELOG\.md/)
  }
  assert.ok(!/Acceptance criteria:\n[^]*passes on Linux CI[^]*Out of scope/.test(prompts.build), 'after-push checks are not acceptance criteria')
  assert.deepEqual(r.lanes[0].after_push, [{ issue: L.issues[0].number, checks: ['passes on Linux CI'] }])
  const { done_rules, ...older } = plan([lane('A')])
  const none = fake({})
  assert.match((await run(none.agent, { plan: older })).error, /older version/); assert.equal(none.calls.length, 0)
}

// 11. Lanes that fail to merge go to one resolver together, one check and one landing; their
//     dependents then run. A rework round happens when the check asks for one, and the check does not
//     rerun the full gate. Permission denials are left alone. A lane the resolver can't merge keeps its reason.
{
  let checks = 0
  const prompts = {}
  const { agent, calls } = fake({
    build: (p, o) => built(o.label.split(' ')[1]),
    review: { verdict: 'PASS', findings: [] },
    integrate: (p, o) => o.label === 'integrate wave 1'
      ? { merged: ['A'], failed: [{ lane: 'C', reason: 'merge conflict in cmd/main.go' }, { lane: 'D', reason: 'permission denied: go run x@v1' }, { lane: 'E', reason: 'gate failed: word check' }, { lane: 'H', reason: 'merge conflict in docs/x.md' }] }
      : mergeAll(p),
    resolve: (p) => { prompts.resolve = p; return { status: 'done', worktree: '/repo/.claude/worktrees/resolve-wave-1', commit: 'm1', merged: ['C', 'lane-E'], stopped: [{ lane: 'H', reason: 'both sides rewrote the intro' }], tests: 'gate passed', notes: 'kept both' } },
    check: (p) => { prompts.check = p; return ++checks === 1 ? { verdict: 'FIX', findings: ['x.go:3 lost a case'] } : { verdict: 'PASS', findings: [] } },
    redo: { status: 'done', worktree: '/repo/.claude/worktrees/resolve-wave-1', commit: 'm2', tests: 'gate passed again', notes: 'restored' },
    land: (p, o) => { prompts.land = p; assert.equal(o.model, 'haiku'); return { merged: true, notes: '' } },
  })
  const r = await run(agent, { plan: plan([lane('A'), lane('C'), lane('D'), lane('E'), lane('H'), lane('G', ['C']), lane('F', ['D'])]) })
  const by = Object.fromEntries(r.lanes.map(l => [l.lane, l]))
  assert.equal(by.C.status, 'merged'); assert.equal(by.C.resolved, true)
  assert.equal(by.E.status, 'merged'); assert.equal(by.E.resolved, true)
  assert.equal(by.H.status, 'not merged'); assert.match(by.H.reason, /^merge conflict in docs\/x\.md; resolving it failed: both sides rewrote the intro$/)
  assert.equal(by.G.status, 'merged', 'G runs once C is resolved')
  assert.equal(by.D.status, 'not merged'); assert.doesNotMatch(prompts.resolve, /lane D:/, 'permission denials are never resolved')
  assert.equal(by.F.status, 'skipped')
  assert.deepEqual(calls.filter(c => /^(resolve|check merge|redo merge|land) /.test(c)), ['resolve wave 1', 'check merge wave 1', 'redo merge wave 1 (1)', 'check merge wave 1', 'land wave 1'])
  assert.match(prompts.resolve, /lane C: .*merge conflict in cmd\/main\.go/); assert.match(prompts.resolve, /lane E: .*gate failed: word check/)
  assert.match(prompts.resolve, /run the full gate once, on the result of all the merges/)
  assert.match(prompts.check, /Don't run it again/); assert.match(prompts.check, /gate passed again/); assert.match(prompts.check, /up to m2/)
  assert.match(prompts.land, /git merge --ff-only resolve-wave-1/); assert.match(prompts.land, /lane-C in \/w\/C, lane-E in \/w\/E/)
  assert.match(prompts.land, /gate-passed/); assert.doesNotMatch(prompts.land, /lane-H/)
  // A resolution that never passes its check does not land, and every lane in it keeps the reason.
  const never = fake({
    build: (p, o) => built(o.label.split(' ')[1]), review: { verdict: 'PASS', findings: [] },
    integrate: { merged: [], failed: [{ lane: 'A', reason: 'merge conflict' }, { lane: 'B', reason: 'merge conflict' }] },
    resolve: { status: 'done', worktree: '/w', commit: 'm', merged: ['A', 'B'], stopped: [], tests: 'ok', notes: '' },
    check: { verdict: 'FIX', findings: ['still wrong'] },
    redo: { status: 'done', worktree: '/w', commit: 'm', tests: 'ok', notes: '' },
  })
  const r2 = await run(never.agent, { plan: plan([lane('A'), lane('B')]) })
  for (const l of r2.lanes) assert.match(l.reason, /resolving it failed: the resolution still fails review/)
  assert.ok(!never.calls.some(c => c.startsWith('land')))
}

// 12. Lanes behind a failed lane, however far down the chain, are skipped with the real reason;
//     the result carries a remaining plan without the merged lanes, which a build run accepts.
{
  const { agent } = fake({
    build: (p, o) => built(o.label.split(' ')[1]), review: { verdict: 'PASS', findings: [] },
    integrate: (p) => p.includes('lane B:') ? { merged: [], failed: [{ lane: 'B', reason: 'permission denied: gate' }] } : mergeAll(p),
  })
  const r = await run(agent, { plan: plan([lane('A'), lane('B', ['A']), lane('C', ['B']), lane('D', ['C'])]) })
  const by = Object.fromEntries(r.lanes.map(l => [l.lane, l]))
  assert.equal(by.D.status, 'skipped'); assert.doesNotMatch(by.D.reason, /cycle/); assert.match(by.D.reason, /lane C/)
  assert.deepEqual(r.remaining_plan.lanes.map(l => [l.id, l.blocked_by_lanes]), [['B', []], ['C', ['B']], ['D', ['C']]])
  const again = fake({ build: (p, o) => built(o.label.split(' ')[1]), review: { verdict: 'PASS', findings: [] }, integrate: mergeAll })
  const r2 = await run(again.agent, { plan: r.remaining_plan })
  assert.ok(r2.lanes.every(l => l.status === 'merged')); assert.equal(r2.remaining_plan, undefined)
}

// 13. Prompts: a builder may correct its own wrong test in a separate commit, the reviewer checks it,
//     and the merge check ignores untracked files such as .claude/worktrees.
{
  const prompts = {}
  const { agent } = fake({
    build: (p) => { prompts.build = p; return built('A') },
    review: (p) => { prompts.review = p; return { verdict: 'PASS', findings: [] } },
    integrate: (p) => { prompts.integrate = p; return mergeAll(p) },
  })
  await run(agent, { plan: plan([lane('A')]) })
  assert.match(prompts.build, /test: correct <what> \(#n\)/)
  assert.match(prompts.review, /test: correct/)
  assert.match(prompts.integrate, /git status --porcelain --untracked-files=no/)
}

// 14. The remaining lanes are replanned after every wave that merged something, while more than one
//     lane is left; the new lanes run. A replan that loses an issue is ignored.
{
  const replanPrompts = []
  const { agent, calls } = fake({
    build: (p, o) => built(o.label.split(' ')[1]), review: { verdict: 'PASS', findings: [] }, integrate: mergeAll,
    replan: (p) => { replanPrompts.push(p); return { lanes: [{ id: 'N', issues: ['B'.charCodeAt(0), 'C'.charCodeAt(0)], files: ['real.go'], blocked_by_lanes: ['A'], docs_only: false }], warnings: ['B and C share real.go'] } },
  })
  const r = await run(agent, { plan: plan([lane('A'), lane('B', ['A']), lane('C', ['A'])]) })
  assert.equal(calls.filter(c => c === 'replan').length, 1)
  assert.ok(calls.indexOf('replan') > calls.indexOf('integrate wave 1') && calls.indexOf('replan') < calls.indexOf('build N'))
  assert.deepEqual(r.lanes.map(l => [l.lane, l.status, l.issues]), [['A', 'merged', [65]], ['N', 'merged', [66, 67]]])
  assert.deepEqual(r.replan_warnings, ['B and C share real.go'])
  assert.match(replanPrompts[0], /#66/)
  assert.match(replanPrompts[0], /number new numbered files apart/)
  const lossy = fake({
    build: (p, o) => built(o.label.split(' ')[1]), review: { verdict: 'PASS', findings: [] }, integrate: mergeAll,
    replan: { lanes: [{ id: 'N', issues: [66], files: [], blocked_by_lanes: ['A'], docs_only: false }], warnings: [] },
  })
  const r2 = await run(lossy.agent, { plan: plan([lane('A'), lane('B', ['A']), lane('C', ['A'])]) })
  assert.deepEqual(r2.lanes.map(l => l.lane), ['A', 'B', 'C'])
  // A chain of waves: a replan only before a wave that runs two or more lanes side by side.
  const chain = fake({ build: (p, o) => built(o.label.split(' ')[1]), review: { verdict: 'PASS', findings: [] }, integrate: mergeAll })
  await run(chain.agent, { plan: plan([lane('A'), lane('B', ['A']), lane('C', ['B']), lane('D', ['B']), lane('E', ['C'])]) })
  assert.deepEqual(chain.calls.filter(c => c === 'replan' || c.startsWith('integrate')),
    ['integrate wave 1', 'integrate wave 2', 'replan', 'integrate wave 3', 'integrate wave 4'])
  // A wave that merges nothing changes no code, so no replan.
  const none = fake({ build: (p, o) => built(o.label.split(' ')[1]), review: { verdict: 'PASS', findings: [] }, integrate: { merged: [], failed: [{ lane: 'A', reason: 'permission denied: gate' }] } })
  await run(none.agent, { plan: plan([lane('A'), lane('B'), lane('C', ['A']), lane('D', ['A'])]) })
  assert.ok(!none.calls.includes('replan'))
}

// 15. Issues close through their commits and merges: builders end the completing commit with
//     "Closes #n", every lane merge lists its issues, and the result says to push or open one pull
//     request with a Closes line per issue. Environment failures get one gate rerun; builders drop
//     their worktree's first branch; the wrapper example carries its meta header; the summary uses run-stats.
{
  const prompts = {}
  const { agent } = fake({
    build: (p) => { prompts.build = p; return built('A') },
    review: (p) => { prompts.review = p; return { verdict: 'PASS', findings: [] } },
    integrate: (p) => { prompts.integrate = p; return { merged: [], failed: [{ lane: 'A', reason: 'merge conflict in x.go' }] } },
    resolve: (p) => { prompts.resolve = p; return { status: 'stopped', worktree: '', commit: '', tests: '', notes: 'no' } },
  })
  const r = await run(agent, { plan: plan([lane('A')]) })
  assert.match(prompts.build, /Closes #n/); assert.match(prompts.build, /git branch -d @\{-1\}/)
  assert.match(prompts.review, /Closes #n/)
  assert.match(prompts.integrate, /lane A: .*issues #65/); assert.match(prompts.integrate, /Closes #n/)
  assert.match(prompts.integrate, /run it once more before treating it as a failure/)
  assert.match(prompts.resolve, /^Closes #65$/m); assert.match(prompts.resolve, /run it once more/)
  assert.match(r.next, /pull request/); assert.match(r.next, /Closes #n/)
  assert.match(r.next, /run-stats/)
  const planned = await run(fake({ planner: plan([lane('A')]) }).agent, { issues: [65] })
  assert.match(planned.next, /export const meta/)
}

// 16. The build run first checks that the checkout is clean and the gate passes on the base; if
//     not, it builds nothing and hands back the whole plan to run again.
{
  let prompt
  const { agent, calls } = fake({ preflight: (p) => { prompt = p; return { ok: false, reason: 'docs/x.md is modified' } }, build: (p, o) => built('A') })
  const r = await run(agent, { plan: plan([lane('A'), lane('B', ['A'])]) })
  assert.deepEqual(calls, ['preflight'])
  assert.match(r.error, /Nothing was built: docs\/x\.md is modified/)
  assert.deepEqual(r.remaining_plan.lanes.map(l => l.id), ['A', 'B'])
  assert.match(prompt, /untracked-files=no/); assert.match(prompt, /Run the full gate there: go test \.\/\.\.\./)
}

// 17. An agent that ends without a result (an API or sign-in error) is tried once more.
{
  let first = true
  const { agent, calls } = fake({
    build: (p, o) => { if (o.label === 'build A' && first) { first = false; return undefined } return built('A') },
    review: { verdict: 'PASS', findings: [], criteria: [] }, integrate: mergeAll,
  })
  const r = await run(agent, { plan: plan([lane('A')]) })
  assert.equal(r.lanes[0].status, 'merged'); assert.ok(calls.includes('build A (retry)'))
  const dead = fake({ integrate: mergeAll })
  const r2 = await run(dead.agent, { plan: plan([lane('A'), lane('B', ['A'])]) })
  assert.match(r2.lanes[0].reason, /ended without a result twice/)
  assert.deepEqual(dead.calls.filter(c => c.startsWith('build')), ['build A', 'build A (retry)'])
}

// 18. The planner checks the folder it starts in and never moves elsewhere to find the repository;
//     the merge step keeps both sides of a conflict where both only added lines.
{
  let plannerPrompt, mergePrompt
  await run(fake({ planner: (p) => { plannerPrompt = p; return plan([lane('A')]) } }).agent, { issues: [65] })
  assert.match(plannerPrompt, /without changing directory/); assert.match(plannerPrompt, /Never cd elsewhere/)
  await run(fake({ build: built('A'), review: { verdict: 'PASS', findings: [], criteria: [] }, integrate: (p) => { mergePrompt = p; return mergeAll(p) } }).agent, { plan: plan([lane('A')]) })
  assert.match(mergePrompt, /merge\.conflictStyle=diff3/); assert.match(mergePrompt, /keep both sides/)
}

// 19. The run ends by cleaning up worktrees and branches, keeping those of lanes that didn't merge,
//     and reports what it couldn't remove.
{
  let prompt
  const { agent, calls } = fake({
    build: (p, o) => built(o.label.split(' ')[1]), review: { verdict: 'PASS', findings: [], criteria: [] },
    integrate: (p) => p.includes('lane B:') ? { merged: [], failed: [{ lane: 'B', reason: 'permission denied: gate' }] } : mergeAll(p),
    cleanup: (p) => { prompt = p; return { removed: ['lane-A'], left: ['wf_x-3: a file is in use'] } },
  })
  const r = await run(agent, { plan: plan([lane('A'), lane('B', ['A'])]) })
  assert.equal(calls.at(-1), 'cleanup')
  const keepLine = prompt.match(/Keep these branches[^\n]*/)[0]
  assert.match(keepLine, /lane-B/); assert.doesNotMatch(keepLine, /lane-A/)
  assert.deepEqual(r.left_over, ['wf_x-3: a file is in use'])
}

// 20. Reviews report each acceptance criterion; a recheck updates them; the result carries the final
//     answers so the issue's checklist can be ticked after the push, which waits a minute first.
{
  const { agent } = fake({
    build: built('A'), fix: built('A'), integrate: mergeAll,
    review: (p) => { assert.match(p, /every acceptance criterion/); return { verdict: 'FIX', findings: ['x'], criteria: [{ issue: 65, criterion: 'works', met: false, evidence: 'no test' }] } },
    recheck: (p) => { assert.match(p, /#65 works: not met/); return { verdict: 'PASS', findings: [], criteria: [{ issue: 65, criterion: 'works', met: true, evidence: 'TestWorks' }] } },
  })
  const r = await run(agent, { plan: plan([lane('A')]) })
  assert.deepEqual(r.lanes[0].criteria, [{ issue: 65, criterion: 'works', met: true, evidence: 'TestWorks' }])
  assert.match(r.next, /tick in each merged issue/); assert.match(r.next, /wait a minute/)
}

// 21. Builders and fix rounds run the plan's quick checks when it has them; the preflight skips the
//     gate on a commit it already passed on, and the merge steps record that commit; lanes that change
//     the same docs text are kept apart; the planner works out the quick checks.
{
  const prompts = {}
  const { agent } = fake({
    preflight: (p) => { prompts.preflight = p; return { ok: true, reason: '' } },
    build: (p, o) => { prompts.build = p; return built(o.label.split(' ')[1]) },
    review: (p, o) => o.label === 'review A' ? { verdict: 'FIX', findings: ['x'] } : { verdict: 'PASS', findings: [] },
    fix: (p) => { prompts.fix = p; return built('A') },
    recheck: { verdict: 'PASS', findings: [] },
    integrate: (p) => { prompts.integrate = p; return mergeAll(p) },
  })
  await run(agent, { plan: { ...plan([lane('A')]), quick_checks: '3dl check && gofmt -l .' } })
  assert.match(prompts.build, /run the quick checks, and fix what they find: 3dl check && gofmt -l \./)
  assert.match(prompts.fix, /run the quick checks, and fix what they find: 3dl check/)
  assert.match(prompts.preflight, /\/repo\/\.claude\/worktrees\/gate-passed exists and holds the commit main points to/)
  assert.match(prompts.integrate, /git rev-parse HEAD > "\/repo\/\.claude\/worktrees\/gate-passed"/)
  const noQuick = fake({ build: (p) => { prompts.build2 = p; return built('A') }, review: { verdict: 'PASS', findings: [] }, integrate: mergeAll })
  await run(noQuick.agent, { plan: plan([lane('A')]) })
  assert.doesNotMatch(prompts.build2, /quick checks/)
  const planning = fake({ planner: (p) => { prompts.planner = p; return plan([lane('A')]) } })
  await run(planning.agent, { issues: [65] })
  assert.match(prompts.planner, /quick_checks: the commands of the full gate that check without running a test suite/)
  assert.match(prompts.planner, /existing text of the same docs page/)
}

console.log('all workflow control-flow tests passed')
