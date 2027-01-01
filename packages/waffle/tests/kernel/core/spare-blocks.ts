/**
 * A pipe has 4 KiB until it needs more, and then a block of its own. While no block is to spare it stays small, and whoever writes
 * into a full one waits. So they have room as soon as a block is free anywhere, also when nobody reads from their pipe.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/spare-blocks.ts [CASE...]`.
 */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import {
  BLOCK_BYTES,
  G,
  KEPT_BLOCKS,
  SMALL_PIPE_BYTES,
  exited,
} from "../../../kernel/tables/layout.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { auditEpolls } from "../audit/epolls.ts"
import { stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { EDGE, EventProgram } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, onWaits, runCases, sleepsAfter } from "./findings.ts"
import { toWrite } from "./polling.ts"
import { BUFFER } from "./program.ts"
import { childOf, secondThread } from "./relatives.ts"
import { inet } from "./socket-steps.ts"
import { Talker } from "./talker.ts"
import { type Ends, Kind, KINDS, newEnds, newHand } from "./two-ends.ts"
import { chooseCore } from "./version.ts"

/** More than a small pipe holds. */
const MORE = SMALL_PIPE_BYTES + 1
const ROUNDS = 5
const [PORT, BYTE] = [5123, 9]

const blocksOf = ({ world }: Hand): number => world.words[G.Blocks]!
/** So many blocks that somebody may have are left, and a process has the others. What comes back takes them from it. */
function leaves(h: Hand, spare: number): () => void {
  const { jobs, at } = h.world
  const bytes = (at.blocks - KEPT_BLOCKS - spare - blocksOf(h)) * BLOCK_BYTES
  const first = jobs.reserve(childOf(h, h.task).slot, bytes)
  return () => jobs.releaseBlocks(first, bytes)
}
function writes(f: Findings, program: EventProgram, to: number, bytes: number): void {
  program.list([BUFFER, bytes])
  f.equal(`a write of ${bytes}`, program.write(to), 0)
  f.equal(`a write of ${bytes}, the count`, program.moved, bytes)
}

/** The last block to spare belongs to somebody, who gives it back in the end. */
function reads(f: Findings, program: EventProgram, from: number, bytes: number): void {
  program.list([BUFFER, bytes])
  f.equal(`a read of ${bytes}`, program.read(from), 0)
  f.equal(`a read of ${bytes}, the count`, program.moved, bytes)
}
/** What an `epoll` tells now. */
function told(f: Findings, program: EventProgram, epoll: number): string {
  f.equal("a look", program.wait(epoll, 0), 0)
  return program.told
}

type Holds = (f: Findings, h: Hand, program: EventProgram) => () => void
const HOLDERS: Readonly<Record<string, Holds>> = {
  "a job is over"(_, h) {
    return leaves(h, 0)
  },
  "a process ends that had it"(_, h) {
    leaves(h, 1)
    // The end of a child of the first program would wake that in any case.
    const child = childOf(h, childOf(h, h.task))
    h.world.jobs.reserve(child.slot, BLOCK_BYTES)
    return () => h.world.processes.end(child.slot, exited(0))
  },
  "another pipe is closed"(f, h, program) {
    leaves(h, 1)
    const [from, to] = newEnds(program, Kind.PIPE)
    writes(f, program, to, MORE)
    return () => {
      for (const end of [from, to]) f.equal("close", program.close(end), 0)
    }
  },
  "another pipe is empty"(f, h, program) {
    leaves(h, 1)
    const [from, to] = newEnds(program, Kind.PIPE)
    writes(f, program, to, MORE)
    return () => {
      reads(f, program, from, MORE)
    }
  },
  "the last datagram is received"(f, h) {
    leaves(h, 1)
    const talker = new Talker(f, h)
    const [reader, sender] = [0, 0].map(() => talker.socket(Domain.INET4, SocketType.DGRAM)) as [
      number,
      number,
    ]
    const address = inet(PORT)
    talker.bind(reader, address)
    f.equal("send", talker.sendTo(sender, address, BYTE, SMALL_PIPE_BYTES), 0)
    return () => talker.receives(reader, BYTE, SMALL_PIPE_BYTES)
  },
  "a file of /proc is closed"(f, h, program) {
    h.addProc()
    leaves(h, 1)
    f.equal("open", program.open("/proc/self/stat"), 0)
    const file = program.opened!
    program.list([BUFFER, 1])
    f.equal("read", program.read(file), 0)
    return () => f.equal("close", program.close(file), 0)
  },
}

/** Somebody who waits for room at this end, and what they hear. */
interface Waits {
  readonly wait: () => number | undefined
  readonly heard: () => string
  readonly want: string
}
type Waiter = (f: Findings, program: EventProgram, to: number) => Waits
function inEpoll(events: number): Waiter {
  return (f, program, to) => {
    const epoll = program.epoll()!
    f.equal("watch", program.watch(epoll, to, events), 0)
    return {
      wait: () => program.wait(epoll, -1),
      heard: () => program.told,
      want: `${to} out`,
    }
  }
}
const WAITERS: Readonly<Record<string, Waiter>> = {
  "a write": (_, program, to) => ({
    wait() {
      program.list([BUFFER, 1])
      return program.write(to)
    },
    heard: () => `${program.moved} written`,
    want: "1 written",
  }),
  "a poll": (_, program, to) => ({
    wait: () => program.poll(toWrite(to)),
    heard: () => program.heard,
    want: "1 out",
  }),
  "an epoll": inEpoll(Ready.Out),
  "an epoll that tells only changes": inEpoll(Ready.Out | EDGE),
  "an epoll around another one"(f, program, to) {
    const [inner, outer] = [program.epoll()!, program.epoll()!]
    f.equal("watch the end", program.watch(inner, to, Ready.Out), 0)
    f.equal("watch the epoll", program.watch(outer, inner, Ready.In | EDGE), 0)
    return {
      wait: () => program.wait(outer, -1),
      heard: () => program.told,
      want: `${inner} in`,
    }
  },
}

