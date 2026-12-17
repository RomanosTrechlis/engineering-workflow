#!/usr/bin/env node
// Reports what issue-pipeline runs took, from their logs: time, tokens and API-equivalent cost,
// in total, per merged issue, per model, per step, per wave and per lane. Reads only.
// Usage: node run-stats.mjs <transcript folder> [<transcript folder> ...]
// A transcript folder is <session>/subagents/workflows/wf_<id>, as the Workflow tool prints it.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// USD per million tokens: input, 5-minute cache write, 1-hour cache write, cache read, output.
// shortcut: API list prices as of December 2026; update them when Anthropic changes its prices.
const PRICES = {
  fable: [8, 10, 16, 0.2, 40],
  opus: [4, 5, 8, 0.2, 20],
  sonnet: [2, 2.5, 4, 0.1, 10],
  haiku: [0.1, 0.125, 0.2, 0.01, 0.5], // Haiku 5.5, prompts up to 100k tokens; five times that above
}

export function price(model, promptTokens) {
  const key = Object.keys(PRICES).find(k => (model || '').includes(k)) || 'sonnet'
  return key === 'haiku' && promptTokens > 100_000 ? PRICES.haiku.map(p => p * 5) : PRICES[key]
}

function readJsonLines(file) {
  return readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).flatMap(l => {
    try { return [JSON.parse(l)] } catch { return [] }
  })
}

// One request is logged as several lines with the same requestId; the last carries its final usage.
export function agentStats(file) {
  const requests = new Map()
  let start = null, end = null
  for (const o of readJsonLines(file)) {
    // An agent's log opens with the session's attachments, stamped with the session's time, not the agent's.
    if (o.timestamp && o.type !== 'attachment') { start ??= o.timestamp; end = o.timestamp }
    if (o.type === 'assistant' && o.message) requests.set(o.requestId || o.message.id, o.message)
  }
  const s = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, usd: 0, start, end, byModel: {} }
  for (const { model, usage: u = {} } of requests.values()) {
    if (model === '<synthetic>') continue // Claude Code's own messages, such as an API error: no request was made
    const cc = u.cache_creation
    const w5 = cc ? cc.ephemeral_5m_input_tokens || 0 : u.cache_creation_input_tokens || 0
    const w1 = cc ? cc.ephemeral_1h_input_tokens || 0 : 0
    const inp = u.input_tokens || 0, read = u.cache_read_input_tokens || 0, out = u.output_tokens || 0
    const [pi, p5, p1, pr, po] = price(model, inp + w5 + w1 + read)
    const cost = { input: inp * pi / 1e6, cacheWrite: (w5 * p5 + w1 * p1) / 1e6, cacheRead: read * pr / 1e6, output: out * po / 1e6 }
    const usd = cost.input + cost.cacheWrite + cost.cacheRead + cost.output
    s.usd += usd
    s.input += inp; s.cacheWrite += w5 + w1; s.cacheRead += read; s.output += out
    const m = (s.byModel[(model || 'unknown').replace(/^claude-/, '')] ??= { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, usd: 0, cost: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } })
    m.usd += usd; m.input += inp; m.cacheWrite += w5 + w1; m.cacheRead += read; m.output += out
    for (const k in cost) m.cost[k] += cost[k]
  }
  s.tokens = s.input + s.cacheWrite + s.cacheRead + s.output
  s.minutes = start ? (Date.parse(end) - Date.parse(start)) / 60000 : 0
  return s
}

// Agent labels as issue-pipeline writes them; the older names of the resolution steps count too.
const STEPS = [['review resolution', 'check merge'], ['fix resolution', 'redo merge'], ['check merge'], ['redo merge'],
  ['integrate wave', 'integrate'], ['planner'], ['replan'], ['build'], ['review'], ['fix'], ['recheck'], ['resolve'], ['land']]

export function parseLabel(label = '') {
  for (const [prefix, step = prefix] of STEPS) {
    if (label !== prefix && !label.startsWith(prefix + ' ')) continue
    const id = label.slice(prefix.length).trim().split(' ')[0] || null
    // integrate wave 2, resolve wave 2: a step for the whole wave, not one lane
    return step === 'integrate' || id === 'wave' ? { step } : { step, lane: id }
  }
  return { step: 'other' }
}

