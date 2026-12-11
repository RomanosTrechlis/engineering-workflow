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
function fake(script) {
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
  assert.equal(by.A.status, 'not merged'); assert.equal(by.A.reason, 'rebase conflict')
  assert.equal(by.S.status, 'stopped'); assert.equal(by.S.reason, 'test was wrong')
  assert.equal(by.B.status, 'skipped')
}

// 5. A cycle ends instead of looping forever.
{
  const { agent, calls } = fake({})
  const r = await run(agent, { plan: plan([lane('A', ['B']), lane('B', ['A'])]) })
  assert.deepEqual(r.lanes.map(l => l.status), ['skipped', 'skipped']); assert.equal(calls.length, 0)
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
  assert.equal(by.A.status, 'merged'); assert.equal(by.C.reason, 'merge conflict')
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

console.log('all workflow control-flow tests passed')
