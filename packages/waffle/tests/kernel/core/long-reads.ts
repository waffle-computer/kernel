/**
 * Long reads from pipes and connections, and what others do in the middle of them. The kernel shows where the bytes are, JavaScript
 * copies them into the program without the lock, and then they go out of the pipe. So nobody loses a byte, whatever happens in
 * between, and none comes twice. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/long-reads.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { Signal } from "../../../kernel/abi/wire.ts"
import { Disposition } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Domain, SocketType } from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import {
  BLOCK_BYTES,
  DupFlag,
  G,
  KEPT_BLOCKS,
  KernelRows,
  NONE,
  P,
  type Task,
  THREAD_OVER,
} from "../core.ts"
import { giveMemory } from "../given-memory.ts"
import { GONE, newWorker, OTHER, stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, onWaits, runCases } from "./findings.ts"
import { BUFFER, OUT, type Piece, Program } from "./program.ts"
import { childOf, secondThread } from "./relatives.ts"
import { socketsOf } from "./sockets.ts"
import { chooseCore } from "./version.ts"

/** The memory of a program, in pages of 64 KiB. */
const MEMORY = 4
/** The stage of a Worker holds so many, and a pipe so many. */
const [AT_ONCE, ROOM] = [8192, 65536]
const [LITTLE, LONG, MUCH] = [100, 40_000, 3 * 65536 - BUFFER]
/** Where a program has its list, and how long a piece is in it. */
const LIST = 0
const PIECE_BYTES = 8
/** A descriptor that nobody else has. */
const KEPT = 40
const UNTOUCHED = 0xee
/** What others have in their pipes. No stream has it. */
const STRANGE = 0xdd

/** The bytes of a stream from this place on. None of them is 0 or `UNTOUCHED`. */
const stream = (from: number, bytes: number): Uint8Array =>
  Uint8Array.from(
    { length: bytes },
    (_, index) => 1 + (((from + index) * 7 + ((from + index) >> 8)) % 200),
  )
/** Whoever reads is lost here. */
class Lost extends Error {}

/** Does `work`, and `onCopy` each time when bytes are in the program that are still in their pipe. Answers how often. */
function whileCopying(work: () => void, onCopy: (copies: number) => void = () => {}): number {
  const { lift } = RustCore.prototype
  let copies = 0
  RustCore.prototype.lift = function (this: RustCore, ...bytes: Parameters<typeof lift>) {
    lift.apply(this, bytes)
    onCopy(++copies)
  }
  try {
    work()
  } finally {
    RustCore.prototype.lift = lift
  }
  return copies
}
const { set } = Uint8Array.prototype
/** Does `work`. `before` comes before each copy into the memory of the program, wherever from, and `after` behind it. */
function duringCopies(
  program: Program,
  work: () => void,
  before: (copies: number) => void,
  after: () => void = () => {},
): void {
  const { buffer } = program.bytes
  let copies = 0
  Uint8Array.prototype.set = function (this: Uint8Array, ...args: Parameters<typeof set>) {
    if (this.buffer !== buffer) return set.apply(this, args)
    before(++copies)
    set.apply(this, args)
    after()
  }
  try {
    work()
  } finally {
    Uint8Array.prototype.set = set
  }
}
/** A read that is lost while it copies. */
function isLostIn(program: Program, from: number): boolean {
  program.list([BUFFER, MUCH])
  try {
    whileCopying(
      () => program.read(from),
      () => {
        throw new Lost()
      },
    )
  } catch (error) {
    if (error instanceof Lost) return true
    throw error
  }
  return false
}
const Kind = { PIPE: "a pipe", SOCKET: "a socket" } as const
type Kind = (typeof Kind)[keyof typeof Kind]
const KINDS = Object.values(Kind)

