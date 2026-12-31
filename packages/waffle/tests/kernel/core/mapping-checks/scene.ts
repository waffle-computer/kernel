/** One mapped file on the real tables, from admission to the last free row. A case stops a call in it. Here is what goes on
 * afterwards: the program ends by itself or its Worker is buried, and then the page frees everything the mapping had. */
import { strict as assert } from "node:assert"
import type { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { DiskCore } from "../../../../kernel/core/disk/disk.ts"
import {
  MAX_MEMORY_MAPS,
  MAX_MEMORY_OBJECTS,
  MemoryMap,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../../kernel/tables/regions.ts"
import {
  BufferAction,
  Busy,
  MappingCalls,
  Pages,
  PartState,
  Turn,
} from "../../../../kernel/shared-memory/calls.ts"
import { Fate } from "../../../../../../lab/combined/core/stops.ts"
import { RustCore } from "../../core.ts"
import {
  DISK_OWNER,
  Errno,
  Job,
  M,
  MEMORY_BASE,
  P,
  PROC_BASE,
} from "../../../../kernel/tables/layout.ts"
import { mountRow } from "../../../../kernel/tables/mounts.ts"
import {
  FIRST_VOLUME,
  Head,
  InodeField,
  MountField,
  PAGE_WORDS,
  PageField,
  PageState,
} from "../../../../kernel/tables/store.ts"
import { type Task } from "../../../../kernel/worker/task/task.ts"
import { forkProcess, setProcessWord } from "../../processes.ts"
import { ProgramStarts } from "../../program-start.ts"
import { WorkerJobs } from "../../worker-jobs.ts"
import { newTask, newWorker, OTHER, USERS, WORKER, type World } from "../../world.ts"
import { CREATE, PAGE } from "../disk-volume.ts"
import { FREE, mapAt, Operation, PAGE as WASM_PAGE, partAt, PROT } from "../mapping-fixture.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { Side } from "../mapping-table.ts"
import { fillText, resize, writeAt } from "../programs.ts"
import type { State } from "./states.ts"

export const OLD = "o".repeat(PAGE)
const NEW = "n".charCodeAt(0)
/** The file has one page, then holes, and it ends within a page. */
export const LIVE_PAGES = 6
/** The last page has so few bytes, and these are not like any others. */
const [OLD_END, NEW_END] = ["an older text", "the last line"] as const
const TAIL = NEW_END.length
const SIZE = (LIVE_PAGES - 1) * PAGE + TAIL
/** Behind the only mapped part. */
export const BEYOND = WASM_PAGE
export const AFTER = "after the part"
export const HOLDER = WORKER + 1
/** Another file, whose page is in memory too. */
const NEIGHBOUR = "/open/beside"
const FOLDER = "/open"
/** One page of the neighbour and one of the file. */
const FULL_WITH = 2
const WORD = Int32Array.BYTES_PER_ELEMENT
/** The number of the program that a second thread runs. */
const PROGRAM = 1
const NO_LISTS = { list: () => {} }
/** An answer that a second try may give when the first one was over already. */
export const ALREADY = { GONE: -Errno.AGAIN, LEFT: -Errno.INVAL, FREE: -Errno.PERM } as const

/** Who makes a call: the Worker that is stopped, or one that never is. */
export interface By {
  readonly calls: MappingCalls
  readonly caller: number
}

export interface Given {
  /** What the file has after the part. */
  readonly behind?: string
  /** The last page is there already, with other bytes. */
  readonly hasEnd?: boolean
  /** Its folder has no room for more pages than these two files begin with. */
  readonly isCramped?: boolean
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
  /** What a Worker gets on its stage that nobody stops. */
  told = new Uint8Array(0)
  /** Another program with the file, which nobody stops. */
  private neighbour = -1
  /** Another thread of the program, on a Worker that nobody stops. */
  private sibling = -1
  /** Whose call is stopped. */
  runner: number
  /** The page that the file had when the disk began to write it. */
  private taken = 0
  private endWrite = (): void => {}
  private readonly size: number

  constructor(
    readonly h: Hand,
    { behind = "", hasEnd = false, isCramped = false }: Given = {},
  ) {
    this.unstopped = h.world
    if (isCramped) h.world.root.mount(FOLDER, FULL_WITH, 0o777)
    const { kernel, tasks, words, seat } = h.world
    // Only the program with the mapping goes when its Worker does.
    for (const { slot } of tasks) setProcessWord(kernel, slot, P.Worker, OTHER)
    this.task = newTask(h.world, USERS[0]!)
    seat.proc = this.task
    this.runner = this.task.slot
    setProcessWord(kernel, this.task.slot, P.Worker, WORKER)
    const beside = h.open(NEIGHBOUR, CREATE)
    assert.equal(writeAt(h, beside, 0, fillText(h, "b".repeat(PAGE))), 0)
    const fd = h.open(PATH, CREATE)
    assert.equal(writeAt(h, fd, 0, fillText(h, OLD)), 0)
    assert.equal(resize(h, fd, SIZE), 0)
    if (hasEnd) assert.equal(writeAt(h, fd, SIZE - TAIL, fillText(h, OLD_END)), 0)
    if (behind) assert.equal(writeAt(h, fd, BEYOND, fillText(h, behind)), 0)
    this.file = new File(h, fd)
    this.part = this.file.part
    this.words = words
    this.memory = MEMORY_BASE + (kernel.proc(this.task.slot, P.Memory) - 1) * M.WORDS
    this.size = this.length
  }

  /** The Worker under test in this try. Each try has another one. */
  by(world: World): By {
    const { core } = world.kernel
    assert.ok(core instanceof RustCore)
    return { calls: new MappingCalls(core), caller: core.caller(this.runner) }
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
  /** The program waits until its child gives the memory back, and the child is what runs. */
  lent(): this {
    const { core } = this.unstopped.kernel
    assert.ok(core instanceof RustCore)
    this.forked()
    core.passMemory(this.task.slot, this.child)
    assert.equal(this.unstopped.kernel.proc(this.task.slot, P.Memory), 0)
    this.runner = this.child
    return this
  }
  addNeighbour(): number {
    const { slot } = newTask(this.unstopped, USERS[0]!)
    setProcessWord(this.unstopped.kernel, slot, P.Worker, OTHER)
    this.neighbour = slot
    return slot
  }
  entered(): this {
    const { calls, caller } = this.file.program
    assert.equal(calls.call("mapping_turn", caller, Turn.In, 0), 0)
    return this
  }
  /** The program has a second thread. */
  accompanied(): this {
    const { kernel } = this.unstopped
    const { kernel: other } = this.h.other
    other.begin()
    other.core?.learnMemory(kernel.memoryOf(this.task.slot))
    other.addModule(PROGRAM, Job.Thread)
    const number = new ProgramStarts(kernel).spawnThread(this.task.slot, PROGRAM, 0)
    const jobs = new WorkerJobs(other)
    this.sibling = jobs.nextJob()
    assert.equal(this.sibling, kernel.threadOf(this.task.slot, number))
    other.takeJob(this.sibling)
    jobs.finishJob(this.sibling)
    return this
  }
  /** That thread has gone in, and stays there. */
  siblingEntered(): this {
    const { core } = this.accompanied().h.other.kernel
    assert.ok(core instanceof RustCore)
    const calls = new MappingCalls(core)
    assert.equal(calls.call("mapping_turn", core.caller(this.sibling), Turn.In, 0), 0)
    return this
  }
  /** The home has other bytes than the pages of the file. */
  changed(): this {
    return this.full().written()
  }
  written(): this {
    // Also behind the end of the file, where the program may write and nobody saves it.
    this.file.home.fill(NEW, 0, LIVE_PAGES * PAGE)
    this.file.home.set(new TextEncoder().encode(NEW_END), SIZE - TAIL)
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
  /** The disk is writing the first page of the file, so nobody may change its bytes. */
  frozen(): this {
    const { kernel, at, tasks, files } = this.unstopped
    const { core } = newWorker(kernel.memory, at, DISK_OWNER, tasks).kernel
    assert.ok(core instanceof RustCore)
    const disk = new DiskCore(core)
    for (let part = 0; !disk.takePart(part, NO_LISTS).isLast; part++);
    const pages = disk.frozen()
    this.taken = this.pageOf(0)
    const row = at.pageTable + this.taken * PageField.WORDS
    assert.ok(this.h.world.store[row + PageField.STATE]! & PageState.FROZEN)
    this.endWrite = () => {
      disk.settle(pages)
      files.w[Head.COMMITTING] = 0
    }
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
  /** The bytes of the page at `index` up to the end of the file. */
  bytesAt(index: number, { at, store }: Pick<World, "at" | "store"> = this.h.world): Uint8Array {
    return bytesOf({ at, store }, this.pageOf(index)).subarray(0, this.inHome(index).length)
  }
  /** What a save puts there. */
  inHome(index: number): Uint8Array {
    return this.file.home.subarray(index * PAGE, Math.min((index + 1) * PAGE, this.size))
  }
  private get length(): number {
    const { at, store } = this.h.world
    const word = at.inode + this.inode * InodeField.WORDS + InodeField.SIZE
    return new Float64Array(store.buffer, store.byteOffset + word * WORD, 1)[0]!
  }
  /** The page of the file is as in the home, up to its last byte. */
  isSavedAt(index: number): void {
    const [got, want] = [this.bytesAt(index), this.inHome(index)]
    assert.ok(want.length > 0 && Buffer.compare(got, want) === 0, `page ${index} of the file`)
  }
  isSaved(): void {
    for (let index = 0; index < LIVE_PAGES; index++) this.isSavedAt(index)
    assert.equal(this.length, this.size, "the length of the file")
  }
  /** The disk still writes what was there when it began. */
  isKept(): readonly string[] {
    const isSame = new TextDecoder().decode(bytesOf(this.h.world, this.taken)) === OLD
    return this.taken > 0 && isSame ? [] : ["the page changed while the disk was writing it"]
  }
  ofFile(field: MemoryObject): number {
    return this.words[partAt(this.of(MemoryPart.OfFile)) + field]!
  }
  /** The words that a state of the tables names. */
  wordOf(field: MemoryPart): number {
    return partAt(this.part) + field
  }
  wordOfFile(field: MemoryObject): number {
    return partAt(this.of(MemoryPart.OfFile)) + field
  }
  wordInMemory(field: M): number {
    return this.memory + field
  }
  wordOfProcess(slot: number, field: P): number {
    return PROC_BASE + slot * P.WORDS + field
  }
  /** The words that change together when the thread goes in or out. */
  inTurn(turn: number, isIn: boolean): State["words"] {
    const isEven = turn % 2 === 0
    const side = isEven ? Side.Even : Side.Odd
    const count = this.wordInMemory(isEven ? M.In : M.InNext)
    return [
      [count, Number(isIn)],
      [this.wordOfProcess(this.runner, P.InTurn), isIn ? side : Side.Out],
    ]
  }
  get everybody(): readonly number[] {
    return Array.from({ length: this.h.world.at.processes }, (_, slot) => slot)
  }
  private get inode(): number {
    return this.ofFile(MemoryObject.File)
  }
  // How it ends

  /** Nobody uses the mapping any more, and each row of it is free again. */
  leave(fate: Fate, buried?: (m: this) => void): void {
    const { page } = this.file
    this.endWrite()
    this.makeRoom()
    if (this.busy === page.core.worker + 1) this.file.busy(Busy.Release, page)
    if (fate === Fate.ENDS) {
      page.core.bury(WORKER)
      buried?.(this)
    } else this.exit()
    for (const slot of [this.neighbour, this.sibling])
      if (slot >= 0) this.h.other.kernel.end(slot, 0)
    assert.equal(this.busy, FREE, "Busy of a program that is over")
    assert.equal(this.inMemory(M.In) | this.inMemory(M.InNext), 0, "a turn that nobody is in")
    assert.equal(this.inMemory(M.Maps) | this.inMemory(M.Torn), 0, "a memory without a program")
    this.sweep()
    for (let id = 1; id <= MAX_MEMORY_MAPS; id++)
      assert.equal(this.words[mapAt(id) + MemoryMap.Part], 0, `map ${id}`)
    for (let id = 1; id <= MAX_MEMORY_OBJECTS; id++)
      assert.equal(this.words[partAt(id) + MemoryObject.Kind], MemoryObjectKind.Free, `row ${id}`)
  }
  /** A save that found no room has lost nothing. It is made again now. */
  private makeRoom(): void {
    const { at, store } = this.h.world
    const volume = store[at.inode + this.inode * InodeField.WORDS + InodeField.VOLUME]!
    if (volume !== FIRST_VOLUME) store[mountRow(volume) + MountField.LIMIT]! += LIVE_PAGES
  }
  private exit(): void {
    assert.equal(this.busy, FREE, "Busy after the call was made again")
    // Of a torn memory nobody can leave a turn. The end of its program does that.
    if (!this.inMemory(M.Torn))
      assert.equal(
        this.unstopped.kernel.proc(this.task.slot, P.InTurn),
        Side.Out,
        "a turn after leaving it",
      )
    const { kernel } = this.unstopped
    if (this.child >= 0) kernel.end(this.child, 0)
    kernel.end(this.task.slot, 0)
  }
  private sweep(): void {
    for (let id = 1; id <= MAX_MEMORY_OBJECTS; id++)
      if (this.words[partAt(id) + MemoryPart.Kind] === MemoryObjectKind.Part) this.takeDown(id)
  }
  private takeDown(part: number): void {
    const state: PartState = this.words[partAt(part) + MemoryPart.State]!
    if (state !== PartState.Leaving) this.retire(part, state === PartState.Refused)
    for (const owner of [WORKER, OTHER])
      assert.equal(this.buffer(BufferAction.Drop, owner, this.file.page, part), 0)
    assert.equal(this.buffer(BufferAction.Free, 0, this.file.page, part), 0)
  }
  private retire(part: number, isRefused: boolean): void {
    const { file } = this
    const { page } = file
    const hold = (action: Busy): void =>
      assert.equal(page.calls.call("mapping_busy", page.caller, part, action), 0)
    // What a stopped save has left undone is still in the home.
    if (part === this.part && file.brings[0] !== 0n && !isRefused) {
      file.run(Pages.Save, page)
      this.isSaved()
    }
    if (!isRefused) hold(Busy.Take)
    assert.equal(page.calls.call("mapping_retire", page.caller, part, false), 1)
    if (!isRefused) hold(Busy.Release)
  }
  buffer(
    action: BufferAction,
    owner = 0,
    { calls, caller }: By = this.file.page,
    part = this.part,
  ): number {
    return calls.call("mapping_buffer", caller, part, action, owner)
  }
}
function bytesOf({ at, store }: Pick<World, "at" | "store">, page: number): Uint8Array {
  const words = store.subarray(at.page + page * PAGE_WORDS, at.page + (page + 1) * PAGE_WORDS)
  return new Uint8Array(words.buffer, words.byteOffset, words.byteLength)
}
