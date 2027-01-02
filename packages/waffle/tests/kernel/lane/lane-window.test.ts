/** What the program's end of a lane copies between the program's memory and the window, and what it does with what doesn't fit. */
import { afterEach, expect, test } from "bun:test"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { ENOSYS, Guest } from "../../../kernel/abi/wire.ts"
import { Caller } from "../../../kernel/lane/caller.ts"
import {
  Handled,
  makeBell,
  makeLane,
  PIECE_BYTES,
  WINDOW_BYTES,
  WINDOW_START,
} from "../../../kernel/lane/layout.ts"
import { FlowCall, Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { ASKED_WORDS, FILL, type Scripted, type ScriptedAnswer } from "./scripted-end.ts"

const NET = "runtime_net"
const NAMES = ["accept4", "recv", "recvfrom", "recvmsg", "send", "sendmsg", "sendto", "not_yet"]
const FS = "runtime_fs"
const PROC = "runtime_proc"
const WASI = "wasi_snapshot_preview1"
const PAGES = 16
const FD = 3
/** Places in the program's memory. */
const [MOVED, LENGTH, ADDRESS, IOVEC, BUFFER] = [64, 72, 80, 96, 0x1000]
const OUTSIDE = PAGES * 65536 - 4
const EAGAIN = 6
const EPIPE = 64
const EFAULT = 21
const ENOMEM = 48
/** What `fd_fdstat_get` says of a pipe is no kind at all. */
const [NO_KIND, REGULAR_FILE] = [0, 4]
const UNTOUCHED = 1
/** What an earlier call has left in the window. */
const OLD = 9
/** Where `recvmsg` puts descriptors, and what the program has there before. */
const [FILES, MOST_FILES, NO_FILE] = [108, 8, -1]
/** Where a signal handler keeps what its own calls tell it, and what it writes there when it has read that. */
const [OWN_COUNT, OWN_FILES, OWN_FILE_COUNT, OWN_BYTES, OWN_ROOM] = [0x800, 0x808, 0x810, 0x900, 16]
const READ = 42
let worker: Worker | undefined
afterEach(() => worker?.terminate())

async function lane(...answers: ScriptedAnswer[]) {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: PAGES }))
  guest.bytes.fill(UNTOUCHED)
  const buffers = makeLane(makeBell())
  const caller = new Caller(buffers, guest)
  const wanted = NAMES.map((name) => ({ module: NET, name })).concat([
    { module: FS, name: "not_yet" },
    { module: FS, name: "getcwd" },
    { module: PROC, name: "not_yet" },
    { module: PROC, name: "tty_ioctl" },
    { module: WASI, name: "fd_read" },
    { module: WASI, name: "fd_write" },
    { module: WASI, name: "fd_fdstat_get" },
    { module: WASI, name: "fd_readdir" },
    { module: WASI, name: "poll_oneoff" },
    { module: WASI, name: "sched_yield" },
  ])
  const imports = caller.imports(wanted, NO_STRINGS, NO_STRINGS)
  const asked = new Int32Array(
    new SharedArrayBuffer(answers.length * ASKED_WORDS * Int32Array.BYTES_PER_ELEMENT),
  )
  const sizes = answers.map(({ takes = 0 }) => takes)
  const sent = new Uint8Array(new SharedArrayBuffer(sizes.reduce((sum, size) => sum + size, 0)))
  worker = new Worker(new URL("./scripted-end.ts", import.meta.url))
  const ready = Promise.withResolvers<unknown>()
  worker.onmessage = ready.resolve
  worker.postMessage({ lane: buffers, asked, sent, answers } satisfies Scripted)
  await ready.promise
  const call = (module: string, name: string, ...args: (number | bigint)[]): number =>
    (imports[module]![name] as unknown as (...args: (number | bigint)[]) => number)(...args)
  const askedOf = (index: number): number[] =>
    Array.from(asked.subarray(index * ASKED_WORDS + 1, (index + 1) * ASKED_WORDS))
  const filled = (at: number, bytes: number): number =>
    guest.bytes.subarray(at, at + bytes).filter((byte) => byte === FILL).length
  return { guest, caller, call, askedOf, filled, sent }
}

