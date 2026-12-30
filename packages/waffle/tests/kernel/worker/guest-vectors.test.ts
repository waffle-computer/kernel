/**
 * Lists of pieces that another thread changes while a call goes over them, and bytes that somebody else moves in the middle of a copy.
 * A call goes over its list twice: for the sum, and when it gets to each piece. So a list that has changed by then may cut the call
 * short, and never lets it move bytes that nobody has named. What a call says it has moved is what came.
 *
 * `core/borders.ts`, `core/long-reads.ts` and `core/long-writes.ts` have what happens between the steps of long calls. This has what
 * happens between two reads of the same call, which `watchLoads` shows.
 */
import { afterAll, expect, test } from "bun:test"
import {
  causeOf,
  clearSeat,
  parkPlacement,
  type SystemCall,
} from "../../../kernel/abi/placement.ts"
import { EFAULT, ENOSYS, FdFlag, Whence } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Access, Errno } from "../../../kernel/tables/layout.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { isInRust } from "../core/files.ts"
import { inet } from "../core/socket-steps.ts"
import { chooseForFile } from "../scene.ts"
import { AT_CWD, broken, makeWorld, newWorker, OTHER } from "../world.ts"
import { Arguments, bridgeOf, GuestReads, watchLoads, type Watched } from "./guest-reads.ts"

await chooseForFile(afterAll)
/** The core in TypeScript goes over a list once, and has no module whose reads could be seen. */
const inRust = test.skipIf(!isInRust())

const WASI = "wasi_snapshot_preview1"
const NET = "runtime_net"
const [READ, WRITE, PREAD, PWRITE] = [
  `${WASI}.fd_read`,
  `${WASI}.fd_write`,
  `${WASI}.fd_pread`,
  `${WASI}.fd_pwrite`,
] as const
const PAGES = 4
const FILE_PAGE = 4096
const PIPE_BYTES = 65536
const PIECE_BYTES = 8
/** The stage of a Worker holds so many. A longer write goes over pages or a block of its own. */
const STAGE_BYTES = 8192
/** What another program has moved before, and what nobody has written. No payload has either. */
const [SECRET, UNTOUCHED] = [0xf0, 0xee]
/** Where there is no memory, or only its last byte. */
const OUTSIDE = [PAGES * 65536 - 1, PAGES * 65536, 0x7fffffff, -4, -1]
const [ON_FILE, STRANGE, SECRETS] = ["/open/pieces", "/open/strange", "/open/secrets"] as const
const FILE_BYTES = 60_000
/** Where a call with a place of its own begins. */
const PLACE = 5

/** Bytes that tell where they belong. */
const payload = (bytes: number, from = 0): Uint8Array =>
  Uint8Array.from({ length: bytes }, (_, i) => 1 + (((from + i) * 7 + ((from + i) >> 8)) % 200))
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)
/** Says where two texts of bytes part, because thousands of numbers tell nobody anything. */
function expectBytes(what: string, got: Uint8Array, want: Uint8Array): void {
  const parts = want.findIndex((byte, i) => got[i] !== byte)
  expect({ what, bytes: got.length, parts, there: got[parts] }).toEqual({
    what,
    bytes: want.length,
    parts: -1,
    there: undefined,
  })
}

