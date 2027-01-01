/** A request to start a program goes through the window of a lane. The kernel's end finds there what the program asked for. */
import { expect, test } from "bun:test"
import { FileActionKind } from "../../../kernel/abi/calls.ts"
import { readAnyExec, readAnySpawn } from "../../../kernel/abi/today/exec-json.ts"
import { E2BIG, Guest } from "../../../kernel/abi/wire.ts"
import { Caller } from "../../../kernel/lane/caller.ts"
import { moveRequest } from "../../../kernel/lane/exec-move.ts"
import { makeBell, makeLane, WINDOW_BYTES, WINDOW_START } from "../../../kernel/lane/layout.ts"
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
/** A lane, and the kernel's side of it. */
function makeEnds(guest: Guest): { caller: Caller; kernel: Guest } {
  const lane = makeLane(makeBell())
  const kernel = new Guest()
  kernel.bind({ buffer: lane.window } as unknown as WebAssembly.Memory)
  return { caller: new Caller(lane, guest), kernel }
}

for (const [name, oneIn] of [
  ["good requests", 0],
  ["requests with bad addresses", 12],
] as const)
  test(`${name} arrive as they are read directly, and no byte is read twice`, () => {
    const guest = new ChangingGuest()
    guest.bind(new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true }))
    const { caller, kernel } = makeEnds(guest)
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
      caller.begin()
      const moved = moveRequest(guest, caller, at, size)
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

test("a request may fill the window to its last byte, as waffle_limits.h says", () => {
  const [PATH, RECORD, LIST, LONG] = [64, 128, 192, PAGE]
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 4 }))
  const { caller, kernel } = makeEnds(guest)
  guest.bytes.set([0x2f, 0x78], PATH)
  for (const [i, word] of [PATH, LIST, 0].entries())
    guest.view.setUint32(RECORD + i * 4, word, true)
  guest.view.setUint32(LIST, LONG, true)
  const move = (bytes: number): number => {
    guest.bytes.fill(0, LONG).fill(0x62, LONG, LONG + bytes - 1)
    caller.begin()
    return moveRequest(guest, caller, RECORD, EXEC_BYTES)
  }
  // The record, the path and the list with its null pointer come first, each at a multiple of eight.
  const most = WINDOW_BYTES - WINDOW_START - (16 + 8 + 8)
  const full = readAnyExec(kernel, move(most), EXEC_BYTES)
  expect(full).toMatchObject({ executable: "/x", argv: { count: 1, bytes: { length: most } } })
  expect(move(most + 1)).toBe(-E2BIG)
})
test("what does not fit into the window is E2BIG, and the next request arrives", () => {
  const [TEXT, RECORD, ACTION, LIST, LONG] = [64, 128, 0x3000, 0x100000, 0x200000]
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 80 }))
  const { bytes, view } = guest
  const { caller, kernel } = makeEnds(guest)
  const words = (at: number, values: readonly number[]): void => {
    for (const [i, value] of values.entries()) view.setUint32(at + i * 4, value, true)
  }
  const move = (...record: readonly number[]): number => {
    words(RECORD, record)
    caller.begin()
    return moveRequest(guest, caller, RECORD, record.length * 4)
  }
  bytes.set([0x61, 0], TEXT)
  bytes.fill(0x62, LONG, LONG + 200_000)
  words(LIST, Array<number>(40_000).fill(TEXT))
  expect(move(TEXT, LIST, 0)).toBe(-E2BIG)
  view.setUint32(LIST + 8_000 * 4, 0, true)
  expect(move(TEXT, LIST, 0)).toBe(WINDOW_START)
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
