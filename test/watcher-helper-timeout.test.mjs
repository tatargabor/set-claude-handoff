import { test } from "node:test"
import assert from "node:assert/strict"
import { runWatcher, SID } from "./helpers/watcher-harness.mjs"

// The bug this guards, measured 2026-11-28: four consumer watchers each sat on ONE clear-gate.mjs
// call that never returned — 21 h, 24 h, 69.5 h and 69.6 h — because the watcher ran its node
// helpers with no timeout. No session of those trees was evaluated, nothing was logged, and one
// session ran on to 518k and was compacted natively. A hung helper must cost one round, be logged
// as a timeout, and the loop must go on.

// Never exits on its own: an open interval keeps the event loop alive (the measured hang was at
// process exit, but from the watcher's side the shape is the same — the call never returns).
const HANGING_GATE = "setInterval(() => {}, 1 << 30)\n"
// Also ignores TERM, so only the KILL escalation ends it.
const TERM_PROOF_GATE = "process.on('SIGTERM', () => {})\nsetInterval(() => {}, 1 << 30)\n"

const timeouts = (log) => log.split("\n").filter((l) => / timeout  node clear-gate\.mjs ran past 1s/.test(l))

test("a gate call that never returns is killed after --helper-timeout, logged as a timeout, and the watcher goes on to the next round", () => {
  const r = runWatcher({ tokens: 100_000, seconds: 6, gateBody: HANGING_GATE, extraArgs: ["--helper-timeout", "1"] })
  assert.ok(timeouts(r.log).length >= 2, `expected a timeout line in more than one round (the loop went on):\n${r.log}`)
  assert.match(r.log, new RegExp(`skip  ${SID}  gate errored`), r.log)
  assert.deepEqual(r.keys, [], "nothing is typed on a failed gate call")
  assert.match(r.log, /watcher started .* helper-timeout=1s via timeout/, "the started line says the bound is on")
})

test("without timeout(1) (macOS, no coreutils) the watchdog fallback bounds the call the same way", () => {
  const r = runWatcher({ tokens: 100_000, seconds: 6, gateBody: HANGING_GATE, extraArgs: ["--helper-timeout", "1"],
    env: { HANDOFF_TEST_NO_TIMEOUT_BIN: "1" } })
  assert.ok(timeouts(r.log).length >= 2, `expected a timeout line in more than one round:\n${r.log}`)
  assert.match(r.log, new RegExp(`skip  ${SID}  gate errored`), r.log)
})

test("a helper that ignores TERM is KILLed 5 s later, by timeout(1) and by the fallback alike", () => {
  for (const env of [{}, { HANDOFF_TEST_NO_TIMEOUT_BIN: "1" }]) {
    const r = runWatcher({ tokens: 100_000, seconds: 9, gateBody: TERM_PROOF_GATE, extraArgs: ["--helper-timeout", "1"], env })
    const cut = timeouts(r.log)
    assert.ok(cut.length >= 1, `${JSON.stringify(env)}: the TERM-proof gate was never cut off:\n${r.log}`)
    // timeout(1) reports 124 even after it had to KILL; the fallback reports the signal (137). Either
    // way the cut comes 1 s + the 5 s grace after the round started, not at the 1 s TERM.
    const at = (l) => Date.parse(l.slice(0, 20))
    const started = r.log.split("\n").find((l) => / watcher started /.test(l))
    assert.ok(at(cut[0]) - at(started) >= 5000, `${JSON.stringify(env)}: cut before the KILL grace:\n${r.log}`)
  }
})

test("--helper-timeout refuses a non-number at startup — an empty value would have turned every bound off", () => {
  const r = runWatcher({ tokens: 100_000, seconds: 2, extraArgs: ["--helper-timeout", "soon"] })
  assert.equal(r.status, 2, r.stderr)
  assert.match(r.stderr, /--helper-timeout: whole seconds expected, got 'soon'/)
})