class Asleep extends Error {}
let watched: Watched | undefined
/** A program with threads. The test hears of each read of the module, and of each call before it is made. */
class Changing {
  readonly world = makeWorld()
  readonly task = this.world.seat.proc
  /** Another Worker with the same files. */
  readonly other = newWorker(this.world.kernel.memory, this.world.at, OTHER, this.world.tasks)
  readonly memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true })
  readonly own = new Uint8Array(this.memory.buffer)
  readonly args = new Arguments(this.own)
  onRead: ((at: number, bytes: number) => void) | undefined
  onCall: ((name: string) => void) | undefined
  /** A call goes on when this returns. Without it the call is given up there. */
  onWait: (() => void) | undefined
  private readonly place: Place
  /** What the module has left to TypeScript. */
  private readonly missed: string[] = []
  constructor() {
    const { calls, binding } = this.world
    const core = binding.core!
    watched ??= watchLoads(bridgeOf(core))
    const { module, calls: names } = watched
    const kernel = {
      ...core.kernel,
      guest_read: (at: number, bytes: number) => this.onRead?.(at >>> 0, bytes),
      guest_called: (index: number) => this.called(names[index]!),
    }
    const own = Object.create(core, {
      kernel: { value: kernel },
      modules: { value: { ...core.modules, bridge: module, sharedBridge: module } },
    }) as RustCore
    const wanted = [READ, WRITE, PREAD, PWRITE].map((name) => ({
      module: WASI,
      name: name.slice(WASI.length + 1),
    }))
    const placement = parkPlacement<Task>(calls, () => this.wait())
    this.place = makePlace({ wanted }, calls, placement, own, this.memory)
    this.place.guest.bind(this.memory)
    this.place.seat.proc = this.task
    this.world.root.put(ON_FILE, new Uint8Array(FILE_BYTES).fill(UNTOUCHED), 0o666)
  }
  private called(name: string): void {
    if (name.startsWith("slow.")) this.missed.push(name)
    this.onCall?.(name)
  }
  private wait(): void {
    if (!this.onWait) throw new Asleep()
    this.onWait()
  }
  /** `undefined` when it would sleep. A call that has nothing to say may still go to TypeScript, see `isLeftToOthers`. */
  call(name: string, ...args: (number | bigint)[]): number | undefined {
    const { seat, beside, imports } = this.place
    beside!.enter(this.task.slot)
    this.missed.length = 0
    const call = imports[WASI]![name.slice(WASI.length + 1)] as unknown as SystemCall
    try {
      return (call as (...args: (number | bigint)[]) => number)(...args)
    } catch (error) {
      const cause = causeOf(seat, error)
      clearSeat(seat)
      for (const note of seat.notes) note.forget()
      if (cause instanceof Asleep) return undefined
      throw cause
    }
  }
  /** Whether the last call was not made in Rust. */
  get isLeftToOthers(): boolean {
    return this.missed.length > 0
  }
  file(path: string = ON_FILE): number {
    const { by } = this.world
    return by.open(this.task, AT_CWD, path, true, 0, Access.Read | Access.Write, 0, 0)
  }
  /** Its end for reading doesn't wait for the test. */
  pipe(): readonly [reads: number, writes: number] {
    return this.world.by.pipe(this.task)
  }
  drain(reads: number): Uint8Array {
    const { by } = this.world
    const into = new Uint8Array(PIPE_BYTES)
    expect(by.setFlags(this.task, reads, FdFlag.NONBLOCK)).toBe(0)
    const count = by.read(this.task, reads, into)
    expect(by.setFlags(this.task, reads, 0)).toBe(0)
    if (count < 0) expect(count).toBe(-Errno.AGAIN)
    return into.slice(0, Math.max(0, count))
  }
  position(fd: number): number {
    return this.world.by.seek(this.task, fd, 0, Whence.CUR)
  }
  /** Another program of this Worker moves bytes the same ways: over the stage, and over the room of this pipe. */
  leavesSecrets([reads, writes]: readonly [number, number]): void {
    const { by, root } = this.world
    const secrets = new Uint8Array(PIPE_BYTES / 2).fill(SECRET)
    expect(by.write(this.task, writes, secrets)).toBe(secrets.length)
    expect(this.drain(reads).length).toBe(secrets.length)
    root.put(SECRETS, secrets.subarray(0, STAGE_BYTES), 0o666)
  }
  /** Runs once, when the call has read all of these bytes. */
  afterReading(at: number, bytes: number, act: () => void): void {
    const left = new Set(Array.from({ length: bytes }, (_, i) => at + i))
    this.onRead = (from, count) => {
      for (let i = from; i < from + count; i++) left.delete(i)
      if (left.size > 0) return
      this.onRead = undefined
      act()
    }
  }
  /** Runs once, before the module makes this call. */
  before(name: string, act: () => void): void {
    this.onCall = (called) => {
      if (called !== name) return
      this.onCall = undefined
      act()
    }
  }
  /** The next call finds nothing of the one before it. */
  expectNextIsNew(what: string, [reads, writes]: readonly [number, number]): void {
    const { args } = this
    this.onRead = this.onCall = this.onWait = undefined
    const next = "the next call"
    const list = args.list("next list", [args.payload("next", new TextEncoder().encode(next)), 13])
    const count = args.output("next count", 4)
    expect([what, this.call(WRITE, writes, list, 1, count)]).toEqual([what, 0])
    expect([what, args.word(count), text(this.drain(reads))]).toEqual([what, 13, next])
    expect([what, this.isLeftToOthers, broken(this.world)]).toEqual([what, false, []])
  }
}

// Lists that change

