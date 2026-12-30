/**
 * A Worker whose programs are only memories: a test says when one forks, is over or gets its memory back. The host, the kernel
 * and the mappings are the real ones.
 */
import { strict as assert } from "node:assert"
import { Guest } from "../../../../kernel/abi/guest.ts"
import { ContinuationAbi } from "../../../../interrupt/continuation-abi.ts"
import { USUAL_GROUPS } from "../../../../kernel/core/memory-groups.ts"
import { newTables } from "../../../../kernel/core/tables.ts"
import { newSeat } from "../../../../kernel/abi/placement.ts"
import { SystemImage } from "../../../../kernel/late/system-image.ts"
import {
  type Image,
  PAGE,
  Program,
  type SharedMemory,
  type Snapshot,
} from "../../../../kernel/worker/program.ts"
import { makeMemory, wantedBy } from "../../../../kernel/worker/shared-images.ts"
import { SuspendHost } from "../../../../kernel/worker/suspend-host.ts"
import { PROGRAM_MAX_MEMORY_PAGES as USUAL } from "../../../../memory/shared-memory-limits.ts"
import { usualCore } from "../../check.ts"
import { Files, formatFiles, Kernel, wordsOf } from "../../core.ts"
import { exited, PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../../kernel/tables/memory.ts"
import { Durable } from "../../../../kernel/tables/store.ts"
import { type Task } from "../../../../kernel/worker/task/task.ts"
import { AREAS } from "../../core/builds.ts"
import { giveMemory, memoryCalls } from "../../given-memory.ts"
import { memoryFor } from "../../page/api/memory.ts"
import { programTask } from "../../processes.ts"
import { besideHost } from "../../scene.ts"
import { type Layout, MappedFiles } from "./files.ts"

export const PAGES = 8
/** Of the program itself: a number that no other process may see, and one on its stack. */
export const OWN = PAGE - 64
export const ON_STACK = 5000
const STACK = { pointer: 4096, top: 8192 }
/** Behind the stack, as in every program that was built for this. */
const ARENA = 2 * STACK.top
const ARENA_BYTES = 128
/** The words of an instance that a fork asks for, by their number. */
const Word = { STACK_POINTER: 0, STARTED: 1, SET_MODE: 2 } as const
export const AT: Layout = { room: PAGE, copy: 2 * PAGE, twin: 3 * PAGE }
export const NEXT: Omit<Layout, "room"> = { copy: 4 * PAGE, twin: 5 * PAGE }
const ANY_PROGRAM = 1
const NOTHING = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])

function newProgram(): Program {
  const program = new Program("mapped", ANY_PROGRAM)
  program.module = new WebAssembly.Module(NOTHING)
  program.shared = true
  program.first = { pages: 1, from: 0, bytes: new Uint8Array(0), length: 0 }
  program.tables = 1
  program.stackTop = STACK.top
  program.fork = {
    files: 1,
    stackPointer: Word.STACK_POINTER,
    started: Word.STARTED,
    setMode: Word.SET_MODE,
  }
  return program
}

/** What an instance answers that is captured in a fork, and never runs. */
function exportsOf(memory: WebAssembly.Memory) {
  const nothing = (): void => {}
  const words: Readonly<Record<number, number>> = { [Word.STACK_POINTER]: STACK.pointer }
  return {
    memory,
    _start: nothing,
    __waffle_clear: nothing,
    __wafflify_arena: () => ARENA,
    __wafflify_rewind: nothing,
    __wafflify_get_i32: (slot: number) => words[slot] ?? 0,
    __wafflify_set_i32: nothing,
  }
}

export class Staged extends SuspendHost {
  /** Somebody else computes here too, so a child may leave. */
  crowded = false
  /** Whether the child of a fork gets to another Worker, for which this one stands in. */
  sends: (snapshot: Snapshot) => boolean = () => false
  readonly program = newProgram()
  /** Those that have left the memory when a program wanted to be alone in it. */
  parted: Snapshot[] = []

