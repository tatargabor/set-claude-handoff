import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { evaluate, armMarker, NUDGE_PREFIX, idleCompactionSetting } from "../templates/clear-gate.mjs"

// The bug these guard: a size threshold can never precede the runtime's IDLE compaction. Measured
// 2026-11-23 in one product family's consumer trees, 122 of 348 auto compactions (every one of the 40
// under 250k) came after ≥ 45 min idle, median 54.8 min. The only trigger that can be first is a timer.

const SID = "abcdef12-3456-7890"
const S8 = "abcdef12"
const MIN = 60_000

function session({ tokens, idleMin, toolPending = false }) {
  const dir = mkdtempSync(join(tmpdir(), "warm-idle-"))
  const tr = join(dir, "t.jsonl")
  const lastAt = Date.now() - idleMin * MIN
  const content = toolPending ? [{ type: "tool_use", id: "t1" }] : [{ type: "text", text: "done" }]
  writeFileSync(tr, JSON.stringify({ type: "assistant", timestamp: new Date(lastAt).toISOString(),
    message: { content, usage: { input_tokens: 0, cache_read_input_tokens: tokens } } }) + "\n")
  return { dir, tr, lastAt }
}
function arm(dir, at) {
  writeFileSync(join(dir, "1123-aaaa--thread.md"), "# thread\n")
  const m = armMarker(dir, SID, "1123-aaaa--thread.md", { passed: true })
  utimesSync(m.path, new Date(at), new Date(at))
}
const run = (s, extra = {}) => evaluate({ dir: s.dir, sessionId: SID, transcriptPath: s.tr, ...extra })

test("AC-1: a 250k session idle 48 min, unarmed, never nudged → the nudge is due, named warm-idle — and a 230k one too, which the 240k size nudge never asks", () => {
  for (const tokens of [250_000, 230_000]) {
  const s = session({ tokens, idleMin: 48 })
  const r = run(s)
  assert.equal(r.idle.due, true, r.idle.reason)
  assert.equal(r.eligible, false, "unarmed: never cleared")
  assert.equal(r.nudge.due, true, r.nudge.reason)
  assert.equal(r.nudge.trigger, "warm-idle")
  }
})

test("AC-2: a 250k session idle 49 min with a passing marker from its last act → eligible, trigger warm-idle, below the 400k threshold", () => {
  const s = session({ tokens: 250_000, idleMin: 49 })
  arm(s.dir, s.lastAt)
  const r = run(s)
  assert.equal(r.eligible, true, JSON.stringify(r.gates))
  assert.equal(r.action, "clear")
  assert.equal(r.trigger, "warm-idle")
})

test("AC-3: a 150k session idle 50 min → nothing due, and the verdict names the floor", () => {
  const s = session({ tokens: 150_000, idleMin: 50 })
  arm(s.dir, s.lastAt)
  const r = run(s)
  assert.equal(r.idle.due, false)
  assert.match(r.idle.reason, /floor 200000/)
  assert.equal(r.eligible, false)
  assert.match(r.gates.find((g) => g.name === "tokens").detail, /warm-idle: 150000 < armed floor 200000/)
})

test("AC-4: idle 55 min with no armed handoff → no clear and no nudge (the runtime's compaction is under way); the reason says the warm window was missed", () => {
  const s = session({ tokens: 250_000, idleMin: 55 })
  // Pinned: the cut-off holds only while the runtime compacts, and this machine's own settings
  // may say otherwise — the test must not read the developer's ~/.claude.
  const r = run(s, { idleCompaction: true })
  assert.equal(r.idle.late, true)
  assert.match(r.idle.reason, /warm window missed/)
  assert.equal(r.eligible, false)
  assert.equal(r.nudge.due, false, "not even the size nudge types into a compacting session")
})

test("AC-5: a turn that is not idle is never due for idle, however old the last record", () => {
  const s = session({ tokens: 250_000, idleMin: 50, toolPending: true })
  arm(s.dir, s.lastAt)
  const r = run(s)
  assert.equal(r.idle.due, false)
  assert.match(r.idle.reason, /turn not idle/)
  assert.equal(r.eligible, false)
})

test("an armed handoff OLDER than the last work is not cleared for idle — the marker gate calls it stale and the session is asked for a fresh one (6 of 15 audited clear pairs had > 30 min of work after the last handoff write)", () => {
  const s = session({ tokens: 250_000, idleMin: 49 })
  arm(s.dir, s.lastAt - 120 * MIN)
  const r = run(s)
  assert.equal(r.eligible, false)
  assert.match(r.gates.find((g) => g.name === "marker").detail, /STALE: the session worked 120 min after its handoff/)
  assert.equal(r.nudge.due, true, r.nudge.reason)
  assert.equal(r.nudge.trigger, "warm-idle")
})

test("a handoff written after a warm-idle nudge is cleared at once, not 48 minutes later — the nudge's own turn restarts the idle clock", () => {
  const s = session({ tokens: 250_000, idleMin: 1 })
  writeFileSync(join(s.dir, NUDGE_PREFIX + S8), "2026-11-23T20:00:00Z /handoff warm-idle\n")
  utimesSync(join(s.dir, NUDGE_PREFIX + S8), new Date(s.lastAt - 5 * MIN), new Date(s.lastAt - 5 * MIN))
  arm(s.dir, s.lastAt)
  const r = run(s)
  assert.equal(r.eligible, true, r.idle.reason)
  assert.equal(r.trigger, "warm-idle")
  // …but a SIZE nudge's record does not shortcut the clock
  writeFileSync(join(s.dir, NUDGE_PREFIX + S8), "2026-11-23T20:00:00Z /handoff\n")
  utimesSync(join(s.dir, NUDGE_PREFIX + S8), new Date(s.lastAt - 5 * MIN), new Date(s.lastAt - 5 * MIN))
  assert.equal(run(s).eligible, false)
})

