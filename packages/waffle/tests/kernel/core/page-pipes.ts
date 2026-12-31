/** The bytes of the page's pipes and connections in Rust, for `page.ts`. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { ENXIO, RIGHT_READ, RIGHT_WRITE } from "../../../kernel/abi/wire.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { FilesInRust } from "../../../kernel/core/files-in-rust.ts"
import { unlessTaken } from "../../../kernel/tables/lock.ts"
import { BYTES_AT_ONCE } from "../../../kernel/core/page.ts"
import { PipesInRust } from "../../../kernel/core/pipes-in-rust.ts"
import { ActsAs, Step } from "../../../kernel/core/shared-numbers.ts"
import { BLOCK_BYTES, Errno, F, I, P, PIPE_BASE } from "../../../kernel/tables/layout.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { OTHER } from "../workers.ts"
import { WORKER } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import type { Cases, Findings } from "./findings.ts"
import { here, isSame, Meeting, pattern, signalsOf, TOO_MUCH } from "./page-sockets.ts"
import { coreOf, pageBeside, pageProcess } from "./page-world.ts"
import { BUFFER, Program } from "./program.ts"
import { childOf } from "./relatives.ts"
import { onWakes } from "./talker.ts"

const LITTLE = 100
/** More than one step brings, so the page copies it itself. */
const LONG = 40_000

/** The page has copied the bytes of a long read, and hasn't said so yet. */
class Interrupted extends PipesInRust {
  between = (): void => {}
  override copied(stage: Uint8Array, count: number): Uint8Array<ArrayBuffer> {
    const bytes = super.copied(stage, count)
    this.between()
    return bytes
  }
}
/** A process of the page with a pipe, or with a connection to a program. */
class Ends {
  readonly meeting: Meeting
  readonly page: Interrupted
  /** The descriptors of the page. */
  readonly from: number
  readonly to: number
  constructor(readonly f: Findings) {
    this.meeting = new Meeting(f)
    const { h, slot } = this.meeting
    this.page = new Interrupted(coreOf(pageBeside(h.world)), slot)
    ;[this.from, this.to] = h.world.processes.pipe(slot)
  }
  writes(bytes: Uint8Array): void {
    this.f.equal(`a write of ${bytes.length}`, this.page.write(this.to, bytes), bytes.length)
  }
  /** That the next read brings exactly these. */
  reads(bytes: Uint8Array, most = TOO_MUCH): void {
    const came = this.page.read(this.from, most)
    this.f.isTrue(`a read of ${bytes.length}: ${lengthOf(came)}`, isSame(came, bytes))
  }
  /** The row of the pipe. */
  get pipe(): number {
    const { h, slot } = this.meeting
    const { kernel } = h.world
    return kernel.fileWord(kernel.file(slot, this.from), F.Target)
  }
  /** A competing reader may receive just one stage while our long read is outstanding. */
  readElsewhere(expected: Uint8Array): void {
    const { h, slot } = this.meeting
    const reader = new PipesInRust(coreOf(h.other), slot)
    let at = 0
    while (at < expected.length) {
      const part = reader.read(this.from, expected.length - at)
      if (!(part instanceof Uint8Array) || part.length === 0)
        throw new Error(`the other reader stopped after ${at} bytes: ${part}`)
      if (!isSame(part, expected.subarray(at, at + part.length)))
        throw new Error(`the other reader got different bytes at ${at}`)
      at += part.length
    }
  }
  isWhole(): void {
    this.f.isWhole(this.meeting.h)
  }
}
const lengthOf = (came: Uint8Array | number | undefined): string =>
  typeof came === "object" ? `${came.length} bytes` : String(came)