/** The address and the length of each piece. */
type List = Uint32Array
type Change = (list: List) => void
const CHANGES: Readonly<Record<string, Change>> = {
  "both pieces shrink": (list) => void (list[1] = list[3] = 1),
  "both pieces grow": (list) => void (list[1] = list[3] = 60_000),
  "both pieces grow by half": (list) => void (list[1] = list[3] = list[1]! * 1.5),
  "the first piece is empty": (list) => void (list[1] = 0),
  "the second piece is empty": (list) => void (list[3] = 0),
  "both pieces are empty": (list) => void (list[1] = list[3] = 0),
  "the first piece leaves the memory": (list) => void (list[0] = 0xffff_fff0),
  "the second piece leaves the memory": (list) => void (list[2] = 0xffff_fff0),
  "the pieces change places": (list) => void ([list[0], list[2]] = [list[2]!, list[0]!]),
}
/** The pieces of a list, as far as they are in the memory and no longer in all than `most`. */
function piecesOf(list: List, most: number): readonly (readonly [at: number, bytes: number])[] {
  const pieces: [number, number][] = []
  let left = most
  for (let i = 0; i < list.length; i += 2) {
    const [at, bytes] = [list[i]!, list[i + 1]!]
    if (at + bytes > PAGES * 65536) break
    pieces.push([at, Math.min(bytes, left)])
    left -= Math.min(bytes, left)
  }
  return pieces
}
const named = (own: Uint8Array, list: List, most: number): Uint8Array =>
  Uint8Array.from(Buffer.concat(piecesOf(list, most).map(([at, n]) => own.slice(at, at + n))))

/** The bytes that each piece has: they fit into one step, or they need several. */
const LENGTHS = [1000, 20_000] as const

interface Listed {
  readonly list: number
  readonly words: List
  readonly count: number
}
function listOf(
  { args, memory }: Changing,
  pieces: readonly (readonly [number, number])[],
): Listed {
  const list = args.list("list", ...pieces)
  const words = new Uint32Array(memory.buffer, list, pieces.length * 2)
  return { list, words, count: args.output("count", 4) }
}
/** What the place for the count has until a call says how much it has moved. */
const NO_COUNT = 0x7e57
interface Said {
  readonly answer: number | undefined
  readonly count: number
  /** Whether the call was not made in Rust. */
  readonly isLeft: boolean
}
/** Makes a call whose place for the count is `out`. The next one forgets what this one has said. */
function saidBy(
  s: Changing,
  out: number,
  name: string,
  ...args: readonly (number | bigint)[]
): Said {
  new DataView(s.memory.buffer).setInt32(out, NO_COUNT, true)
  const answer = s.call(name, ...args, out)
  return { answer, count: s.args.word(out), isLeft: s.isLeftToOthers }
}
const moved = (count: number): Said => ({ answer: 0, count, isLeft: false })
const refused = (answer: number): Said => ({ answer, count: NO_COUNT, isLeft: false })
/**
 * A write whose list names nothing any more has moved nothing. A step over the stage takes that for a call that isn't for Rust, and
 * then nobody makes it. Once it says what it is, both are the same.
 */
const NOTHING_LEFT: Said = { answer: ENOSYS, count: NO_COUNT, isLeft: true }

const From = { PIPE: "a pipe", FILE: "a file", PLACE: "a place in a file" } as const
type From = (typeof From)[keyof typeof From]
/** A read into two pieces, whose list changes once it was read. The bytes go where the new list says. */
function readsChanged(from: From, bytes: number, act: Change): void {
  const s = new Changing()
  const pipe = s.pipe()
  s.leavesSecrets(pipe)
  const all = payload(FILE_BYTES)
  s.world.root.put(ON_FILE, all, 0o666)
  if (from === From.PIPE) expect(s.world.by.write(s.task, pipe[1], all)).toBe(all.length)
  const fd = from === From.PIPE ? pipe[0] : s.file()
  const pieces = [0, bytes].map((i) => [s.args.output(`${i}`, bytes), bytes] as const)
  const { list, words, count } = listOf(s, pieces)
  s.own.fill(UNTOUCHED, count + 4)
  s.afterReading(list, 2 * PIECE_BYTES, () => act(words))
  const [name, place] = from === From.PLACE ? [PREAD, [BigInt(PLACE)]] : [READ, []]
  const said = saidBy(s, count, name, fd, list, 2, ...place)
  expect(s.onRead).toBeUndefined()
  const want = s.own.slice()
  want.fill(UNTOUCHED, count + 4)
  for (const [at, length] of pieces) want.fill(0, at, at + length)
  const there = all.subarray(from === From.PLACE ? PLACE : 0)
  let came = 0
  for (const [at, length] of piecesOf(words, 2 * bytes)) {
    want.set(there.subarray(came, came + length), at)
    came += length
  }
  expect({ from, ...said }).toEqual({ from, ...(came > 0 ? moved(came) : refused(EFAULT)) })
  expectBytes(from, s.own, want)
  if (from === From.PIPE) expectRest(s, pipe[0], all, came)
  s.expectNextIsNew(from, pipe)
}
/** What had no place may be gone. The rest is still in its order. */
function expectRest(s: Changing, reads: number, all: Uint8Array, came: number): void {
  const rest = s.drain(reads)
  expectBytes("the rest of the pipe", rest, all.subarray(all.length - rest.length))
  expect(rest.length).toBeLessThanOrEqual(all.length - came)
}