/** A system, its first program and one more thread of it. */
function begin(): readonly [h: Hand, program: EventProgram, other: EventProgram] {
  const h = newHand()
  const [program, other] = [new EventProgram(h), new EventProgram(h)]
  other.by = secondThread(h)
  return [h, program, other]
}
function isGood(f: Findings, h: Hand): void {
  f.isWhole(h)
  f.equal("the rows of epoll", auditEpolls(h.world.kernel).join("; "), "")
}
/** A pipe or a connection with as much in it as it holds without a block. */
function fullOne(f: Findings, program: EventProgram, kind: Kind): Ends {
  const ends = newEnds(program, kind)
  writes(f, program, ends[1], SMALL_PIPE_BYTES)
  return ends
}

function hears(holds: Holds, waiter: Waiter): Case {
  return (f) => {
    for (const kind of KINDS) {
      const [h, program, other] = begin()
      const gives = holds(f, h, program)
      const [, to] = fullOne(f, program, kind)
      const { wait, heard, want } = waiter(f, other, to)
      sleepsAfter(other, gives)
      f.equal(`${kind}: the wait`, wait(), 0)
      f.equal(`${kind}: what it hears`, heard(), want)
      isGood(f, h)
    }
  }
}
/** Makes what happens to other pipes, or to its own, while this end has room all along. */
type Busy = (f: Findings, h: Hand, program: EventProgram, ends: Ends) => () => void
/** The last block goes to another pipe and comes back. */
const comesBack: Busy = (f, h, program) => {
  leaves(h, 1)
  const [from, to] = newEnds(program, Kind.PIPE)
  return () => {
    writes(f, program, to, MORE)
    reads(f, program, from, MORE)
  }
}
const ROOMY: Readonly<Record<string, Busy>> = {
  "it is empty, and a block comes back": comesBack,
  "another empty pipe has a block, and one more comes back"(f, h, program, ends) {
    leaves(h, 3)
    const [from, to] = newEnds(program, Kind.PIPE)
    writes(f, program, to, MORE)
    reads(f, program, from, MORE)
    writes(f, program, ends[1], 1)
    return comesBack(f, h, program, ends)
  },
  "small messages go through"(f, _, program, [from, to]) {
    return () => {
      for (const bytes of [1, 100, SMALL_PIPE_BYTES]) {
        writes(f, program, to, bytes)
        reads(f, program, from, bytes)
      }
    }
  },
  "it gets a block"(f, _, program, [from, to]) {
    return () => {
      writes(f, program, to, 1)
      writes(f, program, to, SMALL_PIPE_BYTES)
      reads(f, program, from, MORE)
    }
  },
}
/** Whoever watches only for changes, and whoever watches that `epoll`, hear nothing of room that was there before. */
const isQuiet =
  (busy: Busy): Case =>
  (f) => {
    for (const kind of KINDS) {
      const [h, program] = begin()
      const ends = newEnds(program, kind)
      const goesOn = busy(f, h, program, ends)
      const [inner, outer] = [program.epoll()!, program.epoll()!]
      f.equal("watch the end", program.watch(inner, ends[1], Ready.Out | EDGE), 0)
      f.equal("watch the epoll", program.watch(outer, inner, Ready.In | EDGE), 0)
      // Nobody looks at the second one between the rounds, because that asks for room again.
      const [level, above] = [program.epoll()!, program.epoll()!]
      f.equal("watch the end for all news", program.watch(level, ends[1], Ready.Out), 0)
      f.equal("watch that epoll", program.watch(above, level, Ready.In | EDGE), 0)
      const heard = (): string =>
        [outer, inner, above].map((epoll) => told(f, program, epoll)).join("; ")
      f.equal(`${kind}: the room at first`, heard(), `${inner} in; ${ends[1]} out; ${level} in`)
      for (let round = 1; round <= ROUNDS; round++) {
        goesOn()
        f.equal(`${kind}: round ${round}`, heard(), "; ; ")
      }
      isGood(f, h)
    }
  }
const all: Readonly<Record<string, Case>> = Object.fromEntries(
  Object.entries(HOLDERS).flatMap(([what, holds]) =>
    Object.entries(WAITERS).map(([who, waiter]) => [`${what}: ${who}`, hears(holds, waiter)]),
  ),
)

const cases: Readonly<Record<string, Case>> = {
  ...all,
  ...Object.fromEntries(
    Object.entries(ROOMY).map(([what, busy]) => [`room all along: ${what}`, isQuiet(busy)]),
  ),
  "two wait and there is one block: one of them waits for the next"(f) {
    const [h, program, other] = begin()
    const givesAll = leaves(h, 1)
    const [first, second, third] = [Kind.PIPE, Kind.PIPE, Kind.PIPE].map((kind) =>
      fullOne(f, program, kind),
    ) as [Ends, Ends, Ends]
    writes(f, program, third[1], 1)
    const waits = onWaits(
      other,
      () => {
        f.equal("close", program.close(third[0]), 0)
        f.equal("close", program.close(third[1]), 0)
        // This one is faster.
        writes(f, program, second[1], 1)
      },
      givesAll,
    )
    other.list([BUFFER, 1])
    f.equal("the other write", other.write(first[1]), 0)
    f.equal("times that it slept", waits(), 2)
    isGood(f, h)
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