/** The two ends of a pipe or of a connection. */
type Ends = readonly [from: number, to: number]
function newEnds(program: Program, kind: Kind): Ends {
  const errno =
    kind === Kind.PIPE
      ? program.pipe()
      : program.net("socketpair", Domain.UNIX, SocketType.STREAM, 0, OUT)
  if (errno !== 0) throw new Error(`no ends of ${kind}: ${errno}`)
  return [program.view.getInt32(OUT, true), program.view.getInt32(OUT + 4, true)]
}
/** It has begun a program of its own, so it isn't in the memory of its parent. */
const hasBegun = (h: Hand, { slot }: Task): void => h.world.kernel.setProc(slot, P.Executed, 1)
/** A system whose tables count the ends of connections too. */
function newHand(): Hand {
  const h = new Hand(false)
  socketsOf(h.world.kernel)
  hasBegun(h, h.task)
  return h
}
/** The child of the first program, in a Worker and a memory of its own. */
function newChild(h: Hand): Program {
  const { world } = h
  const { kernel, at, tasks } = world
  const child = new Program(h.with(newWorker(kernel.memory, at, OTHER, tasks)), MEMORY)
  h.with(world)
  child.by = childOf(h, h.task, OTHER)
  hasBegun(h, child.by)
  return child
}
/** A program that reads, and its child in another Worker, which writes and may read too. */
class Pair {
  readonly h = newHand()
  readonly one: Program
  readonly two: Program
  readonly from: number
  readonly to: number
  /** So many bytes went in and came out so far. */
  private sent = 0
  private came = 0
  constructor(
    readonly f: Findings,
    readonly kind: Kind,
  ) {
    const { h } = this
    this.one = new Program(h, MEMORY)
    ;[this.from, this.to] = newEnds(this.one, kind)
    this.two = newChild(h)
  }
  /** The child writes the next bytes of the stream, and they find room. */
  sends(bytes: number): void {
    const { two, f, kind } = this
    two.bytes.set(stream(this.sent, bytes), BUFFER)
    two.list([BUFFER, bytes])
    f.equal(`${kind}: a write of ${bytes}`, two.write(this.to), 0)
    f.equal(`${kind}: a write of ${bytes}, the count`, two.moved, bytes)
    this.sent += bytes
  }
  /** The next so many bytes of the stream are in these pieces, and nobody has touched what is behind them. */
  holds(what: string, program: Program, bytes: number, pieces: readonly Piece[]): void {
    const { f, kind } = this
    const got = Buffer.concat(pieces.map(([at, length]) => program.bytes.subarray(at, at + length)))
    const isRight = Buffer.compare(got.subarray(0, bytes), stream(this.came, bytes)) === 0
    f.isTrue(`${kind}, ${what}: the bytes are those from ${this.came} on`, isRight)
    const strange = got.subarray(bytes).find((byte) => byte !== UNTOUCHED && byte !== 0)
    f.equal(`${kind}, ${what}: a byte of others behind them`, strange, undefined)
    this.came += bytes
  }
  /** `program` reads up to `most` bytes in one piece, and gets exactly `bytes`. */
  reads(what: string, bytes: number, most = MUCH, program = this.one): void {
    const { f, kind } = this
    program.fill(UNTOUCHED, most)
    program.list([BUFFER, most])
    f.equal(`${kind}, ${what}: the answer`, program.read(this.from), 0)
    f.equal(`${kind}, ${what}: the count`, program.moved, bytes)
    this.holds(what, program, program.moved ?? 0, [[BUFFER, most]])
  }
  /** The core in TypeScript reads the next so many bytes, as `worker/driver.ts` does. It changes the place and leaves the mark. */
  readsInTypeScript(bytes: number): void {
    const { h, f, kind } = this
    const into = new Uint8Array(bytes)
    const pipe = pipeAt(h, this.came, this.sent)
    const count = h.other.kernel.readPipe(h.task.slot, pipe, true, into)
    f.equal(`${kind}: a read of ${bytes} in TypeScript`, count, bytes)
    const isRight = Buffer.compare(into, stream(this.came, bytes)) === 0
    f.isTrue(`${kind}: TypeScript has the bytes from ${this.came} on`, isRight)
    this.came += bytes
  }
  /** It hears where the bytes are, and is lost while it copies them. */
  looks(program: Program): void {
    this.f.isTrue(`${this.kind}: it is lost`, isLostIn(program, this.from))
  }
  /** Nothing is left to read. */
  isEmpty(what: string): void {
    this.one.list([BUFFER, 1])
    this.f.equal(`${this.kind}, ${what}: a read of nothing`, this.one.read(this.from), undefined)
    this.f.isWhole(this.h)
  }
}
/**
 * Two threads of a program, and two pipes with as many bytes at the same place, so only the file tells them apart. The first one has
 * the bytes from 0 on and is at `KEPT` too, and the second one has those from `LONG` on. Or with `isEarly` the first one gets its
 * bytes later, and somebody in the same Worker was lost while it copied those of the second one.
 */
