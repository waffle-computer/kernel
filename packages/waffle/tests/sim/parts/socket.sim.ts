import { expect, test } from "bun:test"
import { PIPE_BUF } from "../../../kernel/tables/layout.ts"
import { NetErrno } from "../../../kernel/tables/sockets.ts"
import { Comes, End, Listener, type Result, Shut } from "./socket/model.ts"
import { Call } from "./socket/party.ts"
import { N } from "./socket/plan.ts"

/** For a step of the setup, which has to go well at once. A connection joins the queue of its listener. */
function apply(result: Result): void {
  const isDone = result.comes === Comes.ANSWERS || result.comes === Comes.JOINS
  if (!isDone || result.answer !== 0) throw new Error("socket setup failed")
  result.change()
}

/** A long TCP write fills the ring. Its peer shuts both directions and reads a few bytes. */
function waitingWriter() {
  const writer = new End(false)
  apply(writer.connect(new Listener(false, 0), true, true))
  const reader = writer.peer!
  reader.inbox.put([{ writer: 1, first: 0, length: reader.room }])
  const left = PIPE_BUF + 1
  const call = new Call(
    N.WRITES,
    false,
    (waited) => writer.write(left, true, waited, left, () => {}),
    () => writer.isShort(left),
  )
  expect(call.look(false).comes).toBe(Comes.WAITS)
  apply(reader.shutdown(Shut.BOTH))
  reader.inbox.take(1)
  return { writer, reader, call }
}

test("a write that would draw a reset still waits for room up to PIPE_BUF", () => {
  const { call, reader } = waitingWriter()
  expect(call.look(true)).toMatchObject({ comes: Comes.ANSWERS, answer: 1 })
  expect(call.mayWait()).toBe(true)
  reader.inbox.take(PIPE_BUF - 1)
  expect(call.mayWait()).toBe(false)
})

test("a write that would report an error cannot sleep for room", () => {
  const { call, writer } = waitingWriter()
  apply(writer.shutdown(Shut.WRITE))
  expect(call.look(true)).toMatchObject({ comes: Comes.ANSWERS, answer: -NetErrno.CONNRESET })
  expect(call.mayWait()).toBe(false)
})
