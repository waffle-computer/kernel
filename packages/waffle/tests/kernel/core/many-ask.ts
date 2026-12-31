/**
 * More threads wait for the disk than there are free pages, and all of them have asked before it answers. The pages that come for some
 * stay until these had their turn, so the others have to wait for that. No call may say that there is no room, or wait for ever.
 */
import { spyOn } from "bun:test"
import { Signal } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Making } from "../../../kernel/core/making.ts"
import { NONE, P, PROC_BASE, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { Head, LOAD_ROOM, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { newWorker, OTHER, stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { TimedCore } from "./checked.ts"
import {
  type Crowded,
  crowded,
  FEW_LEFT,
  firstWrong,
  isThere,
  markOf,
  servesAndRests,
  SMALL,
} from "./crowded.ts"
import { Cold } from "./cold.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { standsFor } from "./image.ts"
import { Asleep, BUFFER, Program } from "./program.ts"
import { open, parking } from "./programs.ts"
import { childOf, secondThread } from "./relatives.ts"
import { chooseCore, watch } from "./version.ts"

const PAGE_BYTES = 4096
const WASM_PAGE = 65_536
/** More than are free. */
const MANY = FEW_LEFT + 10
/** Each page of a call may have to come some times. */
const MOST_FOR_A_PAGE = 8
/** The bytes of a write around the edge of a page. */
const SHORT = 200

const questionOf = (slot: number): number =>
  Head.LOADS + (FIRST_PROCESS_LOAD + slot) * LoadField.WORDS
const isOpen = ({ cold: { words } }: Crowded, slot: number): boolean =>
  words[questionOf(slot) + LoadField.STATE] === LoadState.ASKED

interface Plan {
  readonly count: number
  /** So many pages of the file belong to each. */
  readonly pages: number
  readonly isInMemory: boolean
  /** Some have to wait for others. */
  readonly isShort: boolean
}
/**
 * The first in the table begins last, and gets its answer first. The others go on one after the other, each when all before it are
 * through. Whoever has no answer by then can only get one if somebody has woken the disk Worker.
 */
function allAsk(f: Findings, { count, pages, isInMemory, isShort }: Plan): void {
  const all = crowded(f, count * pages, FEW_LEFT, isInMemory)
  const { cold, fd } = all
  const { h, words } = cold
  const programs = Array.from({ length: count }, () => {
    const program = new Program(h, Math.ceil((BUFFER + pages * PAGE_BYTES) / WASM_PAGE))
    program.by = childOf(h, h.task)
    return program
  })
  let served = 0
  let left = 0
  const serve = (): void => {
    servesAndRests(all)
    served = words[Head.DISK_WAKE]!
  }
  const begin = (at: number): void => {
    const program = programs[at]
    if (!program) return serve()
    const { slot } = program.by!
    let waits = 0
    program.onPark = () => {
      if (++waits > MOST_FOR_A_PAGE * pages) throw new Error(`call ${at} asks for ever`)
      if (waits === 1) begin(at - 1)
      if (!isOpen(all, slot)) return
      left += Number(waits === 1)
      f.isTrue(
        `somebody has woken the disk Worker for call ${at}`,
        words[Head.DISK_WAKE] !== served,
      )
      serve()
      f.isTrue(`call ${at} has an answer`, !isOpen(all, slot))
    }
    const [from, bytes] = [at * pages, pages * PAGE_BYTES]
    program.list([BUFFER, bytes])
    f.equal(`errno of call ${at}`, program.readAt(fd, from * PAGE_BYTES), 0)
    f.equal(`its count`, program.moved, bytes)
    const wanted = (byte: number): number => markOf(from + Math.floor(byte / PAGE_BYTES))
    f.equal("its first wrong byte", firstWrong(program, bytes, wanted), -1)
  }
  begin(count - 1)
  f.equal("some had to wait for others", left > 0, isShort)
  f.equal("the disk Worker waits for somebody", words[Head.ROOM_AWAITED], 0)
  f.isWhole(h)
}
/** What ends the wait of a thread that the disk has answered. */
const ends: Readonly<Record<string, (all: Crowded, holder: Task) => void>> = {
  "the end of its call": () => {},
  "a stop of its program": ({ cold: { h } }, holder) =>
    void h.world.signals.kill(holder.pid, Signal.STOP),
  "the end of its thread, whose Worker was lost": ({ cold: { h } }, holder) => {
    ;(h.world.kernel.core as RustCore).end(holder.slot, THREAD_OVER)
  },
}
class Stopped extends Error {}
/** The question of a thread for a page of the file. It waits then as `like` does. */
function asksAs({ cold, path }: Crowded, like: Task, slot: number, page: number): void {
  const { h, words } = cold
  const { kernel } = h.world
  const question = questionOf(slot)
  words[question + LoadField.INODE] = h.world.rowOf(path)
  words[question + LoadField.FIRST] = page
  words[question + LoadField.COUNT] = 1
  words[question + LoadField.STATE] = LoadState.ASKED
  kernel.words[PROC_BASE + slot * P.WORDS + P.WaitList] = kernel.proc(like.slot, P.WaitList)
}
/**
 * One thread after the other asks for a page of its own until there is no room for the next one. That one is answered when the first
 * thread needs its page no longer. All others still do.
 */
function lastPage(f: Findings, name: string): void {
  const all = crowded(f, MANY, FEW_LEFT)
  const { cold, fd, program } = all
  const { h, words } = cold
  const holder = childOf(h, h.task)
  if (name.includes("thread")) secondThread(h, holder)
  const later = childOf(h, h.task).slot
  const others = Array.from({ length: MANY - 1 }, () => childOf(h, h.task).slot)
  const asks = (slot: number, page: number): void => asksAs(all, holder, slot, page)
  program.by = holder
  let [last, woken] = [0, 0]
  program.onPark = () => {
    servesAndRests(all)
    last = others.find((slot, at) => {
      asks(slot, at + 1)
      servesAndRests(all)
      return isOpen(all, slot)
    })!
    // Nobody passes it, not even for a page that is there.
    asks(later, 0)
    // As often as it looks, there is no other answer.
    for (let round = 0; round < 3; round++) servesAndRests(all)
    f.isTrue("the page of the first one is there", isThere(all, 0))
    f.isTrue("the last one has no answer", isOpen(all, last))
    f.isTrue("neither has one that asks after it", isOpen(all, later))
    woken = words[Head.DISK_WAKE]!
    ends[name]!(all, holder)
    if (name !== "the end of its call") throw new Stopped()
  }
  program.list([BUFFER, PAGE_BYTES])
  try {
    f.equal("the read", program.readAt(fd, 0), 0)
  } catch (error) {
    if (!(error instanceof Stopped)) throw error
  }
  f.isTrue("somebody has woken the disk Worker", words[Head.DISK_WAKE] !== woken)
  servesAndRests(all)
  const question = questionOf(last)
  f.equal("the state of the last question", words[question + LoadField.STATE], LoadState.DONE)
  f.equal("its errno", words[question + LoadField.ERRNO], 0)
  f.isTrue("the page of the first one has left", !isThere(all, 0))
  f.isTrue("the one after it has to wait again", isOpen(all, later))
}

/**
 * The first thread has its page, and somebody else waits for it. At step `at` of the rest of its call its Worker is lost. Answers whether
 * the call got that far. It reads `pages`, and asks for each.
 */
function isLostAt(f: Findings, pages: number, at: number): boolean {
  let left = Infinity
  const checks = watch.stores
  watch.stores = (tables, calls) => {
    const check = checks?.(tables, calls)
    return (site, address) => {
      check?.(site, address)
      if (left-- === 0) throw new Stopped()
    }
  }
  const all = crowded(f, MANY + pages, FEW_LEFT)
  watch.stores = checks
  const { cold, fd, program } = all
  const { h, words } = cold
  const core = h.world.kernel.core as RustCore
  const holder = childOf(h, h.task)
  const others = Array.from({ length: MANY - 1 }, () => childOf(h, h.task).slot)
  program.by = holder
  let [last, woken] = [NONE, 0]
  program.onPark = () => {
    if (last !== NONE) throw new Asleep("it waits for its next page")
    servesAndRests(all)
    last = others.find((slot, i) => {
      asksAs(all, holder, slot, i + pages)
      servesAndRests(all)
      return isOpen(all, slot)
    })!
    woken = words[Head.DISK_WAKE]!
    left = at
  }
  program.list([BUFFER, PAGE_BYTES * pages])
  // Nobody cleans up after a lost Worker but the page.
  const cleansUp = spyOn(core, "abandon").mockImplementation(() => {})
  let isLost = false
  try {
    program.readAt(fd, 0)
  } catch (error) {
    if (!(error instanceof Asleep || error instanceof Stopped)) throw error
    isLost = error instanceof Stopped
  } finally {
    left = Infinity
    cleansUp.mockRestore()
  }
  if (!isLost) return false
  core.abandon()
  core.end(holder.slot, THREAD_OVER)
  const when = `lost at step ${at} of a read of ${pages} pages`
  f.isTrue(`${when}: somebody has woken the disk Worker`, words[Head.DISK_WAKE] !== woken)
  servesAndRests(all)
  f.isTrue(`${when}: whoever waited has an answer`, !isOpen(all, last))
  return true
}
/** The end of a call that has its page, or the question for the next one. */
const LOST =
  "whoever waits for the page of another thread gets it when that one's Worker is lost at any step"
const FEW_STEPS = 10
function losesWorker(f: Findings): void {
  for (const pages of [1, 2]) {
    let steps = 0
    while (f.wrong.length === 0 && isLostAt(f, pages, steps)) steps++
    if (f.wrong.length === 0) f.isTrue(`only ${steps} steps`, steps > FEW_STEPS)
  }
}
/**
 * A program is stopped while its thread is on its way to ask for a page, and only stops when it waits for that. It can stay so for
 * hours. Meanwhile somebody asks for more room than there is on a full disk, and hears that at once. Nobody waits behind that question.
 */
function stopsOnItsWay(f: Findings): void {
  const all = crowded(f, 2, FEW_LEFT)
  const { cold, fd, program } = all
  const { h, words } = cold
  const [holder, writer, reader] = [childOf(h, h.task), childOf(h, h.task), childOf(h, h.task)]
  program.by = holder
  const answersTo = ({ slot }: Task): string =>
    [LoadField.STATE, LoadField.ERRNO].map((word) => words[questionOf(slot) + word]).join()
  program.onPark = () => {
    program.onPark = () => servesAndRests(all)
    servesAndRests(all)
    f.equal("the answer to the stopped one", answersTo(holder), `${LoadState.DONE},0`)
    asksAs(all, holder, writer.slot, LOAD_ROOM)
    words[questionOf(writer.slot) + LoadField.COUNT] = SMALL
    servesAndRests(all)
    asksAs(all, holder, reader.slot, 1)
    servesAndRests(all)
    f.equal("the answer about room", answersTo(writer), `${LoadState.DONE},${-Errno.NOSPC}`)
    f.equal("the answer to a reader", answersTo(reader), `${LoadState.DONE},0`)
    h.world.signals.kill(holder.pid, Signal.CONT)
  }
  h.world.signals.kill(holder.pid, Signal.STOP)
  program.list([BUFFER, PAGE_BYTES])
  f.equal("the read once it goes on", program.readAt(fd, 0), 0)
  f.equal(
    "its first wrong byte",
    firstWrong(program, PAGE_BYTES, () => markOf(0)),
    -1,
  )
  f.isWhole(h)
}

/** A call that has got a page from the disk then waits for a file that the page of the browser downloads. That can take long. */
function waitsForPage(f: Findings): void {
  const cold = new Cold(f)
  const { h, words, question } = cold
  const { kernel, at, tasks } = h.world
  const path = "/open/late"
  newWorker(kernel.memory, at, OTHER, tasks).make([
    { kind: Making.LATER, path, mode: 0o666, size: PAGE_BYTES, source: standsFor(0) },
  ])
  // The page hears the question, and has no answer yet.
  h.world.files.questions.tell = () => {}
  let waits = 0
  parking.park = () => {
    waits++
    f.equal("the answer of the disk", words[question + LoadField.STATE], LoadState.NONE)
    throw new Stopped()
  }
  words[question + LoadField.STATE] = LoadState.DONE
  try {
    open(h, path, 0)
  } catch (error) {
    if (!(error instanceof Stopped)) throw error
  } finally {
    parking.park = undefined
  }
  f.equal("how often it waited", waits, 1)
}

/** Before each try of a write that needs two pages at once, the disk Worker lets go of all that can leave. */
function losesEachRace(f: Findings): void {
  const all = crowded(f, 2, FEW_LEFT, true)
  const { cold, fd, program } = all
  const { core } = cold.h.world.kernel
  if (!(core instanceof TimedCore)) throw new Error("no clock for the write")
  let waits = 0
  program.onPark = () => {
    if (++waits > 2 * MOST_FOR_A_PAGE) throw new Error("it asks for ever")
    servesAndRests(all)
  }
  core.beforeTime = () => cold.near.forget()
  // It writes over the edge between two pages, so it needs what is in both.
  program.bytes.fill(255, BUFFER, BUFFER + SHORT)
  program.list([BUFFER, SHORT])
  const errno = program.writeAt(fd, PAGE_BYTES - SHORT / 2)
  core.beforeTime = undefined
  f.equal(`errno after ${waits} waits`, errno, 0)
  f.isWhole(cold.h)
}

const cases: Cases = {
  "readers of longer pieces ask before the disk answers, in memory": (f) =>
    allAsk(f, { count: 5, pages: 8, isInMemory: true, isShort: false }),
  ...Object.fromEntries(
    [false, true].map((isInMemory) => [
      `more readers of a page ask than there are free pages, ${isInMemory ? "in memory" : "on the disk"}`,
      (f: Findings) => allAsk(f, { count: MANY, pages: 1, isInMemory, isShort: true }),
    ]),
  ),
  ...Object.fromEntries(
    Object.keys(ends).map((name) => [
      `whoever waits for the page of another thread gets it after ${name}`,
      (f: Findings) => lastPage(f, name),
    ]),
  ),
  [LOST]: losesWorker,
  "a program that is stopped on its way to ask for a page keeps nobody waiting": stopsOnItsWay,
  "whoever waits for the page of the browser keeps nothing that the disk has brought": waitsForPage,
  "a short write ends although the disk Worker always makes room before it goes on": losesEachRace,
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
// The core in TypeScript keeps no page for a reader.
const hasNoSteps = (name: string): boolean => chosen === Core.RUST && name === LOST
await runCases(cases, (name) => chosen === Core.TYPESCRIPT || hasNoSteps(name))