for (const bytes of LENGTHS)
  for (const [change, act] of Object.entries(CHANGES)) {
    inRust(`a write of ${bytes} bytes twice to a pipe, and ${change}`, () => {
      const s = new Changing()
      const pipe = s.pipe()
      s.leavesSecrets(pipe)
      const all = payload(2 * bytes)
      const pieces = [0, bytes].map(
        (from) => [s.args.payload(`${from}`, all.slice(from, from + bytes)), bytes] as const,
      )
      const { list, words, count } = listOf(s, pieces)
      let want = all
      s.afterReading(list, 2 * PIECE_BYTES, () => {
        act(words)
        want = named(s.own, words, 2 * bytes)
      })
      const said = saidBy(s, count, WRITE, pipe[1], list, 2)
      expect(s.onRead).toBeUndefined()
      expect(said).toEqual(want.length > 0 ? moved(want.length) : NOTHING_LEFT)
      expectBytes(change, s.drain(pipe[0]), want)
      s.expectNextIsNew(change, pipe)
    })
    inRust(`a write of ${bytes} bytes twice to a file, and ${change}`, () => {
      for (const name of [WRITE, PWRITE]) {
        const s = new Changing()
        const pipe = s.pipe()
        const fd = s.file()
        s.leavesSecrets(pipe)
        const pieces = [0, bytes].map(
          (from) => [s.args.payload(`${from}`, payload(bytes, from)), bytes] as const,
        )
        const { list, words, count } = listOf(s, pieces)
        let want = new Uint8Array(0)
        s.afterReading(list, 2 * PIECE_BYTES, () => {
          act(words)
          want = Uint8Array.from(named(s.own, words, 2 * bytes))
        })
        const [place, from] = name === PWRITE ? [[BigInt(PLACE)], PLACE] : [[], 0]
        const said = saidBy(s, count, name, fd, list, 2, ...place)
        expect(s.onRead).toBeUndefined()
        const nothing = bytes > STAGE_BYTES ? refused(EFAULT) : NOTHING_LEFT
        expect({ name, ...said }).toEqual({
          name,
          ...(want.length > 0 ? moved(want.length) : nothing),
        })
        const contents = new Uint8Array(FILE_BYTES).fill(UNTOUCHED)
        contents.set(want, from)
        expectBytes(name, s.world.root.read(ON_FILE), contents)
        expect([name, s.position(fd)]).toEqual([name, name === WRITE ? want.length : 0])
        s.expectNextIsNew(name, pipe)
      }
    })
    inRust(`a read of ${bytes} bytes twice, and ${change}`, () => {
      for (const from of Object.values(From)) readsChanged(from, bytes, act)
    })
  }

inRust("what another thread does to bytes that a write has read makes no difference", () => {
  for (const bytes of [10, ...LENGTHS]) {
    const s = new Changing()
    const pipe = s.pipe()
    const all = payload(3 * bytes)
    const first = s.args.payload("bytes", all)
    const pieces = [0, 1, 2].map((i) => [first + i * bytes, bytes] as const)
    const { list, count } = listOf(s, pieces)
    let flipped = 0
    s.onRead = (at, length) => {
      if (at < first || at >= first + all.length) return
      flipped += length
      s.own.fill(SECRET, at, at + length)
    }
    expect([bytes, s.call(WRITE, pipe[1], list, 3, count)]).toEqual([bytes, 0])
    expect([bytes, s.args.word(count), flipped]).toEqual([bytes, all.length, all.length])
    expectBytes(`${bytes}`, s.drain(pipe[0]), all)
    s.expectNextIsNew(`${bytes}`, pipe)
  }
})
inRust("a write whose whole list turns into something else moves nothing", () => {
  const world = makeWorld()
  const [reads, writes] = world.by.pipe(world.seat.proc)
  const io = new GuestReads(world, [WRITE], { changes: true })
  const at = io.args.payload("bytes", payload(10))
  const list = io.args.list("list", [at, 10])
  const { answer } = io.look(WRITE, [writes, list, 1, io.args.output("count", 4)])
  expect(answer).toBe(NOTHING_LEFT.answer!)
  const task = world.seat.proc
  expect(world.by.setFlags(task, reads, FdFlag.NONBLOCK)).toBe(0)
  expect(world.by.read(task, reads, new Uint8Array(10))).toBe(-Errno.AGAIN)
})

// Lists that change while a call waits

