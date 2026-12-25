/**
 * An exception ends a long `read` or `write` of a thread, such as the one of a full stack, and the program catches it. The next
 * calls must not go on in the open file of that one, and not behind what it had moved. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/thrown.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { FdFlag } from "../../../kernel/abi/wire.ts"
import { Domain, SocketType } from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import { Errno, THREAD_OVER } from "../core.ts"
import { keepProgram, stopClock, WORKER } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { childOf, thread } from "./relatives.ts"
import { BUFFER, Program } from "./program.ts"
import { inet } from "./socket-steps.ts"
import { kept, keptToo, Talker } from "./talker.ts"
import { chooseCore } from "./version.ts"

/** More than one step of the module. */
const LONG = 16384
const PIPE_BYTES = 65536
/** What is free in the pipe when a write of `LONG` begins, so that it has to wait in the middle. */
const ROOM = 9000
/** Fits into one step of the module, but goes out in parts when the pipe has only `LITTLE` room. */
const PARTED = 6000
const LITTLE = 3000
/** No program has as much memory. */
const NOWHERE = 0xffff_fff0
const [OWN, FOREIGN, THIRD] = [0x41, 0x53, 0x7a]
const chosen = coreNamed(process.env.LAB_CORE)

const { set } = Uint8Array.prototype
/** From now on the copy of much that comes as number `which` throws, as it does when the stack is full. */
function cutCopy(which: number): void {
  const MUCH = 256
  let copies = 0
  Uint8Array.prototype.set = function (this: Uint8Array, ...args: Parameters<typeof set>) {
    if (args[0].length < MUCH || ++copies < which) return set.apply(this, args)
    Uint8Array.prototype.set = set
    throw new RangeError("Maximum call stack size exceeded.")
  }
}
/** Whether `act` ended with that exception. */
function isThrown(act: () => void): boolean {
  try {
    act()
    return false
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return true
  } finally {
    Uint8Array.prototype.set = set
  }
}
const countOf = (program: Program, byte: number): number =>
  program.bytes
    .subarray(BUFFER, BUFFER + LONG)
    .reduce((sum, one) => sum + (one === byte ? 1 : 0), 0)
/** A process with two threads and the pipe 0 and 1. Answers the row of the other thread. */
function begin(h: Hand, program: Program): number {
  program.pipe()
  const other = thread(h, h.task, true)
  h.task.threaded = true
  return other
}
/** A regular file with `LONG` bytes, at its start. */
function fileOf(h: Hand, program: Program, byte: number): number {
  const fd = h.open("/open/a", { write: true })
  program.fill(byte)
  program.list([BUFFER, LONG])
  if (program.write(fd) !== 0 || program.moved !== LONG) throw new Error("the file is not written")
  program.seekTo(fd, 0)
  return fd
}
/**
 * A write of `LONG` bytes to the pipe 1 moves `ROOM` of them, waits, goes on and throws then. The child reads all that was in
 * the pipe.
 */
function throwAfterWait(f: Findings, h: Hand, writer: Program, reader: Program): void {
  writer.list([BUFFER, PIPE_BYTES - ROOM])
  writer.write(1)
  writer.list([BUFFER, LONG])
  writer.onPark = () => {
    reader.list([BUFFER, PIPE_BYTES])
    reader.read(0)
    cutCopy(1)
  }
  f.equal(
    "the write threw",
    isThrown(() => void writer.write(1)),
    true,
  )
  writer.onPark = () => {
    throw new Error("it waits")
  }
  // In Rust nothing runs after an exception, so there the next call lets go of the file. `writesOn` looks after that one.
  if (chosen === Core.TYPESCRIPT) f.equal("a file that the thread still keeps", kept(h), 0)
}
/** What a write of `LONG` new bytes to `fd` says, and how many of them come out of `from`. */
function writesOn(
  f: Findings,
  h: Hand,
  writer: Program,
  reader: Program,
  [from, fd]: readonly [number, number],
): void {
  writer.fill(THIRD)
  writer.list([BUFFER, LONG])
  f.equal("the next write", writer.write(fd), 0)
  f.equal("its count", writer.moved, LONG)
  h.world.calls.setFlags(reader.by!, from, FdFlag.NONBLOCK)
  reader.fill(0)
  reader.list([BUFFER, PIPE_BYTES])
  f.equal("bytes that came through the pipe", reader.read(from) === 0 ? reader.moved : 0, LONG)
  f.equal("those of the last write", countOf(reader, THIRD), LONG)
  f.equal("a file that the thread still keeps", kept(h), 0)
  f.isWhole(h)
}

