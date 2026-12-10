import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  armMarker,
  evaluate,
  isFleetWorker,
  lastAssistantAt,
  openBackgroundAgents,
  sessionStartAt,
  tokensFromTranscript,
  transcriptIdle,
} from "../templates/clear-gate.mjs"
import { classifyInputRow, classifyStream } from "../templates/presence.mjs"
import { classifyActivity, classifyScreen, transcriptSaysSubmitted } from "../templates/turn-state.mjs"
import { misnamedSheet, targetOf } from "../templates/handoff-arm.mjs"
import { handoffCost, payback } from "../templates/handoff-cost.mjs"

const ROOT = resolve(import.meta.dirname, "..")
const WATCH = join(ROOT, "templates", "watch-auto-clear.sh")
const GATE = join(ROOT, "templates", "clear-gate.mjs")
const ARM = join(ROOT, "templates", "handoff-arm.mjs")
const REINJECT = join(ROOT, "templates", "hooks", "handoff-reinject-clear.mjs")

const VALID_SHEET = [
  "# HANDOFF: agy-test — 2026-12-10T22:00:00+01:00   ·   ID: 1210-abcd",
  "",
  "## 0. Start here — probe commands",
  "none",
  "## 1. Open work — EVERY thread on this line",
  "none",
  "## 2. What was decided (and where it is written)",
  "none",
  "## 3. What is blocked — DECISION or WORK",
  "none",
  "## 4. What this round measured / changed",
  "background processes: none left",
  "## 5. Next steps, in order",
  "1. continue",
  "## 6. What NOT to touch",
  "no parallel thread",
  "## 7. What we learned about the METHOD",
  "nothing methodological",
].join("\n")

const RULE = "─".repeat(60)