/** The first piece fills the pipe, and the call has not looked at the second one again when it waits. */
const SECOND_BYTES = 20_000
const MEANWHILE: Readonly<Record<string, Change>> = {
  "is empty": (list) => void (list[3] = 0),
  "has one byte": (list) => void (list[3] = 1),
  "is longer": (list) => void (list[3] = SECOND_BYTES * 2),
  "is somewhere else": (list) => void (list[2]! -= 1000),
  "is outside the memory": (list) => void (list[2] = 0xffff_fff0),
  "is as it was, and the first one is not": (list) => void (list[0] = list[1] = 1),
}
inRust("a write that waits ends with what it has written when its second piece changes", () => {
  for (const [what, act] of Object.entries(MEANWHILE)) {
    const s = new Changing()
    const pipe = s.pipe()
    s.leavesSecrets(pipe)
    const all = payload(PIPE_BYTES + SECOND_BYTES)
    const at = s.args.payload("bytes", all)
    const pieces = [
      [at, PIPE_BYTES],
      [at + PIPE_BYTES, SECOND_BYTES],
    ] as const
    const { list, words, count } = listOf(s, pieces)
    const came: Uint8Array[] = []
    let rest = new Uint8Array(0)
    s.onWait = () => {
      if (came.length === 0) {
        act(words)
        rest = Uint8Array.from(named(s.own, words.subarray(2), SECOND_BYTES))
      }
      came.push(s.drain(pipe[0]))
    }
    const said = saidBy(s, count, WRITE, pipe[1], list, 2)
    expect([what, came[0]?.length]).toEqual([what, PIPE_BYTES])
    const got = Uint8Array.from(Buffer.concat([...came, s.drain(pipe[0])]))
    const want = Uint8Array.from(Buffer.concat([all.subarray(0, PIPE_BYTES), rest]))
    expectBytes(what, got, want)
    expect({ what, ...said }).toEqual({ what, ...moved(want.length) })
    s.expectNextIsNew(what, pipe)
  }
})
inRust("a write that waits in the middle of a piece has that piece as it was", () => {
  const bytes = PIPE_BYTES + SECOND_BYTES
  for (const length of [0, 1, PIPE_BYTES, 2 * bytes]) {
    const s = new Changing()
    const pipe = s.pipe()
    const all = payload(bytes)
    const { list, words, count } = listOf(s, [[s.args.payload("bytes", all), bytes]])
    const came: Uint8Array[] = []
    s.onWait = () => {
      words[1] = length
      came.push(s.drain(pipe[0]))
    }
    const said = saidBy(s, count, WRITE, pipe[1], list, 1)
    // It has waited with a full pipe, and its list has changed then.
    expect([length, came[0]?.length, words[1]]).toEqual([length, PIPE_BYTES, length])
    const got = Uint8Array.from(Buffer.concat([...came, s.drain(pipe[0])]))
    // It may end with what was out when it began to wait, as the core did that read the list again.
    expect(got.length).toBeGreaterThanOrEqual(PIPE_BYTES)
    expectBytes(`${length}`, got, all.subarray(0, got.length))
    expect({ length, ...said }).toEqual({ length, ...moved(got.length) })
    s.expectNextIsNew(`${length}`, pipe)
  }
})

// Copies that somebody disturbs

inRust("a read whose file is cut in the middle has no bytes of the file that got its pages", () => {
  for (const [name, pages] of [
    [READ, 2],
    [PREAD, 2],
    [READ, 5],
    [PREAD, 5],
  ] as const) {
    const s = new Changing()
    const { other, world, args } = s
    const pipe = s.pipe()
    const bytes = pages * FILE_PAGE
    world.root.put(STRANGE, payload(bytes), 0o666)
    const fd = s.file(STRANGE)
    const at = args.output("bytes", bytes)
    const { list, count } = listOf(s, [[at, bytes]])
    s.own.fill(UNTOUCHED, at, at + bytes)
    let isDisturbed = false
    // Nobody has the lock then, so the other Worker does all of this at once.
    s.before("stage.empty", () => {
      expect(other.root.look(STRANGE).size).toBe(bytes)
      expect(other.by.truncate(s.task, fd, 10)).toBe(0)
      other.root.put(SECRETS, new Uint8Array(bytes).fill(SECRET), 0o666)
      isDisturbed = true
    })
    const place = name === PREAD ? [0n] : []
    const answer = s.call(name, fd, list, 1, ...place, count)
    const what = `${name} of ${pages} pages`
    const came = args.word(count)
    expect([what, answer, isDisturbed, came >= 10]).toEqual([what, 0, true, true])
    expectBytes(what, s.own.slice(at, at + came), payload(came))
    expect([what, s.own.subarray(at, at + bytes).includes(SECRET)]).toEqual([what, false])
    s.expectNextIsNew(what, pipe)
  }
})
inRust("a write has the bytes that it has read, whatever they are when the file gets them", () => {
  for (const [bytes, call] of [
    [100, "kernel.write"],
    [20_000, "kernel.write_pages"],
  ] as const) {
    const s = new Changing()
    const pipe = s.pipe()
    const fd = s.file()
    const at = s.args.payload("bytes", payload(bytes))
    const { list, words, count } = listOf(s, [[at, bytes]])
    let isDisturbed = false
    s.before(call, () => {
      s.own.fill(SECRET, at, at + bytes)
      words[1] = 1
      isDisturbed = true
    })
    expect([s.call(WRITE, fd, list, 1, count), isDisturbed]).toEqual([0, true])
    expect([s.args.word(count), s.position(fd)]).toEqual([bytes, bytes])
    expectBytes(call, s.world.root.read(ON_FILE).slice(0, bytes), payload(bytes))
    s.expectNextIsNew(call, pipe)
  }
})