class TwoFiles {
  readonly h = newHand()
  readonly one = new Program(this.h, MEMORY)
  readonly other = new Program(this.h, MEMORY)
  readonly mine: number
  readonly theirs: number
  private readonly to: number
  constructor(
    private readonly f: Findings,
    private readonly kind: Kind,
    isEarly = false,
  ) {
    const { h, one, other } = this
    const [mine, theirs] = [newEnds(one, kind), newEnds(one, kind)]
    this.mine = mine[0]
    this.to = mine[1]
    this.theirs = theirs[0]
    if (!isEarly) this.fillMine(one)
    this.fill(one, theirs[1], LONG)
    if (isEarly) f.isTrue(`${kind}: somebody is lost`, isLostIn(one, theirs[0]))
    f.equal("the first one, kept", one.dup(mine[0], KEPT, DupFlag.EXACT), KEPT)
    other.by = secondThread(h)
  }
  fillMine(by: Program): void {
    this.fill(by, this.to, 0)
  }
  private fill(by: Program, to: number, start: number): void {
    const { f, kind } = this
    by.bytes.set(stream(start, LONG), BUFFER)
    by.list([BUFFER, LONG])
    f.equal(`${kind}: a write into ${to}`, by.write(to), 0)
  }
  /** A read of `from` brings the `bytes` of the stream from `start` on. */
  comes(what: string, from: number, bytes: number, start: number): void {
    const { one, f, kind } = this
    one.list([BUFFER, MUCH])
    f.equal(`${kind}, ${what}: the read`, one.read(from), 0)
    f.equal(`${kind}, ${what}: the count`, one.moved, bytes)
    const got = one.bytes.subarray(BUFFER, BUFFER + bytes)
    const isRight = Buffer.compare(got, stream(start, bytes)) === 0
    f.isTrue(`${kind}, ${what}: the bytes`, isRight)
  }
  /** Nothing is left in the first one, and no file is kept. */
  isOver(): void {
    const { one, f, kind } = this
    one.list([BUFFER, 1])
    f.equal(`${kind}: nothing is left`, one.read(KEPT), undefined)
    f.isWhole(this.h)
  }
}
const ALONE = "one that is alone"
const alone: Onlooker = (h) => h.task
/** Who may look into the memory of a program that reads, the first process. Each makes that so, and answers who reads there. */
type Onlooker = (h: Hand) => Task
const ONLOOKERS: Readonly<Record<string, Onlooker>> = {
  [ALONE]: alone,
  "one with a second thread": (h) => {
    secondThread(h)
    return h.task
  },
  // Its parent goes on in the same memory when it breaks down.
  "a child that has begun no program": (h) => childOf(h, h.task),
  // That thread may still run. The program ends with this call.
  "one whose second thread was in a Worker that was told to stop": (h) => {
    const { kernel } = h.world
    giveMemory(kernel, h.task.slot, MEMORY)
    const { slot } = secondThread(h)
    kernel.setProc(slot, P.Worker, GONE)
    kernel.condemn(GONE)
    return h.task
  },
}
/** Somebody else takes all blocks that are to be had, so the next pipe gets the one of an empty pipe. */
function takeBlocks(h: Hand): void {
  const { kernel, at, words } = h.world
  const bytes = (at.blocks - KEPT_BLOCKS - words[G.Blocks]!) * BLOCK_BYTES
  if (kernel.reserve(childOf(h, h.task).slot, bytes) === NONE) throw new Error("no blocks")
}
/** The pipe whose bytes are from `tail` to `head` in its stream. */
function pipeAt({ world: { words, at } }: Hand, tail: number, head: number): number {
  const { I, PIPE_BASE } = KernelRows
  for (let pipe = 0; pipe < at.pipes; pipe++) {
    const row = PIPE_BASE + pipe * I.WORDS
    if (words[row + I.Tail] === tail && words[row + I.Head] === head) return pipe
  }
  throw new Error(`no pipe has the bytes from ${tail} to ${head}`)
}
/** The empty pipe at one place of its stream is at another one now, as if others had used it for long. */
function goesOn(h: Hand, from: number, to: number): void {
  const { I, PIPE_BASE } = KernelRows
  const { words } = h.world
  const row = PIPE_BASE + pipeAt(h, from, from) * I.WORDS
  words[row + I.Head] = words[row + I.Tail] = to
}
/** What the read says, or nothing when its program leaves behind it. */
function readOf(reader: Program, from: number): number | undefined {
  try {
    return reader.read(from)
  } catch (error) {
    if (error !== LEAVE) throw error
    return undefined
  }
}
/** What a read has let others see. */
interface Watched {
  readonly strange: number
  readonly copies: number
  readonly moved: number | undefined
}
/**
 * A program reads all that is in a pipe. Before its first copy another process reads the same bytes, so the pipe has nothing left and
 * its block is to be had, and then that one fills a second pipe with bytes of its own, which gets it. Whoever sees the memory of the
 * program looks for those after each copy.
 */
