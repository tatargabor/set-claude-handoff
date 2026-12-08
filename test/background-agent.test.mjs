import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { armMarker, evaluate, openBackgroundAgents } from "../templates/clear-gate.mjs"

// B-330 (set-core register, owner 2026-12-06): the gate cleared a session whose background agent was
// still running, so the agent's result landed in a context that did not know why it had asked.
const result = (r) => ({ type: "user", timestamp: new Date().toISOString(), toolUseResult: r,
  message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } })
const agent = result({ isAsync: true, status: "async_launched", agentId: "a111" })
const note = (id) => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`
const done = { type: "assistant", message: { content: [{ type: "text", text: "waiting" }], usage: { cache_read_input_tokens: 500_000 } } }

function session(...records) {
  const dir = mkdtempSync(join(tmpdir(), "agent-"))
  const transcriptPath = join(dir, "t.jsonl")
  writeFileSync(transcriptPath, [...records, done].map((r) => JSON.stringify(r)).join("\n") + "\n")
  writeFileSync(join(dir, "0912-aaaa--thread.md"), "# thread\n")
  armMarker(dir, "aaaaaaaa-1111", "0912-aaaa--thread.md")
  return { dir, transcriptPath, sessionId: "aaaaaaaa-1111", home: dir }
}

test("one open background agent: never clear — compact by default at the size threshold", () => {
  const r = evaluate(session(agent))
  assert.equal(r.eligible, false)
  assert.equal(r.action, "compact")
  assert.match(r.gates.find((g) => g.name === "background").detail, /a111/)
})

test("an open agent below the size threshold waits: neither clear nor compact", () => {
  const r = evaluate({ ...session(agent), threshold: 600_000 })
  assert.equal(r.action, null)
})

test("the completion notification closes it, in every shape the runtime writes", () => {
  for (const n of [
    { type: "user", message: { content: note("a111") } },
    { type: "queue-operation", operation: "enqueue", content: note("a111") },
    { type: "attachment", attachment: { type: "queued_command", prompt: note("a111") } },
    result({ task_id: "a111", task_type: "local_agent", message: "Successfully stopped task" }),
  ]) assert.equal(evaluate(session(agent, n)).action, "clear", JSON.stringify(n))
})

test("a notification quoted in a tool result does not close the agent", () => {
  const quoted = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: note("a111") }] } }
  assert.equal(openBackgroundAgents(session(agent, quoted).transcriptPath).length, 1)
})

test("a Workflow and a resumed agent count; background bash and the sac watch do not (B-294)", () => {
  const wf = result({ status: "async_launched", taskId: "w222", taskType: "local_workflow" })
  const resumed = result({ success: true, resumedAgentId: "a111" })
  const bash = result({ backgroundTaskId: "b333", stdout: "" })
  const s = session(agent, { type: "user", message: { content: note("a111") } }, resumed, wf, bash)
  assert.deepEqual(openBackgroundAgents(s.transcriptPath).sort(), ["a111", "w222"])
  assert.equal(evaluate(session(bash)).action, "clear")
})

test("an agent launched by an earlier process never notifies: it must not block for ever", () => {
  assert.deepEqual(openBackgroundAgents(session(agent).transcriptPath, { since: Date.now() + 60_000 }), [])
})