// B-270 (measured 2026-11-28): a 267k session with a FRESH marker was never cleared by a watcher
// running --idle-floor 300000 — "267055 < floor 300000" for ever — and at the 1 h cache TTL it
// cold-wrote 267k (×2 weighted ≈ 534k) where clear + idle-continue costs ≈ 160k. The handoff is
// already written, so the raised floor (which prices the ASK) must not hold an ARMED session.
test("an ARMED 267k session under a watcher's --idle-floor 300000 is still due: the armed floor 250000 judges it", () => {
  const s = session({ tokens: 267_000, idleMin: 49 })
  arm(s.dir, s.lastAt)
  const r = run(s, { idleFloor: 300_000 })
  assert.equal(r.idle.due, true, r.idle.reason)
  assert.match(r.idle.reason, /armed floor 250000/)
  assert.equal(r.eligible, true, JSON.stringify(r.gates))
  assert.equal(r.trigger, "warm-idle")
})

test("an UNARMED 267k session under --idle-floor 300000 is not due — the raised floor still prices the ask", () => {
  const s = session({ tokens: 267_000, idleMin: 49 })
  const r = run(s, { idleFloor: 300_000 })
  assert.equal(r.idle.due, false)
  assert.match(r.idle.reason, /267000 < floor 300000/)
  assert.equal(r.eligible, false)
})

test("a STALE marker does not buy the armed floor: the session worked after its handoff, the ask still prices it", () => {
  const s = session({ tokens: 267_000, idleMin: 49 })
  arm(s.dir, s.lastAt - 120 * MIN)
  const r = run(s, { idleFloor: 300_000 })
  assert.equal(r.idle.due, false)
  assert.match(r.idle.reason, /267000 < floor 300000/)
})

test("--armed-idle-floor 0 falls back to --idle-floor, so an existing unit can turn the split off", () => {
  const s = session({ tokens: 267_000, idleMin: 49 })
  arm(s.dir, s.lastAt)
  const r = run(s, { idleFloor: 300_000, armedIdleFloor: 0 })
  assert.equal(r.idle.due, false)
  assert.match(r.idle.reason, /267000 < armed floor 300000/)
})

test("with no flags the armed floor is the package default 200000: an armed 210k session is due", () => {
  const s = session({ tokens: 210_000, idleMin: 49 })
  arm(s.dir, s.lastAt)
  const r = run(s)
  assert.equal(r.idle.due, true, r.idle.reason)
  assert.equal(r.eligible, true)
})

test("--idle-minutes 0 turns the warm-idle trigger off", () => {
  const s = session({ tokens: 250_000, idleMin: 50 })
  arm(s.dir, s.lastAt)
  const r = run(s, { idleMinutes: 0 })
  assert.equal(r.idle.reason, "off")
  assert.equal(r.eligible, false)
})

// The runtime's idle compaction can be switched off ("idleCompaction": false — the owner did so on
// 2026-11-24 to let the warm-idle handoff take its place). The 54-min cut-off assumed it was on, so
// a session that slipped past the 48–54 window was dropped to the 400k size path for nothing.
function tree({ user, project, local } = {}) {
  const root = mkdtempSync(join(tmpdir(), "warm-idle-tree-"))
  const home = join(root, "home"), proj = join(root, "proj")
  for (const d of [join(home, ".claude"), join(proj, ".claude"), join(proj, ".set/handoff")]) mkdirSync(d, { recursive: true })
  if (user !== undefined) writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ idleCompaction: user }))
  if (project !== undefined) writeFileSync(join(proj, ".claude/settings.json"), JSON.stringify({ idleCompaction: project }))
  if (local !== undefined) writeFileSync(join(proj, ".claude/settings.local.json"), JSON.stringify({ idleCompaction: local }))
  return { home, proj, dir: join(proj, ".set/handoff") }
}

test("idleCompactionSetting: unset is the runtime default (on); the narrower scope wins — user < project < project-local", () => {
  assert.equal(idleCompactionSetting(tree()).on, true)
  const t1 = tree({ user: false })
  assert.equal(idleCompactionSetting({ projectDir: t1.proj, home: t1.home }).on, false)
  const t2 = tree({ user: false, project: true })
  assert.equal(idleCompactionSetting({ projectDir: t2.proj, home: t2.home }).on, true)
  const t3 = tree({ user: true, project: true, local: false })
  const r3 = idleCompactionSetting({ projectDir: t3.proj, home: t3.home })
  assert.equal(r3.on, false)
  assert.match(r3.source, /settings\.local\.json$/, "the verdict can name the scope that decided")
})

test("with idleCompaction false in the user settings, an unarmed 250k session idle 70 min is still due for warm-idle (nudged, not 'window missed') — the 54-min cut-off assumed a runtime compaction that is switched off", () => {
  const t = tree({ user: false })
  const tr = join(t.dir, "t.jsonl")
  writeFileSync(tr, JSON.stringify({ type: "assistant", timestamp: new Date(Date.now() - 70 * MIN).toISOString(),
    message: { content: [{ type: "text", text: "done" }], usage: { input_tokens: 250_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + "\n")
  const r = evaluate({ dir: t.dir, sessionId: SID, transcriptPath: tr, home: t.home })
  assert.equal(r.idle.late, false, r.idle.reason)
  assert.equal(r.idle.due, true, r.idle.reason)
  assert.equal(r.nudge.due, true, "an unarmed due session is asked for its handoff")
})