class Overtaken {
  readonly h = newHand()
  readonly from: number
  readonly to: number
  /** The second pipe, and one that has a block too, for whoever needs one later. */
  private readonly away: number
  private readonly spare: Ends
  private readonly others: Program
  private readonly reader: Program
  /** The first pipe begins with `before` bytes, and all but the last of them are gone. */
  constructor(
    private readonly f: Findings,
    private readonly kind: Kind,
    onlooker: Onlooker,
    private readonly before = 0,
  ) {
    const { h } = this
    const { world } = h
    const maker = new Program(h, MEMORY)
    ;[this.from, this.to] = newEnds(maker, kind)
    this.away = newEnds(maker, Kind.PIPE)[1]
    this.spare = newEnds(maker, Kind.PIPE)
    const worker = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
    this.others = new Program(h.with(worker), MEMORY)
    h.with(world)
    this.others.by = childOf(h, h.task, OTHER)
    if (before > 0) {
      this.writes(stream(0, before))
      this.reads(before - 1)
    }
    this.writes(stream(before, LONG))
    this.writes(stream(0, LONG), this.spare[1])
    takeBlocks(h)
    this.reader = new Program(h, MEMORY)
    this.reader.by = onlooker(h)
  }
  writes(bytes: Uint8Array, to = this.to): void {
    const { others } = this
    others.bytes.set(bytes, BUFFER)
    others.list([BUFFER, bytes.length])
    const errno = others.write(to)
    if (errno !== 0 || others.moved !== bytes.length) throw new Error(`a write: ${errno}`)
  }
  /** Up to so many bytes. */
  reads(bytes: number, from = this.from): void {
    this.others.list([BUFFER, bytes])
    const errno = this.others.read(from)
    if (errno !== 0) throw new Error(`a read: ${errno}`)
  }
  /** After this, the first pipe can have a block again. */
  givesABlock(): void {
    this.reads(LONG, this.spare[0])
  }
  /** `then` comes when the second pipe has the block. */
  read(
    pieces: readonly Piece[] = [[BUFFER, MUCH]],
    list = LIST,
    then: () => void = () => {},
  ): Watched {
    const { reader, h, f, kind } = this
    reader.listAt = list
    reader.list(...pieces)
    let strange = 0
    const copies = whileCopying(() =>
      duringCopies(
        reader,
        () => void readOf(reader, this.from),
        (copy) => {
          if (copy > 1) return
          this.reads(MUCH)
          this.writes(new Uint8Array(LONG).fill(STRANGE), this.away)
          then()
        },
        () => {
          strange += reader.bytes.filter((byte) => byte === STRANGE).length
        },
      ),
    )
    const { moved } = reader
    f.isTrue(`${kind}: a byte of others stays`, !reader.bytes.includes(STRANGE))
    // The count is before `BUFFER`, and comes last.
    const [start] = pieces[0]!
    const got = reader.bytes.subarray(BUFFER, start + (moved ?? 0))
    f.equal(`${kind}: the bytes`, Buffer.compare(got, stream(BUFFER - start, got.length)), 0)
    f.isWhole(h)
    return { strange, copies, moved }
  }
  /** The first pipe is empty, and writes of a whole stage bring it to where it began in so many rings. */
  isBeforeTheStart(rings: number): void {
    goesOn(this.h, LONG, 1 - rings * ROOM)
  }
}
/** Pieces of these lengths, with a hole between two of them. */
function piecesOf(lengths: readonly number[]): readonly Piece[] {
  const HOLE = 24
  let at = BUFFER
  return lengths.map((length): Piece => {
    const piece = [at, length] as const
    at += length + HOLE
    return piece
  })
}

/** Which byte is where when the first `count` bytes of a stream are in these pieces. A later one is over an earlier one. */
function placesOf(pieces: readonly Piece[], count: number): readonly (readonly [number, number])[] {
  const places = pieces.flatMap(([start, length]) =>
    Array.from({ length }, (_, index) => start + index),
  )
  const bytes = stream(0, count)
  return Array.from(new Map(places.slice(0, count).map((at, index) => [at, bytes[index]!])))
}