/** A write of `bytes` throws in its second step, and one of `PARTED` bytes to another pipe goes out in two parts. */
function throwBeforeParts(f: Findings, bytes: number): void {
  const h = new Hand(false)
  const [writer, reader] = [new Program(h), new Program(h)]
  begin(h, writer)
  writer.pipe()
  reader.by = childOf(h, h.task, WORKER)
  writer.list([BUFFER, PIPE_BYTES - LITTLE])
  for (const fd of [1, 3]) f.equal(`${bytes} bytes: the pipe ${fd} is filled`, writer.write(fd), 0)
  for (const fd of [0, 2]) h.world.calls.setFlags(reader.by, fd, FdFlag.NONBLOCK)
  const drain = (fd: number): number => {
    reader.list([BUFFER, PIPE_BYTES])
    return reader.read(fd) === 0 ? reader.moved! : 0
  }
  writer.list([BUFFER, bytes])
  cutCopy(2)
  f.equal(
    `${bytes} bytes: the write threw`,
    isThrown(() => void writer.write(1)),
    true,
  )
  f.equal(`${bytes} bytes: what the first pipe got`, drain(0), PIPE_BYTES)
  let came = 0
  writer.onPark = () => void (came += drain(2))
  writer.list([BUFFER, PARTED])
  f.equal(`${bytes} bytes: the next write`, writer.write(3), 0)
  f.equal(`${bytes} bytes: its count`, writer.moved, PARTED)
  f.equal(`${bytes} bytes: what came later into the first pipe`, drain(0), 0)
  f.equal(`${bytes} bytes: what the other pipe got`, came + drain(2), PIPE_BYTES - LITTLE + PARTED)
  f.equal(`${bytes} bytes: a file that the thread still keeps`, kept(h), 0)
  f.isWhole(h)
}

