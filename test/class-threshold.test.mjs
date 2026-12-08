import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { evaluate, warmIdleVerdict } from "../templates/clear-gate.mjs"
import { decideStop } from "../templates/keep-going.mjs"

function transcript(kind) {
  const p = join(mkdtempSync(join(tmpdir(), "class-")), "t.jsonl")
  const head = kind ? [{ type: "attachment", attachment: { type: "hook_success", stdout: `Mandate: m-17c9449eaf57 (kind: ${kind})` } }] : []
  writeFileSync(p, [...head, { type: "assistant", message: { content: [{ type: "text", text: "done" }], usage: { cache_read_input_tokens: 350_000 } } }]
    .map((r) => JSON.stringify(r)).join("\n") + "\n")
  return p
}

// set-core replay 2026-12-06: 300k pays for owner threads and desks, never for fleet workers.
test("--interactive-threshold applies to owner threads and desks; a fleet worker keeps --threshold", () => {
  const over = (kind) => evaluate({ dir: tmpdir(), sessionId: "aaaaaaaa-1111", transcriptPath: transcript(kind), interactiveThreshold: 300_000 })
    .gates.find((g) => g.name === "tokens").ok
  assert.equal(over(null), true)
  assert.equal(over("desk"), true)
  assert.equal(over("work"), false)
})

// Review 2026-11-29 of ffcbaaa: with --idle-floor under the armed floor, a paid handoff never cleared.
test("the armed floor never exceeds --idle-floor", () => {
  const v = warmIdleVerdict({ minutesOpt: 48, floor: 150_000, armedFloor: 250_000, tokens: 170_000, turnIdle: true,
    optoutOk: true, lastAt: 0, now: 49 * 60_000, markerMtime: 0 })
  assert.equal(v.due, true, v.reason)
})

// Review 2026-11-29 of 15945c9: WAITING ON was an unverified escape from keep-going.
test("prose 'Waiting on:' does not end keep-going, and WAITING ON does not skip the handoff demand", () => {
  assert.equal(decideStop({ message: "Waiting on: the agent" }).block, true)
  assert.equal(decideStop({ message: "WAITING ON: pid 99" }).block, false)
  const d = decideStop({ message: "WAITING ON: pid 99", tokens: 500_000, markerFresh: false })
  assert.equal(d.block, true)
  assert.match(d.reason, /Write the handoff NOW/)
})