function loadRun(folder) {
  const runId = basename(resolve(folder))
  const jsonPath = join(resolve(folder), '..', '..', '..', 'workflows', runId + '.json')
  const run = existsSync(jsonPath) ? JSON.parse(readFileSync(jsonPath, 'utf8')) : {}
  const waits = Object.fromEntries((run.workflowProgress || []).filter(a => a.agentId && a.queuedAt != null && a.startedAt != null)
    .map(a => [a.agentId, (a.startedAt - a.queuedAt) / 60000]))
  const agents = readdirSync(folder).filter(f => /^agent-.*\.jsonl$/.test(f)).map(f => {
    const id = f.slice('agent-'.length, -'.jsonl'.length)
    const metaPath = join(folder, `agent-${id}.meta.json`)
    const label = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')).description : ''
    return { id, label, ...parseLabel(label), ...agentStats(join(folder, f)), wait: waits[id] || 0 }
  }).filter(a => a.start).sort((a, b) => a.start.localeCompare(b.start))
  const result = run.result || {}
  const waveLines = (run.logs || []).flatMap(l => {
    const m = String(l).match(/Wave (\d+): lanes (.+)$/)
    return m ? [m[2].split(',').map(x => x.trim())] : []
  })
  return { runId, mode: result.mode || (agents.every(a => a.step === 'planner') ? 'plan' : 'run'), result, agents, waveLines, durationMs: run.durationMs }
}

const money = x => '$' + x.toFixed(2)
const mins = m => m >= 60 ? `${Math.floor(m / 60)}h${String(Math.round(m % 60)).padStart(2, '0')}m` : `${Math.round(m)}m`
const mtok = t => t >= 1e6 ? (t / 1e6).toFixed(1) + 'M' : Math.round(t / 1e3) + 'k'
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0)

