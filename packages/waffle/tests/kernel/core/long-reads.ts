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
import { DupFlag } from "../core.ts"
import { stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { BUFFER, OUT, type Piece, Program } from "./program.ts"
import { secondThread } from "./relatives.ts"
import {
  Kind,
  KINDS,
  LONG,
  Lost,
  MEMORY,
  MUCH,
  newEnds,
  newHand,
  Pair,
  stream,
  UNTOUCHED,
  whileLifting as whileCopying,
} from "./two-ends.ts"
import { chooseCore } from "./version.ts"

/** The stage of a Worker holds so many, and a pipe so many. */
const [AT_ONCE, ROOM] = [8192, 65536]
const LITTLE = 100
/** Where another thread has its list. */
const LIST = 0
/** A descriptor that nobody else has. */
const KEPT = 40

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