const cases: Cases = {
  "a long read brings all that is there, wherever it is in the pipe, in one copy or two"(f) {
    for (const kind of KINDS)
      for (const before of [0, 1, LITTLE, AT_ONCE, 30_000, 60_000]) {
        const pair = new Pair(f, kind)
        // Something stays in the pipe, so the next bytes go on behind it.
        pair.sends(before + 1)
        if (before > 0) pair.reads(`${before} before`, before, before)
        pair.sends(LONG)
        const isAround = before + 1 + LONG > ROOM
        const copies = whileCopying(() => pair.reads(`behind ${before}`, LONG + 1))
        f.equal(`${kind}, behind ${before}: the copies`, copies, isAround ? 2 : 1)
        pair.isEmpty(`behind ${before}`)
      }
  },
  "a long read ends with the bytes that the program wants"(f) {
    for (const kind of KINDS)
      for (const most of [AT_ONCE, AT_ONCE + 1, LONG - 1, LONG, LONG + 1, ROOM]) {
        const pair = new Pair(f, kind)
        pair.sends(LONG)
        const count = Math.min(most, LONG)
        const copies = whileCopying(() => pair.reads(`up to ${most}`, count, most))
        f.equal(`${kind}, up to ${most}: the copies`, copies, most > AT_ONCE ? 1 : 0)
        if (count < LONG) pair.reads(`behind ${most}`, LONG - count)
        pair.isEmpty(`up to ${most}`)
      }
  },
  "a long read fills a list of pieces, and short ones come over the stage"(f) {
    const MANY = 30
    const lists: readonly (readonly number[])[] = [
      [LONG],
      [1, LONG],
      [LONG, 1, LONG],
      [10_000, 0, 10_000, 10_000, 30_000],
      Array.from({ length: MANY }, () => 1301),
    ]
    for (const kind of KINDS)
      for (const lengths of lists) {
        const pair = new Pair(f, kind)
        const { one, from } = pair
        const what = `${lengths.length} pieces, the first of ${lengths[0]}`
        // The bytes go around the end of the pipe.
        pair.sends(50_000)
        pair.reads("before", 45_000, 45_000)
        pair.sends(LONG)
        const pieces = piecesOf(lengths)
        for (const [at, length] of pieces) one.bytes.fill(UNTOUCHED, at, at + length)
        one.list(...pieces)
        const count = Math.min(
          lengths.reduce((sum, length) => sum + length, 0),
          LONG + 5000,
        )
        const copies = whileCopying(() => f.equal(`${kind}, ${what}`, one.read(from), 0))
        f.equal(`${kind}, ${what}: the count`, one.moved, count)
        f.equal(`${kind}, ${what}: it is shown`, copies > 0, lengths.length < MANY)
        pair.holds(what, one, count, pieces)
        if (count < LONG + 5000) pair.reads("the rest", LONG + 5000 - count)
        pair.isEmpty(what)
      }
  },
  "what somebody else reads in the middle is not ours, and nothing of theirs stays"(f) {
    const THEIRS = "in the middle, the other"
    const PART = 5000
    /** All of that without a look, and without a write of a whole stage, which would bring the pipe to the next ring. */
    const comesBack = (pair: Pair): void => {
      for (let bytes = 0; bytes < LONG; bytes += PART) pair.reads(THEIRS, PART, PART, pair.two)
      goesOn(pair.h, LONG, 0)
      for (let bytes = 0; bytes < LONG; bytes += PART) pair.sends(PART)
    }
    for (const kind of KINDS) {
      // How many bytes are left for us then, and how many copies both make. After the first one, ours come over the stage.
      type Act = readonly [act: (pair: Pair) => void, ours: number, copies: number]
      const acts: Readonly<Record<string, Act>> = {
        "a few": [(pair) => pair.reads(THEIRS, LITTLE, LITTLE, pair.two), LONG - LITTLE, 1],
        "more than a step": [
          (pair) => pair.reads(THEIRS, 30_000, 30_000, pair.two),
          LONG - 30_000,
          2,
        ],
        "all, and fewer come": [
          (pair) => {
            pair.reads(THEIRS, LONG, LONG, pair.two)
            pair.sends(LITTLE)
          },
          LITTLE,
          2,
        ],
        "a few in TypeScript, and as many come": [
          (pair) => {
            pair.readsInTypeScript(LITTLE)
            pair.sends(LITTLE)
          },
          LONG,
          1,
        ],
        "all, and as many come to the same place": [comesBack, LONG, 1],
        "all, and somebody looks at those that come to the same place": [
          (pair) => {
            comesBack(pair)
            pair.looks(pair.two)
          },
          LONG,
          2,
        ],
        "all, and as many come": [
          (pair) => {
            pair.reads(THEIRS, LONG, LONG, pair.two)
            pair.sends(LONG)
          },
          LONG,
          2,
        ],
      }
      for (const [what, [act, ours, all]] of Object.entries(acts)) {
        const pair = new Pair(f, kind)
        pair.sends(LONG)
        const copies = whileCopying(
          () => pair.reads(what, ours),
          (copy) => {
            if (copy === 1) act(pair)
          },
        )
        f.equal(`${kind}, ${what}: the copies`, copies, all)
        pair.isEmpty(what)
      }
    }
  },
  "a read that finds nothing any more waits, and keeps nothing of others"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { one, two, from } = pair
      pair.sends(LONG)
      one.fill(UNTOUCHED, MUCH)
      one.list([BUFFER, MUCH])
      whileCopying(
        () => f.equal(`${kind}: the read`, one.read(from), undefined),
        (copy) => {
          if (copy === 1) pair.reads("the other", LONG, LONG, two)
        },
      )
      const strange = one.bytes
        .subarray(BUFFER, BUFFER + MUCH)
        .find((byte) => byte !== UNTOUCHED && byte !== 0)
      f.equal(`${kind}: a byte of others`, strange, undefined)
      pair.isEmpty("after that")
    }
  },
  "a Worker that is lost in the middle has taken nothing"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      pair.sends(LONG)
      pair.looks(pair.one)
      // One copy brings everything. If the mark of the lost one stayed, that would be in vain, and the bytes would come over the stage.
      let copies = 0
      const read = (): void => pair.reads("the other one", LONG, MUCH, pair.two)
      duringCopies(pair.two, read, () => copies++)
      f.equal(`${kind}: all copies of the other one`, copies, 1)
      pair.isEmpty("after that")
    }
  },
  "a signal in the middle comes after the read, with all of its bytes"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { h, one } = pair
      const { kernel } = h.world
      const { slot, pid } = h.task
      kernel.dispose(slot, Signal.INT, Disposition.Handle, false)
      pair.sends(LONG)
      let sent: number | undefined
      whileCopying(
        () => pair.reads("with a signal", LONG),
        () => {
          sent = h.other.kernel.kill(pid, Signal.INT)
        },
      )
      f.equal(`${kind}: the signal is sent`, sent, 0)
      f.equal(`${kind}: its handler is due`, one.claimSignal(), Signal.INT)
      pair.isEmpty("with a signal")
    }
  },
  "only a program that is alone in its memory may have a byte of others for a moment"(f) {
    for (const kind of KINDS)
      for (const [name, onlooker] of Object.entries(ONLOOKERS)) {
        const { strange, copies, moved } = new Overtaken(f, kind, onlooker).read()
        const isAlone = name === ALONE
        f.equal(`${kind}, ${name}: it is shown`, copies > 0, isAlone)
        // Or nobody has shown here that the block really goes to others.
        f.equal(`${kind}, ${name}: bytes of others in its memory`, strange > 0, isAlone)
        f.equal(`${kind}, ${name}: the count`, moved, isAlone ? undefined : AT_ONCE)
      }
  },
  "a read that goes over its own list comes over the stage, and nothing of others stays"(f) {
    const PART = 20_000
    type Way = readonly [list: number, pieces: readonly Piece[], isShown: boolean]
    const ways: Readonly<Record<string, Way>> = {
      "from behind the list on": [BUFFER - PIECE_BYTES, [[BUFFER, MUCH]], true],
      "from the last byte of the list on": [LIST, [[LIST + PIECE_BYTES - 1, MUCH]], false],
      "from the list on": [LIST, [[LIST, MUCH]], false],
      "around the list": [BUFFER + PART, [[BUFFER, MUCH]], false],
      "up to the first byte of the list": [BUFFER + PART, [[BUFFER, PART + 1]], false],
      "up to the list": [BUFFER + PART, [[BUFFER, PART]], true],
      "with the list in the second piece": [
        LIST,
        [
          [BUFFER, PART],
          [LIST, BUFFER],
          [BUFFER + PART, PART],
        ],
        false,
      ],
    }
    for (const kind of KINDS)
      for (const [name, [list, pieces, isShown]] of Object.entries(ways)) {
        const { copies, moved } = new Overtaken(f, kind, alone).read(pieces, list)
        f.equal(`${kind}, ${name}: it is shown`, copies > 0, isShown)
        f.equal(`${kind}, ${name}: the count`, moved, isShown ? undefined : AT_ONCE)
      }
  },
  "nothing of others stays in any of several pieces, also around the end of the pipe"(f) {
    const pieces = piecesOf([10_000, 10_000, 30_000])
    for (const kind of KINDS) {
      const { copies, moved } = new Overtaken(f, kind, alone, 50_000).read(pieces)
      // The end of the pipe is in the second piece.
      f.equal(`${kind}: the copies`, copies, pieces.length + 1)
      f.equal(`${kind}: the count`, moved, undefined)
    }
  },
  "bytes of others are no answer when the pipe comes back to the same place in its stream"(f) {
    // An empty pipe goes on by a whole ring with each write of a whole stage.
    const ALL = 2 ** 32 / ROOM
    const comesBack = (kind: Kind, rings: number): void => {
      const scene = new Overtaken(f, kind, alone)
      const step = stream(0, AT_ONCE)
      const { copies, moved } = scene.read(undefined, LIST, () => {
        scene.givesABlock()
        if (rings < ALL) scene.isBeforeTheStart(rings)
        for (let ring = 1; ring < rings; ring++) {
          scene.writes(step)
          scene.reads(AT_ONCE)
        }
        scene.writes(stream(0, LONG))
      })
      f.equal(`${kind}, ${rings} rings: the copies`, copies, 1)
      f.equal(`${kind}, ${rings} rings: the count`, moved, LONG)
    }
    for (const kind of KINDS) for (const rings of [1, 2]) comesBack(kind, rings)
    comesBack(Kind.PIPE, ALL)
  },
  "when a second one looks at the bytes too, the first one takes the stage, and no byte is lost"(
    f,
  ) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      pair.sends(LONG)
      const copies = whileCopying(
        () => pair.reads("the first one", LONG),
        (copy) => {
          if (copy === 1) pair.looks(pair.two)
        },
      )
      f.equal(`${kind}: the copies of both`, copies, 2)
      pair.isEmpty("after that")
    }
  },
  "with two threads the bytes of a read are from one file, whatever the other one does with the descriptor"(
    f,
  ) {
    const acts: Readonly<Record<string, (pairs: TwoFiles) => void>> = {
      "another file comes there": ({ other, mine, theirs }) =>
        f.equal("a dup", other.dup(theirs, mine, DupFlag.EXACT), mine),
      "it closes": ({ other, mine }) => f.equal("a close", other.close(mine), 0),
    }
    for (const kind of KINDS)
      for (const [what, act] of Object.entries(acts)) {
        const pairs = new TwoFiles(f, kind)
        const read = (): void => pairs.comes(what, pairs.mine, LONG, 0)
        duringCopies(pairs.one, read, (copy) => {
          if (copy === 1) act(pairs)
        })
        pairs.comes(`${what}: the other one`, pairs.theirs, LONG, LONG)
        pairs.isOver()
      }
  },
  "a read that has waited ends in its own file, also when it is alone by then and another file is at its descriptor"(
    f,
  ) {
    for (const kind of KINDS)
      for (const isOvertaken of [false, true]) {
        const pairs = new TwoFiles(f, kind, true)
        const { h, one, other, mine, theirs } = pairs
        const child = newChild(h)
        const leavesAnotherFile = (): void => {
          f.equal(`${kind}: a dup`, other.dup(theirs, mine, DupFlag.EXACT), mine)
          pairs.fillMine(other)
          f.equal(`${kind}: the end of the other thread`, other.endThread(), 0)
          // Its Worker is through with it, so it doesn't count any more.
          h.world.kernel.end(other.by!.slot, THREAD_OVER)
        }
        const fillsAgain = (): void => pairs.fillMine(child)
        const acts = isOvertaken ? [leavesAnotherFile, fillsAgain] : [leavesAnotherFile]
        const waits = onWaits(one, ...acts)
        const what = isOvertaken ? "somebody else is first" : "nobody else is there"
        const copies = whileCopying(() =>
          duringCopies(
            one,
            () => pairs.comes(what, mine, LONG, 0),
            (copy) => {
              if (copy > 1 || !isOvertaken) return
              child.list([BUFFER, MUCH])
              f.equal(`${kind}: the other read`, child.read(KEPT), 0)
            },
          ),
        )
        f.equal(`${kind}, ${what}: the waits`, waits(), acts.length)
        f.equal(`${kind}, ${what}: the copies of both`, copies, isOvertaken ? 2 : 1)
        pairs.comes(`${what}, the other one`, theirs, LONG, LONG)
        pairs.isOver()
      }
  },
  "what a read has brought already stays, wherever its next bytes go and whoever takes those"(f) {
    const HIGH = BUFFER + LONG
    type Way = readonly [isShown: boolean, ...pieces: readonly Piece[]]
    const ways: Readonly<Record<string, Way>> = {
      "on in the same piece": [true, [BUFFER, MUCH]],
      "right behind it": [true, [BUFFER, AT_ONCE], [BUFFER + AT_ONCE, LONG]],
      "right before it": [true, [HIGH, AT_ONCE], [BUFFER, LONG]],
      "over its last byte": [false, [BUFFER, AT_ONCE], [BUFFER + AT_ONCE - 1, LONG]],
      "over its first byte": [false, [HIGH, AT_ONCE], [BUFFER + 1, LONG]],
      "over all of it": [false, [BUFFER, AT_ONCE], [BUFFER, LONG]],
      "over the first of its pieces": [
        false,
        [BUFFER, LITTLE],
        [HIGH, AT_ONCE - LITTLE],
        [BUFFER, LONG],
      ],
    }
    for (const kind of KINDS)
      for (const [name, [isShown, ...pieces]] of Object.entries(ways)) {
        const pair = new Pair(f, kind)
        const { one, two, from } = pair
        pair.sends(AT_ONCE)
        one.list(...pieces)
        const read = (): void => f.equal(`${kind}, ${name}: the read`, one.read(from), 0)
        const copies = whileCopying(
          () =>
            duringCopies(one, read, (copy) => {
              if (copy === 1) pair.sends(LONG)
            }),
          (copy) => {
            if (copy > 1) return
            two.list([BUFFER, LONG])
            f.equal(`${kind}, ${name}: the other read`, two.read(from), 0)
          },
        )
        const count = isShown ? AT_ONCE : AT_ONCE + LONG
        f.equal(`${kind}, ${name}: the copies of both`, copies, isShown ? 2 : 0)
        f.equal(`${kind}, ${name}: the count`, one.moved, count)
        const wrong = placesOf(pieces, count).find(([at, byte]) => one.bytes[at] !== byte)
        f.equal(`${kind}, ${name}: a wrong byte`, wrong, undefined)
        pair.isEmpty(name)
      }
  },
  "what has no place any more stays in the pipe"(f) {
    const FIRST = 20_000
    const NOWHERE = 0xffff_0000
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { one, two, from } = pair
      pair.sends(LONG)
      const pieces = piecesOf([FIRST, FIRST])
      one.list(...pieces)
      whileCopying(
        () => f.equal(`${kind}: the read`, one.read(from), 0),
        (copy) => {
          // A handler can do that while the call waits. Nobody has looked at the second piece yet.
          if (copy === 1) one.view.setUint32(LIST + PIECE_BYTES, NOWHERE, true)
        },
      )
      f.equal(`${kind}: the count`, one.moved, FIRST)
      pair.holds("the first piece", one, FIRST, pieces.slice(0, 1))
      pair.reads("the rest", LONG - FIRST, MUCH, two)
      pair.isEmpty("after that")
    }
  },
  "recv does the same, and one that only looks leaves everything there"(f) {
    const pair = new Pair(f, Kind.SOCKET)
    const { one, from } = pair
    const receive = (flags: number): number | undefined => {
      one.fill(UNTOUCHED, MUCH)
      return one.net("recv", from, BUFFER, MUCH, flags, OUT)
    }
    pair.sends(LONG)
    f.equal(
      "copies of a look",
      whileCopying(() => f.equal("a look", receive(Message.PEEK), 0)),
      0,
    )
    const copies = whileCopying(() => f.equal("a recv", receive(0), 0))
    f.equal("copies of a recv", copies, 1)
    f.equal("the count", one.moved, LONG)
    pair.holds("recv", one, LONG, [[BUFFER, MUCH]])
    pair.isEmpty("recv")
  },
  "recv with MSG_WAITALL goes on behind what was shown"(f) {
    const pair = new Pair(f, Kind.SOCKET)
    const { one, from } = pair
    const ALL = 2 * LONG
    pair.sends(LONG)
    const waits = onWaits(one, () => pair.sends(LONG))
    const copies = whileCopying(() =>
      f.equal("a recv", one.net("recv", from, BUFFER, ALL, Message.WAITALL, OUT), 0),
    )
    f.equal("the waits", waits(), 1)
    f.equal("the count", one.moved, ALL)
    f.isTrue("it is shown", copies > 0)
    pair.holds("recv", one, ALL, [[BUFFER, ALL]])
    pair.isEmpty("recv")
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, () => false)