// Calls whose list stays

inRust("reads and writes in pieces read their list and their bytes once, at a place too", () => {
  for (const [short, long] of [
    [10, 20],
    [5000, 9000],
  ] as const)
    for (const isAtPlace of [false, true]) {
      const world = makeWorld()
      const { root, by, seat } = world
      root.put(ON_FILE, new Uint8Array(FILE_BYTES).fill(UNTOUCHED), 0o666)
      const io = new GuestReads(world, [READ, WRITE, PREAD, PWRITE], { changes: false })
      const { args } = io
      const all = payload(short + long)
      const fd = by.open(seat.proc, AT_CWD, ON_FILE, true, 0, Access.Read | Access.Write, 0, 0)
      const [place, from] = isAtPlace ? [[BigInt(PLACE)], PLACE] : [[], 0]
      const count = args.output("count", 4)

      const parts = [
        args.payload("one", all.slice(0, short)),
        args.payload("two", all.slice(short)),
      ]
      const written = args.list("written", [parts[0]!, short], [parts[1]!, long])
      const write = io.call(isAtPlace ? PWRITE : WRITE, [fd, written, 2, ...place, count], {
        through: parts,
      })
      expect([write.answer, args.word(count)]).toEqual([0, short + long])
      expect(write.reached.filter((name) => name.startsWith("slow."))).toEqual([])
      const contents = new Uint8Array(FILE_BYTES).fill(UNTOUCHED)
      contents.set(all, from)
      expectBytes("the file", root.read(ON_FILE), contents)
      expect(by.seek(seat.proc, fd, 0, Whence.CUR)).toBe(isAtPlace ? 0 : all.length)

      expect(by.seek(seat.proc, fd, 0, Whence.SET)).toBe(0)
      const into = [args.output("into one", short), args.output("into two", long)]
      const wanted = args.list("wanted", [into[0]!, short], [into[1]!, long])
      // The write has left the same number there.
      new DataView(io.memory.buffer).setInt32(count, NO_COUNT, true)
      const read = io.call(isAtPlace ? PREAD : READ, [fd, wanted, 2, ...place, count])
      expect([read.answer, args.word(count), read.readOutputs]).toEqual([0, all.length, []])
      expect(read.reached.filter((name) => name.startsWith("slow."))).toEqual([])
      expectBytes("one", args.bytes.slice(into[0], into[0]! + short), all.subarray(0, short))
      expectBytes("two", args.bytes.slice(into[1], into[1]! + long), all.subarray(short))
      expect(by.seek(seat.proc, fd, 0, Whence.CUR)).toBe(isAtPlace ? 0 : all.length)
      expect(broken(world)).toEqual([])
    }
})
inRust("a write to a pipe goes on behind an empty piece", () => {
  const world = makeWorld()
  const [reads, writes] = world.by.pipe(world.seat.proc)
  const io = new GuestReads(world, [WRITE], { changes: false })
  const { args } = io
  const texts = ["one ", "", "two ", "three"]
  const parts = texts.map((one, i) => args.payload(`${i}`, new TextEncoder().encode(one)))
  const pieces = parts.map((at, i) => [at, texts[i]!.length] as const)
  const [list, count] = [args.list("list", ...pieces), args.output("count", 4)]
  const write = io.look(WRITE, [writes, list, pieces.length, count], { through: parts })
  expect([write.answer, args.word(count)]).toEqual([0, texts.join("").length])
  // Nobody needs the address of a piece that is empty.
  expect([write.repeated, write.unread]).toEqual([[], ["list"]])
  expect(write.reached.filter((name) => name.startsWith("slow."))).toEqual([])
  const into = new Uint8Array(100)
  const came = world.by.read(world.seat.proc, reads, into)
  expect(text(into.subarray(0, came))).toBe(texts.join(""))
  expect(broken(world)).toEqual([])
})
/** Each of the four calls, the ones with a place at the start of the file. */
const MOVES = [
  [READ, []],
  [PREAD, [0n]],
  [WRITE, []],
  [PWRITE, [0n]],
] as const
inRust("nothing moves when only the place for the count is outside the memory", () => {
  const POSITION = 3
  for (const [name, place] of MOVES)
    for (const outside of OUTSIDE) {
      const s = new Changing()
      const pipe = s.pipe()
      const fd = s.file()
      expect(s.world.by.seek(s.task, fd, POSITION, Whence.SET)).toBe(POSITION)
      const { list } = listOf(s, [[s.args.payload("bytes", payload(4)), 4]])
      const [memory, file] = [s.own.slice(), s.world.root.read(ON_FILE).slice()]
      const what = `${name}, the count at ${outside}`
      const answer = s.call(name, fd, list, 1, ...place, outside)
      expect([what, answer, s.isLeftToOthers]).toEqual([what, EFAULT, false])
      expectBytes(what, s.own, memory)
      expectBytes(what, s.world.root.read(ON_FILE), file)
      expect([what, s.position(fd)]).toEqual([what, POSITION])
      s.expectNextIsNew(what, pipe)
    }
})
inRust("nothing goes into a pipe or comes out of it when a piece is outside the memory", () => {
  const s = new Changing()
  const pipe = s.pipe()
  const [reads, writes] = pipe
  const count = s.args.output("count", 4)
  const at = s.args.payload("bytes", payload(9000))
  const told = 0x7e57
  const set = (): void => new DataView(s.memory.buffer).setInt32(count, told, true)
  for (const outside of OUTSIDE)
    for (const bytes of [3, 9000]) {
      const [good, bad] = [[at, bytes] as const, [outside, 4] as const]
      for (const pieces of [[good, bad], [bad, good], [bad]]) {
        set()
        const list = s.args.list("wrong", ...pieces)
        expect(s.call(WRITE, writes, list, pieces.length, count)).toBe(EFAULT)
        expect([s.args.word(count), s.isLeftToOthers]).toEqual([told, false])
        expect(s.drain(reads).length).toBe(0)
      }
    }
  const right = s.args.list("right", [at, 3])
  expect([s.call(WRITE, writes, right, 1, count), s.args.word(count)]).toEqual([0, 3])
  const into = s.args.output("into", 4)
  for (const outside of OUTSIDE)
    for (const pieces of [
      [[outside, 4]],
      [
        [into, 1],
        [outside, 4],
      ],
    ] as const) {
      set()
      const list = s.args.list("wrong", ...pieces)
      expect(s.call(READ, reads, list, pieces.length, count)).toBe(EFAULT)
      expect([s.args.word(count), s.args.word(into), s.isLeftToOthers]).toEqual([told, 0, false])
    }
  // A list that is itself only half there.
  expect(s.call(WRITE, writes, PAGES * 65536 - 4, 2, count)).toBe(EFAULT)
  expectBytes("what was there", s.drain(reads), payload(3))
  s.expectNextIsNew("wrong pieces", pipe)
})

