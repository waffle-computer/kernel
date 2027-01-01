/** What the program's end of a lane copies between the program's memory and the window, and what it does with what doesn't fit. */
import { afterEach, expect, test } from "bun:test"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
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
const NAMES = ["accept4", "recv", "send", "not_yet"]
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
const MSG_WAITALL = 2
const MSG_DONTWAIT = 0x40
const MSG_NOSIGNAL = 0x4000
/** What `fd_fdstat_get` says of a pipe is no kind at all. */
const [NO_KIND, REGULAR_FILE] = [0, 4]
const UNTOUCHED = 1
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
    { module: PROC, name: "not_yet" },
    { module: PROC, name: "tty_ioctl" },
    { module: WASI, name: "fd_read" },
    { module: WASI, name: "fd_write" },
    { module: WASI, name: "fd_fdstat_get" },
    { module: WASI, name: "fd_readdir" },
    { module: WASI, name: "poll_oneoff" },
  ])
  const imports = caller.imports(wanted, NO_STRINGS, NO_STRINGS)
  const asked = new Int32Array(
    new SharedArrayBuffer(answers.length * ASKED_WORDS * Int32Array.BYTES_PER_ELEMENT),
  )
  worker = new Worker(new URL("./scripted-end.ts", import.meta.url))
  const ready = Promise.withResolvers<unknown>()
  worker.onmessage = ready.resolve
  worker.postMessage({ lane: buffers, asked, answers } satisfies Scripted)
  await ready.promise
  const call = (module: string, name: string, ...args: (number | bigint)[]): number =>
    (imports[module]![name] as unknown as (...args: (number | bigint)[]) => number)(...args)
  const askedOf = (index: number): number[] =>
    Array.from(asked.subarray(index * ASKED_WORDS + 1, (index + 1) * ASKED_WORDS))
  const filled = (at: number, bytes: number): number =>
    guest.bytes.subarray(at, at + bytes).filter((byte) => byte === FILL).length
  return { guest, caller, call, askedOf, filled }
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
  expect([0, 1, 2].map((piece) => askedOf(piece)[3])).toEqual([0, MSG_NOSIGNAL, MSG_NOSIGNAL])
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
  ["without SA_RESTART it may not wait", Handled.RAN, MSG_DONTWAIT],
  ["with SA_RESTART it goes on as before", Handled.RAN | Handled.RESTARTS, 0],
  [
    "for a thread that is cancelled it may not wait",
    Handled.RAN | Handled.NO_RESTART,
    MSG_DONTWAIT,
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
    expect(askedOf(1)[3]).toBe(MSG_NOSIGNAL | waits)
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
  expect(askedOf(2)[3]).toBe(MSG_NOSIGNAL)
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
  expect(call(NET, "recv", FD, BUFFER, PIECE_BYTES * 3, MSG_WAITALL, MOVED)).toBe(0)
  expect(guest.view.getUint32(MOVED, true)).toBe(PIECE_BYTES + 3)
  expect(filled(BUFFER, PIECE_BYTES * 3)).toBe(PIECE_BYTES + 3)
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
