import { test } from "node:test"
import assert from "node:assert/strict"
import { runWatcher, PID } from "./helpers/watcher-harness.mjs"

// B-367 (set-core register, 2026-12-07): the watcher listed `git worktree list` once at its start, so
// a session in a worktree created later was never evaluated and sat at 414k with an armed handoff.
test("a worktree created after the first pass has its session evaluated", () => {
  const sid = "cafebabe-0000-1111-2222-333344445555"
  const mutate = `sleep 1.5; p="$TMPDIR/proj"; w="$TMPDIR/late"
git -C "$p" init -q && git -C "$p" -c user.name=t -c user.email=t@t commit -q --allow-empty -m i && git -C "$p" worktree add -q "$w" -b late
mkdir -p "$w/.set/handoff"
printf '{"pid":${PID}1,"sessionId":"${sid}","cwd":"%s","startedAt":1}' "$w" > "$TMPDIR/home/.claude/sessions/${PID}1.json"`
  const r = runWatcher({ tokens: 100_000, mutate, seconds: 6 })
  assert.match(r.log, new RegExp(`no\\s+${sid}`), r.log)
})

test("--dry-run presses no key, also on a working turn (it used to send Escape before the dry check)", () => {
  const r = runWatcher({ tokens: 500_000, marker: true, screen: "\\xe2\\x9c\\xbb Wibbling\\xe2\\x80\\xa6 \\n\\xe2\\x9d\\xaf\\xc2\\xa0\\n", extraArgs: ["--dry-run"], seconds: 4 })
  assert.deepEqual(r.keys, [], r.log)
})