// Sockets

const SENDS = ["send", "sendto", "sendmsg"] as const
const RECEIVES = ["recv", "recvfrom", "recvmsg"] as const
type Send = (typeof SENDS)[number]
type Receive = (typeof RECEIVES)[number]
const WAYS = SENDS.flatMap((send) => RECEIVES.map((receive) => [send, receive] as const))
const NET_CALLS = ["socket", "socketpair", "bind", "shutdown"]
  .concat(SENDS, RECEIVES)
  .map((name) => `${NET}.${name}`)
const PORT = 8194
/** A program whose arguments change as soon as a call has read them. */
class Sockets {
  readonly world = makeWorld()
  readonly io = new GuestReads(this.world, NET_CALLS)
  /** Each argument is read once. */
  call(name: string, ...args: readonly number[]): number {
    const { answer, reached } = this.io.call(`${NET}.${name}`, args)
    expect([name, reached.filter((one) => one.startsWith("slow."))]).toEqual([name, []])
    return answer
  }
  told(name: string, ...args: readonly number[]): readonly [number, number] {
    const out = this.io.args.output("told", 8)
    expect([name, this.call(name, ...args, out)]).toEqual([name, 0])
    return [this.io.args.word(out), this.io.args.word(out + 4)]
  }
  address(): readonly [at: number, bytes: number] {
    const bytes = inet(PORT)
    return [this.io.args.input("address", bytes), bytes.length]
  }
}
type Room = readonly [at: number, bytes: number]
const NOWHERE: Room = [0, 0]
/** What each call has between the flags and the count: an address, and for messages the descriptors that go along. */
const between = (name: Send | Receive, address: Room): readonly number[] => {
  if (name === "send" || name === "recv") return []
  return name.endsWith("msg") ? [...address, ...NOWHERE] : address
}
/** What is behind the count: the flags that came, and how many descriptors. */
const BEHIND: Readonly<Record<Receive, number>> = { recv: 0, recvfrom: 1, recvmsg: 2 }
function sends(s: Sockets, name: Send, fd: number, bytes: Uint8Array, to: Room = NOWHERE): void {
  const { args } = s.io
  const count = args.output("sent", 4)
  const at = args.payload("payload", bytes)
  const answer = s.call(name, fd, at, bytes.length, 0, ...between(name, to), count)
  expect([name, answer]).toEqual([name, 0])
  expect([name, args.word(count)]).toEqual([name, bytes.length])
}
function receives(
  s: Sockets,
  name: Receive,
  fd: number,
  want: Uint8Array,
  hasSender: boolean,
): void {
  const { args } = s.io
  const most = want.length + 10
  const into = args.output("into", most)
  args.bytes.fill(UNTOUCHED, into, into + most)
  const count = args.output("received", 4)
  const address = args.output("sender", 32)
  const from: Room = hasSender ? [address, args.words("room", 32)] : NOWHERE
  const behind = Array.from({ length: BEHIND[name] }, () => args.output("more", 4))
  const answer = s.call(name, fd, into, most, 0, ...between(name, from), count, ...behind)
  expect([name, answer, args.word(count)]).toEqual([name, 0, want.length])
  expectBytes(name, args.bytes.slice(into, into + want.length), want)
  expectBytes(
    name,
    args.bytes.slice(into + want.length, into + most),
    new Uint8Array(10).fill(UNTOUCHED),
  )
  if (hasSender) expect([name, args.bytes[address]]).toEqual([name, Domain.INET4])
}
inRust("what comes through a connection is what was sent, by every call", () => {
  for (const bytes of [5, 5000, 20_000])
    for (const [send, receive] of WAYS) {
      const s = new Sockets()
      const [here, there] = s.told("socketpair", Domain.UNIX, SocketType.STREAM, 0)
      sends(s, send, here, payload(bytes))
      receives(s, receive, there, payload(bytes), false)
      // The other way, and nothing of the first ones is left.
      sends(s, send, there, payload(7, bytes))
      receives(s, receive, here, payload(7, bytes), false)
      expect(s.call("shutdown", here, 3)).toBe(0)
      receives(s, receive, there, new Uint8Array(0), false)
      expect(broken(s.world)).toEqual([])
    }
})
inRust("a datagram is what was sent, and one is not the next", () => {
  for (const bytes of [5, 5000])
    for (const [send, receive] of WAYS.filter(([name]) => name !== "send")) {
      const s = new Sockets()
      const [inbox] = s.told("socket", Domain.INET4, SocketType.DGRAM, 0)
      const [sender] = s.told("socket", Domain.INET4, SocketType.DGRAM, 0)
      expect(s.call("bind", inbox, ...s.address())).toBe(0)
      const [first, second] = [payload(bytes), payload(3, bytes)]
      sends(s, send, sender, first, s.address())
      sends(s, send, sender, second, s.address())
      receives(s, receive, inbox, first, receive !== "recv")
      receives(s, receive, inbox, second, receive !== "recv")
      expect(broken(s.world)).toEqual([])
    }
})

