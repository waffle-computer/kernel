/** One mapped file on the real tables, from admission to the last free row. A case stops a call in it. Here is what goes on
 * afterwards: the program ends by itself or its Worker is buried, and then the page frees everything the mapping had. */
import { strict as assert } from "node:assert"
import type { Hand } from "../../../../../../lab/combined/core/cases.ts"
import {
  MAX_MEMORY_MAPS,
  MAX_MEMORY_OBJECTS,
  MemoryMap,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../../kernel/core/regions.ts"
import {
  BufferAction,
  Busy,
  MappingCalls,
  Pages,
  PartState,
  Turn,
} from "../../../../kernel/shared-memory/calls.ts"
import { Fate } from "../../../../../../lab/combined/core/stops.ts"
import {
  Errno,
  InodeField,
  M,
  MEMORY_BASE,
  P,
  PAGE_WORDS,
  RustCore,
  type Task,
} from "../../core.ts"
import { forkProcess, setProcessWord } from "../../processes.ts"
import { newTask, OTHER, USERS, WORKER, type World } from "../../world.ts"
import { CREATE, PAGE } from "../disk-volume.ts"
import { FREE, mapAt, Operation, PAGE as WASM_PAGE, partAt, PROT } from "../mapping-fixture.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { fillText, resize, writeAt } from "../programs.ts"

export const OLD = "o".repeat(PAGE)
export const NEW = "n".charCodeAt(0)
/** The file has one page, then holes, and it ends within a page. */
export const LIVE_PAGES = 6
const TAIL = 13
/** Behind the only mapped part. */
export const BEYOND = WASM_PAGE
export const AFTER = "after the part"
export const HOLDER = WORKER + 1
/** An answer that a second try may give when the first one was over already. */
export const ALREADY = { GONE: -Errno.AGAIN, LEFT: -Errno.INVAL, FREE: -Errno.PERM } as const

/** Who makes a call: the Worker that is stopped, or one that never is. */
export interface By {
  readonly calls: MappingCalls
  readonly caller: number
}

export class Mapped {
  readonly file: File
  readonly task: Task
  readonly words: Int32Array
  readonly part: number
  private readonly memory: number
  /** The Worker of the program before anybody stops it. */
  private readonly unstopped: World
  /** A process that a fork has made, or -1. */
  child = -1

  /** `behind` is what the file has after the part. */
  constructor(
    readonly h: Hand,
    behind = "",
  ) {
    this.unstopped = h.world
    const { kernel, tasks, words, seat } = h.world
    // Only the program with the mapping goes when its Worker does.
    for (const { slot } of tasks) setProcessWord(kernel, slot, P.Worker, OTHER)
    this.task = newTask(h.world, USERS[0]!)
    seat.proc = this.task
    setProcessWord(kernel, this.task.slot, P.Worker, WORKER)
    const fd = h.open(PATH, CREATE)
    assert.equal(writeAt(h, fd, 0, fillText(h, OLD)), 0)
    assert.equal(resize(h, fd, (LIVE_PAGES - 1) * PAGE + TAIL), 0)
    if (behind) assert.equal(writeAt(h, fd, BEYOND, fillText(h, behind)), 0)
    this.file = new File(h, fd)
    this.part = this.file.part
    this.words = words
    this.memory = MEMORY_BASE + (kernel.proc(this.task.slot, P.Memory) - 1) * M.WORDS
  }

  /** The Worker under test in this try. Each try has another one. */
  by(world: World): By {
    const { core } = world.kernel
    assert.ok(core instanceof RustCore)
    return { calls: new MappingCalls(core), caller: core.caller(this.task.slot) }
  }
  of(field: MemoryPart): number {
    return this.words[partAt(this.part) + field]!
  }
  put(field: MemoryPart, value: number): void {
    this.words[partAt(this.part) + field] = value
  }
  ofMap(id: number, field: MemoryMap): number {
    return this.words[mapAt(id) + field]!
  }
  putInMap(id: number, field: MemoryMap, value: number): void {
    this.words[mapAt(id) + field] = value
  }
  inMemory(field: M): number {
    return this.words[this.memory + field]!
  }
  get busy(): number {
    return Atomics.load(this.words, partAt(this.part) + MemoryPart.Busy)
  }
  get sleepers(): number {
    return Atomics.notify(this.words, partAt(this.part) + MemoryPart.Busy)
  }
  /** Somebody waits for Busy without a time limit, so only a wake ends that. */
  sleepUntilFree(): void {
    const asleep = Atomics.waitAsync(this.words, partAt(this.part) + MemoryPart.Busy, HOLDER)
    assert.ok(asleep.async)
  }

  // Where a case begins

  full(): this {
    this.file.run(Pages.Load)
    return this
  }
  /** Sent to the Worker, and not said to be ready yet. */
  asked(isSent = true): this {
    this.put(MemoryPart.State, PartState.Asked)
    if (!isSent) this.put(MemoryPart.Known, 0)
    return this
  }
  leaving(): this {
    this.full()
    this.file.retire()
    return this
  }
  held(): this {
    this.file.busy(Busy.Take)
    return this
  }
  /** The guest has its copy. */
  filled(): this {
    const { calls, caller } = this.full().held().file.program
    const map = calls.call("mapping_copy", caller, 0)
    assert.equal(calls.call("mapping_fill", caller, map), 0)
    this.file.busy(Busy.Release)
    const { api } = this.file.program
    assert.equal(api.mapping_finish(caller, map, 0, Operation.Map, PROT, true), 0)
    return this
  }
  /** And a thread of it runs. */
  running(): this {
    return this.filled().entered()
  }
  /** The child has no memory yet, and its Worker is that of the program. */
  forked(): this {
    const { kernel } = this.unstopped
    this.child = forkProcess(kernel, this.task.slot)
    assert.ok(this.child >= 0)
    setProcessWord(kernel, this.child, P.Worker, WORKER)
    return this
  }
  entered(): this {
    const { calls, caller } = this.file.program
    assert.equal(calls.call("mapping_turn", caller, Turn.In, 0), 0)
    return this
  }
  /** The home has other bytes than the pages of the file. */
  changed(): this {
    return this.full().written()
  }
  written(): this {
    this.file.home.fill(NEW, 0, LIVE_PAGES * PAGE)
    this.file.marks.fill(1n)
    this.file.brings[0] = 1n
    return this
  }
  /** Its pages are in the file, and nothing says so yet. */
  copied(): this {
    this.changed()
    this.file.run(Pages.Save)
    this.put(MemoryPart.Saved, 0)
    return this
  }
  /** All pieces but one are in the home. */
  almostFull(): this {
    this.put(MemoryPart.Filled, this.of(MemoryPart.Pieces) - 1)
    return this
  }

  // What is there

  /** The number of the page that the file has at `index`, or 0 for a hole. */
  pageOf(index: number): number {
    const { at, store } = this.h.world
    return store[at.inode + this.inode * InodeField.WORDS + InodeField.DIRECT + index]!
  }
  bytesAt(index: number): Uint8Array {
    const { at, store } = this.h.world
    const first = at.page + this.pageOf(index) * PAGE_WORDS
    const page = store.subarray(first, first + PAGE_WORDS)
    return new Uint8Array(page.buffer, page.byteOffset, page.byteLength)
  }
  /** Each page that the file has whole is as in the home. */
  isSaved(): void {
    for (let index = 0; index < LIVE_PAGES - 1; index++)
      assert.ok(
        this.bytesAt(index).every((byte) => byte === NEW),
        `page ${index} of the file`,
      )
  }
  ofFile(field: MemoryObject): number {
    return this.words[partAt(this.of(MemoryPart.OfFile)) + field]!
  }
  private get inode(): number {
    return this.ofFile(MemoryObject.File)
  }
  /** Whether a new mapping of the file finds the part. */
  get isListed(): boolean {
    return this.ofFile(MemoryObject.Parts) === this.part
  }

  // How it ends

  /** Nobody uses the mapping any more, and each row of it is free again. */
  leave(fate: Fate, buried?: (m: this) => void): void {
    const { page } = this.file
    if (this.busy === page.core.worker + 1) this.file.busy(Busy.Release, page)
    if (fate === Fate.ENDS) {
      page.core.bury(WORKER)
      buried?.(this)
    } else this.exit()
    assert.equal(this.busy, FREE, "Busy of a program that is over")
    assert.equal(this.inMemory(M.In) | this.inMemory(M.InNext), 0, "a turn that nobody is in")
    assert.equal(this.inMemory(M.Maps) | this.inMemory(M.Torn), 0, "a memory without a program")
    this.sweep()
    for (let id = 1; id <= MAX_MEMORY_MAPS; id++)
      assert.equal(this.words[mapAt(id) + MemoryMap.Part], 0, `map ${id}`)
    for (let id = 1; id <= MAX_MEMORY_OBJECTS; id++)
      assert.equal(this.words[partAt(id) + MemoryObject.Kind], MemoryObjectKind.Free, `row ${id}`)
  }
  private exit(): void {
    assert.equal(this.busy, FREE, "Busy after the call was made again")
    // Of a torn memory nobody can leave a turn. The end of its program does that.
    if (!this.inMemory(M.Torn))
      assert.equal(this.inMemory(M.In) | this.inMemory(M.InNext), 0, "a turn after leaving it")
    const { kernel } = this.unstopped
    if (this.child >= 0) kernel.end(this.child, 0)
    kernel.end(this.task.slot, 0)
  }
  private sweep(): void {
    if (this.of(MemoryPart.Kind) !== MemoryObjectKind.Part) return
    if (this.of(MemoryPart.State) !== PartState.Leaving) this.retire()
    for (const owner of [WORKER, OTHER]) assert.equal(this.buffer(BufferAction.Drop, owner), 0)
    assert.equal(this.buffer(BufferAction.Free), 0)
  }
  private retire(): void {
    const { file } = this
    const { page } = file
    const isRefused = this.of(MemoryPart.State) === PartState.Refused
    // What a stopped save has left undone is still in the home.
    if (file.brings[0] !== 0n && !isRefused) {
      file.run(Pages.Save, page)
      this.isSaved()
    }
    if (!isRefused) file.busy(Busy.Take, page)
    assert.equal(page.calls.call("mapping_retire", page.caller, this.part, false), 1)
    if (!isRefused) file.busy(Busy.Release, page)
  }
  buffer(action: BufferAction, owner = 0, { calls, caller }: By = this.file.page): number {
    return calls.call("mapping_buffer", caller, this.part, action, owner)
  }
}