const cases: Readonly<Record<string, Case>> = {
  "a send of a long datagram threw, and the next one follows"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const HERE = inet(5000)
    const to = talker.socket(Domain.INET4, SocketType.DGRAM)
    const from = talker.socket(Domain.INET4, SocketType.DGRAM)
    talker.bind(to, HERE)
    // In TypeScript the whole datagram is one copy.
    cutCopy(chosen === Core.TYPESCRIPT ? 1 : 2)
    f.equal(
      "the send threw",
      isThrown(() => void talker.sendTo(from, HERE, FOREIGN, LONG)),
      true,
    )
    f.equal("the next send", talker.sendTo(from, HERE, OWN, LONG), 0)
    f.equal("how much of it went", talker.told, LONG)
    talker.receives(to, OWN, LONG)
    f.equal("a second one", talker.receive(to, LONG, Message.DONTWAIT), Errno.AGAIN)
    f.equal("files that the thread still keeps", kept(h) + keptToo(h), 0)
    f.isWhole(h)
  },
  "a read of a pipe threw, the other thread ended, and a read of a file follows"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const other = begin(h, program)
    program.fill(FOREIGN)
    program.list([BUFFER, 40_000])
    f.equal("the pipe gets", program.write(1) === 0 ? program.moved : 0, 40_000)
    const fd = fileOf(h, program, OWN)
    program.list([BUFFER, LONG])
    cutCopy(2)
    f.equal(
      "the read threw",
      isThrown(() => void program.read(0)),
      true,
    )
    h.world.kernel.end(other, THREAD_OVER)
    f.equal("threads are left", h.world.kernel.hasThreads(h.task.slot), false)
    program.fill(0)
    f.equal("the read of the file", program.read(fd), 0)
    f.equal("its count", program.moved, LONG)
    f.equal("bytes of the file", countOf(program, OWN), LONG)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
  },
  "a write to a pipe threw, the other thread ended, and a read of a file follows"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const other = begin(h, program)
    const fd = fileOf(h, program, OWN)
    program.list([BUFFER, LONG])
    cutCopy(2)
    f.equal(
      "the write threw",
      isThrown(() => void program.write(1)),
      true,
    )
    h.world.kernel.end(other, THREAD_OVER)
    program.fill(0)
    f.equal("the read of the file", program.read(fd), 0)
    f.equal("its count", program.moved, LONG)
    f.isWhole(h)
  },
  "a read of a pipe threw, and a read of another pipe follows"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    begin(h, program)
    program.pipe()
    program.fill(FOREIGN)
    program.list([BUFFER, 40_000])
    program.write(1)
    program.fill(OWN)
    program.list([BUFFER, LONG])
    program.write(3)
    cutCopy(2)
    f.equal(
      "the read threw",
      isThrown(() => void program.read(0)),
      true,
    )
    program.fill(0)
    f.equal("the read of the other pipe", program.read(2), 0)
    f.equal("its count", program.moved, LONG)
    f.equal("bytes of the other pipe", countOf(program, OWN), LONG)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
  },
  "a write threw, and one that goes out in parts to another pipe follows"(f) {
    for (const bytes of [LONG, PARTED]) throwBeforeParts(f, bytes)
  },
  "a write threw, and the thread starts a program from a file"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    begin(h, program)
    program.list([BUFFER, LONG])
    cutCopy(2)
    f.equal(
      "the write threw",
      isThrown(() => void program.write(1)),
      true,
    )
    f.equal("the program is kept", keepProgram(h.world, h.task.slot), 0)
    f.isWhole(h)
  },
  "a write threw, and a rename and a short write follow"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    begin(h, program)
    const [from, to] = [h.open("/open"), h.open("/open/d")]
    program.list([BUFFER, LONG])
    cutCopy(2)
    f.equal(
      "the write threw",
      isThrown(() => void program.write(1)),
      true,
    )
    f.equal("the rename", program.rename(from, "a", to, "moved"), 0)
    f.equal("the file in its new place", h.stat("/open/d/moved"), 0)
    // The rename has the lock from its look at the directories to its end, so it keeps nothing and lets go of nothing.
    program.list([BUFFER, 5])
    f.equal("the short write", program.write(1), 0)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
  },
  "a call of TypeScript threw, and a seek in a new file with the same number follows"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    begin(h, program)
    const { calls, five } = h.world
    const fd = h.open("/open/a")
    const { fdstat } = calls
    calls.fdstat = (...asked) => {
      calls.fdstat = fdstat
      fdstat.apply(calls, asked)
      throw new RangeError("Maximum call stack size exceeded.")
    }
    f.equal(
      "the call threw",
      // When there is no place for the answer, Rust asks TypeScript.
      isThrown(() => void program.flagsTo(fd, NOWHERE)),
      true,
    )
    f.equal("a file that the thread still keeps", kept(h), 0)
    five.close(fd)
    f.equal("the number of the new file", h.open("/open/b", { write: true }), fd)
    f.equal("the next seek", program.seekTo(fd, 3), 0)
    program.list([BUFFER, 5])
    f.equal("the write", program.write(fd), 0)
    f.equal("the size of the new file", h.look("/open/b").size, 8)
    f.isWhole(h)
  },
  "a write threw after it had waited, and one to another pipe follows"(f) {
    const h = new Hand(false)
    const [writer, reader] = [new Program(h), new Program(h)]
    begin(h, writer)
    writer.pipe()
    reader.by = childOf(h, h.task, WORKER)
    throwAfterWait(f, h, writer, reader)
    writesOn(f, h, writer, reader, [2, 3])
  },
  "a write threw after it had waited, and one to a new pipe with the same number follows"(f) {
    const h = new Hand(false)
    const [writer, reader] = [new Program(h), new Program(h)]
    begin(h, writer)
    reader.by = childOf(h, h.task, WORKER)
    throwAfterWait(f, h, writer, reader)
    for (const end of [0, 1]) h.world.five.close(end)
    writer.pipe()
    reader.by = childOf(h, h.task, WORKER)
    writesOn(f, h, writer, reader, [0, 1])
  },
  "a write threw after it had waited, and another process gets the row of its open file"(f) {
    const h = new Hand(false)
    const { calls, five, kernel, seat, tasks } = h.world
    const [writer, reader] = [new Program(h), new Program(h)]
    begin(h, writer)
    reader.by = childOf(h, h.task, WORKER)
    throwAfterWait(f, h, writer, reader)
    kernel.end(reader.by.slot, 0)
    const stale = kernel.file(h.task.slot, 1)
    for (const end of [0, 1]) five.close(end)
    writer.pipe()
    const victim = tasks[1]!
    const sizeOf = (): number => {
      h.as(1)
      const { size } = h.look("/open/b")
      h.as(0)
      return size
    }
    const before = sizeOf()
    const { write } = calls
    const take = (): boolean => {
      for (let tries = 0; tries < 60; tries++)
        if (kernel.file(victim.slot, h.open("/open/b", { write: true })) === stale) return true
      return false
    }
    // Only when the write goes on in TypeScript. Then somebody comes in between.
    calls.write = (...args: Parameters<typeof write>) => {
      calls.write = write
      const { proc } = seat
      seat.proc = victim
      f.equal("the row was taken", take(), true)
      seat.proc = proc
      return calls.write(...args)
    }
    reader.by = childOf(h, h.task, WORKER)
    writesOn(f, h, writer, reader, [0, 1])
    calls.write = write
    f.equal("bytes in the file of the other process", sizeOf() - before, 0)
  },
  "a write threw after it had waited, and a short one to a file follows"(f) {
    const h = new Hand(false)
    const [writer, reader] = [new Program(h), new Program(h)]
    begin(h, writer)
    const fd = h.open("/open/a", { write: true })
    reader.by = childOf(h, h.task, WORKER)
    throwAfterWait(f, h, writer, reader)
    writer.list([BUFFER, 5])
    f.equal("the write of 5 bytes", `${writer.write(fd)}, ${writer.moved} bytes`, "0, 5 bytes")
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
  },
}

/** TypeScript copies in another way, so nothing is cut there. And its new pipe takes the free row before anybody else can. */
const NEEDS_RUST: ReadonlySet<string> = new Set([
  "a read of a pipe threw, the other thread ended, and a read of a file follows",
  "a write to a pipe threw, the other thread ended, and a read of a file follows",
  "a read of a pipe threw, and a read of another pipe follows",
  "a write threw, and one that goes out in parts to another pipe follows",
  "a write threw, and the thread starts a program from a file",
  "a write threw, and a rename and a short write follow",
  "a write threw after it had waited, and another process gets the row of its open file",
])
stopClock()
await chooseCore(chosen, coreFile)
const isRust = chosen === Core.RUST || chosen === Core.CHECKED
await runCases(cases, (name) => !isRust && NEEDS_RUST.has(name))
