// set-core B-308: after an automatic clear the continue was checked once. A fresh session whose
// input row was not drawn yet (presence "unknown") held the continue for good, and the session sat
// idle on its reloaded handoff — measured 2026-12-01T22:19:01Z on a fleet seat, 21 s after a
// presence-ok clear. The continue now waits that out, bounded by --continue-wait.
import { test } from "node:test"
import assert from "node:assert/strict"
import { runWatcher, IDLE_SCREEN } from "./helpers/watcher-harness.mjs"

const FRESH = "cafebabe-0000-1111-2222-333344445555"
const NEW_ID = `f="$TMPDIR/home/.claude/sessions/424242.json"; jq '.sessionId="${FRESH}"' "$f" > "$f.t" && mv "$f.t" "$f"`
const UNDRAWN = "\\xe2\\x9c\\xbb Loading\\xe2\\x80\\xa6\\n"          // no prompt row at all
const TYPED = "\\xe2\\x9d\\xaf\\xc2\\xa0half a sentence\\n"
const CONFIRM = `printf '{"type":"user","message":{"role":"user","content":"Autopilot continue after an automatic /clear"}}\\n' >> "$TDIR/${FRESH}.jsonl"`
const ARGS = ["--auto-continue", "Autopilot continue after an automatic /clear: go on.", "--continue-delay", "1"]
const typedContinue = (r) => r.keys.find((k) => k.startsWith("-t fake:0.0 -l Autopilot continue"))

test("an input row drawn only after the first look is waited for, and the continue is then typed and confirmed", () => {
  const mutate = `sleep 1.5; ${NEW_ID}; printf '%s' '${UNDRAWN}' > screen; sleep 12; printf '%s' '${IDLE_SCREEN}' > screen; sleep 3; ${CONFIRM}`
  const r = runWatcher({ tokens: 410_000, marker: true, seconds: 40, mutate, screenFromFile: true, extraArgs: ARGS })
  assert.match(r.log, /FIRE /, r.log)
  assert.ok(typedContinue(r), `the continue was typed once the row was drawn:\n${JSON.stringify(r.keys)}\n${r.log}`)
  assert.match(r.log, /CONTINUE ready  after \d+s → fake:0\.0/, r.log)
  assert.match(r.log, /CONTINUE confirmed/, r.log)
  assert.doesNotMatch(r.log, /CONTINUE held/, r.log)
})

test("a row a human is typing in still holds the continue at once, and says so", () => {
  const mutate = `sleep 1.5; ${NEW_ID}; printf '%s' '${TYPED}' > screen`
  const r = runWatcher({ tokens: 410_000, marker: true, seconds: 8, mutate, screenFromFile: true, extraArgs: ARGS })
  assert.equal(typedContinue(r), undefined, `nothing typed over the human's draft:\n${JSON.stringify(r.keys)}`)
  assert.match(r.log, /CONTINUE held  presence=typed[^—]* — a human is at the keyboard → pane fake:0\.0/, r.log)
})

test("a row that is never drawn holds after --continue-wait, and the log calls it unknown, not a human", () => {
  const mutate = `sleep 1.5; ${NEW_ID}; printf '%s' '${UNDRAWN}' > screen`
  const r = runWatcher({ tokens: 410_000, marker: true, seconds: 20, mutate, screenFromFile: true, extraArgs: [...ARGS, "--continue-wait", "10"] })
  assert.equal(typedContinue(r), undefined, JSON.stringify(r.keys))
  assert.match(r.log, /CONTINUE held  presence=unknown \(no input row drawn\) for 10s → pane fake:0\.0/, r.log)
  assert.doesNotMatch(r.log, /unknown.*a human is at the keyboard/, r.log)
})
