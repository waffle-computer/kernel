/**
 * Long writes into pipes and connections, and what others do in the middle of them. A pipe with nothing in it gets a block: the kernel
 * lends it to the Worker, JavaScript copies the bytes of the program there without the lock, and then the pipe takes it. So all of a
 * step is there at once or nothing of it. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/long-sends.ts [CASE...]`.
 */
import { HostSignals } from "../host-signals.ts"
import { endProcess } from "../processes.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import { NetErrno } from "../../../kernel/tables/sockets.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Answer, Shown, Step } from "../../../kernel/core/shared-numbers.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import {
  BLOCK_BYTES,
  Errno,
  G,
  KEPT_BLOCKS,
  NONE,
  SMALL_PIPE_BYTES,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { newWorker, OTHER, stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, onWaits, runCases } from "./findings.ts"
import { BUFFER, OUT, type Piece, Program } from "./program.ts"
import { childOf, secondThread } from "./relatives.ts"
import {
  type Ends,
  isLostIn,
  Kind,
  KINDS,
  LONG,
  Lost,
  MEMORY,
  MUCH,
  newChild,
  newEnds,
  newHand,
  newOther,
  Pair,
  stream,
  whileLowering as whileCopying,
} from "./two-ends.ts"
import { chooseCore } from "./version.ts"
import { auditKernel, auditNow } from "../audit/kernel.ts"

/** The stage of a Worker holds so many, and a pipe so many. */
const [AT_ONCE, ROOM] = [8192, BLOCK_BYTES]
const LITTLE = 100
const MORE_THAN_ROOM = 100_000
const WORD_BYTES = 4
/** A descriptor that nobody else has. */
const KEPT = 40
/** So many of the blocks that are kept are for the page alone. */
const PAGES_BLOCKS = 8
/** The first Worker of those that no other case has. */
const FIRST_WRITER = 4

const blocksOf = ({ h }: Pick<Pair, "h">): number => h.world.words[G.Blocks]!
const coreOf = ({ h }: Pick<Pair, "h">): RustCore => h.world.kernel.core as RustCore
/** The child writes `bytes` of the stream. What comes of it is what the test looks at. */
function begins(pair: Pair, bytes: number): number | undefined {
  const { two } = pair
  two.bytes.set(stream(pair.sent, bytes), BUFFER)
  two.list([BUFFER, bytes])
  return two.write(pair.to)
}
/** Whoever has the bytes of this pair at both ends writes a few, which nobody takes for bytes of the stream. */
const THEIRS = 0xf1
function interrupts({ one, to, f, kind }: Pair, bytes: number): void {
  one.fill(THEIRS, bytes)
  one.list([BUFFER, bytes])
  f.equal(`${kind}: the other one writes`, one.write(to), 0)
}
function readsTheirs({ one, from, f, kind }: Pair, bytes: number): void {
  one.fill(0, MUCH)
  one.list([BUFFER, bytes])
  f.equal(`${kind}: a read of what the other one wrote`, one.read(from), 0)
  f.equal(`${kind}: how many of them`, one.moved, bytes)
  const strange = one.bytes.subarray(BUFFER, BUFFER + bytes).find((byte) => byte !== THEIRS)
  f.equal(`${kind}: a byte of somebody else`, strange, undefined)
}
/** Somebody else takes all blocks but those that are kept and so many more. What comes back gives them back. */
function takeSpareBlocks(h: Hand, more: number): () => void {
  const { kernel, at } = h.world
  const bytes = (at.blocks - KEPT_BLOCKS - more - blocksOf({ h })) * BLOCK_BYTES
  const first = kernel.reserve(childOf(h, h.task).slot, bytes)
  if (first === NONE) throw new Error("the blocks are not free")
  return () => kernel.releaseBlocks(first, bytes)
}
const wordOnStage = ({ stage }: RustCore, at: number): number =>
  new DataView(stage.buffer, stage.byteOffset).getUint32(at * WORD_BYTES, true)
