/**
 * How a call waits: what ends its wait, what becomes of its open file, and the signal handlers that are due when it is over.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/waiting.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock, Open } from "../../../kernel/abi/wire.ts"
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { LoadState } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Ctl } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import { Disposition, Errno, P, Signal, Task } from "../core.ts"
import { stopClock, WORKER } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Case, childOf, ColdFile, type Findings, runCases, thread } from "./findings.ts"
import { Asleep, BUFFER, Program } from "./program.ts"
import { chooseCore } from "./version.ts"
import { type Told, Watching } from "./watching.ts"

const PIPE_BYTES = 65536
const LITTLE = 100
const LONG_SLEEP_MS = 100_000
const SHORT_SLEEP_MS = 20
/** What a program's dispatcher answers after a handler, and after one with `SA_RESTART`. */
const RAN = 1
const RAN_AND_RESTARTS = 1 | 2
const [OLD, NEW, WRITTEN] = [0x4f, 0x4e, 0x57]
const chosen = coreNamed(process.env.LAB_CORE)

const kept = ({ task, world }: Hand): number => world.kernel.proc(task.slot, P.Uses)
/** A second thread of the first process. */
function secondThread(h: Hand): Task {
  const { kernel } = h.world
  const slot = thread(h, h.task, true)
  h.task.threaded = true
  return new Task(slot, h.task.pid, h.task.slot, kernel.proc(slot, P.Thread))
}
/** The handler of `SIGINT` runs `act`. Answers how often it ran. */
function handles(h: Hand, program: Program, answer: number, act = (): void => {}): () => number {
  const { kernel } = h.world
  kernel.dispose(h.task.slot, Signal.INT, Disposition.Handle, false)
  let handled = 0
  program.place.seat.dispatch = () => {
    if (kernel.claimSignal(h.task.slot) !== Signal.INT) return 0
    handled++
    act()
    return answer
  }
  return () => handled
}
/** The first wait runs `act`, and the program is not there to wait for more. */
function onFirstWait(program: Program, act: () => void): () => number {
  let waits = 0
  program.onPark = () => {
    if (++waits > 1) throw new Asleep("it waits again")
    act()
  }
  return () => waits
}
const send = ({ task, world: { kernel } }: Hand): void => void kernel.kill(task.pid, Signal.INT)
function writes(f: Findings, program: Program, fd: number, byte: number): void {
  program.fill(byte)
  program.list([BUFFER, LITTLE])
  f.equal(`write to ${fd}`, program.write(fd), 0)
}
/** A read of more than a step has keeps its file from the beginning, and any other one only while it waits. */
function reads(f: Findings, program: Program, fd: number, byte: number, most = PIPE_BYTES): void {
  program.list([BUFFER, most])
  f.equal(`read of ${fd}`, program.read(fd), 0)
  f.equal(`read of ${fd}, its count`, program.moved, LITTLE)
  f.equal(`read of ${fd}, the pipe`, program.bytes[BUFFER], byte)
}
/** That the program's last call needed nothing of the TypeScript core. */
function isInRust(f: Findings, { world: { kernel } }: Hand, name: string): void {
  if (!(kernel.core instanceof CheckedCore)) return
  const { taken, missed } = kernel.core.tally.calls[name]!
  f.equal(`${name}, calls in TypeScript`, missed, 0)
  f.isTrue(`${name} was never made`, taken > 0)
}
const textOf = (told: Told): string => told.map(([events, fd]) => `${events} of ${fd}`).join()

const FILES = { old: "/open/old", other: "/open/other" } as const
/**
 * Two files that a program with threads has open. The first page of one is only on disk. When a call of its first thread waits
 * for that, another one puts the second file in its place.
 */
function coldInPlaceOfAnother(
  f: Findings,
  h: Hand,
): { program: Program; one: number; two: number; file: ColdFile; waits: () => number } {
  const program = new Program(h)
  const [one, two] = ([FILES.old, FILES.other] as const).map((path, index) => {
    const fd = h.open(path, { flags: Open.CREAT, write: true })
    writes(f, program, fd, [OLD, NEW][index]!)
    f.equal("seek", program.seekTo(fd, 0), 0)
    return fd
  }) as [number, number]
  const other = secondThread(h)
  const file = new ColdFile(h, FILES.old)
  const waits = onFirstWait(program, () => {
    f.isTrue("the thread keeps no file while it waits", kept(h) !== 0)
    f.isTrue("nobody has asked for the page", file.isAsked)
    f.equal("the other file", h.world.calls.dup(other, two, one, true, false), one)
    file.answer()
  })
  return { program, one, two, file, waits }
}