const [READ, WRITE] = [OpenFlag.READ, OpenFlag.WRITE]
/** How the page opens files whose bytes it wants. */
const WAYS: Readonly<Record<string, number>> = {
  read: READ,
  write: WRITE,
  "read and write": READ | WRITE,
  "read, or make": READ | OpenFlag.CREAT,
  "write, or make": WRITE | OpenFlag.CREAT,
}
/** The page tries to open a FIFO while a program waits there, whose row is `waiting`. */
function refusedAt(f: Findings, { world }: Hand, waiting: number): void {
  const { kernel } = world
  const slot = pageProcess(world)
  const files = new FilesInRust(coreOf(pageBeside(world)), slot)
  const wakes = kernel.proc(waiting, P.Wake)
  for (const acts of [ActsAs.Itself, ActsAs.User, ActsAs.File])
    for (const [way, flags] of Object.entries(WAYS)) {
      f.equal(`the page opens to ${way}`, files.open(FIFO, flags, 0, { acts }), -ENXIO)
      f.equal(`a file that it keeps after ${way}`, kernel.proc(slot, P.Uses), 0)
      f.isTrue(`a descriptor after ${way}`, kernel.file(slot, 0) < 0)
    }
  const name = files.open(FIFO, OpenFlag.PATH, 0, { acts: ActsAs.Itself })!
  f.isTrue(`only the name: ${name}`, name > 0)
  f.equal("the close of that", files.close(name), 0)
  f.equal("wakes of the program", kernel.proc(waiting, P.Wake), wakes)
}
/** A program waits at a FIFO for another one. Answers both, once each has its end. */
function meetAt(f: Findings, h: Hand, first: number, second: number): readonly Program[] {
  const [waiting, other] = [new Program(h), new Program(h)]
  other.by = childOf(h, h.task, WORKER)
  let waits = 0
  waiting.onPark = () => {
    waits++
    refusedAt(f, h, h.task.slot)
    f.equal("the other end opens", other.open(FIFO, second), 0)
  }
  f.equal("the first end opens", waiting.open(FIFO, first), 0)
  f.equal("waits", waits, 1)
  return [waiting, other]
}

