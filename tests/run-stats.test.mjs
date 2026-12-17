// Checks skills/run-stats/scripts/run-stats.mjs on a small hand-made run.
// Run: node tests/run-stats.test.mjs
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { report, price, parseLabel } from '../skills/run-stats/scripts/run-stats.mjs'

const session = mkdtempSync(join(tmpdir(), 'run-stats-'))
const dir = join(session, 'subagents', 'workflows', 'wf_t')
mkdirSync(dir, { recursive: true }); mkdirSync(join(session, 'workflows'))
const at = min => `2026-12-16T10:${String(min).padStart(2, '0')}:00.000Z`
const line = (min, model, usage, requestId) => JSON.stringify({ type: 'assistant', timestamp: at(min), requestId, message: { model, usage } })
const agent = (id, label, lines) => {
  writeFileSync(join(dir, `agent-${id}.jsonl`), lines.join('\n') + '\n')
  writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ description: label }))
}
const sonnet = 'claude-sonnet-5-5', haiku = 'claude-haiku-5-5'

// A request logged twice counts once, with its last usage: 1M cache reads, 100k output = $0.10 + $1.00.
agent('b', 'build A', [JSON.stringify({ type: 'attachment', timestamp: '2026-12-16T08:00:00.000Z' }), line(0, sonnet, { cache_read_input_tokens: 1e6, output_tokens: 50000 }, 'r1'), line(10, sonnet, { cache_read_input_tokens: 1e6, output_tokens: 100000 }, 'r1')])
// 1k input and 200k 5-minute cache writes = $0.002 + $0.50.
agent('r', 'review A', [line(10, sonnet, { input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 200000, ephemeral_1h_input_tokens: 0 } }, 'r2'), line(12, sonnet, {}, 'r2b')])
// Haiku: 90k reads + 1k output = $0.0014; a prompt over 100k costs five times: 120k reads + 1k output = $0.0085.
agent('i', 'integrate wave 1', [line(13, haiku, { cache_read_input_tokens: 90000, output_tokens: 1000 }, 'r3'), line(14, haiku, { cache_read_input_tokens: 120000, output_tokens: 1000 }, 'r4')])
// An older label for the resolution check: 100k 1-hour cache writes = $0.40.
agent('c', 'review resolution B', [line(15, sonnet, { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100000 } }, 'r5'), line(17, sonnet, {}, 'r5b')])
writeFileSync(join(session, 'workflows', 'wf_t.json'), JSON.stringify({
  durationMs: 20 * 60000,
  logs: ['[engineering-workflow:issue-pipeline] Wave 1: lanes A, B'],
  result: { mode: 'run', lanes: [{ lane: 'A', issues: [1, 2], status: 'merged' }, { lane: 'B', issues: [3], status: 'merged', resolved: true }, { lane: 'C', issues: [4], status: 'skipped' }] },
  workflowProgress: [{ agentId: 'b', queuedAt: 0, startedAt: 2 * 60000 }],
}))

const r = report([dir])
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`)
near(r.usd, 1.10 + 0.502 + 0.0014 + 0.0085 + 0.40)
assert.equal(r.mergedIssues, 3)
assert.equal(r.waves.length, 1); assert.equal(r.waves[0].agents.length, 4)
assert.equal(r.steps['check merge'].agents, 1); assert.equal(r.steps.integrate.agents, 1)
const B = r.lanes.find(l => l.id === 'B'); assert.equal(B.resolved, true); near(B.usd, 0.40)
assert.match(r.text, /Issues merged: 3 of 4/)
assert.match(r.text, /agents waiting to start 2m/)
assert.match(r.text, /\| 1 \| A, B \| 17m \|/)
assert.equal(r.lanes.find(l => l.id === 'A').minutes, 12) // the attachment line's early time is not the agent's start
assert.deepEqual(parseLabel('redo merge C (2)'), { step: 'redo merge', lane: 'C' })
assert.deepEqual(parseLabel('integrate wave 3'), { step: 'integrate' })
assert.equal(price(haiku, 150000)[0], 0.5); assert.equal(price('claude-sonnet-5-5', 150000)[0], 2)
console.log('run-stats tests passed')
