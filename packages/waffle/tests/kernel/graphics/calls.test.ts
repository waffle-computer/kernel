/** What a program's calls for the graphics card answer, with the card's end of the connection in this test. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { ReaderControl, ReaderLock } from "../../../browser/display/protocol.ts"
import { completionBytes } from "../../../browser/gpu/codec.ts"
import { CompletionOwner } from "../../../browser/gpu/completions.ts"
import { GPU_TERMINAL, ServiceCredit } from "../../../browser/gpu/protocol.ts"
import { RingResultKind } from "../../../browser/gpu/ring.ts"
import { GpuConnection } from "../../../browser/gpu/scheduler.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { EBADF, EBUSY, EINVAL, ENOBUFS, ENOMEM, EPIPE } from "../../../kernel/abi/wire.ts"
import { NO_DEADLINE } from "../../../kernel/abi/placement.ts"
import { append, close, completions, payload } from "../../../kernel/graphics/calls.ts"
import { noteOf } from "../../../kernel/graphics/imports.ts"
import { command, handle } from "../../fixtures/gpu/core-fixture.ts"
import { serviceAccess } from "../../fixtures/gpu/service-access.ts"
import { CallEnd, inSmallSteps } from "../../fixtures/stack-depths.ts"
import { connections, ID, publish, RING_BYTES } from "./connected.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const connect = connections()
const OUT = 4
const AT = 64
const LENGTH = 64
const HANDLE = 512
const NOW = 0
const FOREVER = -1
const CLOSED_BYTES = 24
const PAGE = 65_536

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})
const closedReply = (reason: number): Uint8Array =>
  completionBytes("closed", 0, 0, { reason }, RING_BYTES)
const mustWait = (result: number): void => expect(result).toBe(BLOCK)
async function woken({ wakes }: ReturnType<typeof connect>, before: number): Promise<void> {
  while (wakes() === before) await Bun.sleep(1)
}

test("payload checks both places first, reads its handle once, and copies once", () => {
  const { caller, link, commands, replies, view, bytes } = connect()
  const card = new CompletionOwner({
    access: serviceAccess(),
    commands,
    replies,
    arena: new Uint8Array(link.arena),
  })
  cleanups.push(() => card.terminate(GPU_TERMINAL.closed))
  const given = card.allocatePayload(new Uint8Array([1, 2, 3, 4]))!
  const name = () => {
    view.setUint32(HANDLE, given.id, true)
    view.setUint32(HANDLE + 4, given.generation, true)
  }
  name()
  expect(payload(caller, ID, HANDLE, PAGE + 1, 0)).toBe(-EINVAL)
  expect(payload(caller, ID, PAGE - 4, AT, 4)).toBe(-EINVAL)
  expect(payload(caller, ID, HANDLE, AT, 3)).toBe(-ENOBUFS)
  // Over the handle itself.
  expect(payload(caller, ID, HANDLE, HANDLE, 8)).toBe(0)
  expect(Array.from(bytes.subarray(HANDLE, HANDLE + 4))).toEqual([1, 2, 3, 4])
  name()
  expect(payload(caller, ID, HANDLE, AT, 4)).toBe(-EBADF)
})

test("replies that are there come before the reason of the end", () => {
  const { caller, commands, replies, view } = connect()
  publish(replies, closedReply(GPU_TERMINAL.resource))
  commands.terminate(GPU_TERMINAL.resource)
  replies.terminate(GPU_TERMINAL.resource)
  expect(completions(caller, ID, AT, LENGTH, NOW, OUT)).toBe(0)
  expect(view.getUint32(OUT, true)).toBe(CLOSED_BYTES)
  expect(completions(caller, ID, AT, LENGTH, NOW, OUT)).toBe(-ENOMEM)
})

test("the end of the commands alone does not end the replies", () => {
  const { caller, commands, replies, view, bytes } = connect()
  // The service ends the commands first, then says why, and ends the replies last.
  commands.terminate(GPU_TERMINAL.protocol)
  view.setUint32(OUT, 99, true)
  expect(completions(caller, ID, AT, LENGTH, NOW, OUT)).toBe(0)
  expect(view.getUint32(OUT, true)).toBe(0)
  const reply = closedReply(GPU_TERMINAL.protocol)
  publish(replies, reply)
  replies.terminate(GPU_TERMINAL.protocol)
  expect(completions(caller, ID, AT, LENGTH, NOW, OUT)).toBe(0)
  expect(bytes.slice(AT, AT + CLOSED_BYTES)).toEqual(Uint8Array.from(reply))
  expect(completions(caller, ID, AT, LENGTH, NOW, OUT)).toBe(-EPIPE)
})

test("a program that waits is woken for the last reply to a broken command, and then hears of the end", async () => {
  const connected = connect()
  const { caller, link, commands, replies, bytes, view, wakes } = connected
  const service = new GpuConnection(commands, replies, { root: {} }, new ServiceCredit(), {
    arena: new Uint8Array(link.arena),
    access: serviceAccess(),
  })
  cleanups.push(() => service.close())
  const map = command("buffer.map_async", {
    token: 1,
    receiver: handle(21),
    mode: 1,
    offset: 0,
    size: 64,
  })
  // The upper word of the token is reserved.
  map[12] = 1
  bytes.set(map, AT)
  expect(append(caller, ID, AT, map.byteLength)).toBe(0)
  const before = wakes()
  mustWait(completions(caller, ID, AT, LENGTH, FOREVER, OUT))
  for (let turn = 0; turn < 16 && service.state.kind !== "terminal"; turn++) service.slice()
  await woken(connected, before)
  expect(completions(caller, ID, AT, LENGTH, FOREVER, OUT)).toBe(0)
  expect(view.getUint32(OUT, true)).toBe(CLOSED_BYTES)
  expect(completions(caller, ID, AT, LENGTH, FOREVER, OUT)).toBe(-EPIPE)
})

test("commands wait for room, and go on where they were", async () => {
  const connected = connect()
  const { caller, commands, bytes, wakes } = connected
  const one = command("queue.on_submitted_work_done", { token: 1, receiver: handle(4) })
  const count = Math.floor((RING_BYTES * 3) / one.byteLength)
  for (let i = 0; i < count; i++) bytes.set(one, AT + i * one.byteLength)
  const ask = () => append(caller, ID, AT, count * one.byteLength)
  const into = new Uint8Array(RING_BYTES)
  let read = 0
  for (;;) {
    const before = wakes()
    const result = ask()
    for (;;) {
      const record = commands.readInto(into)
      if (record.kind !== "record") break
      expect(into.slice(0, record.bytes)).toEqual(Uint8Array.from(one))
      read++
    }
    if (result === 0) break
    mustWait(result)
    await woken(connected, before)
  }
  expect(read).toBe(count)
})

test("commands that break while they wait end their connection, and the thread can use the next one", () => {
  const { caller, commands, reopen, bytes } = connect()
  const one = command("queue.on_submitted_work_done", { token: 1, receiver: handle(4) })
  const count = Math.floor((RING_BYTES * 2) / one.byteLength)
  const length = count * one.byteLength
  for (let i = 0; i < count; i++) bytes.set(one, AT + i * one.byteLength)
  mustWait(append(caller, ID, AT, length))
  while (commands.readInto(new Uint8Array(RING_BYTES)).kind === RingResultKind.record);
  bytes.fill(0, AT, AT + length)
  expect(append(caller, ID, AT, length)).toBe(-EINVAL)
  expect(commands.terminal()?.reason).toBe(GPU_TERMINAL.protocol)
  const next = reopen()
  bytes.set(one, AT)
  expect(append(caller, ID, AT, one.byteLength)).toBe(0)
  expect(next.readInto(new Uint8Array(RING_BYTES)).kind).toBe(RingResultKind.record)
})

test("one thread reads at a time, also what is left of an ended connection", () => {
  const { thread, link, replies } = connect()
  publish(replies, closedReply(GPU_TERMINAL.closed))
  replies.terminate(GPU_TERMINAL.closed)
  const reader = new Int32Array(link.reader)
  Atomics.store(reader, ReaderControl.lock, ReaderLock.held)
  expect(completions(thread(), ID, AT, LENGTH, NOW, OUT)).toBe(-EBUSY)
  Atomics.store(reader, ReaderControl.lock, ReaderLock.free)
  expect(completions(thread(), ID, AT, LENGTH, NOW, OUT)).toBe(0)
  expect(completions(thread(), ID, AT, LENGTH, NOW, OUT)).toBe(-EPIPE)
  expect(Atomics.load(reader, ReaderControl.lock)).toBe(ReaderLock.free)
})

test("a thread that waits keeps others from reading until it has something", async () => {
  const connected = connect()
  const { caller, thread, replies, wakes } = connected
  const before = wakes()
  mustWait(completions(caller, ID, AT, LENGTH, FOREVER, OUT))
  expect(completions(thread(), ID, AT, LENGTH, NOW, OUT)).toBe(-EBUSY)
  publish(replies, closedReply(GPU_TERMINAL.closed))
  await woken(connected, before)
  expect(completions(caller, ID, AT, LENGTH, FOREVER, OUT)).toBe(0)
  expect(completions(thread(), ID, AT, LENGTH, NOW, OUT)).toBe(0)
})

test("while a handler runs another thread may read, and the wait goes on when that one is through", async () => {
  const connected = connect()
  const { caller, thread, replies, wakes, view } = connected
  const other = thread()
  mustWait(completions(caller, ID, AT, LENGTH, FOREVER, OUT))
  const bringBack = noteOf(caller.seat, caller.noted).putAside()
  mustWait(completions(other, ID, AT, LENGTH, FOREVER, OUT))
  bringBack()
  mustWait(completions(caller, ID, AT, LENGTH, FOREVER, OUT))
  publish(replies, closedReply(GPU_TERMINAL.closed))
  const before = wakes()
  expect(completions(other, ID, AT, LENGTH, FOREVER, OUT)).toBe(0)
  await woken(connected, before)
  view.setUint32(OUT, 99, true)
  mustWait(completions(caller, ID, AT, LENGTH, FOREVER, OUT))
  publish(replies, closedReply(GPU_TERMINAL.closed))
  expect(completions(caller, ID, AT, LENGTH, FOREVER, OUT)).toBe(0)
  expect(view.getUint32(OUT, true)).toBe(CLOSED_BYTES)
})

test("a wait that a handler leaves for good lets others read, and the next one reads the connection of then", () => {
  const { caller, thread, commands, replies, reopen } = connect()
  mustWait(completions(caller, ID, AT, LENGTH, FOREVER, OUT))
  noteOf(caller.seat, caller.noted).forget()
  caller.seat.deadline = NO_DEADLINE
  expect(completions(thread(), ID, AT, LENGTH, NOW, OUT)).toBe(0)
  commands.terminate(GPU_TERMINAL.closed)
  replies.terminate(GPU_TERMINAL.closed)
  reopen()
  expect(completions(caller, ID, AT, LENGTH, NOW, OUT)).toBe(0)
})

test("a reply that is larger than the place for it stays", () => {
  const { caller, replies, view } = connect()
  publish(replies, closedReply(GPU_TERMINAL.closed))
  expect(completions(caller, ID, AT, 16, NOW, OUT)).toBe(-ENOBUFS)
  expect(completions(caller, ID, AT, LENGTH, NOW, OUT)).toBe(0)
  expect(view.getUint32(OUT, true)).toBe(CLOSED_BYTES)
})

test("commands that don't fit together end the connection only when they were begun", () => {
  const { caller, view, commands } = connect()
  view.setUint32(AT, 1, true)
  // Longer than all that the program has given.
  view.setUint32(AT + 4, LENGTH * 2, true)
  expect(append(caller, ID, AT, LENGTH)).toBe(-EINVAL)
  expect(commands.terminal()).toBeUndefined()
})

const calls: Readonly<Record<string, (connected: ReturnType<typeof connect>) => number>> = {
  append: ({ caller }) => append(caller, ID, AT, CLOSED_BYTES),
  completions: ({ caller }) => completions(caller, ID, AT, LENGTH, NOW, OUT),
  payload: ({ caller }) => payload(caller, ID, HANDLE, AT, LENGTH),
  close: ({ caller }) => close(caller, ID),
}
/** With so many free, each of them returns. */
const SPARE_FRAMES = 32
const HANG_MS = 60_000
for (const [name, call] of Object.entries(calls))
  test(
    `${name} never answers for a stack that ended inside it`,
    () => {
      const make = () => {
        const connected = connect()
        connected.view.setUint32(AT, 1, true)
        connected.view.setUint32(AT + 4, CLOSED_BYTES, true)
        return connected
      }
      const usual = call(make())
      let connected = make()
      let result = usual
      const ends = new Set<CallEnd>()
      const wrong: number[] = []
      const work = (): void => void (result = call(connected))
      inSmallSteps(
        work,
        (end) => {
          ends.add(end)
          if (result !== usual) wrong.push(result)
          connected = make()
          result = usual
        },
        SPARE_FRAMES,
      )
      expect(wrong).toEqual([])
      expect(ends).toEqual(new Set([CallEnd.RETURNED, CallEnd.OVERFLOWED, CallEnd.NOT_STARTED]))
    },
    HANG_MS,
  )