test("only what a call has received is copied", async () => {
  const { guest, call, filled } = await lane({
    result: 0,
    bytes: { argument: 1, count: 100 },
    number: { argument: 4, value: 10 },
  })
  expect(call(NET, "recv", FD, BUFFER, 100, 0, MOVED)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(10)
  expect([filled(BUFFER, 10), filled(BUFFER, 100)]).toEqual([10, 10])
})
for (const [name, moved, rest] of [
  ["recv", 4, []],
  ["recvfrom", 6, [0, 0, 0, 0]],
  ["recvmsg", 8, [0, 0, 0, 0, 0, 0, 0]],
] as const)
  test(`${name} without a place for the length copies only what has come`, async () => {
    const { guest, caller, call } = await lane({
      result: 0,
      bytes: { argument: 1, count: 10 },
      number: { argument: moved, value: 10 },
    })
    caller.window.fill(OLD)
    expect(call(NET, name, FD, BUFFER, 100, 0, ...rest, 0)).toBe(0)
    const came = Array.from(guest.bytes.subarray(BUFFER, BUFFER + 100))
    expect(came).toEqual(Array(10).fill(FILL).concat(Array(90).fill(UNTOUCHED)))
    expect(guest.view.getUint32(0, true)).toBe(UNTOUCHED * 0x01010101)
  })
for (const count of [1, 0])
  test(`a receive without a place for their number tells only the descriptors that came: ${count}`, async () => {
    const { guest, caller, call } = await lane({
      result: 0,
      number: { argument: 8, value: 1 },
      others: [
        { argument: 10, value: count },
        { argument: 6, value: count === 1 ? FD : OLD },
      ],
    })
    caller.window.fill(OLD)
    const files = new Int32Array(guest.bytes.buffer, FILES, MOST_FILES).fill(NO_FILE)
    const places = [0, 0, FILES, MOST_FILES, MOVED, 0, 0] as const
    expect(call(NET, "recvmsg", FD, BUFFER, 1, 0, ...places)).toBe(0)
    expect(Array.from(files)).toEqual([
      count === 1 ? FD : NO_FILE,
      ...Array<number>(MOST_FILES - 1).fill(NO_FILE),
    ])
  })
test("another call without a place for its length is the kernel's to refuse", async () => {
  const { call, askedOf } = await lane({ result: EFAULT })
  expect(call(FS, "getcwd", BUFFER, 100, 0)).toBe(EFAULT)
  expect(askedOf(0)[2]).toBe(0)
})
test("a call that fails changes no buffer", async () => {
  const { call, filled } = await lane({ result: EPIPE, bytes: { argument: 1, count: 100 } })
  expect(call(NET, "recv", FD, BUFFER, 100, 0, MOVED)).toBe(EPIPE)
  expect(filled(BUFFER, 100)).toBe(0)
})
test("an address that is longer than its room is cut, and its whole length is told", async () => {
  const { guest, call, filled } = await lane({
    result: 0,
    bytes: { argument: 1, count: 4 },
    number: { argument: 2, value: 7 },
  })
  guest.view.setUint32(LENGTH, 4, true)
  expect(call(NET, "accept4", FD, ADDRESS, LENGTH, 0, MOVED)).toBe(0)
  expect(guest.view.getUint32(LENGTH, true)).toBe(7)
  expect([filled(ADDRESS, 4), guest.bytes[ADDRESS + 4]]).toEqual([4, UNTOUCHED])
})
test("the kernel finds a pointer that leads out of the memory, and nothing of the window is behind it", async () => {
  const { call, askedOf } = await lane({ result: EFAULT }, { result: EFAULT }, { result: EFAULT })
  expect(call(NET, "send", FD, OUTSIDE, 8, 0, MOVED)).toBe(EFAULT)
  expect(call(NET, "accept4", FD, ADDRESS, OUTSIDE + 2, 0, MOVED)).toBe(EFAULT)
  expect(askedOf(0).slice(0, 3)).toEqual([FD, -1, 8])
  expect(askedOf(1).slice(0, 3)).toEqual([FD, -1, -1])
  expect(call(WASI, "poll_oneoff", OUTSIDE, OUTSIDE, 1, OUTSIDE + 1)).toBe(EFAULT)
  expect(askedOf(2).slice(0, 4)).toEqual([-1, -1, 1, -1])
})
test("a large message goes in pieces, and only the first may raise a signal", async () => {
  const moved = (value: number): ScriptedAnswer => ({ result: 0, number: { argument: 4, value } })
  const { guest, call, askedOf } = await lane(moved(PIECE_BYTES), moved(PIECE_BYTES), moved(5))
  expect(call(NET, "send", FD, BUFFER, PIECE_BYTES * 2 + 5, 0, MOVED)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(PIECE_BYTES * 2 + 5)
  expect([0, 1, 2].map((piece) => askedOf(piece)[2])).toEqual([PIECE_BYTES, PIECE_BYTES, 5])
  expect([0, 1, 2].map((piece) => askedOf(piece)[3])).toEqual([
    0,
    Message.NOSIGNAL,
    Message.NOSIGNAL,
  ])
})
for (const [name, argument, rest] of [
  ["send", 4, []],
  ["sendto", 6, [0, 0]],
  ["sendmsg", 8, [0, 0, 0, 0]],
] as const)
  for (const word of [0, 5])
    test(`${name} without a place for the length sends all of a large message, with ${word} at address 0`, async () => {
      const moved = (value: number): ScriptedAnswer => ({
        result: 0,
        takes: value,
        number: { argument, value },
      })
      const { guest, call, sent } = await lane(moved(PIECE_BYTES), moved(PIECE_BYTES), moved(5))
      const message = Uint8Array.from({ length: PIECE_BYTES * 2 + 5 }, (_, i) => i % 251)
      guest.bytes.set(message, BUFFER)
      guest.view.setUint32(0, word, true)
      expect(call(NET, name, FD, BUFFER, message.length, 0, ...rest, 0)).toBe(0)
      expect(Buffer.compare(sent, message)).toBe(0)
      expect(guest.view.getUint32(0, true)).toBe(word)
    })
const COUNT = 10
/** A read that gets `COUNT` bytes. */
interface Read {
  readonly answer: Pick<ScriptedAnswer, "bytes" | "number">
  readonly args: readonly [module: string, name: string, ...args: number[]]
}
const READS: Readonly<Record<string, Read>> = {
  recv: {
    answer: { bytes: { argument: 1, count: COUNT }, number: { argument: 4, value: COUNT } },
    args: [NET, "recv", FD, BUFFER, 100, 0, MOVED],
  },
  // Its piece begins behind the count, and behind the address and the length of the piece.
  fd_read: {
    answer: {
      bytes: { argument: 1, skip: 8, count: COUNT },
      number: { argument: 3, value: COUNT },
    },
    args: [WASI, "fd_read", FD, IOVEC, 1, MOVED],
  },
}
for (const [name, { answer, args }] of Object.entries(READS)) {
  const read = async (when: Partial<ScriptedAnswer>) => {
    const { guest, caller, call, filled } = await lane({ result: 0, ...answer, ...when })
    guest.view.setUint32(IOVEC, BUFFER, true)
    guest.view.setUint32(IOVEC + 4, 100, true)
    guest.view.setUint32(MOVED, 0, true)
    const seen = (): number[] => [filled(BUFFER, COUNT), guest.view.getUint32(MOVED, true)]
    const ask = (): number => call(...args)
    return { guest, caller, seen, ask }
  }
  test(`${name}: a handler that runs before a finished call returns finds its results`, async () => {
    const { caller, seen, ask } = await read({ afterHandlers: true })
    let inHandler: number[] = []
    caller.dispatch = () => {
      inHandler = seen()
      return Handled.RAN
    }
    expect(ask()).toBe(0)
    expect([inHandler, seen()]).toEqual([
      [COUNT, COUNT],
      [COUNT, COUNT],
    ])
  })
  test(`${name}: what a handler changes of the results stays, and a handler that jumps out leaves them there`, async () => {
    for (const jumps of [false, true]) {
      const { guest, caller, seen, ask } = await read({ afterHandlers: true })
      caller.dispatch = () => {
        if (jumps) throw new Error("jumps")
        guest.view.setUint32(MOVED, 1, true)
        return Handled.RAN
      }
      if (jumps) expect(ask).toThrow("jumps")
      else expect(ask()).toBe(0)
      expect(seen()).toEqual([COUNT, jumps ? COUNT : 1])
      worker?.terminate()
    }
  })
  test(`${name}: a handler that runs while the call still waits finds nothing`, async () => {
    const { caller, seen, ask } = await read({ amidHandlers: true })
    let inHandler: number[] = []
    caller.dispatch = () => {
      inHandler = seen()
      return Handled.RAN
    }
    expect(ask()).toBe(0)
    expect([inHandler, seen()]).toEqual([
      [0, 0],
      [COUNT, COUNT],
    ])
  })
}
for (const [name, flags, waits] of [
  ["without SA_RESTART it may not wait", Handled.RAN, Message.DONTWAIT],
  ["with SA_RESTART it goes on as before", Handled.RAN | Handled.RESTARTS, 0],
  [
    "for a thread that is cancelled it may not wait",
    Handled.RAN | Handled.NO_RESTART,
    Message.DONTWAIT,
  ],
] as const)
  test(`a handler runs between two pieces of a message: ${name}`, async () => {
    const { guest, caller, call, askedOf } = await lane(
      { result: 0, number: { argument: 4, value: PIECE_BYTES }, afterHandlers: true },
      { result: EAGAIN },
    )
    caller.dispatch = () => flags
    expect(call(NET, "send", FD, BUFFER, PIECE_BYTES * 2, 0, MOVED)).toBe(0)
    expect(guest.view.getUint32(MOVED, true)).toBe(PIECE_BYTES)
    expect(askedOf(1)[3]).toBe(Message.NOSIGNAL | waits)
  })
/** A handler looks at the count of a call in pieces, and then writes another number there. */
function looksAndWrites({ guest, caller }: Awaited<ReturnType<typeof lane>>): number[] {
  const seen: number[] = []
  caller.dispatch = () => {
    seen.push(guest.view.getUint32(MOVED, true))
    guest.view.setUint32(MOVED, 1, true)
    return Handled.RAN | Handled.RESTARTS
  }
  return seen
}
test("a handler after each piece of a message finds what all of them have moved, and can't change what goes next", async () => {
  const moved = (value: number): ScriptedAnswer => ({
    result: 0,
    number: { argument: 4, value },
    afterHandlers: true,
  })
  const here = await lane(moved(PIECE_BYTES), moved(PIECE_BYTES), moved(5))
  const seen = looksAndWrites(here)
  expect(here.call(NET, "send", FD, BUFFER, PIECE_BYTES * 2 + 5, 0, MOVED)).toBe(0)
  expect(seen).toEqual([PIECE_BYTES, PIECE_BYTES * 2, PIECE_BYTES * 2 + 5])
  const from = [0, 1, 2].map((piece) => here.askedOf(piece)[2])
  expect(from).toEqual([PIECE_BYTES, PIECE_BYTES, 5])
  // As for a call in one piece, what the last handler has written stays.
  expect(here.guest.view.getUint32(MOVED, true)).toBe(1)
})
test("a handler between two pieces of a listing can't change where it goes on", async () => {
  const got = (value: number): ScriptedAnswer => ({ result: 0, number: { argument: 4, value } })
  const here = await lane({ ...got(PIECE_BYTES), afterHandlers: true }, got(10))
  const seen = looksAndWrites(here)
  const room = PIECE_BYTES + 100
  expect(here.call(WASI, "fd_readdir", FD, BUFFER, room, 0n, MOVED)).toBe(0)
  // All of them are zeros, so these are entries without names. The last one is cut off.
  const whole = PIECE_BYTES - (PIECE_BYTES % 24)
  expect(seen).toEqual([whole])
  expect(here.askedOf(1)[2]).toBe(room - whole)
  expect(here.guest.view.getUint32(MOVED, true)).toBe(whole + 10)
})
test("a handler of an earlier call does not count", async () => {
  const moved = { result: 0, number: { argument: 4, value: PIECE_BYTES } }
  const { caller, call, askedOf } = await lane({ ...moved, afterHandlers: true }, moved, moved)
  caller.dispatch = () => Handled.RAN
  expect(call(NET, "send", FD, BUFFER, PIECE_BYTES, 0, MOVED)).toBe(0)
  expect(call(NET, "send", FD, BUFFER, PIECE_BYTES * 2, 0, MOVED)).toBe(0)
  expect(askedOf(2)[3]).toBe(Message.NOSIGNAL)
})
for (const place of [MOVED, 0])
  test(`a handler sends something itself between two pieces of a message whose length goes to ${place}`, async () => {
    const moved = (value: number, handlers?: ScriptedAnswer[]): ScriptedAnswer => ({
      result: 0,
      takes: value,
      number: { argument: 4, value },
      afterHandlers: handlers !== undefined,
      handlers,
    })
    const own = { result: 0, number: { argument: 4, value: 1 } }
    const { guest, caller, call, sent } = await lane(moved(PIECE_BYTES, [own]), moved(5))
    const message = Uint8Array.from({ length: PIECE_BYTES + 5 }, (_, i) => (i % 251) + 1)
    guest.bytes.set(message, BUFFER)
    caller.dispatch = () => {
      expect(call(NET, "send", FD + 1, OWN_BYTES, 1, 0, OWN_COUNT)).toBe(0)
      return Handled.RAN | Handled.RESTARTS
    }
    expect(call(NET, "send", FD, BUFFER, message.length, 0, place)).toBe(0)
    expect(Buffer.compare(sent, message)).toBe(0)
    const told = place === 0 ? UNTOUCHED * 0x01010101 : message.length
    expect(guest.view.getUint32(place, true)).toBe(told)
    expect(guest.view.getUint32(OWN_COUNT, true)).toBe(1)
  })
test("a handler receives descriptors itself between two pieces of a message that brings some", async () => {
  const piece = (bytes: number, file: number, count: number): ScriptedAnswer => ({
    result: 0,
    bytes: { argument: 1, count: bytes },
    number: { argument: 8, value: bytes },
    others: [
      { argument: 6, value: file },
      { argument: 9, value: 0 },
      { argument: 10, value: count },
    ],
  })
  const own = piece(1, FD + 2, 1)
  const first = { ...piece(PIECE_BYTES, NO_FILE, 0), afterHandlers: true, handlers: [own] }
  const { guest, caller, call, filled } = await lane(first, piece(PIECE_BYTES, FD + 1, 1))
  const [FLAGS, COUNT] = [100, 104]
  // The handler asks for an address too, so its numbers have other places in the window than those of the call that waits.
  const ownPlaces = [ADDRESS, LENGTH, OWN_FILES, 1, OWN_COUNT, 0, OWN_FILE_COUNT] as const
  guest.view.setUint32(LENGTH, 16, true)
  caller.dispatch = () => {
    expect(call(NET, "recvmsg", FD, OWN_BYTES, OWN_ROOM, 0, ...ownPlaces)).toBe(0)
    return Handled.RAN | Handled.RESTARTS
  }
  const places = [0, 0, FILES, 1, MOVED, FLAGS, COUNT] as const
  expect(call(NET, "recvmsg", FD, BUFFER, PIECE_BYTES * 3, Message.WAITALL, ...places)).toBe(0)
  const told = (...all: number[]): number[] => all.map((at) => guest.view.getInt32(at, true))
  expect(told(MOVED, FLAGS, COUNT, FILES)).toEqual([PIECE_BYTES * 2, 0, 1, FD + 1])
  expect(filled(BUFFER, PIECE_BYTES * 3)).toBe(PIECE_BYTES * 2)
  expect(told(OWN_COUNT, OWN_FILE_COUNT, OWN_FILES)).toEqual([1, 1, FD + 2])
  expect(filled(OWN_BYTES, OWN_ROOM)).toBe(1)
})
/** A receive of 100 bytes that waits, and a handler that receives 4 itself and then writes over them and over their number. */
async function receiveInHandler(end: Partial<ScriptedAnswer>, ...later: ScriptedAnswer[]) {
  const came = (count: number): ScriptedAnswer => ({
    result: 0,
    bytes: { argument: 1, count },
    number: { argument: 4, value: count },
  })
  const waits = { ...came(100), amidHandlers: true, handlers: [came(4)], ...end }
  const all = await lane(waits, ...later)
  const { guest, call } = all
  const inHandler = (): void => {
    expect(call(NET, "recv", FD + 1, OWN_BYTES, OWN_ROOM, 0, OWN_COUNT)).toBe(0)
    expect(guest.view.getUint32(OWN_COUNT, true)).toBe(4)
    guest.view.setUint32(OWN_COUNT, READ, true)
    guest.bytes.fill(READ, OWN_BYTES, OWN_BYTES + OWN_ROOM)
  }
  const expectOwnAsLeft = (): void => {
    expect(guest.view.getUint32(OWN_COUNT, true)).toBe(READ)
    const own = Array.from(guest.bytes.subarray(OWN_BYTES, OWN_BYTES + OWN_ROOM))
    expect(own).toEqual(Array(OWN_ROOM).fill(READ))
  }
  const receive = (): number => call(NET, "recv", FD, BUFFER, 100, 0, MOVED)
  return { ...all, inHandler, expectOwnAsLeft, receive }
}
for (const [when, end] of [
  ["while another call waits", {}],
  ["once another call is over", { amidHandlers: false, afterHandlers: true }],
] as const)
  test(`what a handler has received ${when} is copied once`, async () => {
    const { guest, caller, filled, inHandler, expectOwnAsLeft, receive } =
      await receiveInHandler(end)
    caller.dispatch = () => {
      inHandler()
      return Handled.RAN | Handled.RESTARTS
    }
    expect(receive()).toBe(0)
    expect([guest.view.getUint32(MOVED, true), filled(BUFFER, 100)]).toEqual([100, 100])
    expectOwnAsLeft()
  })
test("a handler that jumps out leaves nothing to copy, and the next message is whole", async () => {
  const moved = (value: number): ScriptedAnswer => ({ result: 0, number: { argument: 4, value } })
  const { guest, caller, call, filled, inHandler, expectOwnAsLeft, receive } =
    await receiveInHandler({ isLeft: true }, { result: 0 }, moved(PIECE_BYTES), moved(5))
  const jump = new Error("jump")
  caller.dispatch = () => {
    inHandler()
    throw jump
  }
  expect(receive).toThrow(jump)
  expect(filled(BUFFER, 100)).toBe(0)
  expect(call(WASI, "sched_yield")).toBe(0)
  expectOwnAsLeft()
  expect(call(NET, "send", FD, BUFFER, PIECE_BYTES + 5, 0, MOVED)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(PIECE_BYTES + 5)
  expectOwnAsLeft()
})
test("a program that ends in a handler gets nothing of the call that waited", async () => {
  const { guest, caller, call } = await lane({
    result: 0,
    bytes: { argument: 1, count: 100 },
    number: { argument: 4, value: 100 },
    amidHandlers: true,
    handlers: [{ result: 0, number: { argument: 4, value: 1 }, isGone: true }],
    isLeft: true,
  })
  caller.dispatch = () => call(NET, "send", FD + 1, OWN_BYTES, 1, 0, OWN_COUNT)
  const before = guest.bytes.slice()
  let thrown: unknown
  try {
    call(NET, "recv", FD, BUFFER, 100, 0, MOVED)
  } catch (error) {
    thrown = error
  }
  expect(caller.isOver(thrown)).toBe(true)
  expect(Buffer.compare(guest.bytes, before)).toBe(0)
})
test("a handler runs between two pieces of a write to a pipe, which ends with its part", async () => {
  // Beside the bytes, the window has their address, their length and how many were moved.
  const [largest, rest] = [WINDOW_BYTES - 24, 100]
  const isPipe = { result: 0, number: { argument: 1, value: NO_KIND } }
  const { guest, caller, call } = await lane(
    isPipe,
    { result: 0, number: { argument: 3, value: largest }, afterHandlers: true },
    isPipe,
    { result: 0, number: { argument: 3, value: rest } },
  )
  caller.dispatch = () => Handled.RAN
  guest.view.setUint32(IOVEC, BUFFER, true)
  guest.view.setUint32(IOVEC + 4, largest + rest, true)
  expect(call(WASI, "fd_write", FD, IOVEC, 1, MOVED)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(largest)
})
test("a write to a file that is larger than the window sends its bytes ahead and is one call", async () => {
  const [most, rest] = [WINDOW_BYTES - WINDOW_START, 100]
  const all = most + rest
  const { guest, caller, call, askedOf } = await lane(
    { result: 0, number: { argument: 1, value: REGULAR_FILE } },
    { result: 0 },
    { result: 0 },
    { result: 0, number: { argument: 3, value: all }, afterHandlers: true },
  )
  caller.dispatch = () => Handled.RAN
  guest.view.setUint32(IOVEC, BUFFER, true)
  guest.view.setUint32(IOVEC + 4, all, true)
  expect(call(WASI, "fd_write", FD, IOVEC, 1, MOVED)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(all)
  expect(askedOf(1).slice(0, 1)).toEqual([0])
  expect([askedOf(1)[1], askedOf(1)[2]]).toEqual([most, all])
  expect(askedOf(2).slice(0, 3)).toEqual([most, rest, all])
  const list = askedOf(3)[1]!
  expect([0, 4].map((at) => caller.view.getUint32(list + at, true))).toEqual([WINDOW_BYTES, all])
})
test("a write that finds no room ahead goes in pieces", async () => {
  const [largest, rest] = [WINDOW_BYTES - 24, 200_000]
  const moved = (value: number): ScriptedAnswer => ({ result: 0, number: { argument: 3, value } })
  const { guest, call, askedOf } = await lane(
    { result: 0, number: { argument: 1, value: REGULAR_FILE } },
    { result: ENOMEM },
    moved(largest),
    moved(largest),
    moved(rest - largest),
  )
  guest.view.setUint32(IOVEC, BUFFER, true)
  guest.view.setUint32(IOVEC + 4, largest + rest, true)
  expect(call(WASI, "fd_write", FD, IOVEC, 1, MOVED)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(largest + rest)
  expect(askedOf(1).slice(2, 4)).toEqual([largest + rest, 1])
})
test("a large message whose count has no place is not sent at all", async () => {
  const { call, askedOf } = await lane({ result: 0 })
  expect(call(NET, "send", FD, BUFFER, PIECE_BYTES * 2, 0, OUTSIDE + 1)).toBe(EFAULT)
  expect(askedOf(0)).toEqual(Array(ASKED_WORDS - 1).fill(0))
})
test("an empty piece and a list of none may be anywhere", async () => {
  const wrote = (value: number): ScriptedAnswer => ({ result: 0, number: { argument: 3, value } })
  const { guest, call } = await lane(wrote(0), wrote(0), wrote(1))
  const far = guest.bytes.length + 8
  guest.view.setUint32(IOVEC, far, true)
  guest.view.setUint32(IOVEC + 4, 0, true)
  guest.view.setUint32(IOVEC + 8, BUFFER, true)
  guest.view.setUint32(IOVEC + 12, 1, true)
  expect(call(WASI, "fd_write", FD, far, 0, MOVED)).toBe(0)
  expect(call(WASI, "fd_write", FD, IOVEC, 1, MOVED)).toBe(0)
  expect(call(WASI, "fd_write", FD, IOVEC, 2, MOVED)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(1)
  expect(call(WASI, "fd_write", FD, far, 1, MOVED)).toBe(EFAULT)
})
test("an error after the first piece is for the next call", async () => {
  const { guest, call } = await lane(
    { result: 0, number: { argument: 4, value: PIECE_BYTES } },
    { result: EPIPE },
  )
  expect(call(NET, "send", FD, BUFFER, PIECE_BYTES * 2, 0, MOVED)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(PIECE_BYTES)
})
test("a receive that waits for all goes on until all is there or the other side has ended", async () => {
  const piece = (count: number): ScriptedAnswer => ({
    result: 0,
    bytes: { argument: 1, count },
    number: { argument: 4, value: count },
  })
  const { guest, call, filled } = await lane(piece(PIECE_BYTES), piece(3))
  expect(call(NET, "recv", FD, BUFFER, PIECE_BYTES * 3, Message.WAITALL, MOVED)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(PIECE_BYTES + 3)
  expect(filled(BUFFER, PIECE_BYTES * 3)).toBe(PIECE_BYTES + 3)
})
test("a receive that waits for all ends behind the bytes that descriptors came with", async () => {
  const [FLAGS, COUNT] = [100, 104]
  const piece = (flags: number, count: number): ScriptedAnswer => ({
    result: 0,
    number: { argument: 8, value: PIECE_BYTES },
    others: [
      { argument: 9, value: flags },
      { argument: 10, value: count },
    ],
  })
  // The second piece of each brings them, or says that there was no room for any.
  const answers = [piece(0, 0), piece(0, 2), piece(0, 0), piece(Message.CTRUNC, 0)]
  const { guest, call, askedOf } = await lane(...answers)
  const bytes = PIECE_BYTES * 4
  const receive = (): number =>
    call(NET, "recvmsg", FD, BUFFER, bytes, Message.WAITALL, 0, 0, FILES, 2, MOVED, FLAGS, COUNT)
  expect(receive()).toBe(0)
  const told = (): number[] => [MOVED, FLAGS, COUNT].map((at) => guest.view.getUint32(at, true))
  expect(told()).toEqual([PIECE_BYTES * 2, 0, 2])
  expect(receive()).toBe(0)
  expect(told()).toEqual([PIECE_BYTES * 2, Message.CTRUNC, 0])
  expect(askedOf(3)[2]).toBe(PIECE_BYTES)
})
test("so it does when the program has no place for their number", async () => {
  const piece = (count: number, file: number): ScriptedAnswer => ({
    result: 0,
    number: { argument: 8, value: PIECE_BYTES },
    others: [
      { argument: 10, value: count },
      { argument: 6, value: file },
    ],
  })
  const { guest, call, askedOf } = await lane(piece(1, FD), piece(1, FD + 1))
  const places = [0, 0, FILES, MOST_FILES, MOVED, 0, 0] as const
  expect(call(NET, "recvmsg", FD, BUFFER, PIECE_BYTES * 2, Message.WAITALL, ...places)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(PIECE_BYTES)
  expect(guest.view.getInt32(FILES, true)).toBe(FD)
  expect(askedOf(1)).toEqual(Array(ASKED_WORDS - 1).fill(0))
})
test("so it does when the program doesn't ask whether any found no room", async () => {
  const cut: ScriptedAnswer = {
    result: 0,
    number: { argument: 8, value: PIECE_BYTES },
    others: [{ argument: 9, value: Message.CTRUNC }],
  }
  const { guest, call, askedOf } = await lane(cut, cut)
  const places = [0, 0, 0, 0, MOVED, 0, 0] as const
  expect(call(NET, "recvmsg", FD, BUFFER, PIECE_BYTES * 2, Message.WAITALL, ...places)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(PIECE_BYTES)
  expect(askedOf(1)).toEqual(Array(ASKED_WORDS - 1).fill(0))
})
test("a receive that waits for all goes on without a place for the length", async () => {
  const piece = (count: number): ScriptedAnswer => ({
    result: 0,
    bytes: { argument: 1, count },
    number: { argument: 4, value: count },
  })
  const { guest, caller, call, filled } = await lane(piece(PIECE_BYTES), piece(3))
  caller.window.fill(OLD)
  expect(call(NET, "recv", FD, BUFFER, PIECE_BYTES * 3, Message.WAITALL, 0)).toBe(0)
  expect(filled(BUFFER, PIECE_BYTES * 3)).toBe(PIECE_BYTES + 3)
  expect(guest.bytes[BUFFER + PIECE_BYTES + 3]).toBe(UNTOUCHED)
  expect(guest.view.getUint32(0, true)).toBe(UNTOUCHED * 0x01010101)
})
test("only the first piece of a long message takes descriptors along", async () => {
  const sent = { result: 0, number: { argument: 8, value: PIECE_BYTES } }
  const { guest, call, askedOf } = await lane(sent, sent)
  const files = [FD, BUFFER, PIECE_BYTES * 2, 0, 0, 0, ADDRESS, 2, MOVED] as const
  expect(call(NET, "sendmsg", ...files)).toBe(0)
  expect([askedOf(0)[7], askedOf(1)[7]]).toEqual([2, 0])
  expect(guest.view.getUint32(MOVED, true)).toBe(PIECE_BYTES * 2)
})
test("a receive that takes what there is asks once, for no more than fits", async () => {
  const { guest, call, askedOf } = await lane({
    result: 0,
    bytes: { argument: 1, count: PIECE_BYTES },
    number: { argument: 4, value: PIECE_BYTES },
  })
  expect(call(NET, "recv", FD, BUFFER, PIECE_BYTES * 3, 0, MOVED)).toBe(0)
  expect(askedOf(0)[2]).toBe(PIECE_BYTES)
  expect(guest.view.getUint32(MOVED, true)).toBe(PIECE_BYTES)
})
test("a request to a terminal that has a number brings it as it is, and copies nothing", async () => {
  const requests = [
    [Ioctl.TIOCGPTPEER, PtyFlag.NOCTTY],
    [Ioctl.TCXONC, FlowCall.SEND_START],
    [Ioctl.TIOCSCTTY, 1],
    [Ioctl.TIOCNOTTY, 0],
  ] as const
  const { caller, call, askedOf } = await lane(...requests.map(() => ({ result: 0 })))
  for (const [index, [request, number]] of requests.entries()) {
    expect(call(PROC, "tty_ioctl", FD, request, number)).toBe(0)
    expect(askedOf(index).slice(0, 3)).toEqual([FD, request, number])
  }
  expect(caller.window.every((byte) => byte === 0)).toBe(true)
})
test("a request to a terminal copies only what it has a place for", async () => {
  const sizes = [
    [Ioctl.TCGETS, 60],
    [Ioctl.TIOCGWINSZ, 8],
    [Ioctl.TIOCGPTN, 4],
  ] as const
  const all = { argument: 2, count: 100 }
  const { guest, call, filled } = await lane(...sizes.map(() => ({ result: 0, bytes: all })))
  for (const [request, bytes] of sizes) {
    guest.bytes.fill(UNTOUCHED)
    // The engine gives an import its numbers with a sign.
    expect(call(PROC, "tty_ioctl", FD, request | 0, BUFFER)).toBe(0)
    expect(filled(BUFFER, all.count)).toBe(bytes)
  }
})
test("a call that the lane does not know is missing, with the sign of its module", async () => {
  const { caller, call } = await lane()
  expect(call(NET, "not_yet")).toBe(ENOSYS)
  expect(call(FS, "not_yet")).toBe(ENOSYS)
  expect(call(PROC, "not_yet")).toBe(-ENOSYS)
  expect(() => caller.call(`${NET}.never`)).toThrow(TypeError)
})
