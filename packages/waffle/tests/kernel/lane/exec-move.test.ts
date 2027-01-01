/** A request to start a program goes into the window, or ahead of its call in pieces. The kernel's end finds there what the program asked for. */
import { expect, test } from "bun:test"
import { FileActionKind } from "../../../kernel/abi/calls.ts"
import { MAX_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { readAnyExec, readAnySpawn } from "../../../kernel/abi/today/exec-json.ts"
import { E2BIG, Guest } from "../../../kernel/abi/wire.ts"
import { moveRequest } from "../../../kernel/lane/exec-move.ts"
import { WindowGuest } from "../../../kernel/lane/window-guest.ts"
import { AHEAD_BYTES, WINDOW_BYTES, WINDOW_START } from "../../../kernel/lane/layout.ts"
import { ChangingGuest, flip } from "../abi/changing.ts"

const PAGE = 65536
const EXEC_BYTES = 12
const SPAWN_BYTES = 36
const ACTION_BYTES = 28
const REQUESTS = 500
/** Where a request begins to be written, so that no address in it is null. */
const FIRST = 64
/** Outside the memory, or with its first bytes only. */
const BAD_PLACES = [0, 2 * PAGE, 2 * PAGE - 1, 2 * PAGE - 3, 0xffffffff, 0xfffffffc, 0x7fffffff]
const KINDS: readonly number[] = [
  FileActionKind.CLOSE,
  FileActionKind.DUP2,
  FileActionKind.OPEN,
  FileActionKind.CHDIR,
  FileActionKind.FCHDIR,
  FileActionKind.CLOSEFROM,
]
const UNKNOWN_KIND = 7
/** `RESETIDS`, `SETPGROUP`, `SETSID` and all of them. */
const FLAGS = [0, 1, 2, 128, 131]
const GROUPS = [0, 1, 77, 0x7fffffff, 0xffffffff, 0x80000000]

type Random = (below: number) => number
/** The same numbers for the same seed. */
function randomFrom(seed: number): Random {
  let state = seed
  return (below) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

/** Writes requests into a program's memory. With `oneIn`, one of so many addresses is a bad one. */
class Writer {
  private top = FIRST
  constructor(
    private readonly own: Uint8Array,
    private readonly random: Random,
    private readonly oneIn: number,
  ) {}
  private address(good: number): number {
    const { random, oneIn } = this
    return oneIn > 0 && random(oneIn) === 0 ? BAD_PLACES[random(BAD_PLACES.length)]! : good
  }
  private put(bytes: ArrayLike<number>): number {
    const at = this.top
    this.own.set(bytes, at)
    this.top += bytes.length + this.random(4)
    return at
  }
  private words(values: readonly number[]): number {
    return this.put(new Uint8Array(Uint32Array.from(values).buffer))
  }
  private bytes(least: number, most: number): number[] {
    return Array.from({ length: least + this.random(most) }, () => 1 + this.random(255))
  }
  private text(least: number, most: number): number {
    return this.address(this.put(this.bytes(least, most).concat(0)))
  }
  private list(): number {
    if (this.random(8) === 0) return 0
    const strings = Array.from({ length: this.random(6) }, () => this.text(0, 20))
    return this.address(this.words(strings.concat(0)))
  }
  private actions(): number {
    const { random } = this
    const kinds = this.oneIn > 0 ? KINDS.concat(UNKNOWN_KIND) : KINDS
    let newest = 0
    for (let left = random(5); left > 0; left--) {
      const kind = kinds[random(kinds.length)]!
      const record = [newest, 0, kind, random(9), random(9), random(99), 0o644]
      const path = this.bytes(0, 11).concat(0)
      const numbers = Array.from(new Uint8Array(Uint32Array.from(record).buffer))
      newest = this.address(this.put(numbers.concat(path)))
    }
    return newest
  }
  private mask(): number {
    return this.random(2) === 0 ? 0 : this.address(this.put(this.bytes(8, 1)))
  }
  request(): number {
    const [path, argv, envp] = [this.text(1, 20), this.list(), this.list()]
    const search = this.random(2) === 0 ? 0 : this.text(0, 40)
    const [actions, mask, defaults] = [this.actions(), this.mask(), this.mask()]
    const flags = FLAGS[this.random(FLAGS.length)]!
    const group = GROUPS[this.random(GROUPS.length)]!
    return this.words([path, argv, envp, search, actions, mask, defaults, flags, group])
  }
}
const newKernel = (): WindowGuest => new WindowGuest(new SharedArrayBuffer(WINDOW_BYTES))
type Bring = (kernel: WindowGuest, guest: Guest, at: number, size: number) => number
/** Brings a request to the kernel's side of a lane. Answers where it is, or why there is none. */
const inWindow: Bring = (kernel, guest, at, size) => {
  const request = moveRequest(guest, at, size, WINDOW_START, WINDOW_BYTES - WINDOW_START)
  if (typeof request === "number") return request
  kernel.bytes.set(request, WINDOW_START)
  return WINDOW_START
}
const bring: Bring = (kernel, guest, at, size) => {
  const request = moveRequest(guest, at, size, WINDOW_BYTES, AHEAD_BYTES)
  if (typeof request === "number") return request
  const most = WINDOW_BYTES - WINDOW_START
  for (let from = 0; from < request.length; from += most) {
    const piece = request.subarray(from, from + most)
    kernel.bytes.set(piece, WINDOW_START)
    kernel.send(from, piece.length, request.length, WINDOW_START, false)
  }
  return WINDOW_BYTES
}

for (const [name, oneIn, brings] of [
  ["good requests", 0, bring],
  ["requests with bad addresses", 12, bring],
  ["good requests in the window", 0, inWindow],
  ["requests with bad addresses in the window", 12, inWindow],
] as const)
  test(`${name} arrive as they are read directly, and no byte is read twice`, () => {
    const guest = new ChangingGuest()
    guest.bind(new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true }))
    const kernel = newKernel()
    const counts = { started: 0, refused: 0 }
    for (let seed = 1; seed <= REQUESTS; seed++) {
      const random = randomFrom(seed)
      guest.own.fill(0)
      const at = new Writer(guest.own, random, oneIn).request()
      const size = random(4) === 0 ? EXEC_BYTES : SPAWN_BYTES
      const read = (from: Guest, ptr: number): unknown =>
        size === EXEC_BYTES
          ? readAnyExec(from, ptr, size)
          : readAnySpawn(from, ptr, size, () => false)
      guest.change = undefined
      const direct = read(guest, at)
      // Two bad addresses may name the same bytes, and then a change between them is no mistake of the kernel.
      if (oneIn === 0) guest.change = flip
      guest.begin()
      const moved = brings(kernel, guest, at, size)
      const twice = Array.from(guest.twice)
      const arrived = moved < 0 ? moved : read(kernel, moved)
      if (oneIn === 0) expect([seed, twice]).toEqual([seed, []])
      // Of several mistakes the lane may name another one.
      const isRefused = typeof direct === "number"
      expect([seed, isRefused ? typeof arrived : arrived]).toEqual([
        seed,
        isRefused ? "number" : direct,
      ])
      counts[isRefused ? "refused" : "started"]++
    }
    expect(counts.started).toBeGreaterThan(REQUESTS / 10)
    expect(counts.refused > REQUESTS / 10).toBe(oneIn > 0)
  })

