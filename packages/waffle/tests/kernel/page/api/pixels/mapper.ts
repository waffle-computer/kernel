/** A program that has mapped a part of a file, so the newest bytes of that part are in a memory beside the store. */
import { MappingCalls, Busy, Pages, PartState } from "../../../../../kernel/shared-memory/calls.ts"
import type { FromPage, Recipient } from "../../../../../kernel/shared-memory/delivery/mail.ts"
import type { PageBuffers } from "../../../../../kernel/shared-memory/delivery/page.ts"
import { WorkerBuffers } from "../../../../../kernel/shared-memory/delivery/worker.ts"
import { dataBytes } from "../../../../../kernel/shared-memory/home.ts"
import { PageProgress, PageTransfer } from "../../../../../kernel/shared-memory/pages/transfer.ts"
import { Answer, RustCore } from "../../../core.ts"
import { type Task } from "../../../../../kernel/worker/task/task.ts"
import { Operation, PAGE, PAGES, PROT } from "../../../core/mapping-fixture.ts"
import { giveMemory } from "../../../given-memory.ts"
import type { Beside } from "../../beside.ts"

export { PAGE }
interface Admission {
  mapping_begin(caller: number, op: number, fd: number, from: bigint, ...args: number[]): number
  mapping_finish(
    caller: number,
    map: number,
    previous: number,
    op: number,
    prot: number,
    commit: boolean,
  ): number
}
const hasAdmission = (calls: WebAssembly.Exports): calls is WebAssembly.Exports & Admission =>
  typeof calls.mapping_begin === "function" && typeof calls.mapping_finish === "function"

/** One whole page of WebAssembly out of a file. */
export class Mapped {
  constructor(
    private readonly calls: MappingCalls,
    private readonly caller: number,
    readonly part: number,
    /** What every program that has mapped it has published. */
    readonly home: Uint8Array,
  ) {}
  take(): void {
    this.busy(Busy.Take)
  }
  release(): void {
    this.busy(Busy.Release)
  }
  private busy(action: Busy): void {
    const answer = this.calls.call("mapping_busy", this.caller, this.part, action)
    if (answer !== Answer.DONE) throw new Error(`Busy: ${answer}`)
  }
}

export class Mapper {
  private hasEnded = false
  readonly errors: unknown[] = []
  private buffers: PageBuffers | undefined
  private made: { readonly task: Task; readonly local: WorkerBuffers } | undefined

  constructor(private readonly beside: Beside) {}

  /** The Worker of all programs beside the page. */
  readonly recipient: Recipient = {
    number: 6,
    worker: { postMessage: (message: FromPage) => this.made?.local.receive(message) },
  }
  /** Its Worker has ended, so nobody delivers anything to it. */
  get isGone(): boolean {
    return this.hasEnded
  }
  end(): void {
    this.hasEnded = true
  }
  serve(buffers: PageBuffers): void {
    this.buffers = buffers
  }
  /** The process that maps. It has the files that it opens. */
  get task(): Task {
    return this.begun.task
  }
  private get core(): RustCore {
    const { core } = this.beside.world.kernel
    if (!(core instanceof RustCore)) throw new Error("no program can map a file without Rust")
    return core
  }
  private get begun() {
    if (this.made) return this.made
    const { core, beside, recipient, buffers } = this
    if (!buffers) throw new Error("nobody delivers memory")
    if (core.worker !== recipient.number) throw new Error("the programs have another Worker")
    const task = beside.newProcess()
    core.setMemoryPages(giveMemory(beside.world.kernel, task.slot, PAGES, PAGES), PAGES)
    const local = new WorkerBuffers(core, (message) => buffers.receive(recipient, message))
    this.made = { task, local }
    return this.made
  }

  /** Maps the page of WebAssembly at `offset`, which has to be in memory, and brings its bytes to where programs share them. */
  async map(fd: number, offset: number): Promise<Mapped> {
    const { task, local } = this.begun
    const { core } = this
    const { kernel } = core
    if (!hasAdmission(kernel)) throw new Error("the core can't map")
    const calls = new MappingCalls(core)
    const caller = core.caller(task.slot)
    const place = [PAGE, PROT, 0, 0, PAGE, PAGE * 2, PAGE] as const
    const map = kernel.mapping_begin(caller, Operation.Map, fd, BigInt(offset), ...place)
    if (map <= 0 || calls.call("mapping_copy", caller, 0) !== map)
      throw new Error(`the file was not mapped: ${map}`)
    const { part } = calls.map()
    const errno = await local.request(part)
    const buffer = local.get(part)
    if (errno !== Answer.DONE || !buffer) throw new Error(`no memory for the part: ${errno}`)
    this.load(calls, caller, part, buffer)
    const mapped = new Mapped(calls, caller, part, new Uint8Array(buffer, 0, dataBytes(buffer)))
    // No program runs here, so its own copy of the bytes has nothing to be filled with.
    mapped.take()
    const filled = calls.call("mapping_fill", caller, map)
    mapped.release()
    if (filled !== Answer.DONE) throw new Error(`the copy was not filled: ${filled}`)
    const committed = kernel.mapping_finish(caller, map, 0, Operation.Map, PROT, true)
    if (committed !== Answer.DONE) throw new Error(`the mapping has failed: ${committed}`)
    return mapped
  }
  private load(calls: MappingCalls, caller: number, part: number, buffer: SharedArrayBuffer): void {
    const pass = new PageTransfer({
      calls,
      caller,
      part,
      buffer,
      action: Pages.Load,
      current: () => buffer,
      capture: () => {
        throw new Error("a page of the file is only on the disk")
      },
    })
    let result = pass.step()
    while (result === PageProgress.More) result = pass.step()
    const state = calls.call("mapping_part", caller, part)
    if (result !== Answer.DONE || state !== PartState.Full) throw new Error("the part is not full")
  }
}
