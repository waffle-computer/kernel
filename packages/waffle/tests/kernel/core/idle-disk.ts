/**
 * A page that the disk has brought for a call stays in memory until the call had its turn, whatever the disk Worker does in between.
 * With little room it lets go of everything that can leave, also when nobody has seen it yet. No handler ends a wait for the disk, so a
 * call that never got to its page would go on for ever.
 */
import { Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Errno, P, PROC_BASE, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { DIRECT_PAGES, Head, InodeField, LoadField } from "../../../kernel/tables/store.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { crowded, FEW_LEFT, markOf } from "./crowded.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { BUFFER, OUT, Program } from "./program.ts"
import { childOf, secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const PAGE_BYTES = 4096
const PAGES = 12
const BYTES = PAGES * PAGE_BYTES
const FEW_BYTES = 100
/** What a program's dispatcher answers after a handler. */
const RAN = 1
/** Each page may have to come once more, and once more alone. */
const MOST_FOR_A_PAGE = 3
/** What `Program` puts where the count of a call goes. One that fails leaves it. */
const UNTOUCHED = 0xdead
/** So often the disk brings pages for a call that gets nowhere, as `MOST_LOADS` of the module beside the program says. */
const MOST_LOADS = 1024
/** More answers for others than that. */
const MANY = 3 * MOST_LOADS

type Crowded = ReturnType<typeof crowded>
type Move = (program: Program, fd: number) => number | undefined
const reads: Readonly<Record<string, Move>> = {
  read: (program, fd) => program.read(fd),
  pread: (program, fd) => program.readAt(fd, 0),
}
const coreOf = ({ world }: Hand): RustCore => world.kernel.core as RustCore

/** The disk Worker answers, and has done what nobody waits for before the program runs again. */
function servesAndRests({ cold }: Crowded): void {
  cold.serve()
  cold.near.disk.step()
}
/** From now on `program` has a handler for SIGINT. The answer tells how often it ran, and how much the call had moved by then. */
function handles(f: Findings, { cold, program }: Crowded, wanted = UNTOUCHED): () => number {
  const { by, signals } = cold.h.world
  const task = program.by ?? cold.h.task
  let ran = 0
  by.setSignal(task, Signal.INT, SignalMode.HANDLE)
  program.place.seat.dispatch = () => {
    if (signals.claimSignal(task.slot) !== Signal.INT) return 0
    ran++
    f.equal(
      "what the call has moved when the handler runs",
      program.view.getUint32(OUT, true),
      wanted,
    )
    return RAN
  }
  return () => ran
}
const interrupt = ({ cold: { h }, program }: Crowded): void =>
  void h.world.signals.kill((program.by ?? h.task).pid, Signal.INT)

/** Whether this page of the file is in memory. It is one of those that the row of the file names. */
function isThere({ cold: { h }, path }: Crowded, page: number): boolean {
  const { at, store } = h.world
  return store[at.inode + h.world.rowOf(path) * InodeField.WORDS + InodeField.DIRECT + page]! > 0
}
function firstWrong(program: Program, count: number, want: (at: number) => number): number {
  return program.bytes.subarray(BUFFER, BUFFER + count).findIndex((byte, at) => byte !== want(at))
}

function readsOn(f: Findings, name: string, isInMemory: boolean, left: number): void {
  for (const isSignaled of [false, true]) {
    const all = crowded(f, PAGES, left, isInMemory)
    const { program, fd } = all
    const ran = handles(f, all, BYTES)
    let waits = 0
    program.onPark = () => {
      if (++waits > MOST_FOR_A_PAGE * PAGES) throw new Error("it asks for ever")
      if (isSignaled && waits === 1) interrupt(all)
      servesAndRests(all)
    }
    program.bytes.fill(0, BUFFER)
    program.list([BUFFER, BYTES])
    f.equal("errno", reads[name]!(program, fd), 0)
    f.equal("its count", program.moved, BYTES)
    f.equal(
      "the first wrong byte",
      firstWrong(program, BYTES, (at) => markOf(Math.floor(at / PAGE_BYTES))),
      -1,
    )
    f.isTrue("it waited for nothing", waits > 0)
    f.equal("handlers that ran", ran(), Number(isSignaled))
    f.isWhole(all.cold.h)
  }
}

/** Where a write begins, and how long it is. */
const writes = {
  "a part of a page": [FEW_BYTES, FEW_BYTES],
  "a part of two pages": [PAGE_BYTES - FEW_BYTES, 2 * FEW_BYTES],
  "8 KiB from the middle of a page": [FEW_BYTES, 2 * PAGE_BYTES],
  "a long one from the middle of a page": [FEW_BYTES, (PAGES - 2) * PAGE_BYTES],
} as const
/** The full disk takes no change. A volume in memory has room for one to what is there. */
function writesOn(f: Findings, name: keyof typeof writes, isInMemory: boolean): void {
  const [from, bytes] = writes[name]
  for (const left of [0, FEW_LEFT])
    for (const isSignaled of [false, true]) {
      const all = crowded(f, PAGES, left, isInMemory)
      const { cold, program, fd } = all
      const what = `${left} left`
      const ran = handles(f, all, isInMemory ? bytes : UNTOUCHED)
      let waits = 0
      program.onPark = () => {
        if (++waits > MOST_LOADS) throw new Error("it asks for ever")
        if (isSignaled && waits === 1) interrupt(all)
        servesAndRests(all)
      }
      program.bytes.fill(255, BUFFER, BUFFER + bytes)
      program.list([BUFFER, bytes])
      f.equal(
        `${what}: errno after ${waits} waits`,
        program.writeAt(fd, from),
        isInMemory ? 0 : Errno.NOSPC,
      )
      f.isTrue(`${what}: it waited for nothing`, waits > 0)
      f.equal(`${what}: handlers that ran`, ran(), Number(isSignaled))
      program.onPark = () => cold.serve()
      program.list([BUFFER, BYTES])
      f.equal(`${what}: a read after it`, program.readAt(fd, 0), 0)
      const end = isInMemory ? from + bytes : 0
      const wanted = (at: number): number =>
        at >= from && at < end ? 255 : markOf(Math.floor(at / PAGE_BYTES))
      f.equal(`${what}: the first wrong byte`, firstWrong(program, BYTES, wanted), -1)
      f.isWhole(cold.h)
    }
}

const sizes: Readonly<Record<string, (all: Crowded, size: number) => number | undefined>> = {
  ftruncate: ({ program, fd }, size) => program.resize(fd, size),
  truncate: ({ program, path }, size) => program.truncate(path, size),
}
/** The file ends in the middle of a page. When it grows, what lay behind that is cleared, so the page has to come first. */
function growsOn(f: Findings, name: string): void {
  const all = crowded(f, PAGES, FEW_LEFT, true)
  const { cold, program } = all
  const change = sizes[name]!
  const end = 2 * PAGE_BYTES + FEW_BYTES
  f.equal("the cut", change(all, end), 0)
  cold.near.forget()
  f.isTrue("the last page has left", !isThere(all, 2))
  let waits = 0
  program.onPark = () => {
    if (++waits > MOST_FOR_A_PAGE) throw new Error("it asks for ever")
    if (waits === 1) interrupt(all)
    servesAndRests(all)
  }
  const ran = handles(f, all, program.view.getUint32(OUT, true))
  f.equal("errno", change(all, BYTES), 0)
  f.isTrue("it waited for nothing", waits > 0)
  f.equal("handlers that ran", ran(), 1)
  f.equal("the list where it waits", cold.h.world.kernel.proc(cold.h.task.slot, P.WaitList), 0)
  program.onPark = () => cold.serve()
  program.list([BUFFER, BYTES])
  f.equal("a read after it", program.readAt(all.fd, 0), 0)
  const wanted = (at: number): number => (at < end ? markOf(Math.floor(at / PAGE_BYTES)) : 0)
  f.equal("the first wrong byte", firstWrong(program, BYTES, wanted), -1)
  f.isWhole(cold.h)
}

/** What ends the wait of a reader, or its turn. It answers what the read says, or nothing when its program doesn't go on. */
const ends: Readonly<Record<string, (all: Crowded, reader: Task) => void>> = {
  "the end of the call": () => {},
  "a stop of the program": ({ cold: { h } }, reader) =>
    void h.world.signals.kill(reader.pid, Signal.STOP),
  "a signal that ends the program": ({ cold: { h } }, reader) => {
    h.world.signals.kill(reader.pid, Signal.KILL)
  },
  "the end of the thread, whose Worker was lost": ({ cold: { h } }, reader) => {
    coreOf(h).end(reader.slot, THREAD_OVER)
  },
}
class Stopped extends Error {}
/** The page stays while the reader hasn't run, and leaves when that is over. */
function givesBack(f: Findings, name: string): void {
  const all = crowded(f, PAGES, FEW_LEFT)
  const { cold, program, fd } = all
  const { h, near } = cold
  const reader = childOf(h, h.task)
  if (name.includes("thread")) secondThread(h, reader)
  program.by = reader
  let waits = 0
  program.onPark = () => {
    if (++waits > 1) throw new Stopped()
    servesAndRests(all)
    near.forget()
    f.isTrue("the page is there while the reader hasn't run", isThere(all, 0))
    f.isTrue("the one behind it is not", !isThere(all, 1))
    ends[name]!(all, reader)
    if (name !== "the end of the call") throw new Stopped()
  }
  program.list([BUFFER, PAGE_BYTES])
  let end: unknown
  try {
    f.equal("the read", program.readAt(fd, 0), 0)
  } catch (error) {
    end = error
  }
  f.isTrue(
    `what ended it: ${String(end)}`,
    end === undefined || end instanceof Stopped || end === LEAVE,
  )
  if (name.includes("ends the program")) coreOf(h).end(reader.slot, 0)
  near.forget()
  f.isTrue("the page has left after that", !isThere(all, 0))
  f.isWhole(h)
}

/**
 * Each reader waits, and its page has come, when the next one begins. With all of them there a save goes through, and so does a read of
 * everything. Then they go on, the last one first.
 */
function manyWait(f: Findings): void {
  const all = crowded(f, PAGES, FEW_LEFT)
  const { cold, fd, program } = all
  const { h, file, near, words } = cold
  const readers = Array.from({ length: DIRECT_PAGES }, () => {
    const reader = new Program(h)
    reader.by = childOf(h, h.task)
    reader.list([BUFFER, PAGE_BYTES])
    return reader
  })
  let most = 0
  const begin = (page: number): void => {
    const reader = readers[page]
    if (!reader) return atTheEnd()
    let waits = 0
    reader.onPark = () => {
      if (++waits > MOST_FOR_A_PAGE) throw new Error("it asks for ever")
      servesAndRests(all)
      if (waits === 1) begin(page + 1)
    }
    f.equal(`the read of page ${page}`, reader.readAt(fd, page * PAGE_BYTES), 0)
    f.equal(
      `the first wrong byte of page ${page}`,
      firstWrong(reader, PAGE_BYTES, () => markOf(page)),
      -1,
    )
    f.equal(`how often the read of page ${page} waited`, waits, 1)
  }
  const atTheEnd = (): void => {
    near.forget()
    most = readers.filter((_, page) => isThere(all, page)).length
    program.onPark = () => servesAndRests(all)
    program.list([BUFFER, BYTES])
    f.equal("a read of everything", program.readAt(fd, 0), 0)
    f.equal("its count", program.moved, BYTES)
    file.isDiskFull = false
    f.equal("a save", program.syncAll(), 0)
    f.equal("changes that are not saved", words[Head.DIRTY_PAGE_COUNT], 0)
  }
  begin(0)
  f.equal("pages that stayed for a reader", most, readers.length)
  near.forget()
  f.isTrue(
    "they have left after that",
    readers.every((_, page) => !isThere(all, page)),
  )
  f.isWhole(h)
}

/** Somebody takes every page away again that has come for the call, as if it had not kept the first one. */
function getsNothing(f: Findings, isThreaded: boolean, parts: number): void {
  const all = crowded(f, PAGES, FEW_LEFT)
  const { cold, program, fd } = all
  const { h, near, words, question } = cold
  const { kernel } = h.world
  if (isThreaded) secondThread(h)
  const moved = parts * PAGE_BYTES
  const ran = handles(f, all, parts === 0 ? UNTOUCHED : moved)
  // The first pages are there, so the read has a part by then.
  let waits = 0
  program.onPark = () => {
    if (++waits > MANY) throw new Error("it asks for ever")
    if (waits === 1) interrupt(all)
    cold.serve()
    if (words[question + LoadField.FIRST]! < parts) return
    kernel.words[PROC_BASE + h.task.slot * P.WORDS + P.WaitList] = 0
    near.forget()
  }
  program.list([BUFFER, BYTES])
  const errno = program.readAt(fd, 0)
  f.equal("errno", errno, parts === 0 ? Errno.NOMEM : 0)
  if (parts > 0) f.equal("its count", program.moved, moved)
  f.isTrue(
    `it waited ${waits} times`,
    waits >= MOST_LOADS && waits < MOST_LOADS + BYTES / PAGE_BYTES,
  )
  f.equal("handlers that ran", ran(), 1)
  f.equal("a file that it keeps", kernel.proc(h.task.slot, P.Uses), 0)
  // The last question may have no answer yet. Nobody keeps a page for that.
  f.equal("the list where it waits", kernel.proc(h.task.slot, P.WaitList), 0)
  f.isWhole(h)
}

const cases: Cases = {
  ...Object.fromEntries(
    Object.keys(reads).flatMap((name) =>
      [false, true].flatMap((isInMemory) =>
        [0, FEW_LEFT].map((left) => [
          `a ${name} ${isInMemory ? "in memory" : "of the disk"} goes on with ${left} pages left while the disk Worker makes room`,
          (f: Findings) => readsOn(f, name, isInMemory, left),
        ]),
      ),
    ),
  ),
  ...Object.fromEntries(
    Object.keys(writes).flatMap((name) =>
      [false, true].map((isInMemory) => [
        `a write of ${name} ${isInMemory ? "in memory" : "of the disk"} ends while the disk Worker makes room`,
        (f: Findings) => writesOn(f, name as keyof typeof writes, isInMemory),
      ]),
    ),
  ),
  ...Object.fromEntries(
    Object.keys(sizes).map((name) => [
      `a ${name} that makes a file longer goes on while the disk Worker makes room`,
      (f: Findings) => growsOn(f, name),
    ]),
  ),
  ...Object.fromEntries(
    Object.keys(ends).map((name) => [
      `a page that came for a reader is anybody's again after ${name}`,
      (f: Findings) => givesBack(f, name),
    ]),
  ),
  "a read whose page is always gone again ends, and its handler runs": (f) =>
    getsNothing(f, false, 0),
  "a read of one of two threads whose page is always gone again ends": (f) =>
    getsNothing(f, true, 0),
  "a read whose page is always gone again ends with what it has": (f) => getsNothing(f, false, 2),
  "many readers wait, and a save and one more read go through": manyWait,
  "a read waits as long as the disk answers only others"(f) {
    const all = crowded(f, PAGES, FEW_LEFT)
    const { cold, program, fd } = all
    let waits = 0
    program.onPark = () => {
      if (++waits <= MANY) cold.h.world.kernel.wakeDiskWaiters()
      else servesAndRests(all)
    }
    program.list([BUFFER, BYTES])
    f.equal("errno", program.readAt(fd, 0), 0)
    f.equal("its count", program.moved, BYTES)
    f.isTrue(`it waited ${waits} times`, waits > MANY)
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
// The core in TypeScript keeps no page for a reader, and runs its handlers during such a wait.
await runCases(cases, () => chosen === Core.TYPESCRIPT)