/** A program that starts another one with so many file names of 40 letters. */
function withNames(names: number): { guest: Guest; record: number } {
  const [PATH, RECORD, LIST, TEXTS] = [64, 128, PAGE, 0x100000]
  const NAME_BYTES = 41
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 64 }))
  const { bytes, view } = guest
  bytes.set([0x67, 0x69, 0x74, 0], PATH)
  bytes.fill(0x66, TEXTS, TEXTS + names * NAME_BYTES)
  for (let i = 0; i < names; i++) {
    view.setUint32(LIST + i * 4, TEXTS + i * NAME_BYTES, true)
    bytes[TEXTS + (i + 1) * NAME_BYTES - 1] = 0
  }
  for (const [i, at] of [PATH, LIST, 0].entries()) view.setUint32(RECORD + i * 4, at, true)
  return { guest, record: RECORD }
}
test.each([
  ["90 KB", 2000],
  ["225 KB", 5000],
  ["2 MiB", Math.floor(MAX_STRINGS / 45)],
] as const)("file names of %s arrive as without a lane", (_, names) => {
  const { guest, record } = withNames(names)
  const direct = readAnyExec(guest, record, EXEC_BYTES)
  const kernel = newKernel()
  const arrived = readAnyExec(kernel, bring(kernel, guest, record, EXEC_BYTES), EXEC_BYTES)
  expect(direct).toMatchObject({ executable: "git", argv: { count: names } })
  expect(arrived).toEqual(direct)
})
test("more than 2 MiB is E2BIG as without a lane", () => {
  const { guest, record } = withNames(Math.floor(MAX_STRINGS / 45) + 1)
  const kernel = newKernel()
  const at = bring(kernel, guest, record, EXEC_BYTES)
  expect(readAnyExec(kernel, at, EXEC_BYTES)).toBe(-E2BIG)
  expect(readAnyExec(guest, record, EXEC_BYTES)).toBe(-E2BIG)
})
test("what never ends is E2BIG, and the next request arrives", () => {
  const [TEXT, RECORD, ACTION, LIST, LONG] = [64, 128, 0x3000, 0x100000, 0x200000]
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 80 }))
  const { bytes, view } = guest
  const kernel = newKernel()
  const words = (at: number, values: readonly number[]): void => {
    for (const [i, value] of values.entries()) view.setUint32(at + i * 4, value, true)
  }
  const move = (...record: readonly number[]): number => {
    words(RECORD, record)
    return bring(kernel, guest, RECORD, record.length * 4)
  }
  bytes.set([0x61, 0], TEXT)
  bytes.fill(0x62, LONG, LONG + 200_000)
  // The same long text again and again.
  words(LIST, Array<number>(Math.ceil(AHEAD_BYTES / 100_000)).fill(LONG + 100_001))
  expect(move(TEXT, LIST, 0)).toBe(-E2BIG)
  expect(move(LONG, 0, 0)).toBe(-E2BIG)
  // An action that comes after itself.
  words(ACTION, [ACTION, 0, FileActionKind.CLOSE, 5])
  expect(move(TEXT, 0, 0, 0, ACTION, 0, 0, 0, 0)).toBe(-E2BIG)
  // One with a path that is too long.
  words(LONG - ACTION_BYTES, [0, 0, FileActionKind.CHDIR])
  expect(move(TEXT, 0, 0, 0, LONG - ACTION_BYTES, 0, 0, 0, 0)).toBe(-E2BIG)
  const next = readAnyExec(kernel, move(TEXT, 0, 0), EXEC_BYTES)
  expect(next).toMatchObject({ executable: "a", argv: { count: 0 }, environ: { count: 0 } })
})
