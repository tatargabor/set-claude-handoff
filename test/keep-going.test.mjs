import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, utimesSync, truncateSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decideStop, lastHumanPrompt, lastAssistantText, DEFAULTS } from "../templates/keep-going.mjs"
import { missingParts, bashHandoffTarget, targetOf } from "../templates/handoff-arm.mjs"

const base = { message: "Committed. Next I will run the suite.", tokens: 100_000, markerAgeMs: null, killed: null, human: "h1" }

test("an ordinary stop is blocked and told to continue — the rule: stop only on a real question", () => {
  const d = decideStop(base)
  assert.equal(d.block, true)
  assert.match(d.reason, /Do not stop here/)
  assert.match(d.reason, /NEED INPUT:/)
})

test("a permission-style question does NOT stop the session — only the explicit NEED INPUT line does", () => {
  assert.equal(decideStop({ ...base, message: "Tests are green. Want me to push?" }).block, true)
  assert.equal(decideStop({ ...base, message: "Two options remain.\n\nNEED INPUT: which customer tier gets the discount?" }).block, false)
  assert.equal(decideStop({ ...base, message: "**NEED INPUT:** the API key for staging" }).block, false, "markdown-wrapped marker")
  assert.equal(decideStop({ ...base, message: "ALL DONE: every task is finished and committed." }).block, false)
})

test("a marker merely MENTIONED mid-sentence does not count — only a line that starts with it", () => {
  assert.equal(decideStop({ ...base, message: "I will write NEED INPUT: lines when needed." }).block, true)
})

test("a WAITING ON line stops the session — B-277: a warm-idle reload parked on a process, fleet agent or bus notice re-arms that wait and must not be told to keep working", () => {
  // The re-armed wait: the handoff named a fleet agent pid, the reload checked it and parked.
  assert.equal(decideStop({ ...base, message: "WAITING ON: fleet agent pid 4242 (ps -p says running); watch re-armed, no other work." }).block, false)
  assert.equal(decideStop({ ...base, message: "**WAITING ON:** the box-free notice on the shared test machine" }).block, false, "markdown-wrapped marker")
  // A wait the session only TALKS about is not a stop: the marker must start its own line.
  assert.equal(decideStop({ ...base, message: "Next I will end on a WAITING ON: line once the agent finishes." }).block, true)
})

test("background tasks running ⇒ the stop is allowed (their notification wakes the session)", () => {
  assert.equal(decideStop({ ...base, backgroundTasks: [{ id: "b1" }] }).block, false)
})

test("B-294: the standing sac inbox watch alone is not background work — the stop is blocked", () => {
  const watch = { id: "w1", type: "shell", command: "SET_AGENT_NAME=p SET_AGENT_ROOM=a,b /usr/bin/node /x/set-agent-comm/bin/sac.mjs wait --once" }
  assert.equal(decideStop({ ...base, backgroundTasks: [watch] }).block, true)
  // the watch beside real work: the real work still decides, and only it is counted
  const d = decideStop({ ...base, backgroundTasks: [watch, { id: "b1", command: "npm test" }] })
  assert.equal(d.block, false)
  assert.match(d.why, /^1 background task/)
  // a command that merely mentions sac is real work
  assert.equal(decideStop({ ...base, backgroundTasks: [{ id: "b2", command: "sac send --room x hello" }] }).block, false)
})

test("the kill switch always allows the stop", () => {
  assert.equal(decideStop({ ...base, killed: ".no-keepgoing" }).block, false)
})

test("at the limit with no armed handoff: blocked with 'write the handoff', at most 3 times", () => {
  let state = {}
  for (let i = 1; i <= DEFAULTS.handoffNudges; i++) {
    const d = decideStop({ ...base, tokens: 520_000, state })
    assert.equal(d.block, true, `nudge ${i}`)
    assert.match(d.reason, /Write the handoff NOW/)
    assert.match(d.reason, /Write or Edit tool \(never Bash\)/)
    state = d.state
  }
  const last = decideStop({ ...base, tokens: 520_000, state })
  assert.equal(last.block, false, "after 3 unanswered nudges it stops so a human sees it")
  assert.match(last.why, /stopping so a human sees it/)
})