test("clear-gate: reads agy PLANNER_RESPONSE tokens, timestamp, idle states, mandate, and background subagents", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-gate-"))
  try {
    const tr = join(dir, "transcript_full.jsonl")
    const write = (recs) => writeFileSync(tr, recs.map((r) => JSON.stringify(r)).join("\n") + "\n")

    // Idle finished turn with mandate + tokens
    write([
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T21:00:00Z", content: "start" },
      { step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-10T21:00:01Z", content: "Mandate: m-1234abcd (kind: work)" },
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T21:00:05Z", input_tokens: 35_000, cache_read_tokens: 390_000, output_tokens: 400, tool_calls: [{ name: "run_command", args: { CommandLine: "echo hi" } }] },
      { step_index: 3, type: "GENERIC", status: "DONE", created_at: "2026-12-10T21:00:06Z", content: "hi" },
      { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T21:00:10Z", input_tokens: 2_500, cache_read_tokens: 422_500, output_tokens: 120, content: "All done." },
    ])
    assert.equal(tokensFromTranscript(tr), 425_000)
    assert.equal(lastAssistantAt(tr), Date.parse("2026-12-10T21:00:10Z"))
    assert.equal(isFleetWorker(tr), true)
    assert.equal(transcriptIdle(tr).idle, true)

    // Unanswered USER_INPUT -> not idle
    write([
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T21:00:00Z", content: "do work" },
    ])
    assert.equal(transcriptIdle(tr).idle, false)
    assert.match(transcriptIdle(tr).reason, /user message/)

    // Pending tool call -> not idle
    write([
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T21:00:00Z", content: "do work" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T21:00:02Z", tool_calls: [{ name: "read_file" }, { name: "run_command" }] },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-10T21:00:03Z", content: "file" },
    ])
    assert.equal(transcriptIdle(tr).idle, false)
    assert.match(transcriptIdle(tr).reason, /awaiting result: 1/)

    // Tool finished but model has not replied yet -> not idle
    write([
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T21:00:00Z", content: "do work" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T21:00:02Z", tool_calls: [{ name: "read_file" }] },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-10T21:00:03Z", content: "file" },
    ])
    assert.equal(transcriptIdle(tr).idle, false)
    assert.match(transcriptIdle(tr).reason, /awaiting assistant response/)

    // Backgrounded bash command followed by final assistant text -> idle
    write([
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T21:00:00Z", content: "watch" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T21:00:02Z", tool_calls: [{ name: "run_command" }] },
      { step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-10T21:00:03Z", content: "Tool is running as a background task with task id: abc/task-2" },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T21:00:04Z", content: "Watching in background." },
    ])
    assert.equal(transcriptIdle(tr).idle, true)

    // Canceled turn -> idle
    write([
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T21:00:00Z", content: "go" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "CANCELED", created_at: "2026-12-10T21:00:04Z" },
    ])
    assert.equal(transcriptIdle(tr).idle, true)

    // Open agy subagent blocks clear, and completion / kill clears it
    const subId = "2732a668-8cd8-407d-abf3-6eb1ee2f5596"
    write([
      { step_index: 0, type: "GENERIC", status: "DONE", created_at: "2026-12-10T21:00:03Z", content: `Created the following subagent:\n{\n  "conversationId":  "${subId}"\n}` },
    ])
    assert.deepEqual(openBackgroundAgents(tr), [subId])

    write([
      { step_index: 0, type: "GENERIC", status: "DONE", created_at: "2026-12-10T21:00:03Z", content: `Created the following subagent:\n{\n  "conversationId":  "${subId}"\n}` },
      { step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-10T21:02:00Z", content: `[Message] timestamp=2026-12-10T21:02:00Z sender=${subId} content=done` },
    ])
    assert.deepEqual(openBackgroundAgents(tr), [])

    write([
      { step_index: 0, type: "GENERIC", status: "DONE", created_at: "2026-12-10T21:00:03Z", content: `Created the following subagent:\n{\n  "conversationId":  "${subId}"\n}` },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T21:02:00Z", tool_calls: [{ name: "manage_subagents", args: { Action: "kill", ConversationIds: [subId] } }] },
    ])
    assert.deepEqual(openBackgroundAgents(tr), [])

    // sessionStartAt finds agy-sessions record
    const xdg = join(dir, "xdg")
    mkdirSync(join(xdg, "set-core", "agy-sessions"), { recursive: true })
    writeFileSync(join(xdg, "set-core", "agy-sessions", "99999.json"), JSON.stringify({
      pid: 99999, sessionId: "agy-sess-1234", harness: "agy", startedAt: 1700000000000, updatedAt: 1700000005000,
    }))
    assert.equal(sessionStartAt("agy-sess-1234", { home: dir, xdgDataHome: xdg }), 1700000000000)

    // Warm-idle on agy has no 54-min native compaction cut-off
    const hdir = join(dir, ".set", "handoff")
    mkdirSync(hdir, { recursive: true })
    write([
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T20:00:00Z", content: "work" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T20:00:10Z", input_tokens: 10_000, cache_read_tokens: 310_000, content: "done" },
    ])
    const v = evaluate({
      sessionId: "agy-sess-1234",
      transcriptPath: tr,
      dir: hdir,
      harness: "agy",
      idleMinutes: 48,
      idleFloor: 300_000,
      now: Date.parse("2026-12-10T21:10:00Z"), // 70 min idle
    })
    assert.equal(v.idle.due, true)
    assert.equal(v.idle.late, false)
    assert.equal(v.nudge.due, true)
    assert.equal(v.nudge.trigger, "warm-idle")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("presence + turn-state: classify agy rendered screens and raw ownerd streams accurately", () => {
  const emptyScreen = [
    `\x1b[90m${RULE}\x1b[39m`,
    `\x1b[94m>\x1b[39m`,
    `\x1b[90m${RULE}\x1b[2m\x1b[39m ctx 23.8k/1M \x1b[0m\x1b[90m──`,
    `? for shortcuts\x1b[39m    \x1b[33mauto\x1b[39m`,
  ].join("\n")
  assert.equal(classifyInputRow(emptyScreen), "empty")
  assert.equal(classifyScreen(emptyScreen), "idle")

  const ghostScreen = [
    `\x1b[90m${RULE}\x1b[39m`,
    `\x1b[94m>\x1b[39m \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[39m`,
    `\x1b[90m${RULE}\x1b[39m`,
    `? for shortcuts`,
  ].join("\n")
  assert.equal(classifyInputRow(ghostScreen), "ghost")
  assert.equal(classifyScreen(ghostScreen), "idle")

  const typedScreen = [
    `\x1b[90m${RULE}\x1b[39m`,
    `\x1b[94m>\x1b[39m hello world`,
    `\x1b[90m${RULE}\x1b[39m`,
  ].join("\n")
  assert.equal(classifyInputRow(typedScreen), "typed")

  // Trust dialog uses blue `>` WITHOUT horizontal rule borders — must fail closed (`unknown`)
  const trustDialog = [
    `Do you trust the contents of this project?`,
    `\x1b[94m> Yes, I trust this folder\x1b[39m`,
    `  \x1b[90mNo, exit\x1b[39m`,
  ].join("\n")
  assert.equal(classifyInputRow(trustDialog), "unknown")

  // Working agy screen: Braille spinner or `esc to cancel`
  const workingScreen = [
    `⣯  \x1b[94mR\x1b[90meading file...\x1b[m`,
    `\x1b[90m${RULE}\x1b[m`,
    `\x1b[94m>\x1b[m`,
    `\x1b[90m${RULE}\x1b[m`,
    `\x1b[90mesc to cancel\x1b[m`,
  ].join("\n")
  assert.equal(classifyScreen(workingScreen), "working")

  // Live ownerd stream: idle empty + statusline update that jumps down and back up
  const idleStream = [
    `\x1b[?2026h\x1b[90m${RULE}\x1b[m\r\n`,
    `\x1b[94m>\x1b[m\x1b[K\r\n`,
    `\x1b[90m${RULE}\x1b[m\r\n`,
    `\x1b[90m? for shortcuts\x1b[m\r\n\x1b[2A\x1b[2C\x1b[?2026l`,
    `\x1b[?2026h\n\n\n\x1b[76C6600/\x1b[3A\x1b[81D\x1b[?2026l`,
  ].join("")
  assert.equal(classifyStream(idleStream), "empty")
  assert.equal(classifyActivity(0, idleStream), "idle")
  assert.equal(classifyActivity(12, idleStream), "working")

  // Live ownerd stream: human typing incrementally after empty box paint
  const incrementalTypingStream = idleStream + `\x1b[?2026hs\x1b[?2026l\x1b[?2026hi\x1b[?2026l\x1b[?2026ht\x1b[?2026l`
  assert.equal(classifyStream(incrementalTypingStream), "typed")

  // Live ownerd stream: working footer (`esc to cancel` after `? for shortcuts`)
  const workingStream = idleStream + `\x1b[?2026h\r\n\x1b[90mesc to cancel\x1b[m\x1b[?2026l`
  assert.equal(classifyActivity(0, workingStream), "working")

  // transcriptSaysSubmitted recognizes agy USER_INPUT and ignores SYSTEM_MESSAGE
  const agyTranscript = [
    JSON.stringify({ type: "SYSTEM_MESSAGE", content: "Autopilot continue after an automatic /clear" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", content: "waiting" }),
  ].join("\n")
  assert.equal(transcriptSaysSubmitted(agyTranscript, "Autopilot continue"), false)
  const agySubmitted = agyTranscript + "\n" + JSON.stringify({ type: "USER_INPUT", content: "Autopilot continue after an automatic /clear (Handoff: ...)" })
  assert.equal(transcriptSaysSubmitted(agySubmitted, "Autopilot continue"), true)
})

test("handoff-arm + handoff-reinject-clear + handoff-cost: support agy payloads and transcripts", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-hooks-"))
  try {
    const hdir = join(dir, ".set", "handoff")
    mkdirSync(hdir, { recursive: true })
    const sheet = join(hdir, "1210-abcd--agy-test.md")
    writeFileSync(sheet, VALID_SHEET)

    // agy camelCase write_file payload
    const agyEv = {
      conversationId: "d7db12d7-5438-45df-8667-e0338e81f3db",
      cwd: dir,
      toolCall: { name: "write_file", args: { Path: sheet } },
    }
    assert.equal(targetOf(agyEv), sheet)

    const r = spawnSync(process.execPath, [ARM], { input: JSON.stringify(agyEv), encoding: "utf8" })
    assert.equal(r.status, 0)
    assert.ok(existsSync(join(hdir, ".written-d7db12d7")), "agy write_file armed .written-<session8>")

    // misnamed sheet via agy payload is caught
    const bad = join(hdir, "1210-zzzz--bad.md")
    writeFileSync(bad, "# HANDOFF: bad — 2026-12-10 · ID: 1210-zzzz\n")
    assert.equal(misnamedSheet({
      conversationId: "d7db12d7-5438-45df-8667-e0338e81f3db",
      cwd: dir,
      toolCall: { name: "write_file", args: { Path: bad } },
    }), bad)

    // reinject with explicit prev_session_id reloads the previous agy session's armed handoff
    const reinjectOut = spawnSync(process.execPath, [REINJECT], {
      input: JSON.stringify({
        source: "clear",
        session_id: "fb668f0c-0bae-4c98-b133-3d29de5585af",
        prev_session_id: "d7db12d7-5438-45df-8667-e0338e81f3db",
        cwd: dir,
      }),
      encoding: "utf8",
    })
    assert.equal(reinjectOut.status, 0)
    const parsed = JSON.parse(reinjectOut.stdout)
    assert.match(parsed.hookSpecificOutput.additionalContext, /1210-abcd--agy-test\.md/)
    assert.match(parsed.hookSpecificOutput.additionalContext, /previous|replaced/)

    // handoff-cost + payback on agy transcript
    const t0 = Date.parse("2026-12-10T21:00:00Z")
    const t1 = Date.parse("2026-12-10T21:01:00Z")
    const t2 = Date.parse("2026-12-10T21:01:20Z")
    const t3 = Date.parse("2026-12-10T21:01:30Z")
    const trText = [
      { step_index: 0, type: "PLANNER_RESPONSE", created_at: new Date(t0).toISOString(), input_tokens: 5_000, cache_read_tokens: 395_000, output_tokens: 200 },
      { step_index: 1, type: "USER_INPUT", created_at: new Date(t1).toISOString(), content: "/handoff" },
      { step_index: 2, type: "PLANNER_RESPONSE", created_at: new Date(t2).toISOString(), input_tokens: 2_000, cache_read_tokens: 400_000, output_tokens: 800 },
    ].map((x) => JSON.stringify(x)).join("\n")
    const cost = handoffCost(trText, t3, t3 + 1000, "1210-abcd--agy-test.md")
    assert.equal(cost.requests, 1)
    assert.equal(cost.contextBefore, 400_000)
    assert.equal(cost.cacheRead, 400_000)
    assert.equal(cost.output, 800)
    assert.equal(cost.equiv, 2_000 + 40_000 + 4_000)

    const freshText = Array.from({ length: 5 }, (_, i) => JSON.stringify({
      step_index: i, type: "PLANNER_RESPONSE", created_at: new Date(t3 + i * 1000).toISOString(),
      input_tokens: 10_000, cache_read_tokens: 90_000, output_tokens: 100,
    })).join("\n")
    const pb = payback(freshText, 400_000, 5)
    assert.equal(pb.avgContext, 100_000)
    assert.equal(pb.savedEquiv, 150_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("watch-auto-clear.sh: discovers live agy session, nudges /handoff, fires /clear, and confirms auto-continue", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-watch-"))
  try {
    const home = join(root, "home")
    const xdg = join(root, "xdg")
    const tree = join(root, "proj")
    const hdir = join(tree, ".set", "handoff")
    const bin = join(root, "bin")
    const agyDir = join(xdg, "set-core", "agy-sessions")
    const oldSid = "1111aaaa-0000-4000-8000-000000000001"
    const newSid = "2222bbbb-0000-4000-8000-000000000002"
    const oldTr = join(home, ".gemini", "antigravity-cli", "brain", oldSid, ".system_generated", "logs", "transcript_full.jsonl")
    const newTr = join(home, ".gemini", "antigravity-cli", "brain", newSid, ".system_generated", "logs", "transcript_full.jsonl")
    const keysLog = join(root, "keys.log")

    for (const d of [home, agyDir, hdir, bin, join(oldTr, ".."), join(newTr, "..")]) mkdirSync(d, { recursive: true })

    // Old agy session at 420k tokens, idle, initially unarmed -> should nudge /handoff
    const nowIso = new Date().toISOString()
    writeFileSync(oldTr, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: nowIso, content: "work" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: nowIso, input_tokens: 20_000, cache_read_tokens: 400_000, output_tokens: 200, content: "done" },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n")

    const pid = process.pid
    const recPath = join(agyDir, `${pid}.json`)
    writeFileSync(recPath, JSON.stringify({
      pid, sessionId: oldSid, transcriptPath: oldTr, cwd: tree, harness: "agy", status: "idle",
      startedAt: Date.now() - 60_000, updatedAt: Date.now(),
    }))

    // Fake tmux that renders an idle agy TUI and logs every send-keys; on `/clear` Enter it
    // simulates set-agy-statusline updating the PID record to `newSid`, and on continue Enter
    // writes USER_INPUT to the fresh agy transcript.
    const tmuxShim = join(bin, "tmux")
    writeFileSync(tmuxShim, `#!/usr/bin/env bash
case "$1" in
  list-panes) printf '%s\\tfake:0.0\\n' "${pid}" ;;
  capture-pane)
    printf '\\033[90m%s\\033[39m\\n\\033[94m>\\033[39m\\n\\033[90m%s\\033[39m\\n? for shortcuts\\n' "${RULE}" "${RULE}"
    ;;
  send-keys)
    shift
    printf '%s\\n' "$*" >> "${keysLog}"
    if printf '%s' "$*" | grep -q -- "-l /clear"; then
      printf '{"pid":%s,"sessionId":"%s","transcriptPath":"%s","cwd":"%s","harness":"agy","status":"idle","updatedAt":%s}\\n' \
        "${pid}" "${newSid}" "${newTr}" "${tree}" "$(date +%s)000" > "${recPath}"
    fi
    if printf '%s' "$*" | grep -q -- "Autopilot continue"; then
      printf '{"step_index":0,"type":"USER_INPUT","status":"DONE","created_at":"%s","content":"Autopilot continue after an automatic /clear"}\\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${newTr}"
    fi
    ;;
esac
`)
    chmodSync(tmuxShim, 0o755)

    // 1) Unarmed -> watcher nudges /handoff
    spawnSync("timeout", ["3", "bash", WATCH, "--dir", tree, "--gate", GATE, "--interval", "1", "--idle-minutes", "0"], {
      env: { ...process.env, HOME: home, XDG_DATA_HOME: xdg, HANDOFF_TEST_ALLOW_DEAD_AGY: "1", PATH: `${bin}:${process.env.PATH}` },
      encoding: "utf8",
    })
    const keys1 = existsSync(keysLog) ? readFileSync(keysLog, "utf8").trim().split("\n") : []
    assert.deepEqual(keys1, ["-t fake:0.0 -l /handoff", "-t fake:0.0 Enter"])

    // 2) Arm the handoff and re-run watcher with --auto-continue default -> fires /clear + confirms continue
    writeFileSync(keysLog, "")
    const sheet = join(hdir, "1210-abcd--agy-test.md")
    writeFileSync(sheet, VALID_SHEET)
    armMarker(hdir, oldSid, sheet, { passed: true })
    spawnSync("timeout", ["10", "bash", WATCH, "--dir", tree, "--gate", GATE, "--interval", "1", "--idle-minutes", "0", "--auto-continue", "default", "--continue-delay", "1", "--continue-wait", "5"], {
      env: { ...process.env, HOME: home, XDG_DATA_HOME: xdg, HANDOFF_TEST_ALLOW_DEAD_AGY: "1", PATH: `${bin}:${process.env.PATH}` },
      encoding: "utf8",
    })
    const log = readFileSync(join(hdir, "auto-clear.log"), "utf8")
    assert.match(log, /FIRE\s+1111aaaa.*\/clear/, log)
    assert.match(log, /CONTINUE confirmed/, log)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