export const PAGE_PIPE_CASES: Cases = {
  "the page gets no end of a FIFO, and two programs meet there as before"(f) {
    for (const isWriterFirst of [true, false]) {
      const h = new Hand(false)
      makeFifo(h.world)
      const rights = [RIGHT_READ, RIGHT_WRITE] as const
      const [first, second] = isWriterFirst ? rights.toReversed() : rights
      const both = meetAt(f, h, first!, second!)
      const [writer, reader] = isWriterFirst ? both : both.toReversed()
      for (const program of both) program.list([BUFFER, LITTLE])
      writer!.fill(7, LITTLE)
      f.equal("write", writer!.write(writer!.opened!), 0)
      f.equal("read", reader!.read(reader!.opened!), 0)
      f.equal("the bytes that came", reader!.moved, LITTLE)
      f.equal("the last one", reader!.bytes[BUFFER + LITTLE - 1], 7)
      f.isWhole(h)
    }
  },
  "bytes go through a pipe of the page, short ones and long ones"(f) {
    const ends = new Ends(f)
    const { page, from, to, meeting } = ends
    f.equal("a read of nothing", page.read(from, 1), BLOCK)
    for (const size of [1, LITTLE, BYTES_AT_ONCE, BYTES_AT_ONCE + 1, LONG, BLOCK_BYTES]) {
      ends.writes(pattern(size))
      ends.reads(pattern(size))
    }
    ends.writes(pattern(LONG))
    f.equal("the end of the writer", meeting.h.world.processes.close(meeting.slot, to), 0)
    ends.reads(pattern(LONG))
    f.equal("a read after the last one", page.read(from, TOO_MUCH), 0)
    ends.isWhole()
  },
  "a long read comes whole when the bytes go around the end of their room"(f) {
    const ends = new Ends(f)
    const all = pattern(95_000)
    ends.writes(all.subarray(0, 50_000))
    ends.reads(all.subarray(0, 30_000), 30_000)
    ends.writes(all.subarray(50_000))
    ends.reads(all.subarray(30_000))
    f.equal("a read of nothing", ends.page.read(ends.from, 1), BLOCK)
    ends.isWhole()
  },
  "a long write into an empty pipe is there in one piece, wherever the last one has ended"(f) {
    const ends = new Ends(f)
    const { words } = ends.meeting.h.world.kernel
    const row = PIPE_BASE + ends.pipe * I.WORDS
    ends.writes(pattern(LONG))
    ends.reads(pattern(LONG))
    // The last one is just before the positions begin again at 0.
    for (const position of [0, 1, LONG, BLOCK_BYTES, -LITTLE]) {
      words[row + I.Head] = words[row + I.Tail] = position
      ends.writes(pattern(BLOCK_BYTES))
      f.equal(`its place after ${position}`, words[row + I.Tail]! & (BLOCK_BYTES - 1), 0)
      ends.reads(pattern(BLOCK_BYTES))
    }
    ends.writes(pattern(LITTLE))
    ends.writes(pattern(LONG))
    ends.reads(new Uint8Array(Buffer.concat([pattern(LITTLE), pattern(LONG)])))
    ends.isWhole()
  },
  "a write into a pipe of the page waits for room, is woken, and says when nobody reads"(f) {
    const ends = new Ends(f)
    const { page, from, to, meeting } = ends
    f.equal("a write of too much", page.write(to, pattern(TOO_MUCH)), BLOCK_BYTES)
    f.equal("the next one", page.write(to, pattern(LITTLE)), BLOCK)
    meeting.wakes("a long read", () => ends.reads(pattern(TOO_MUCH).subarray(0, BLOCK_BYTES)))
    f.equal("the read before the next write", page.read(from, 1), BLOCK)
    meeting.wakes("a write", () => ends.writes(pattern(LONG)))
    meeting.h.world.processes.close(meeting.slot, from)
    f.equal("a write for nobody", page.write(to, pattern(LONG)), -Errno.PIPE)
    f.equal("signals", signalsOf(meeting.h.world, meeting.slot), 0)
    f.equal("a write into no pipe", page.write(50, pattern(1)), -Errno.BADF)
    f.equal("a read of no pipe", page.read(50, 1), -Errno.BADF)
    ends.isWhole()
  },
  "bytes that somebody else reads in the middle of a long read are not the page's"(f) {
    const ends = new Ends(f)
    const { page } = ends
    ends.writes(pattern(LONG))
    page.between = () => {
      page.between = () => {}
      ends.readElsewhere(pattern(LITTLE))
    }
    ends.reads(pattern(LONG).subarray(LITTLE, LITTLE + BYTES_AT_ONCE))
    ends.reads(pattern(LONG).subarray(LITTLE + BYTES_AT_ONCE))
    ends.isWhole()
  },
  "a long read brings nothing when somebody else has read everything in the middle of it"(f) {
    const ends = new Ends(f)
    const { page } = ends
    ends.writes(pattern(LONG))
    page.between = () => ends.readElsewhere(pattern(LONG))
    f.equal("the read", lengthOf(page.read(ends.from, TOO_MUCH)), String(BLOCK))
    // As many have come again, so only their place in the stream is another one.
    ends.writes(pattern(LONG))
    page.between = () => {
      page.between = () => {}
      ends.readElsewhere(pattern(LONG))
      ends.writes(pattern(LONG + 1).subarray(1))
    }
    ends.reads(pattern(LONG + 1).subarray(1, 1 + BYTES_AT_ONCE))
    ends.isWhole()
  },
  "a long read that finds the lock taken at its end has read nothing"(f) {
    const ends = new Ends(f)
    const { page, from, meeting } = ends
    const keeper = new LockKeeper(meeting.h.world.kernel, OTHER)
    ends.writes(pattern(LONG))
    page.between = () => keeper.take()
    f.equal(
      "the read",
      unlessTaken(() => page.read(from, TOO_MUCH)),
      undefined,
    )
    keeper.drop()
    page.between = () => {}
    ends.reads(pattern(LONG))
    ends.isWhole()
  },
  "a long read of the page wakes a program that waits for room in a connection"(f) {
    const ends = new Ends(f)
    const { page, meeting } = ends
    const { mine, theirs } = meeting.connected()
    const came: Uint8Array[] = []
    const read = (): void => {
      const bytes = here(page.read(mine, TOO_MUCH, Step.LATE))
      if (typeof bytes === "number") throw new Error(`a read: ${bytes}`)
      came.push(bytes)
    }
    const waits = onWakes(meeting.program, read)
    meeting.sends(theirs, pattern(TOO_MUCH))
    f.equal("how often the program has waited", waits(), 1)
    read()
    f.equal("the first read", came[0]!.length, BLOCK_BYTES)
    f.isTrue("all of it", isSame(Buffer.concat(came), pattern(TOO_MUCH)))
    f.equal("a read of nothing", page.read(mine, 1, Step.LATE), -Errno.AGAIN)
    ends.isWhole()
  },
}