  protected override isCrowded(): boolean {
    return this.crowded
  }
  protected override sendCaptured(...[, snapshot]: Parameters<SuspendHost["sendCaptured"]>) {
    if (!this.sends(snapshot)) return false
    this.forgetTask(snapshot.proc)
    this.release(snapshot)
    return true
  }
  protected override alone(image: Image): boolean {
    this.parted = this.free(image)
    return image.lenders.length === 0
  }
  task(): Task {
    return this.adoptTask(programTask(this.kernel).slot)
  }
  /** Those that have an instance. */
  living(): readonly Task[] {
    return Array.from(this.tasks.values()).filter(({ image }) => image)
  }
  adopts(slot: number): Task {
    return this.adoptTask(slot)
  }
  /** An instance for `proc` on a memory that this Worker knows. */
  on({ memory, number, size, sizeAt }: SharedMemory, proc: Task): Image {
    const guest = new Guest()
    guest.bind(memory, sizeAt)
    const { program } = this
    const place = { seat: newSeat(proc), guest, imports: {}, beside: undefined }
    const image = {
      program,
      place,
      exports: exportsOf(memory),
      memory,
      size,
      number,
      lenders: [],
      resetCopies: [],
      makeOn: <T>(make: () => T) => make(),
      spoiled: false,
      used: false,
    } as unknown as Image
    this.occupy(image, proc)
    return image
  }
  /** The next place of one that has left, in the memory that is kept for it. */
  moved(proc: Task): Image {
    assert.ok(this.kernel.keptFor(proc.slot) >= 0, `nothing is kept for process ${proc.pid}`)
    const { memory } = this.shared.memoryFor(this.program, proc.slot, PAGES)
    this.kernel.useMemory(proc.slot)
    return this.on(memory, proc)
  }

  // As the host itself calls them

  forks(image: Image): void {
    image.place.guest.view.setUint32(ARENA + ContinuationAbi.header.top, ARENA + ARENA_BYTES, true)
    this.lend(image)
  }
  /** A fork whose child doesn't borrow. The parent has asked for that memory before. */
  copies(image: Image): Image | undefined {
    const { proc } = image.place.seat
    assert.equal(this.shared.keep(proc.slot, wantedBy(this.program, PAGES)), undefined)
    this.room.toCopy = (parent, child) => {
      this.kernel.passKept(parent.home, child.home)
      return this.moved(child)
    }
    return this.copyApart(image, proc, () => {})
  }
  /** As one that comes from the queue. It is over when `start` is. */
  runs(image: Image, start: () => Promise<unknown>): void {
    image.start = start
    this.begin(image)
  }
  frees(image: Image): Snapshot[] {
    return this.free(image)
  }
  async comes(image: Image): Promise<void> {
    await this.arrives(image)
  }
  async goes(image: Image, error?: unknown): Promise<void> {
    await this.departs(image, error)
  }
  /** As in the middle of an exec. */
  replaces(image: Image): void {
    this.isReplaced(image)
  }
  resumes(image: Image, snapshot: Snapshot): Image {
    return this.resume(image, snapshot)
  }
  /** Its process is over. Answers who gets the memory. */
  async ends(image: Image, over = exited(0)): Promise<Task | undefined> {
    const { proc } = image.place.seat
    proc.over = over
    await this.goes(image)
    const { lender } = this.vacate(image)
    if (!lender) return undefined
    this.giveBack(image, lender)
    return lender.proc
  }
}

/** One Worker with a program that has a file mapped, and runs. */
export async function begin() {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const { core: modules } = memoryFor(at)
  assert.ok(modules)
  const core = { ...modules, ...newTables(at, AREAS, USUAL_GROUPS) }
  const memory = wordsOf(core)
  formatFiles(memory, at, Durable.NO)
  const notHere = (): never => assert.fail("there is no program")
  const nothing = { entries: [], bytes: new SharedArrayBuffer(0) }
  const said: string[] = []
  let files!: MappedFiles
  const host = new Staged(
    new Kernel(memory, at, 1),
    new Files(memory, at, 2),
    new SystemImage(nothing),
    {
      compile: notHere,
      companion: notHere,
      core: (around) => usualCore(core, around),
      mappings: (host) => (files = new MappedFiles(host)),
      diagnostic: (text) => void said.push(text),
    },
  )
  const page = await besideHost(host, PAGE_OWNER)
  page.kernel.mutex.mayPark = false
  files.joinPage(page.kernel.core)
  files.room = AT.room
  host.kernel.room = 1
  const parent = host.task()
  const number = giveMemory(host.kernel, parent.slot, USUAL, PAGES)
  memoryCalls(host.kernel).setMemoryPages(number, PAGES)
  host.shared.learn({ number, memory: makeMemory(PAGES, USUAL), most: USUAL })
  const image = host.on(host.shared.get(number), parent)
  const part = await files.map(image, parent, AT)
  await host.comes(image)
  files.log.length = 0
  return { host, files, page, said, parent, image, part, number }
}
export type Scene = Awaited<ReturnType<typeof begin>>

export const bytesOf = (image: Image): Uint8Array => image.place.guest.bytes
/** What `image` has in its copy, in the twin, and in its own memory. */
export function seen(image: Image, at: number, { copy, twin }: Omit<Layout, "room"> = AT) {
  const bytes = bytesOf(image)
  return { copy: bytes[copy + at], twin: bytes[twin + at], own: bytes[OWN] }
}