/** The first half of such a write, as the part beside a program calls it. */
interface TakesBlock {
  take_block(caller: number, fd: number, bytes: number, how: number, forSockets: number): bigint
}
/** The second half. */
interface FinishesWrite {
  finish_write(caller: number, fd: number, block: number, bytes: number, how: number): number
}
/** What a Worker throws in the middle of a copy ends it. */
function losesIn(pair: Pair, act: () => void): void {
  const loses = (copy: number): void => {
    // Somebody else may write long meanwhile.
    if (copy > 1) return
    act()
    throw new Lost()
  }
  const isLost = isLostIn(() => whileCopying(() => begins(pair, LONG), loses))
  pair.f.isTrue(`${pair.kind}: it is lost`, isLost)
}
/** The Worker of the child has begun, and a program runs in it. */
function worksIn(pair: Pair): void {
  pair.there.jobs.begin()
  pair.there.jobs.setIdle(false)
}
/** The block that the Worker of the child has got last. */
const lentTo = ({ there }: Pair): number => wordOnStage(there.kernel.core as RustCore, Shown.TAIL)
const keptFor = (block: number): string => `block ${block} kept for a live Worker`
/** What somebody else finds wrong in the tables, who has the lock while others keep working. */
function saysLive({ h, f, kind }: Pair, when: string, wrong: string): void {
  f.equal(`${kind}, ${when}: a look`, auditNow(h.world.kernel).join("; "), wrong)
}

/** Two threads of a program, and two pipes or connections. The first one is at `KEPT` too. */
class TwoFiles {
  readonly h = newHand()
  readonly one = new Program(this.h, MEMORY)
  readonly other = new Program(this.h, MEMORY)
  readonly mine: Ends
  readonly theirs: Ends
  constructor(
    private readonly f: Findings,
    private readonly kind: Kind,
  ) {
    const { h, one, other } = this
    other.by = secondThread(h)
    this.mine = newEnds(one, kind)
    this.theirs = newEnds(one, kind)
    f.equal("the first one, kept", one.dup(this.mine[1], KEPT, DupFlag.EXACT), KEPT)
  }
  goes(what: string): void {
    const { one, f, kind, mine } = this
    one.bytes.set(stream(0, LONG), BUFFER)
    one.list([BUFFER, LONG])
    f.equal(`${kind}, ${what}: the write`, one.write(mine[1]), 0)
    f.equal(`${kind}, ${what}: the count`, one.moved, LONG)
  }
  /** All of the bytes are in this one, and nothing is in the other one. */
  isIn([from]: Ends, [empty]: Ends): void {
    const { one, f, kind, h } = this
    one.list([BUFFER, MUCH])
    f.equal(`${kind}: the read`, one.read(from), 0)
    f.equal(`${kind}: how many came`, one.moved, LONG)
    const got = one.bytes.subarray(BUFFER, BUFFER + LONG)
    f.isTrue(`${kind}: the bytes`, Buffer.compare(got, stream(0, LONG)) === 0)
    for (const end of [from, empty]) {
      one.list([BUFFER, 1])
      f.equal(`${kind}: nothing is left`, one.read(end), undefined)
    }
    f.isWhole(h)
  }
}

/**
 * A long write waits until a child reads everything, because the pipe was full before or is since its first part. Meanwhile another
 * thread puts another file at the descriptor, and ends. When the write `isOvertaken`, the child writes a few bytes while it copies.
 */