export function report(folders) {
  const runs = folders.map(loadRun).sort((a, b) => (a.agents[0]?.start || '').localeCompare(b.agents[0]?.start || ''))
  const all = runs.flatMap(r => r.agents)
  const buildRuns = runs.filter(r => r.mode !== 'plan')

  // Waves in order across runs. An agent belongs to the latest wave of its run that started before it:
  // the waves of one run follow each other, and a wave's integration, resolutions and replan come
  // after its lanes' builds and before the next wave's.
  const waves = []
  for (const [n, r] of runs.entries()) {
    for (const lanes of r.waveLines) {
      const starts = r.agents.filter(a => lanes.includes(a.lane) && ['build', 'review', 'fix', 'recheck'].includes(a.step)).map(a => a.start)
      const start = starts.sort()[0]
      if (start && !waves.some(w => w.run === n && w.start === start)) waves.push({ run: n, lanes, start, agents: [] })
    }
  }
  for (const [n, r] of runs.entries()) {
    for (const a of r.agents) {
      const w = waves.filter(w => w.run === n && w.start <= a.start).at(-1)
      if (w) w.agents.push(a)
    }
  }

  // Lanes: costs add up across the runs of one batch; the status is the last run's. Each plan run
  // starts a new batch, because lane ids (A, B, ...) repeat from one batch to the next.
  let batch = 0
  for (const r of runs) { if (r.mode === 'plan') batch++; r.batch = batch }
  const batches = batch
  const key = (r, id) => batches > 1 ? `${r.batch}/${id}` : id
  const lanes = new Map()
  for (const r of runs) {
    for (const l of r.result.lanes || r.result.results || []) {
      const id = key(r, l.lane)
      const prev = lanes.get(id) || { id, issues: l.issues || [], resolved: false }
      lanes.set(id, { ...prev, status: l.status, resolved: prev.resolved || !!l.resolved, issues: l.issues || prev.issues })
    }
  }
  for (const r of runs) {
    for (const a of r.agents) {
      if (!a.lane) continue
      const id = key(r, a.lane)
      const l = lanes.get(id) || { id, issues: [], status: '?', resolved: false }
      l.usd = (l.usd || 0) + a.usd; l.minutes = (l.minutes || 0) + a.minutes
      l.fixRounds = (l.fixRounds || 0) + (a.step === 'fix' ? 1 : 0)
      if (['resolve', 'check merge', 'redo merge', 'land'].includes(a.step)) l.resolved = true
      lanes.set(id, l)
    }
  }
  const laneList = [...lanes.values()]
  const mergedIssues = sum(laneList.filter(l => l.status === 'merged'), l => l.issues.length)
  const allIssues = sum(laneList, l => l.issues.length)
  const usd = sum(all, a => a.usd)
  const runMinutes = rs => sum(rs, r => r.durationMs ? r.durationMs / 60000
    : r.agents.length ? (Date.parse(r.agents.at(-1).end) - Date.parse(r.agents[0].start)) / 60000 : 0)
  const buildMinutes = runMinutes(buildRuns)
  const waiting = sum(all.filter(a => a.wait > 1), a => a.wait)

  // Per model: one agent normally uses one model, but its requests are counted wherever they went.
  const models = new Map()
  for (const a of all) {
    for (const [name, t] of Object.entries(a.byModel)) {
      const m = models.get(name) || { agents: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, usd: 0, cost: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } }
      m.agents++; m.input += t.input; m.cacheWrite += t.cacheWrite; m.cacheRead += t.cacheRead; m.output += t.output; m.usd += t.usd
      for (const k in t.cost) m.cost[k] += t.cost[k]
      models.set(name, m)
    }
  }

  const steps = new Map()
  for (const a of all) {
    const s = steps.get(a.step) || { agents: 0, usd: 0, minutes: 0 }
    s.agents++; s.usd += a.usd; s.minutes += a.minutes
    steps.set(a.step, s)
  }

  const out = []
  out.push('## issue-pipeline run stats', '')
  out.push(`Runs: ${runs.length - buildRuns.length} plan, ${buildRuns.length} build · build time ${mins(buildMinutes)} · planning ${mins(runMinutes(runs.filter(r => r.mode === 'plan')))} · agents waiting to start ${mins(waiting)}`)
  if (laneList.length) {
    const count = st => laneList.filter(l => l.status === st).length
    out.push(`Issues merged: ${mergedIssues} of ${allIssues} · lanes ${laneList.length} (${count('merged')} merged, ${laneList.filter(l => l.resolved).length} needed a merge resolved, ${count('stopped')} stopped, ${count('skipped')} skipped, ${count('not merged')} not merged) · waves ${waves.length}`)
  }
  out.push(`Agents: ${all.length} · ${mins(sum(all, a => a.minutes))} of agent time · ${mtok(sum(all, a => a.tokens))} tokens (input ${mtok(sum(all, a => a.input))}, cache writes ${mtok(sum(all, a => a.cacheWrite))}, cache reads ${mtok(sum(all, a => a.cacheRead))}, output ${mtok(sum(all, a => a.output))})`)
  out.push(`Cost at API list prices: ${money(usd)}` + (mergedIssues ? ` · ${money(usd / mergedIssues)} and ${mins(buildMinutes / mergedIssues)} of build time per merged issue` : '') + (laneList.length ? ` · ${money(usd / laneList.length)} per lane` : '') + (waves.length ? ` · ${mins(buildMinutes / waves.length)} per wave` : ''))
  const byCost = [...models].sort((a, b) => b[1].usd - a[1].usd)
  out.push('', '### Tokens per model', '', '| Model | Agents | Input | Cache writes | Cache reads | Output | Total |', '|---|---|---|---|---|---|---|')
  for (const [name, m] of byCost) out.push(`| ${name} | ${m.agents} | ${mtok(m.input)} | ${mtok(m.cacheWrite)} | ${mtok(m.cacheRead)} | ${mtok(m.output)} | ${mtok(m.input + m.cacheWrite + m.cacheRead + m.output)} |`)
  out.push('', '### Cost per model, by kind of token', '', '| Model | Input | Cache writes | Cache reads | Output | Total | Share |', '|---|---|---|---|---|---|---|')
  for (const [name, m] of byCost) out.push(`| ${name} | ${money(m.cost.input)} | ${money(m.cost.cacheWrite)} | ${money(m.cost.cacheRead)} | ${money(m.cost.output)} | ${money(m.usd)} | ${usd ? Math.round(100 * m.usd / usd) : 0}% |`)
  out.push('', '### Per step', '', '| Step | Agents | Cost | Agent time |', '|---|---|---|---|')
  for (const [step, s] of [...steps].sort((a, b) => b[1].usd - a[1].usd)) out.push(`| ${step} | ${s.agents} | ${money(s.usd)} | ${mins(s.minutes)} |`)
  if (waves.length) {
    out.push('', '### Per wave', '', '| Wave | Lanes | Time | Cost |', '|---|---|---|---|')
    for (const [n, w] of waves.entries()) {
      const end = w.agents.map(a => a.end).sort().at(-1)
      out.push(`| ${n + 1}${buildRuns.length > 1 ? ` (run ${runs.filter(r => r.mode !== 'plan').indexOf(runs[w.run]) + 1})` : ''} | ${w.lanes.join(', ')} | ${mins((Date.parse(end) - Date.parse(w.start)) / 60000)} | ${money(sum(w.agents, a => a.usd))} |`)
    }
  }
  if (laneList.length) {
    out.push('', '### Per lane', '', '| Lane | Issues | Status | Fix rounds | Cost | Agent time |', '|---|---|---|---|---|---|')
    for (const l of laneList) {
      out.push(`| ${l.id} | ${l.issues.map(n => '#' + n).join(' ')} | ${l.status}${l.resolved ? ', resolved' : ''} | ${l.fixRounds || 0} | ${money(l.usd || 0)} | ${mins(l.minutes || 0)} |`)
    }
  }
  out.push('', 'Agents only: the session that started the runs is not included. On a subscription the cost is what the same tokens would cost on the API, not a bill.')
  return { text: out.join('\n'), usd, mergedIssues, lanes: laneList, waves, steps: Object.fromEntries(steps), models: Object.fromEntries(models), buildMinutes }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const folders = process.argv.slice(2)
  if (!folders.length) {
    console.error('Usage: node run-stats.mjs <transcript folder> [<transcript folder> ...]\nA transcript folder is <session>/subagents/workflows/wf_<id>.')
    process.exit(2)
  }
  console.log(report(folders).text)
}