test("at the limit WITH a fresh armed handoff: the stop is allowed so the watcher can clear", () => {
  assert.equal(decideStop({ ...base, tokens: 520_000, markerAgeMs: 60_000 }).block, false)
  assert.equal(decideStop({ ...base, tokens: 520_000, markerAgeMs: 2 * 3600_000 }).block, true, "an old marker is not this round's handoff")
})

test("the budget runs out, and a new HUMAN prompt resets it", () => {
  let state = {}
  for (let i = 0; i < 3; i++) state = decideStop({ ...base, state, opts: { max: 3 } }).state
  assert.equal(decideStop({ ...base, state, opts: { max: 3 } }).block, false, "3/3 spent ⇒ stop")
  assert.equal(decideStop({ ...base, human: "h2", state, opts: { max: 3 } }).block, true, "new human prompt ⇒ fresh budget")
})

test("no human prompt found (null) does NOT reset the budget on every stop — it must still run out", () => {
  let state = {}
  for (let i = 0; i < 2; i++) state = decideStop({ ...base, human: null, state, opts: { max: 2 } }).state
  assert.equal(decideStop({ ...base, human: null, state, opts: { max: 2 } }).block, false)
})

test("the hook's own nudges (isMeta user entries) are not human prompts — measured transcript shape", () => {
  const lines = [
    { type: "user", uuid: "u1", message: { role: "user", content: "fix the login bug" } },
    { type: "assistant", message: { content: [{ type: "text", text: "Fixed." }] } },
    { type: "user", uuid: "m1", isMeta: true, message: { role: "user", content: "Stop hook feedback:\n[keep-going 1/40] Do not stop here" } },
    { type: "user", uuid: "t1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } },
    { type: "user", uuid: "c1", message: { role: "user", content: "<local-command-caveat>Caveat</local-command-caveat>" } },
  ].map((e) => JSON.stringify(e))
  assert.equal(lastHumanPrompt(lines), "u1")
  assert.equal(lastAssistantText(lines), "Fixed.")
})

const SHEET = `# HANDOFF: x — 2026-09-21T10:00:00Z   ·   ID: 0921-abcd

## 0. Start here — probe commands
none
## 1. Open work — EVERY thread on this line
none
## 2. What was decided (and where it is written)
none
## 3. What is blocked — DECISION or WORK
none
## 4. What this round measured / changed
none
## 5. Next steps, in order
none
## 6. What NOT to touch
none
## 7. What we learned about the METHOD
none left
`

test("handoff-arm: a complete sheet passes, a missing section is named", () => {
  assert.deepEqual(missingParts(SHEET), [])
  assert.deepEqual(missingParts(SHEET.replace(/## 3\. .*\n/, "")), ["section `## 3.`"])
})

test("handoff-arm: Bash counts only a sheet the command names AND that was just written", () => {
  const dir = mkdtempSync(join(tmpdir(), "arm-"))
  mkdirSync(join(dir, ".set/handoff"), { recursive: true })
  const f = join(dir, ".set/handoff/0921-abcd--x.md")
  writeFileSync(f, SHEET)
  assert.equal(bashHandoffTarget(`f=.set/handoff/0921-abcd--x.md && cat > "$f" <<'EOF'`, dir), f, "path set in a variable — the measured heredoc shape")
  assert.equal(targetOf({ tool_name: "Write", cwd: dir, tool_input: { file_path: f } }), f)
  assert.equal(targetOf({ tool_name: "Write", cwd: dir, tool_input: { file_path: join(dir, ".set/handoff/scratch/notes.md") } }), "", "not a sheet")
  const old = (Date.now() - 600_000) / 1000
  utimesSync(f, old, old)
  assert.equal(bashHandoffTarget(`sed -n 1,20p .set/handoff/0921-abcd--x.md`, dir), "", "a READ of an old sheet arms nothing")
})

test("handoff-arm as a hook: arms on a passing write, disarms and warns on a failing one", () => {
  const dir = mkdtempSync(join(tmpdir(), "arm-"))
  mkdirSync(join(dir, ".set/handoff"), { recursive: true })
  const f = join(dir, ".set/handoff/0921-abcd--x.md")
  const run = () => execFileSync("node", [new URL("../templates/handoff-arm.mjs", import.meta.url).pathname], {
    input: JSON.stringify({ tool_name: "Write", session_id: "abcd1234-ffff", cwd: dir, tool_input: { file_path: f } }), encoding: "utf8" })
  writeFileSync(f, SHEET)
  assert.equal(run(), "")
  const marker = join(dir, ".set/handoff/.written-abcd1234")
  assert.ok(existsSync(marker))
  assert.match(readFileSync(marker, "utf8"), /0921-abcd--x\.md/)
  writeFileSync(f, SHEET.replace(/## 5\. .*\n/, ""))
  assert.match(run(), /NOT armed.*## 5\./)
  assert.ok(!existsSync(marker), "a broken rewrite must not leave the session armed on the old sheet")
})

test("keep-going as a hook: prints a block decision on an ordinary stop, nothing when killed", () => {
  const dir = mkdtempSync(join(tmpdir(), "kg-"))
  const tr = join(dir, "t.jsonl")
  writeFileSync(tr, [
    { type: "user", uuid: "u1", message: { role: "user", content: "go" } },
    { type: "assistant", message: { content: [{ type: "text", text: "Step 1 done." }], usage: { input_tokens: 10, cache_read_input_tokens: 1000 } } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n")
  const run = (entry = "cli", extra = []) => execFileSync("node", [new URL("../templates/keep-going.mjs", import.meta.url).pathname, "stop", ...extra], {
    input: JSON.stringify({ session_id: "kkkk1111-x", cwd: dir, transcript_path: tr }), encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: "", CLAUDE_CODE_ENTRYPOINT: entry } })
  const out = JSON.parse(run())
  assert.equal(out.decision, "block")
  assert.match(out.reason, /keep-going 1\/40/)
  assert.match(readFileSync(join(dir, ".set/handoff/keep-going.log"), "utf8"), /block kkkk1111  continue 1\/40/)
  assert.equal(run("sdk-cli"), "", "a headless claude -p run is left alone by default (measured entrypoint)")
  assert.equal(JSON.parse(run("sdk-cli", ["--headless"])).decision, "block", "…unless --headless")
  writeFileSync(join(dir, ".set/handoff/.no-keepgoing"), "")
  assert.equal(run(), "")
})

test("keep-going at the limit: a handoff 20 min old with 20 min of work after it is NOT 'armed — waiting for the auto-clear' — the gate calls it stale and would never clear it, so keep-going asks for a fresh one (the two definitions drifted: 30-min wall clock vs last act)", () => {
  assert.equal(decideStop({ ...base, tokens: 410_000, markerAgeMs: 20 * 60_000, markerFresh: false }).block, true, "stale ⇒ ask")
  assert.equal(decideStop({ ...base, tokens: 410_000, markerAgeMs: 20 * 60_000, markerFresh: true }).block, false, "fresh ⇒ wait for the clear")

  const dir = mkdtempSync(join(tmpdir(), "kg-fresh-"))
  const hd = join(dir, ".set/handoff"); mkdirSync(hd, { recursive: true })
  const tr = join(dir, "t.jsonl")
  const lastAt = Date.now() - 60_000
  writeFileSync(tr, [
    { type: "user", uuid: "u1", message: { role: "user", content: "go" } },
    { type: "assistant", timestamp: new Date(lastAt).toISOString(), message: { content: [{ type: "text", text: "Step 9 done." }], usage: { input_tokens: 0, cache_read_input_tokens: 410_000 } } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n")
  mkdirSync(join(dir, ".claude/hooks"), { recursive: true }); writeFileSync(join(dir, ".claude/hooks/watch-auto-clear.sh"), "")
  const marker = join(hd, ".written-kkkk2222")
  writeFileSync(marker, "x 1123-cccc--t.md\n")
  const t = new Date(lastAt - 20 * 60_000); utimesSync(marker, t, t)
  const out = execFileSync("node", [new URL("../templates/keep-going.mjs", import.meta.url).pathname, "stop"], {
    input: JSON.stringify({ session_id: "kkkk2222-x", cwd: dir, transcript_path: tr }), encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: "", CLAUDE_CODE_ENTRYPOINT: "cli" } })
  assert.match(JSON.parse(out).reason, /Write the handoff NOW/, "the hook measures freshness from the transcript")
})

test("keep-going's default threshold IS the gate's — one constant, so a gate change cannot leave keep-going behind", async () => {
  const { DEFAULT_THRESHOLD } = await import("../templates/clear-gate.mjs")
  assert.equal(DEFAULTS.threshold, DEFAULT_THRESHOLD)
})

test("a handoff written under a hand-typed, non-hex ID is announced, not silently left unarmed — measured 2026-11-23: `1102-n8gt--….md` kept its session unarmed for two days with no word why", () => {
  const dir = mkdtempSync(join(tmpdir(), "arm-misnamed-"))
  mkdirSync(join(dir, ".set/handoff"), { recursive: true })
  const run = (name) => execFileSync("node", [new URL("../templates/handoff-arm.mjs", import.meta.url).pathname], {
    input: JSON.stringify({ tool_name: "Write", session_id: "abcd1234-ffff", cwd: dir, tool_input: { file_path: join(dir, ".set/handoff", name) } }), encoding: "utf8" })
  writeFileSync(join(dir, ".set/handoff/1102-n8gt--plan.md"), "# HANDOFF: plan — 2026-11-02 · ID: 1102-n8gt\n")
  assert.match(run("1102-n8gt--plan.md"), /NOT armed for auto-clear: a handoff file must be named/)
  assert.match(readFileSync(join(dir, ".set/handoff/auto-clear.log"), "utf8"), /1102-n8gt--plan\.md is not a handoff path/)
  writeFileSync(join(dir, ".set/handoff/0930-geo-research.md"), "# Research notes\n")
  assert.equal(run("0930-geo-research.md"), "", "a parked research note (no HANDOFF header) stays quiet")
})

test("a transcript over 512 MB is read by its tail — measured in a consumer review 2026-11-08: a whole read cost 2 s and 1.5 GB per PostToolUse at 300 MB, and over 512 MB it cannot become one string, so the hook lost the token count", async () => {
  const { tokensFromTranscript, lastAssistantAt, transcriptIdle } = await import("../templates/clear-gate.mjs")
  const dir = mkdtempSync(join(tmpdir(), "kg-big-"))
  const tr = join(dir, "t.jsonl")
  writeFileSync(tr, "")
  truncateSync(tr, 600 * 1024 * 1024) // sparse: no disk, no memory unless someone reads it whole
  const at = new Date().toISOString()
  appendFileSync(tr, "\n" + JSON.stringify({ type: "assistant", timestamp: at,
    message: { content: [{ type: "text", text: "done" }], usage: { input_tokens: 1, cache_read_input_tokens: 410_000 } } }) + "\n")
  assert.equal(tokensFromTranscript(tr), 410_001)
  assert.equal(lastAssistantAt(tr), Date.parse(at))
  assert.equal(transcriptIdle(tr).idle, true)
})

test("H1: a budget that cannot be written lets the stop through — measured in a consumer review 2026-11-08: an unwritable state file restarted the budget on every Stop, 60 blocks of 60 stops", () => {
  const dir = mkdtempSync(join(tmpdir(), "kg-h1-"))
  mkdirSync(join(dir, ".set/handoff/.keepgoing-kkkk3333.json"), { recursive: true }) // a directory: writeFileSync fails
  const tr = join(dir, "t.jsonl")
  writeFileSync(tr, JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "go" } }) + "\n")
  const out = execFileSync("node", [new URL("../templates/keep-going.mjs", import.meta.url).pathname, "stop"], {
    input: JSON.stringify({ session_id: "kkkk3333-x", cwd: dir, transcript_path: tr, last_assistant_message: "Step done." }), encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: "", CLAUDE_CODE_ENTRYPOINT: "cli" } })
  assert.equal(out, "", "no block")
  assert.match(readFileSync(join(dir, ".set/handoff/keep-going.log"), "utf8"), /budget state cannot be written/)
})

test("H1: keep-going's own nudge is never the last human prompt, even unmarked — it would reset the budget", () => {
  const lines = [
    { type: "user", uuid: "human-1", message: { role: "user", content: "fix the tests" } },
    { type: "user", uuid: "nudge-1", message: { role: "user", content: "[keep-going 3/40] Do not stop here — continue" } },
  ].map((e) => JSON.stringify(e))
  assert.equal(lastHumanPrompt(lines), "human-1")
})

test("H2: the continue nudge says an outward, irreversible or permission step is never covered by earlier words — a consumer review saw it push a session past a mail preview's OK", () => {
  assert.match(decideStop(base).reason, /outward, irreversible or permission step .* is never covered by earlier words/)
})

test("M3: the kill switch is found from CLAUDE_PROJECT_DIR, not the shell's cwd — a session that cd'd into a subdirectory lost its switch, state and budget (consumer review 2026-11-08)", () => {
  const dir = mkdtempSync(join(tmpdir(), "kg-m3-"))
  mkdirSync(join(dir, ".set/handoff"), { recursive: true }); mkdirSync(join(dir, "sub"))
  writeFileSync(join(dir, ".set/handoff/.no-keepgoing"), "")
  const tr = join(dir, "t.jsonl")
  writeFileSync(tr, JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "go" } }) + "\n")
  const out = execFileSync("node", [new URL("../templates/keep-going.mjs", import.meta.url).pathname, "stop"], {
    input: JSON.stringify({ session_id: "kkkk4444-x", cwd: join(dir, "sub"), transcript_path: tr, last_assistant_message: "Step done." }), encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: "", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_PROJECT_DIR: dir } })
  assert.equal(out, "", "the project's .no-keepgoing holds in a subdirectory")
  assert.ok(!existsSync(join(dir, "sub/.set")), "nothing is written under the subdirectory")
})

test("M5: no auto-clear watcher in the project ⇒ no handoff demand at the limit, only the continue rule — a consumer review found sessions told to write handoffs nobody would clear (2026-11-08)", () => {
  const at = { ...base, tokens: 410_000 }
  assert.match(decideStop({ ...at, autoClear: false }).reason, /keep-going 1\/40/)
  assert.match(decideStop({ ...at, autoClear: true }).reason, /Write the handoff NOW/)

  const dir = mkdtempSync(join(tmpdir(), "kg-m5-"))
  const tr = join(dir, "t.jsonl")
  writeFileSync(tr, [
    { type: "user", uuid: "u1", message: { role: "user", content: "go" } },
    { type: "assistant", message: { content: [{ type: "text", text: "Step done." }], usage: { input_tokens: 0, cache_read_input_tokens: 410_000 } } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n")
  const run = (mode) => execFileSync("node", [new URL("../templates/keep-going.mjs", import.meta.url).pathname, mode], {
    input: JSON.stringify({ session_id: "kkkk5555-x", cwd: dir, transcript_path: tr }), encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: "", CLAUDE_CODE_ENTRYPOINT: "cli" } })
  assert.equal(run("post"), "", "no early handoff warning without a watcher")
  assert.doesNotMatch(JSON.parse(run("stop")).reason, /Write the handoff/)
})

test("stop mode treats the exclusion like no watcher — an excluded session at the limit with a FRESH marker was told 'the handoff is armed — waiting for the auto-clear' and waited for ever: the watcher skips it by the start filter, so the clear it waits for can never come", () => {
  const dir = mkdtempSync(join(tmpdir(), "kg-excl-stop-"))
  const hd = join(dir, ".set/handoff"); mkdirSync(hd, { recursive: true })
  const tr = join(dir, "t.jsonl")
  const now = new Date().toISOString()
  writeFileSync(tr, [
    { type: "user", uuid: "u1", message: { role: "user", content: "go" } },
    { type: "assistant", timestamp: now, message: { content: [{ type: "text", text: "Step done." }], usage: { input_tokens: 0, cache_read_input_tokens: 410_000 } } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n")
  writeFileSync(join(hd, ".watcher-alive"), `${Date.now()} 60s watcher\n`) // a live watcher heartbeat
  writeFileSync(join(hd, ".written-gggg6666"), `${now} 1123-cccc--t.md\n`) // fresh: the handoff was the last act
  writeFileSync(join(hd, ".excluded-gggg6666"), `${now} claude --resume gggg6666-x\nExcluded by the start filter: started before --started-after.\n`)
  const out = execFileSync("node", [new URL("../templates/keep-going.mjs", import.meta.url).pathname, "stop"], {
    input: JSON.stringify({ session_id: "gggg6666-x", cwd: dir, transcript_path: tr }), encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: "", CLAUDE_CODE_ENTRYPOINT: "cli" } })
  assert.match(JSON.parse(out).reason, /keep-going 1\/40/, "it keeps working, it does not wait")
  const log = readFileSync(join(hd, "keep-going.log"), "utf8")
  assert.doesNotMatch(log, /waiting for the auto-clear/, "the for-ever wait is not offered")
  assert.match(log, /block gggg6666  continue 1\/40/)
})

test("the start-filter exclusion is surfaced to the session ONCE through keep-going's post hook, with the resume command — measured 2026-11-23: one tree's only working session was skipped 2858 times and had no word of it (change started-after-self-exclusion)", () => {
  const dir = mkdtempSync(join(tmpdir(), "kg-excl-"))
  const hd = join(dir, ".set/handoff"); mkdirSync(hd, { recursive: true })
  const tr = join(dir, "t.jsonl")
  writeFileSync(tr, JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "go" } }) + "\n")
  // Line 1's command carries `--verbose` on purpose: the plain `claude --resume <id>` equals the
  // hook's fallback, and an assertion on the fallback proves the record was never read.
  writeFileSync(join(hd, ".excluded-eeee1111"),
    "2026-11-23T20:15:00Z claude --resume eeee1111-2222-3333-4444-555566667777 --verbose\nExcluded by the start filter: started before --started-after.\n")
  const run = () => execFileSync("node", [new URL("../templates/keep-going.mjs", import.meta.url).pathname, "post"], {
    input: JSON.stringify({ session_id: "eeee1111-2222-3333-4444-555566667777", cwd: dir, transcript_path: tr }), encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: "", CLAUDE_CODE_ENTRYPOINT: "cli" } })
  const out = JSON.parse(run())
  assert.match(out.hookSpecificOutput.additionalContext, /claude --resume eeee1111-2222-3333-4444-555566667777 --verbose/, "the way out, verbatim from the record's line 1 — not the fallback")
  assert.match(out.hookSpecificOutput.additionalContext, /no automatic clear/, "what being excluded means")
  assert.equal(run(), "", "said once")
  assert.equal((readFileSync(join(hd, "keep-going.log"), "utf8").match(/excluded by --started-after/g) ?? []).length, 1)
  assert.match(readFileSync(join(hd, ".keepgoing-eeee1111.json"), "utf8"), /"excludedSaid":true/, "the state file is the once-guard")
})
