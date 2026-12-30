/** Shared memories for tests that make no real ones. */
import { HostCalls } from "../../kernel/core/host-calls.ts"
import type { Scheduler } from "../../kernel/core/host/scheduler.ts"
import type { Kernel } from "./core.ts"
import { comparisonKernel } from "./processes.ts"
import type { MemoryLimits, MemoryNeeds, MemoryRoom } from "../../kernel/tables/process.ts"
import { MemoryState, NONE, P, W, WORKER_BASE } from "../../kernel/tables/layout.ts"

/** More than any test needs. */
export const ALL_ROOM: MemoryRoom = { shared: 2 ** 30, all: 2 ** 30 }
export const GROWTH_LIMITS: MemoryLimits = {
  pages: ALL_ROOM.all,
  shared: ALL_ROOM.shared,
  small: 0,
  spare: 0,
}
export const needs = (more: Partial<MemoryNeeds> = {}): MemoryNeeds => ({
  useful: 0,
  preferred: 0,
  pages: 1,
  most: 1,
  spare: 0,
  tables: 0,
  ...more,
})

/** Only this Worker writes its two counters. A valid reply must describe the change in its row. */
function counter(kernel: Scheduler, word: W.Pages | W.Memories): number {
  return Atomics.load(kernel.words, WORKER_BASE + kernel.worker * W.WORDS + word)
}
function counted(kernel: Scheduler, word: W.Pages | W.Memories, change: number): number {
  const host = kernel.core ?? comparisonKernel(kernel)
  const expected = counter(kernel, word) + change
  const pages = word === W.Pages
  const reply = pages ? host.countMemory(change) : host.countMemories(change)
  const actual = counter(kernel, word)
  if (reply === undefined)
    throw new Error(`the host did not count the ${pages ? "pages" : "memories"}`)
  if (reply !== expected || actual !== expected)
    throw new Error(
      `Worker ${kernel.worker} expected ${expected}, received ${reply}, holds ${actual}`,
    )
  return reply
}

export const countPages = (kernel: Scheduler, pages: number): number =>
  counted(kernel, W.Pages, pages)
export const countMemories = (kernel: Scheduler, change: number): number =>
  counted(kernel, W.Memories, change)

function decision(value: boolean, what: string): boolean {
  if (typeof value !== "boolean") throw new Error(`the host did not answer the ${what} request`)
  return value
}

/** A simulator can pass a bare Rust instance. Worker fixtures can also inspect the affected rows. */
class Reservations {
  protected readonly host: Kernel | HostCalls
  private readonly tables: Scheduler | undefined

  constructor(given: Scheduler | HostCalls) {
    this.tables = given instanceof HostCalls ? undefined : given
    this.host = given instanceof HostCalls ? given : (given.core ?? comparisonKernel(given))
  }
  protected completed(reply: true | void, what: string): void {
    if (this.host instanceof HostCalls && reply !== true)
      throw new Error(`the host did not ${what}`)
  }

  keepMemory(slot: number, wanted: MemoryNeeds, room: MemoryRoom): boolean {
    const kept = decision(this.host.keepMemory(slot, wanted, room), "memory")
    if (!kept || !this.tables) return kept
    const memory = this.tables.keptFor(slot)
    if (memory < 0) throw new Error(`no reservation for process ${slot}`)
    const row = this.tables.memoryAt(memory)
    if (row.state !== MemoryState.Kept || row.counts < wanted.pages + wanted.tables)
      throw new Error(`memory ${memory} does not hold the requested pages`)
    return kept
  }

  /** The setup depends on this reservation, or deliberately tries a refusal. */
  expectKept(slot: number, wanted: MemoryNeeds, room: MemoryRoom, expected = true): boolean {
    const kept = this.keepMemory(slot, wanted, room)
    if (kept !== expected)
      throw new Error(`reservation for ${slot}: expected ${expected}, got ${kept}`)
    return kept
  }

  madeMemory(slot: number, pages: number): void {
    const kept = this.tables?.keptFor(slot)
    this.completed(this.host.madeMemory(slot, pages), "make the memory")
    if (!this.tables || kept === undefined || kept === NONE) return
    if (this.tables.keptFor(slot) !== kept || this.tables.memoryAt(kept).size !== pages)
      throw new Error(`memory ${kept} was not made for ${slot} with ${pages} pages`)
  }

  useMemory(slot: number): void {
    const kept = this.tables?.keptFor(slot)
    this.completed(this.host.useMemory(slot), "begin in the memory")
    if (!this.tables || kept === undefined || kept === NONE) return
    const home = this.tables.proc(slot, P.Home)
    if (
      this.tables.memoryOf(home) !== kept ||
      this.tables.keptFor(home) !== NONE ||
      this.tables.memoryAt(kept).state !== MemoryState.Used
    )
      throw new Error(`process ${home} did not begin in memory ${kept}`)
  }
}

class WorkerMemory extends Reservations {
  constructor(private readonly kernel: Scheduler) {
    super(kernel)
  }

  reserveMemory(pages: number, most: number): boolean {
    const before = counter(this.kernel, W.Pages)
    const taken = decision(this.host.reserveMemory(pages, most), "page reservation")
    const after = counter(this.kernel, W.Pages)
    if (after !== before + (taken ? pages : 0))
      throw new Error(`a reservation changed ${before} to ${after}`)
    return taken
  }

  releaseMemory(slot: number): void {
    const home = this.kernel.proc(slot, P.Home)
    this.completed(this.host.releaseMemory(slot), "release the memory")
    if (this.kernel.memoryOf(home) !== NONE)
      throw new Error(`process ${home} still owns its memory`)
  }

  giveUpMemory(slot: number): void {
    this.completed(this.host.giveUpMemory(slot), "give up the reservation")
    if (this.kernel.keptFor(slot) !== NONE)
      throw new Error(`process ${slot} still has its reservation`)
  }

  passKept(from: number, to: number): void {
    const kept = this.kernel.keptFor(from)
    if (kept === NONE || this.kernel.keptFor(to) !== NONE)
      throw new Error("invalid reservation handoff")
    this.completed(this.host.passKept(from, to), "pass the reservation")
    if (this.kernel.keptFor(from) !== NONE || this.kernel.keptFor(to) !== kept)
      throw new Error(`process ${to} did not receive the reservation`)
  }

  setMemoryPages(memory: number, pages: number): void {
    this.completed(this.host.setMemoryPages(memory, pages), "set the page count")
    if (this.kernel.memoryPages(memory) !== pages)
      throw new Error(`memory ${memory} has the wrong size`)
  }
}

export const memoryCalls = (kernel: Scheduler): WorkerMemory => new WorkerMemory(kernel)

/** The process of `slot` runs in a new memory from now on. Whether there was room for one. */
export function beginInMemory(
  kernel: Scheduler | HostCalls,
  slot: number,
  most: number,
  pages = 1,
): boolean {
  const calls = new Reservations(kernel)
  if (!calls.keepMemory(slot, needs({ pages, most }), ALL_ROOM)) return false
  calls.madeMemory(slot, pages)
  calls.useMemory(slot)
  return true
}

export const tryGiveMemory = (kernel: Scheduler, slot: number, most: number, pages = 1): number =>
  beginInMemory(kernel, slot, most, pages) ? kernel.memoryOf(slot) : NONE

/** Setup needs a real memory. Only a case that tries a refusal can use NONE. */
export function giveMemory(kernel: Scheduler, slot: number, most: number, pages = 1): number {
  const memory = tryGiveMemory(kernel, slot, most, pages)
  if (memory < 0) throw new Error("the process did not receive a memory")
  return memory
}
