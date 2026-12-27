/**
 * Long reads from pipes and connections, and what others do in the middle of them. The kernel shows where the bytes are, JavaScript
 * copies them into the program without the lock, and then they go out of the pipe. So nobody loses a byte, whatever happens in
 * between, and none comes twice. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/long-reads.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { Signal } from "../../../kernel/abi/wire.ts"
import { Disposition } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Domain, SocketType } from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import { DupFlag } from "../core.ts"
import { newWorker, OTHER, stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { BUFFER, OUT, type Piece, Program } from "./program.ts"
import { childOf, secondThread } from "./relatives.ts"
import { socketsOf } from "./sockets.ts"
import { chooseCore } from "./version.ts"

/** The memory of a program, in pages of 64 KiB. */
const MEMORY = 4
/** The stage of a Worker holds so many, and a pipe so many. */
const [AT_ONCE, ROOM] = [8192, 65536]
const [LITTLE, LONG, MUCH] = [100, 40_000, 3 * 65536 - BUFFER]
/** Where another thread has its list. */
const LIST = 0
/** A descriptor that nobody else has. */
const KEPT = 40
const UNTOUCHED = 0xee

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
/** A system whose tables count the ends of connections too. */
function newHand(): Hand {
  const h = new Hand(false)
  socketsOf(h.world.kernel)
  return h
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
    const { world } = h
    const { kernel, at, tasks } = world
    this.one = new Program(h, MEMORY)
    ;[this.from, this.to] = newEnds(this.one, kind)
    this.two = new Program(h.with(newWorker(kernel.memory, at, OTHER, tasks)), MEMORY)
    h.with(world)
    this.two.by = childOf(h, h.task, OTHER)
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
  /** Nothing is left to read. */
  isEmpty(what: string): void {
    this.one.list([BUFFER, 1])
    this.f.equal(`${this.kind}, ${what}: a read of nothing`, this.one.read(this.from), undefined)
    this.f.isWhole(this.h)
  }
}
/**
 * Two threads of a program, and two pipes with as many bytes at the same place, so only the file tells them apart. The first one has
 * the bytes from 0 on and is at `KEPT` too, and the second one has those from `LONG` on.
 */
class TwoFiles {
  private readonly h = newHand()
  readonly one = new Program(this.h, MEMORY)
  readonly other = new Program(this.h, MEMORY)
  readonly mine: number
  readonly theirs: number
  constructor(
    private readonly f: Findings,
    private readonly kind: Kind,
  ) {
    const { h, one, other } = this
    other.by = secondThread(h)
    const [mine, theirs] = [newEnds(one, kind), newEnds(one, kind)]
    this.fill(mine[1], 0)
    this.fill(theirs[1], LONG)
    f.equal("the first one, kept", one.dup(mine[0], KEPT, DupFlag.EXACT), KEPT)
    this.mine = mine[0]
    this.theirs = theirs[0]
  }
  private fill(to: number, start: number): void {
    const { one, f, kind } = this
    one.bytes.set(stream(start, LONG), BUFFER)
    one.list([BUFFER, LONG])
    f.equal(`${kind}: a write into ${to}`, one.write(to), 0)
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
      const { one, two, from } = pair
      pair.sends(LONG)
      one.list([BUFFER, MUCH])
      let isLost = false
      try {
        whileCopying(
          () => one.read(from),
          () => {
            throw new Lost()
          },
        )
      } catch (error) {
        isLost = error instanceof Lost
        if (!isLost) throw error
      }
      f.isTrue(`${kind}: it is lost`, isLost)
      pair.reads("the other one", LONG, MUCH, two)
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
  "another thread may put another file at the descriptor in the middle"(f) {
    for (const kind of KINDS) {
      const pairs = new TwoFiles(f, kind)
      const { other, mine, theirs } = pairs
      const copies = whileCopying(
        () => pairs.comes("in the middle of a dup", mine, LONG, 0),
        () => f.equal("a dup", other.dup(theirs, mine, DupFlag.EXACT), mine),
      )
      f.equal(`${kind}: the copies`, copies, 1)
      pairs.comes("the descriptor has the other one now", mine, LONG, LONG)
      pairs.isOver()
    }
  },
  "another thread may close the descriptor in the middle"(f) {
    for (const kind of KINDS) {
      const pairs = new TwoFiles(f, kind)
      const { other, mine, theirs } = pairs
      const copies = whileCopying(
        () => pairs.comes("in the middle of a close", mine, LONG, 0),
        () => f.equal("a close", other.close(mine), 0),
      )
      f.equal(`${kind}: the copies`, copies, 1)
      pairs.comes("the other one", theirs, LONG, LONG)
      pairs.isOver()
    }
  },
  "a read whose bytes and descriptor change in the middle has all of its bytes from one file"(f) {
    for (const kind of KINDS) {
      const pairs = new TwoFiles(f, kind)
      const { other, mine, theirs } = pairs
      whileCopying(
        () => pairs.comes("anew", mine, LONG, LONG),
        () => {
          other.list([BUFFER, LITTLE])
          f.equal("the other thread reads", other.read(mine), 0)
          f.equal("a dup", other.dup(theirs, mine, DupFlag.EXACT), mine)
        },
      )
      pairs.comes("what the other thread has left", KEPT, LONG - LITTLE, LITTLE)
      pairs.isOver()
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
          // Another thread changes the second piece, which nobody has looked at yet.
          if (copy === 1) one.view.setUint32(LIST + 8, NOWHERE, true)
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
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, () => false)
