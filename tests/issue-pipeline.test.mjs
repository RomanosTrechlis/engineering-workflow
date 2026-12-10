// Checks the control flow of workflows/issue-pipeline.js with a fake agent().
// Run: node tests/issue-pipeline.test.mjs workflows/issue-pipeline.js
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const src = readFileSync(process.argv[2], 'utf8').replace('export const meta =', 'const meta =')
const AsyncFunction = (async () => {}).constructor
const run = (agent, args) => new AsyncFunction('agent', 'log', 'args', src)(agent, () => {}, args)

const lane = (id, blocked = []) => ({ id, issues: [{ number: id.charCodeAt(0), title: 't' + id, what_to_build: 'w', criteria: ['c'] }], files: ['f' + id], blocked_by_lanes: blocked, docs_only: false })
const plan = lanes => ({ base: 'main', test_commands: 'go test ./...', lanes, left_out: [] })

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
}

// 2. Two independent lanes pass and merge in one wave; B waits for A.
{
  const { agent, calls } = fake({ build: (p, o) => built(o.label.split(' ')[1]), review: { verdict: 'PASS', findings: [] }, merge: mergeAll })
  const r = await run(agent, { plan: plan([lane('A'), lane('C'), lane('B', ['A'])]) })
  assert.deepEqual(r.lanes.map(l => l.status), ['merged', 'merged', 'merged'])
  assert.ok(calls.indexOf('build B') > calls.indexOf('merge wave 1'), 'B must start after A merged')
}

// 3. A fix round that passes; then a lane that never passes stops after two rounds.
{
  let reviews = 0
  const { agent, calls } = fake({
    build: (p, o) => built(o.label.split(' ')[1]),
    fix: built('A'),
    review: (p, o) => o.label === 'review A' ? { verdict: 'FIX', findings: ['x.go:1 bad'] } : { verdict: 'FIX', findings: ['y'] },
    recheck: (p, o) => o.label.startsWith('recheck A') ? { verdict: 'PASS', findings: [] } : { verdict: 'FIX', findings: ['still y'] },
    merge: mergeAll,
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
    merge: { merged: [], failed: [{ lane: 'A', reason: 'rebase conflict' }] },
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
    review: { verdict: 'PASS', findings: [] }, merge: mergeAll,
  })
  const r = await run(agent, { plan: plan(['A', 'B', 'C', 'D', 'E', 'F'].map(id => lane(id))) })
  assert.equal(peak, 4); assert.ok(r.lanes.every(l => l.status === 'merged'))
}

console.log('all workflow control-flow tests passed')