function waitsBesideThread(f: Findings, kind: Kind, hasBegun: boolean, isOvertaken: boolean): void {
  const files = new TwoFiles(f, kind)
  const { h, one, other, mine, theirs } = files
  const [from, to] = mine
  const child = newChild(h)
  const why = hasBegun ? "with a part in it" : "full before"
  const what = `${kind}, ${why}, ${isOvertaken ? "somebody else is first" : "nobody else is there"}`
  const comes = (all: Uint8Array): void => {
    child.list([BUFFER, MUCH])
    f.equal(`${what}: a read`, child.read(from), 0)
    f.equal(`${what}: how many came`, child.moved, all.length)
    const got = child.bytes.subarray(BUFFER, BUFFER + all.length)
    f.isTrue(`${what}: the bytes`, Buffer.compare(got, all) === 0)
  }
  one.bytes.set(stream(0, ROOM + LONG), BUFFER)
  one.list([BUFFER, ROOM])
  if (!hasBegun) f.equal(`${what}: the pipe is full`, one.write(to), 0)
  one.list(hasBegun ? [BUFFER, ROOM + LONG] : [BUFFER + ROOM, LONG])
  const waits = onWaits(one, () => {
    f.equal(`${what}: a dup`, other.dup(theirs[1], to, DupFlag.EXACT), to)
    f.equal(`${what}: the end of the other thread`, other.endThread(), 0)
    // Its Worker is through with it, so it doesn't count any more.
    h.world.processes.end(other.by!.slot, THREAD_OVER)
    comes(stream(0, ROOM))
  })
  const last = hasBegun ? 2 : 1
  const copies = whileCopying(
    () => f.equal(`${what}: the write`, one.write(to), 0),
    (copy) => {
      if (copy !== last || !isOvertaken) return
      child.fill(THEIRS, LITTLE)
      child.list([BUFFER, LITTLE])
      f.equal(`${what}: the other write`, child.write(KEPT), 0)
    },
  )
  f.equal(`${what}: the waits`, waits(), 1)
  f.equal(`${what}: the copies`, copies, last)
  f.equal(`${what}: the count`, one.moved, hasBegun ? ROOM + LONG : LONG)
  const before = new Uint8Array(isOvertaken ? LITTLE : 0).fill(THEIRS)
  comes(Buffer.concat([before, stream(ROOM, LONG)]))
  one.list([BUFFER, 1])
  f.equal(`${what}: the other file`, one.read(theirs[0]), undefined)
  f.isWhole(h)
}