const cases: Readonly<Record<string, Case>> = {
  "another thread puts a pipe in the place of the one that a read waits for"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    const other = (writer.by = secondThread(h))
    const waits = onFirstWait(reader, () => {
      f.isTrue("the thread keeps no file while it waits", kept(h) !== 0)
      f.equal("the other pipe for the descriptor", h.world.calls.dup(other, 2, 0, true, false), 0)
      writes(f, writer, 3, NEW)
      writes(f, writer, 1, OLD)
    })
    reads(f, reader, 0, OLD)
    f.equal("waits", waits(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    reads(f, reader, 0, NEW)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "another thread closes the only reading end while a read waits"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    const other = (writer.by = secondThread(h))
    onFirstWait(reader, () => {
      f.equal("close", h.world.calls.close(other, 0), 0)
      writes(f, writer, 1, OLD)
    })
    reads(f, reader, 0, OLD, LITTLE)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("a read afterwards", reader.read(0), Errno.BADF)
    f.isWhole(h)
  },
  "a handler puts a pipe in the place of the one that a read waits for"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    const other = (writer.by = secondThread(h))
    const handled = handles(h, reader, RAN_AND_RESTARTS, () => {
      f.equal("a file that the thread keeps in the handler", kept(h), 0)
      f.equal("the other pipe for the descriptor", h.world.calls.dup(other, 2, 0, true, false), 0)
      writes(f, writer, 3, NEW)
    })
    onFirstWait(reader, () => send(h))
    // The call is made again as a whole, so the descriptor counts anew.
    reads(f, reader, 0, NEW)
    f.equal("handlers that ran", handled(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "a handler without SA_RESTART ends a read that waits"(f) {
    const h = new Hand(false)
    const reader = new Program(h)
    reader.pipe()
    secondThread(h)
    const handled = handles(h, reader, RAN)
    onFirstWait(reader, () => send(h))
    reader.list([BUFFER, LITTLE])
    f.equal("read", reader.read(0), Errno.INTR)
    f.equal("its count", reader.moved, undefined)
    f.equal("handlers that ran", handled(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "an exception ends a read that waits, and one of another pipe follows"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    writer.by = secondThread(h)
    reader.onPark = () => {
      throw new RangeError("Maximum call stack size exceeded.")
    }
    reader.list([BUFFER, LITTLE])
    let error: unknown
    try {
      reader.read(0)
    } catch (thrown) {
      error = thrown
    }
    f.isTrue("it threw", error instanceof RangeError)
    writes(f, writer, 1, OLD)
    writes(f, writer, 3, NEW)
    reads(f, reader, 2, NEW)
    f.equal("a file that the thread still keeps", kept(h), 0)
    reads(f, reader, 0, OLD)
    f.isWhole(h)
  },
  "a handler is due when a write and a read come, and they are made first"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    let moved: number | undefined
    const handled = handles(h, program, RAN, () => void (moved = program.moved))
    send(h)
    writes(f, program, 1, OLD)
    f.equal("handlers that ran after the write", handled(), 1)
    f.equal("the count that the handler finds", moved, LITTLE)
    f.equal("the count after it", program.moved, LITTLE)
    send(h)
    reads(f, program, 0, OLD)
    f.equal("handlers that ran after the read", handled(), 2)
    f.isWhole(h)
    isInRust(f, h, "fd_write")
    isInRust(f, h, "fd_read")
  },
  "another thread puts a file in the place of the one that a read asks the disk for"(f) {
    const h = new Hand(true)
    const { program, one, two, file, waits } = coldInPlaceOfAnother(f, h)
    reads(f, program, one, OLD)
    f.equal("waits", waits(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("the question afterwards", file.state, LoadState.NONE)
    f.equal("seek", program.seekTo(two, 0), 0)
    reads(f, program, one, NEW)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "another thread puts a file in the place of the one that a write asks the disk for"(f) {
    const h = new Hand(true)
    const { program, one, file, waits } = coldInPlaceOfAnother(f, h)
    program.fill(WRITTEN)
    program.list([BUFFER, LITTLE / 2])
    f.equal("write", program.write(one), 0)
    f.equal("its count", program.moved, LITTLE / 2)
    f.equal("waits", waits(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("the question afterwards", file.state, LoadState.NONE)
    isInRust(f, h, "fd_write")
    const half = (byte: number): string => `${byte},`.repeat(LITTLE / 2)
    const contentOf = (path: string): string => {
      program.list([BUFFER, LITTLE])
      f.equal(`read of ${path}`, program.read(h.open(path)), 0)
      return `${program.bytes.subarray(BUFFER, BUFFER + LITTLE).join()},`
    }
    f.equal("the file that was open", contentOf(FILES.old), half(WRITTEN) + half(OLD))
    f.equal("the other one", contentOf(FILES.other), half(NEW) + half(NEW))
    f.isWhole(h)
  },
  // Linux doesn't interrupt such a wait, so no program expects a part of a file, or `EINTR`.
  "a handler without SA_RESTART runs while a call waits for the disk, and the call goes on"(f) {
    const PAGE = 4096
    const PAGES = 4
    const read = (program: Program, fd: number): number | undefined => program.read(fd)
    const write = (program: Program, fd: number): number | undefined => program.write(fd)
    // TypeScript makes the long writes.
    for (const [name, call, cold] of [
      ["read", read, 0],
      ["read", read, PAGES - 1],
      ["write", write, 0],
    ] as const) {
      const h = new Hand(true)
      const program = new Program(h)
      const fd = h.open("/open/cold", { flags: Open.CREAT, write: true })
      program.fill(OLD)
      program.list([BUFFER, PAGES * PAGE])
      f.equal("the file", program.write(fd), 0)
      const file = new ColdFile(h, "/open/cold", cold)
      const handled = handles(h, program, RAN)
      let waits = 0
      program.onPark = () => {
        f.isTrue(`${name}: nobody has asked for page ${cold}`, file.isAsked)
        if (++waits === 1) send(h)
        else file.answer()
      }
      // It begins in the middle of the first page, so a write needs what that one has.
      const count = (cold === 0 ? 1 : PAGES) * PAGE - 2 * LITTLE
      f.equal("seek", program.seekTo(fd, LITTLE), 0)
      program.fill(NEW)
      program.list([BUFFER, LITTLE], [BUFFER, count - LITTLE])
      const what = `${name} that waits for page ${cold}`
      f.equal(what, call(program, fd), 0)
      f.equal(`${what}, its count`, program.moved, count)
      f.equal(`${what}, its waits`, waits, 2)
      f.equal(`${what}, handlers that ran`, handled(), 1)
      const byte = name === "read" ? OLD : NEW
      const other = program.bytes.subarray(BUFFER, BUFFER + count - LITTLE)
      f.isTrue(
        `${what}, its bytes`,
        other.every((one) => one === byte),
      )
      f.equal("a file that the thread still keeps", kept(h), 0)
      f.isWhole(h)
      isInRust(f, h, `fd_${name}`)
    }
  },
  "a sleep is over with its time"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let waits = 0
    program.onPark = () => void waits++
    f.equal("no time at all", program.sleep(Clock.MONOTONIC, 0, true), 0)
    f.equal("a time long ago", program.sleep(Clock.REALTIME, 1000.5, false), 0)
    f.equal("waits for that", waits, 0)
    const now = (): number => performance.timeOrigin + performance.now()
    for (const isLong of [true, false])
      for (const clock of [Clock.REALTIME, Clock.MONOTONIC]) {
        const begin = now()
        waits = 0
        const time = isLong ? SHORT_SLEEP_MS : begin + SHORT_SLEEP_MS
        const what = `${isLong ? "so long" : "until"} on clock ${clock}`
        f.equal(what, program.sleep(clock, time, isLong), 0)
        // Its nanoseconds are cut to whole ones.
        f.isTrue(`${what}: it was over too soon`, now() - begin > SHORT_SLEEP_MS - 0.01)
        f.isTrue(`${what}: it did not wait`, waits > 0)
        f.equal(`${what}: what it had left`, program.left, undefined)
      }
    isInRust(f, h, "clock_nanosleep")
    f.equal("a clock that is none", program.sleep(7 as Clock, 0, true), -Errno.INVAL)
    f.isWhole(h)
  },
  "a handler ends a sleep, and the program gets the rest"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let onHandler: number | undefined
    // `SA_RESTART` does nothing for a sleep.
    const handled = handles(h, program, RAN_AND_RESTARTS, () => void (onHandler = program.left))
    onFirstWait(program, () => send(h))
    f.equal("sleep", program.sleep(Clock.MONOTONIC, LONG_SLEEP_MS, true), -Errno.INTR)
    f.equal("handlers that ran", handled(), 1)
    const left = program.left ?? -1
    f.isTrue(`it has ${left} ms left`, left > LONG_SLEEP_MS - 10_000 && left <= LONG_SLEEP_MS)
    f.equal("the rest that the handler finds", onHandler, undefined)
    onFirstWait(program, () => send(h))
    const until = performance.timeOrigin + performance.now() + LONG_SLEEP_MS
    f.equal("until a time", program.sleep(Clock.REALTIME, until, false), -Errno.INTR)
    f.equal("the rest of that", program.left, undefined)
    f.isWhole(h)
    isInRust(f, h, "clock_nanosleep")
  },
  "somebody else wakes a sleep too early"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let waits = 0
    program.onPark = () => {
      if (++waits > 3) throw new Asleep("it waits again")
      h.world.kernel.wakeProcess(h.task.slot)
    }
    f.equal("sleep", program.sleep(Clock.MONOTONIC, LONG_SLEEP_MS, true), undefined)
    f.equal("waits", waits, 4)
    f.isWhole(h)
  },
  "an epoll hears of what a pipe's calls do"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [program, watching] = [new Program(h), new Watching(h)]
    program.pipe()
    const [reads_, writes_] = [watching.create(), watching.create()]
    watching.control(reads_, Ctl.ADD, 0, Ready.In)
    watching.control(writes_, Ctl.ADD, 1, Ready.Out)
    const [forBytes, forRoom] = [childOf(h, h.task, WORKER), childOf(h, h.task, WORKER)]
    const woken = new Set<number>()
    kernel.onWake = (slot) => void woken.add(slot)
    const wokenBy = (what: string, act: () => number | undefined, ...wanted: Task[]): void => {
      woken.clear()
      f.equal(what, act(), 0)
      kernel.update(() => {})
      f.equal(`woken by ${what}`, Array.from(woken).join(), wanted.map(({ slot }) => slot).join())
    }
    const sleeps = (task: Task, epoll: number): void => {
      const { proc } = h.world.seat
      h.world.seat.proc = task
      watching.sleepOn(epoll)
      h.world.seat.proc = proc
    }
    sleeps(forBytes, reads_)
    program.list([BUFFER, PIPE_BYTES])
    wokenBy("a write", () => program.write(1), forBytes)
    wokenBy("a write that finds no room", () => program.write(1) ?? 0)
    f.equal("news for the reader", textOf(watching.told(reads_)), `${Ready.In} of 0`)
    f.equal("news for the writer", textOf(watching.told(writes_)), "")
    sleeps(forRoom, writes_)
    // The first process still waits for room too, since its write found none.
    wokenBy("a read", () => program.read(0), h.task, forRoom)
    f.equal("news for the reader of an empty pipe", textOf(watching.told(reads_)), "")
    f.equal(
      "news for the writer of an empty pipe",
      textOf(watching.told(writes_)),
      `${Ready.Out} of 1`,
    )
    // The children have the writing end too.
    for (const child of [forBytes, forRoom]) h.world.calls.close(child, 1)
    sleeps(forBytes, reads_)
    wokenBy("the end of the writer", () => h.world.five.close(1), forBytes)
    f.equal("news of the end", textOf(watching.told(reads_)), `${Ready.Hup} of 0`)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
}

stopClock()
await chooseCore(chosen, coreFile)
/** What the TypeScript core does wrong too. It is a copy that goes when the last call is in Rust, so it stays as it is. */
const NOT_IN_TYPESCRIPT =
  "a handler without SA_RESTART runs while a call waits for the disk, and the call goes on"
await runCases(cases, (name) => chosen === Core.TYPESCRIPT && name === NOT_IN_TYPESCRIPT)
