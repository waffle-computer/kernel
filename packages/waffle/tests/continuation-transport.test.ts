import { expect, test } from "bun:test"
import type { Reservation } from "../proc/owner/continuation/attempt.js"
import { RestoreTransport } from "../proc/owner/continuation/transport.js"
import { RestoreStep } from "../proc/owner/message-types.js"
import type { RestorePageMessage } from "../proc/owner/service-messages.js"

const attempt: Reservation = {
  root: 1,
  rootPid: 1,
  sourceImage: 3,
  generation: 1,
  parentPid: 2,
  pid: 3,
  contextKey: 5,
  id: 1,
  attachment: true,
}

function startRollback(reason: unknown) {
  const sent: RestorePageMessage[] = []
  const transport = new RestoreTransport((event) => sent.push(event))
  const ticket = transport.begin(attempt, () => {
    throw new Error("unexpected abort")
  })
  const release = ticket.rollback(reason)
  return { sent, transport, release }
}

class Unreadable extends Error {
  override get message(): string {
    throw new Error("unreadable message")
  }
}

test("an unreadable initiating error cannot skip rollback or its matching release", async () => {
  const { sent, transport, release } = startRollback(new Unreadable())
  expect(sent).toMatchObject([
    { kind: RestoreStep.BEGIN, attempt },
    { kind: RestoreStep.ROLLBACK, attempt, message: expect.stringContaining("Error") },
  ])
  // An affirmative acknowledgement for another generation must not release this call.
  transport.receive({
    kind: RestoreStep.RELEASED,
    attempt: { ...attempt, generation: 2 },
    ok: true,
  })
  transport.receive({ kind: RestoreStep.RELEASED, attempt, ok: false, error: "release refused" })
  await expect(release).rejects.toThrow("release refused")
})

test("a throwing string conversion still sends a rollback and joins proved cleanup", async () => {
  const { sent, transport, release } = startRollback({
    toString() {
      throw new Error("cannot print")
    },
  })
  expect(sent[1]).toMatchObject({
    kind: RestoreStep.ROLLBACK,
    message: expect.stringContaining("without a string form"),
  })
  transport.receive({ kind: RestoreStep.RELEASED, attempt, ok: true })
  await release
})

test("only explicit success proves release and initiating text is redacted", async () => {
  const { sent, transport, release } = startRollback(
    new Error("https://user:key@example.com/path?token=secret"),
  )
  const rollback = sent[1]
  if (rollback?.kind !== RestoreStep.ROLLBACK) throw new Error("missing rollback")
  expect(rollback.message).toContain("example.com")
  expect(rollback.message).not.toContain("user:key")
  expect(rollback.message).not.toContain("secret")
  const malformed = JSON.parse(JSON.stringify({ kind: RestoreStep.RELEASED, attempt }))
  transport.receive(malformed)
  await expect(release).rejects.toThrow("unproved page release")
})

test("private ADMITTED resolves on receipt and settles cleanly on rollback", async () => {
  const sent: RestorePageMessage[] = []
  const transport = new RestoreTransport((event) => sent.push(event))
  const first = transport.begin(attempt, () => {
    throw new Error("unexpected abort")
  })
  let admitted = false
  const waiting = first.admitted.then(() => {
    admitted = true
  })
  await Promise.resolve()
  expect(admitted).toBe(false)
  transport.receive({ kind: RestoreStep.ADMITTED, attempt })
  await waiting
  expect(admitted).toBe(true)
  const releaseFirst = first.rollback(new Error("done"))
  transport.receive({ kind: RestoreStep.RELEASED, attempt, ok: true })
  await releaseFirst

  const second = transport.begin(attempt, () => {
    throw new Error("unexpected abort")
  })
  const releaseSecond = second.rollback(new Error("cancelled before admitted"))
  await second.admitted
  transport.receive({ kind: RestoreStep.RELEASED, attempt, ok: true })
  await releaseSecond
})