const cases: Cases = {
  "a long write into an empty pipe goes in at once, wherever the pipe was"(f) {
    for (const kind of KINDS)
      for (const before of [0, 1, LITTLE, LONG]) {
        const pair = new Pair(f, kind)
        if (before > 0) {
          pair.sends(before)
          pair.reads("before", before)
        }
        for (const bytes of [AT_ONCE + 1, 20_000, ROOM - 1, ROOM]) {
          const copies = whileCopying(() => pair.sends(bytes))
          f.equal(`${kind}, ${bytes} after ${before}: the copies`, copies, 1)
          f.equal(`${kind}, ${bytes} after ${before}: the blocks`, blocksOf(pair), 1)
          pair.reads(`${bytes} after ${before}`, bytes)
        }
        pair.isEmpty(`after ${before}`)
      }
  },
  "short writes, and those into a pipe with something in it, go over the stage"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      f.equal(
        `${kind}: copies of a short one`,
        whileCopying(() => pair.sends(AT_ONCE)),
        0,
      )
      f.equal(
        `${kind}: copies of a long one behind it`,
        whileCopying(() => pair.sends(LONG)),
        0,
      )
      pair.reads("both", AT_ONCE + LONG)
      pair.isEmpty("both")
    }
  },
  "a write of more than a pipe holds waits, and the rest comes at once when all was read"(f) {
    const REST = MORE_THAN_ROOM - ROOM
    for (const kind of KINDS)
      for (const [read, copies] of [
        [ROOM, 2],
        [LONG, 1],
      ] as const) {
        const pair = new Pair(f, kind)
        const waits = onWaits(pair.two, () => {
          pair.sent = ROOM
          pair.reads("in its wait", read, read)
          pair.sent = 0
        })
        const { stage } = pair.there.kernel.core as RustCore
        stage.fill(0)
        const made = whileCopying(() => f.equal(`${kind}: it`, begins(pair, MORE_THAN_ROOM), 0))
        // Where a step says which block it has got.
        const isStaged = stage.subarray(Shown.FIRST_BYTES * WORD_BYTES).some((byte) => byte !== 0)
        f.equal(`${kind}, ${read} were read: some go over the stage`, isStaged, copies === 1)
        f.equal(`${kind}, ${read} were read: the count`, pair.two.moved, MORE_THAN_ROOM)
        f.equal(`${kind}, ${read} were read: the waits`, waits(), 1)
        f.equal(`${kind}, ${read} were read: the copies`, made, copies)
        pair.reads("the rest", ROOM - read + REST)
        pair.isEmpty("the rest")
      }
  },
  "a write that may not wait says how much went in"(f) {
    const pair = new Pair(f, Kind.SOCKET)
    const { two, to } = pair
    two.bytes.set(stream(0, MORE_THAN_ROOM), BUFFER)
    const send = (): number | undefined =>
      two.net("send", to, BUFFER, MORE_THAN_ROOM, Message.DONTWAIT, OUT)
    f.equal(
      "copies",
      whileCopying(() => f.equal("send", send(), 0)),
      1,
    )
    f.equal("the count", two.view.getInt32(OUT, true), ROOM)
    f.equal("the next one", send(), Errno.AGAIN)
    pair.reads("send", ROOM)
    pair.isEmpty("send")
  },
  "send is only for sockets"(f) {
    const pair = new Pair(f, Kind.PIPE)
    const { two, to } = pair
    const send = (): number | undefined => two.net("send", to, BUFFER, LONG, 0, OUT)
    f.equal(
      "copies",
      whileCopying(() => f.equal("send", send(), NetErrno.NOTSOCK)),
      0,
    )
    pair.isEmpty("send")
    // Another thread has put the pipe in the place of a socket, after the call has looked for that.
    const core = pair.there.kernel.core as RustCore
    const { take_block } = core.kernel as unknown as TakesBlock
    const taken = take_block(core.caller(two.by!.slot), to, LONG, Step.MORE, 1)
    f.equal("a block for a send", taken, 0n)
    f.equal("the blocks", blocksOf(pair), 0)
  },
  "a long write takes a list of pieces, and short ones go over the stage"(f) {
    const lists: readonly (readonly [lengths: readonly number[], copies: number])[] = [
      [[LONG, 0, 20_000], 2],
      [[1, LONG], 2],
      [Array.from({ length: 30 }, () => 1301), 0],
    ]
    for (const kind of KINDS)
      for (const [lengths, copies] of lists) {
        const pair = new Pair(f, kind)
        const { two, to } = pair
        const pieces: Piece[] = []
        let at = BUFFER
        let sum = 0
        for (const bytes of lengths) {
          two.bytes.set(stream(sum, bytes), at)
          pieces.push([at, bytes])
          at += bytes + LITTLE
          sum += bytes
        }
        two.list(...pieces)
        const made = whileCopying(() => f.equal(`${kind}: the write`, two.write(to), 0))
        f.equal(`${kind}, ${lengths.length} pieces: the copies`, made, copies)
        f.equal(`${kind}, ${lengths.length} pieces: the count`, two.moved, sum)
        pair.reads(`${lengths.length} pieces`, sum)
        pair.isEmpty(`${lengths.length} pieces`)
      }
  },
  "what somebody else writes in the middle comes first, and ours is whole behind it"(f) {
    for (const kind of KINDS)
      for (const theirs of [1, LITTLE, 20_000]) {
        const pair = new Pair(f, kind)
        const copies = whileCopying(
          () => pair.sends(LONG),
          (copy) => {
            if (copy === 1) interrupts(pair, theirs)
          },
        )
        // A long one of the other goes in at once too.
        f.equal(`${kind}, ${theirs}: the copies`, copies, theirs > AT_ONCE ? 2 : 1)
        readsTheirs(pair, theirs)
        pair.reads(`behind ${theirs}`, LONG)
        f.equal(`${kind}, ${theirs}: the blocks`, blocksOf(pair), 1)
        pair.isEmpty(`behind ${theirs}`)
      }
  },
  "nobody reads any more in the middle"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { h, one, two, from } = pair
      h.world.by.setSignal(two.by!, Signal.PIPE, SignalMode.IGNORE)
      f.equal(`${kind}: the child has only its end`, two.close(from), 0)
      const copies = whileCopying(
        () => f.equal(`${kind}: the write`, begins(pair, LONG), Errno.PIPE),
        () => f.equal(`${kind}: the last reader goes`, one.close(from), 0),
      )
      f.equal(`${kind}: the copies`, copies, 1)
      f.equal(`${kind}: the blocks`, blocksOf(pair), 0)
      f.isWhole(h)
    }
  },
  "a Worker that is lost in the middle has written nothing, and its block is free again"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      losesIn(pair, () => f.equal(`${kind}: the blocks`, blocksOf(pair), 1))
      const core = coreOf(pair)
      core.bury(OTHER)
      while (core.reapStep()) {}
      f.equal(`${kind}: the blocks after it`, blocksOf(pair), 0)
      pair.isEmpty("after its burial")
    }
  },
  "a Worker that was told to stop has its block until it has stopped, and its last bytes go nowhere else"(
    f,
  ) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { h, one, there } = pair
      const { kernel } = h.world
      const [from, to] = newEnds(one, kind)
      losesIn(pair, () => {
        const core = there.kernel.core as RustCore
        const place = wordOnStage(core, Shown.FIRST)
        kernel.condemn(OTHER)
        f.equal(`${kind}: the blocks`, blocksOf(pair), 1)
        takeSpareBlocks(h, 1)
        one.bytes.set(stream(0, LONG), BUFFER)
        one.list([BUFFER, LONG])
        f.equal(`${kind}: a write of somebody else`, one.write(to), 0)
        core.lower(new Uint8Array(BLOCK_BYTES).fill(THEIRS), place)
      })
      one.fill(0, LONG)
      one.list([BUFFER, LONG])
      f.equal(`${kind}: a read of that`, one.read(from), 0)
      const got = one.bytes.subarray(BUFFER, BUFFER + LONG)
      f.isTrue(`${kind}: the bytes of that`, Buffer.compare(got, stream(0, LONG)) === 0)
      const before = blocksOf(pair)
      const core = coreOf(pair)
      core.bury(OTHER)
      while (core.reapStep()) {}
      f.equal(`${kind}: the blocks that its burial frees`, before - blocksOf(pair), 1)
      pair.isEmpty("after its burial")
    }
  },
  "programs that write long at the same time leave the blocks that others can't do without"(f) {
    const [WRITERS, SPARE] = [4, 2]
    for (const kind of KINDS) {
      const h = newHand()
      const { world } = h
      const { kernel, at, tasks } = world
      const maker = new Program(h, MEMORY)
      const all = Array.from({ length: WRITERS }, (_, index) => {
        const worker = FIRST_WRITER + index
        const ends = newEnds(maker, kind)
        const program = new Program(h.with(newWorker(kernel.memory, at, worker, tasks)), MEMORY)
        h.with(world)
        program.by = childOf(h, h.task, worker)
        program.bytes.set(stream(index, LONG), BUFFER)
        program.list([BUFFER, LONG])
        return { program, ends }
      })
      takeSpareBlocks(h, SPARE)
      const before = blocksOf({ h })
      const answers: (number | undefined)[] = []
      let begun = 0
      const next = (): void => {
        const index = begun++
        if (index === WRITERS) {
          f.equal(
            `${kind}: all are in the middle, and so many have a block`,
            blocksOf({ h }) - before,
            SPARE,
          )
          const bytes = (KEPT_BLOCKS - PAGES_BLOCKS) * BLOCK_BYTES
          const first = kernel.reserve(h.task.slot, bytes)
          f.isTrue(`${kind}: a program that starts gets blocks for its arguments`, first !== NONE)
          return kernel.releaseBlocks(first, bytes)
        }
        const { program, ends } = all[index]!
        answers[index] = program.write(ends[1])
        // One that has got no block has not begun the next one, and waits for a reader by now.
        if (begun === index + 1) next()
      }
      const copies = whileCopying(next, next)
      f.equal(`${kind}: the copies`, copies, SPARE)
      f.equal(`${kind}: who has written everything`, answers.join(), "0,0,,")
      all.forEach(({ ends: [from] }, index) => {
        const bytes = index < SPARE ? LONG : SMALL_PIPE_BYTES
        maker.list([BUFFER, MUCH])
        f.equal(`${kind}: a read of ${index}`, maker.read(from), 0)
        f.equal(`${kind}: the count of ${index}`, maker.moved, bytes)
        const got = maker.bytes.subarray(BUFFER, BUFFER + bytes)
        f.isTrue(`${kind}: the bytes of ${index}`, Buffer.compare(got, stream(index, bytes)) === 0)
      })
      f.isWhole(h)
    }
  },
  "nobody else gets the block in the middle, however often all others go from hand to hand"(f) {
    const ROUNDS = 3
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { h, one, two } = pair
      const [from, to] = newEnds(one, Kind.PIPE)
      const copies = whileCopying(
        () => pair.sends(LONG),
        (copy) => {
          if (copy > 1) return
          for (let round = 0; round < ROUNDS; round++) {
            // The other pipe gets the only one that is left, and gives it back when somebody needs it.
            const giveBack = takeSpareBlocks(h, 1)
            one.fill(THEIRS, LONG)
            one.list([BUFFER, LONG])
            f.equal(`${kind}: a write of others`, one.write(to), 0)
            f.equal(`${kind}: a read of others`, one.read(from), 0)
            giveBack()
          }
        },
      )
      f.equal(`${kind}: the copies`, copies, 1 + ROUNDS)
      f.equal(`${kind}: the count`, two.moved, LONG)
      pair.reads("after that", LONG)
      pair.isEmpty("after that")
    }
  },
  "a program that breaks down in the middle gives the block back when it ends"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      losesIn(pair, () => {})
      f.equal(`${kind}: the blocks`, blocksOf(pair), 1)
      endProcess(pair.there.kernel, pair.two.by!.slot, 0)
      f.equal(`${kind}: the blocks after its end`, blocksOf(pair), 0)
      pair.f.isWhole(pair.h)
    }
  },
  "a look at the tables in the middle finds nothing wrong while others work, and a loan on a quiet kernel"(
    f,
  ) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { kernel } = pair.h.world
      worksIn(pair)
      const copies = whileCopying(
        () => pair.sends(LONG),
        () => {
          saysLive(pair, "in the middle", "")
          f.equal(`${kind}: a quiet kernel`, auditKernel(kernel).join("; "), keptFor(lentTo(pair)))
        },
      )
      f.equal(`${kind}: the copies`, copies, 1)
      saysLive(pair, "after it", "")
      pair.reads("after it", LONG)
      pair.isEmpty("after it")
    }
  },
  "a look at the tables finds a second block of the same Worker"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { two, there } = pair
      const [, other] = newEnds(two, kind)
      worksIn(pair)
      const core = there.kernel.core as RustCore
      const { take_block } = core.kernel as unknown as TakesBlock
      const lend = (to: number): number => {
        take_block(core.caller(two.by!.slot), to, LONG, Step.MORE, 0)
        return lentTo(pair)
      }
      lend(pair.to)
      saysLive(pair, "with one", "")
      const second = lend(other)
      f.equal(`${kind}: the blocks`, blocksOf(pair), 2)
      saysLive(pair, "with two", `block ${second} is one more lent to Worker ${OTHER}`)
    }
  },
  "a look at the tables finds a block that stays with a Worker without a program"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { kernel } = pair.there
      worksIn(pair)
      losesIn(pair, () => {})
      const kept = keptFor(lentTo(pair))
      saysLive(pair, "before its program ends", "")
      pair.there.jobs.setIdle(true)
      saysLive(pair, "while it rests", kept)
      pair.there.jobs.setIdle(false)
      // Its number is given out again, and nobody has buried it.
      coreOf(pair).revive(OTHER)
      saysLive(pair, "before the next one has begun", kept)
      endProcess(kernel, pair.two.by!.slot, 0)
      saysLive(pair, "after the end of its program", "")
    }
  },
  "a look at the tables finds nothing wrong at any point of a Worker's end"(f) {
    for (const kind of KINDS)
      for (const isTold of [false, true]) {
        const pair = new Pair(f, kind)
        const { kernel } = pair.h.world
        const who = isTold ? "one that was told to stop" : "one that is lost"
        worksIn(pair)
        losesIn(pair, () => {
          if (isTold) kernel.condemn(OTHER)
          saysLive(pair, `${who}, in the middle`, "")
        })
        saysLive(pair, `${who}, before its burial`, "")
        f.equal(`${kind}, ${who}: the blocks`, blocksOf(pair), 1)
        const core = coreOf(pair)
        core.bury(OTHER)
        while (core.reapStep()) {}
        saysLive(pair, `${who}, after it`, "")
        core.revive(OTHER)
        saysLive(pair, `${who}, when its number is free`, "")
        const next = newChild(pair.h, newOther(pair.h))
        worksIn(pair)
        next.bytes.set(stream(0, LONG), BUFFER)
        next.list([BUFFER, LONG])
        const copies = whileCopying(
          () => f.equal(`${kind}, ${who}: the next one`, next.write(pair.to), 0),
          () => saysLive(pair, `the next one after ${who}, in the middle`, ""),
        )
        f.equal(`${kind}, ${who}: the copies of the next one`, copies, 1)
        pair.reads("the next one", LONG)
        pair.isEmpty("the next one")
      }
  },
  "a signal in the middle comes after the write, with all of its bytes"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { h, two } = pair
      const { kernel } = h.world
      const { slot, pid } = two.by!
      h.world.by.setSignal(two.by!, Signal.INT, SignalMode.HANDLE)
      let sent: number | undefined
      whileCopying(
        () => pair.sends(LONG),
        () => {
          sent = new HostSignals(kernel).kill(pid, Signal.INT)
        },
      )
      f.equal(`${kind}: the signal is sent`, sent, 0)
      f.equal(`${kind}: its handler is due`, two.claimSignal(), Signal.INT)
      pair.reads("with a signal", LONG)
      pair.isEmpty("with a signal")
    }
  },
  "another thread may put another file at the descriptor in the middle, or close it"(f) {
    for (const kind of KINDS)
      for (const isClosed of [false, true]) {
        const files = new TwoFiles(f, kind)
        const { other, mine, theirs } = files
        const what = isClosed ? "a close" : "a dup"
        const change = (): number | undefined =>
          isClosed ? other.close(mine[1]) : other.dup(theirs[1], mine[1], DupFlag.EXACT)
        const copies = whileCopying(
          () => files.goes(what),
          () => f.equal(what, change(), isClosed ? 0 : mine[1]),
        )
        f.equal(`${kind}, ${what}: the copies`, copies, 1)
        files.isIn(mine, theirs)
      }
  },
  "a write whose pipe and descriptor change in the middle puts all of its bytes into one file"(f) {
    for (const kind of KINDS) {
      const files = new TwoFiles(f, kind)
      const { one, other, mine, theirs } = files
      whileCopying(
        () => files.goes("anew"),
        () => {
          other.list([BUFFER, LITTLE])
          f.equal("the other thread writes", other.write(mine[1]), 0)
          f.equal("a dup", other.dup(theirs[1], mine[1], DupFlag.EXACT), mine[1])
        },
      )
      one.list([BUFFER, MUCH])
      const [from] = mine
      f.equal(`${kind}: a read of the first one`, one.read(from), 0)
      f.equal(`${kind}: only the other thread's are there`, one.moved, LITTLE)
      files.isIn(theirs, mine)
    }
  },
  "a write that has waited ends in its own file, also when it is alone by then and another file is at its descriptor"(
    f,
  ) {
    for (const kind of KINDS)
      for (const hasBegun of [false, true])
        for (const isOvertaken of [false, true]) waitsBesideThread(f, kind, hasBegun, isOvertaken)
  },
  "a Worker with the number of a lost one writes as if that had never been there"(f) {
    for (const kind of KINDS)
      for (const isBuried of [false, true]) {
        const pair = new Pair(f, kind)
        const { h, to } = pair
        const what = `${kind}, ${isBuried ? "after" : "before"} the burial`
        let lent = 0
        losesIn(pair, () => {
          lent = wordOnStage(pair.there.kernel.core as RustCore, Shown.TAIL)
        })
        const core = coreOf(pair)
        const bury = (): void => {
          core.bury(OTHER)
          while (core.reapStep()) {}
        }
        if (isBuried) bury()
        // The first process writes long into the same pipe. The block of the lost one is not in its way.
        const copies = whileCopying(() => interrupts(pair, LONG))
        f.equal(`${what}: the copies`, copies, 1)
        f.equal(`${what}: the blocks`, blocksOf(pair), isBuried ? 1 : 2)
        if (!isBuried) bury()
        f.equal(`${what}: only the pipe has one`, blocksOf(pair), 1)
        readsTheirs(pair, LONG)
        core.revive(OTHER)
        const there = newOther(h)
        const next = newChild(h, there)
        next.bytes.set(stream(0, LONG), BUFFER)
        next.list([BUFFER, LONG])
        const made = whileCopying(() => f.equal(`${what}: the next one`, next.write(to), 0))
        f.equal(`${what}: the copies of the next one`, made, 1)
        f.equal(`${what}: the blocks of the next one`, blocksOf(pair), 1)
        pair.reads(`${what}, the next one`, LONG)
        pair.isEmpty(what)
        // The block of the lost one is somebody else's by now, or nobody's.
        const again = there.kernel.core as RustCore
        const { finish_write } = again.kernel as unknown as FinishesWrite
        const answer = finish_write(again.caller(next.by!.slot), to, lent, LONG, 0)
        f.equal(`${what}: that block`, answer, Answer.NOT_HERE)
        pair.isEmpty(`${what}, after that`)
      }
  },
  "a thread that changes the bytes in the middle changes none that are written, and all that are still to come"(
    f,
  ) {
    const old = stream(0, LONG)
    const changed = stream(LONG, LONG)
    for (const kind of KINDS)
      for (const theirs of [0, LITTLE]) {
        const files = new TwoFiles(f, kind)
        const { h, one, other, mine } = files
        const what = `${kind}, ${theirs} of the other thread`
        one.bytes.set(old, BUFFER)
        one.list([BUFFER, LONG])
        const copies = whileCopying(
          () => f.equal(`${what}: the write`, one.write(mine[1]), 0),
          () => {
            one.bytes.set(changed, BUFFER)
            if (theirs === 0) return
            other.fill(THEIRS, theirs)
            other.list([BUFFER, theirs])
            f.equal(`${what}: its write`, other.write(mine[1]), 0)
          },
        )
        f.equal(`${what}: the copies`, copies, 1)
        f.equal(`${what}: the count`, one.moved, LONG)
        // The block was in vain when the other thread has written, so the bytes go over the stage after that.
        const before = new Uint8Array(theirs).fill(THEIRS)
        const want = Buffer.concat([before, theirs === 0 ? old : changed])
        one.fill(0, MUCH)
        one.list([BUFFER, MUCH])
        f.equal(`${what}: the read`, one.read(mine[0]), 0)
        f.equal(`${what}: how many came`, one.moved, want.length)
        const got = one.bytes.subarray(BUFFER, BUFFER + want.length)
        f.isTrue(`${what}: the bytes`, Buffer.compare(got, want) === 0)
        f.isWhole(h)
      }
  },
  "a list that another thread makes shorter ends the write with what it has then"(f) {
    for (const kind of KINDS)
      for (const isInMiddle of [false, true]) {
        const pair = new Pair(f, kind)
        const { two, to } = pair
        const what = `${kind}, ${isInMiddle ? "in the middle" : "in its wait"}`
        const endsWith = (last: number): void => two.list([BUFFER, ROOM], [BUFFER + ROOM, last])
        const shorter = (): void => endsWith(LITTLE)
        two.bytes.set(stream(0, ROOM + LONG), BUFFER)
        endsWith(LONG)
        const waits = onWaits(two, () => {
          if (!isInMiddle) shorter()
          pair.sent = ROOM
          pair.reads(`${what}, the first ones`, ROOM)
          pair.sent = 0
        })
        const copies = whileCopying(
          () => f.equal(`${what}: the write`, two.write(to), 0),
          (copy) => {
            if (copy === 1 && isInMiddle) shorter()
          },
        )
        f.equal(`${what}: the waits`, waits(), 1)
        f.equal(`${what}: the copies`, copies, 2)
        f.equal(`${what}: the count`, two.moved, ROOM + LITTLE)
        f.equal(`${what}: the blocks`, blocksOf(pair), 1)
        pair.reads(`${what}, the last ones`, LITTLE)
        pair.isEmpty(what)
      }
  },
  "without a spare block the bytes go over the stage"(f) {
    for (const kind of KINDS) {
      const pair = new Pair(f, kind)
      const { h } = pair
      const giveBack = takeSpareBlocks(h, 0)
      pair.sends(SMALL_PIPE_BYTES)
      pair.reads("a short one", SMALL_PIPE_BYTES)
      const { sent } = pair
      const waits = onWaits(pair.two, () => {
        pair.sent = sent + SMALL_PIPE_BYTES
        pair.reads("in its wait", SMALL_PIPE_BYTES)
        pair.sent = sent
        giveBack()
      })
      const copies = whileCopying(() => f.equal(`${kind}: a long one`, begins(pair, LONG), 0))
      f.equal(`${kind}: the count of a long one`, pair.two.moved, LONG)
      f.equal(`${kind}: the waits`, waits(), 1)
      // Once there are blocks again, the rest goes into one.
      f.equal(`${kind}: its copies`, copies, 1)
      pair.reads("a long one", LONG - SMALL_PIPE_BYTES)
      pair.isEmpty("a long one")
    }
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, () => false)