// Behind a lane

inRust("behind a lane a write that waits goes by its list as it is by then", async () => {
  const { BUFFER, two, WASI: space, OUT } = await import("../core/behind-lanes.ts")
  const [FIRST_BYTES, REST] = [PIPE_BYTES, 10_000]
  const changes: Readonly<Record<string, Change>> = {
    "is empty": (list) => void (list[3] = 0),
    "has one byte": (list) => void (list[3] = 1),
    "is longer": (list) => void (list[3] = REST * 2),
    "is outside the window": (list) => void (list[2] = 0xffff_fff0),
  }
  for (const [what, change] of Object.entries(changes)) {
    const { lanes, first, second, reads, writes } = two()
    const all = payload(FIRST_BYTES + 2 * REST)
    first.bytes.set(all, BUFFER)
    const [list, pieces] = first.list([BUFFER, FIRST_BYTES], [BUFFER + FIRST_BYTES, REST])
    const words = new Uint32Array(first.bytes.buffer, list, 4)
    const writing = first.call(space, "fd_write", writes, list, pieces, OUT)
    expect([what, typeof writing]).toEqual([what, "object"])
    await lanes.settle()
    change(words)
    const rest = piecesOf(words.subarray(2), REST)[0]?.[1] ?? 0
    const isRight = words[2]! < 0xffff_0000
    const want = all.subarray(0, FIRST_BYTES + (isRight ? rest : 0))
    const came: Uint8Array[] = []
    const take = async (): Promise<void> => {
      expect(await lanes.through(second.read(reads, PIPE_BYTES))).toBe(0)
      came.push(second.bytes.slice(BUFFER, BUFFER + second.out))
    }
    await take()
    const answer = await lanes.through(writing)
    expect([what, answer, first.out]).toEqual([what, 0, want.length])
    if (want.length > FIRST_BYTES) await take()
    expectBytes(what, Uint8Array.from(Buffer.concat(came)), want)
    expect([what, await lanes.through(first.write(writes, payload(9)))]).toEqual([what, 0])
    came.length = 0
    await take()
    expectBytes(what, came[0]!, payload(9))
    expect([what, lanes.missed, broken(lanes.h.world)]).toEqual([what, [], []])
  }
})
