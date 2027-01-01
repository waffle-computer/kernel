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
/** What `fd_fdstat_get` says of a pipe is no kind at all. */
const [NO_KIND, REGULAR_FILE] = [0, 4]
const UNTOUCHED = 1
/** What an earlier call has left in the window. */
const OLD = 9
/** Where `recvmsg` puts descriptors, and what the program has there before. */
const [FILES, MOST_FILES, NO_FILE] = [108, 8, -1]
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
    { module: WASI, name: "fd_write" },
    { module: WASI, name: "fd_fdstat_get" },
    { module: WASI, name: "poll_oneoff" },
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
  const call = (module: string, name: string, ...args: number[]): number =>
    (imports[module]![name] as unknown as (...args: number[]) => number)(...args)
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
test("a handler of an earlier call does not count", async () => {
  const moved = { result: 0, number: { argument: 4, value: PIECE_BYTES } }
  const { caller, call, askedOf } = await lane({ ...moved, afterHandlers: true }, moved, moved)
  caller.dispatch = () => Handled.RAN
  expect(call(NET, "send", FD, BUFFER, PIECE_BYTES, 0, MOVED)).toBe(0)
  expect(call(NET, "send", FD, BUFFER, PIECE_BYTES * 2, 0, MOVED)).toBe(0)
  expect(askedOf(2)[3]).toBe(Message.NOSIGNAL)
})
for (const [name, kind, isWhole] of [
  ["to a pipe ends with its part", NO_KIND, false],
  ["to a file goes on", REGULAR_FILE, true],
] as const)
  test(`a handler runs between two pieces of a write: one ${name}`, async () => {
    // Beside the bytes, the window has their address, their length and how many were moved.
    const [largest, rest] = [WINDOW_BYTES - 24, 100]
    const { guest, caller, call } = await lane(
      { result: 0, number: { argument: 3, value: largest }, afterHandlers: true },
      { result: 0, number: { argument: 1, value: kind } },
      { result: 0, number: { argument: 3, value: rest } },
    )
    caller.dispatch = () => Handled.RAN
    guest.view.setUint32(IOVEC, BUFFER, true)
    guest.view.setUint32(IOVEC + 4, largest + rest, true)
    expect(call(WASI, "fd_write", FD, IOVEC, 1, MOVED)).toBe(0)
    expect(guest.view.getUint32(MOVED, true)).toBe(isWhole ? largest + rest : largest)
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
