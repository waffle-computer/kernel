/** What a Worker does with files beside its changes, with the kernel's core in Rust. A process of its own makes the calls of a program. */
import type { WorkerInRust } from "../../../kernel/core/host/worker-in-rust.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { Access, Errno, MAX_FILES } from "../../../kernel/tables/layout.ts"
import { HandleField as H } from "../../../kernel/tables/store.ts"
import { nextTurn } from "../../../kernel/tables/sleep.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { AT } from "../lock/tables.ts"
import { CONTENTS, MISSING, NAMELESS, PROGRAM, type WorkerFiles } from "../lock/lives/files.ts"
import type { WasmContext } from "../threads.ts"
import { type Look, lookInRust, offeredBy } from "./core.ts"
import { ProgramInRust, stagePath } from "./program.ts"
import { type Removes, removesOf } from "./removes.ts"

/** Everybody may execute it, so that a Worker can have it open as a program. */
const OPENS = {
  flags: Open.CREAT,
  access: Access.Read | Access.Write,
  follow: true,
  fdFlags: 0,
  mode: 0o700,
} as const
const NO_ROOM: ReadonlySet<number> = new Set([-Errno.NOSPC, -Errno.NFILE])

function mustWork(answer: number | undefined): number {
  if (answer === undefined || answer < 0) throw new Error(`refused with ${answer}`)
  return answer
}
/** Whether there was no room for it, which is no fault. Whoever ended in the middle may still have some. */
function isFull(answer: number | undefined): boolean {
  if (answer !== undefined && NO_ROOM.has(answer)) return true
  mustWork(answer)
  return false
}
/** Nobody has changed the program of its second thread. */
const NO_VERSION = 0n
/** A process, and what opens its files. */
interface Host {
  readonly slot: number
  readonly program: ProgramInRust
}
export class FilesInRust implements WorkerFiles {
  private readonly core: HostCalls
  private readonly removes: Removes
  private readonly look: Look
  private host: Host | undefined
  /**
   * What it still has to close, as far as it knows: a call that breaks down after its change doesn't say what it has opened. Each stays
   * here until the call that closes it is over. If that one breaks down, `closeKept` finds out whether it was closed.
   */
  private readonly nameless = new Set<number>()
  private readonly descriptors = new Set<number>()
  constructor(
    private readonly kernel: WorkerInRust,
    wasm: WasmContext,
  ) {
    this.core = kernel.changes
    this.removes = removesOf(offeredBy(this.core), wasm.memory)
    this.look = lookInRust(kernel, wasm)
  }
  private get own(): Host {
    if (this.host) return this.host
    const slot = mustWork(this.core.createHost())
    // It never runs. A call keeps its file between two steps only when another thread could close that.
    mustWork(this.core.spawnThread(slot, 0, 0, NO_VERSION))
    this.host = { slot, program: new ProgramInRust(this.kernel, slot) }
    return this.host
  }
  private forget(handle: number): void {
    mustWork(this.core.forgetProgram(this.own.slot, handle))
    this.nameless.delete(handle)
  }
  private close(fd: number): void {
    mustWork(this.core.close(this.own.slot, fd))
    this.descriptors.delete(fd)
  }
  /** Somebody else may have this number by now. Whoever opens a handle notes that in several steps, so only the lock tells. */
  private hasOpen(handle: number): boolean {
    const words = this.look(AT.base + AT.handle + handle * H.WORDS, H.WORDS)
    // The number of a row and one more. The rows of Workers come after those of open files.
    return words[H.INODE] !== 0 && words[H.OWNER] === MAX_FILES + this.kernel.worker + 1
  }
  /** After a call that broke down while it closed this. */
  private closeAgain(fd: number): void {
    const answer = this.core.close(this.own.slot, fd)
    if (answer !== -Errno.BADF) mustWork(answer)
    this.descriptors.delete(fd)
  }
  private remove(path: string): void {
    const { core, kernel, removes } = this
    const caller = core.caller(this.own.slot)
    for (;;) {
      const answer = removes(caller, stagePath(core, path), core.stage.byteOffset)
      if (answer === Answer.DONE) return
      // Its process may have no files any more because this Worker has to stop.
      kernel.heed()
      if (answer !== Answer.BUSY) throw new Error(`${path} keeps its name: ${answer}`)
      kernel.awaitLock()
    }
  }

  openNameless(me: number): readonly number[] {
    const handles: number[] = []
    for (let i = 0; i < NAMELESS; i++) {
      const handle = this.openOne(`/${me}-${i}`)
      if (isFull(handle)) break
      handles.push(handle)
    }
    return handles
  }
  private openOne(path: string): number {
    const { slot, program } = this.own
    const fd = this.core.open(slot, path, OPENS, new Unfinished(slot))
    if (isFull(fd)) return fd!
    this.descriptors.add(fd!)
    const handle = program.openProgram(path)
    if (!isFull(handle)) this.nameless.add(handle)
    this.remove(path)
    const written = program.write(fd!, CONTENTS, 0)
    program.endWrite()
    if (!isFull(written)) mustWork(program.empty(fd!))
    this.close(fd!)
    return handle
  }
  /** `change` closes what `openNameless` has opened. What nobody has open any more is freed in steps after it. */
  closeIn(change: () => void): void {
    change()
    this.nameless.clear()
    while (this.core.reapStep()) {}
  }
  async openAndClose(): Promise<void> {
    await this.loadProgram(false)
    await this.loadProgram(true)
  }
  private async loadProgram(ahead: boolean): Promise<void> {
    const { program } = this.own
    const handle = program.openProgram(PROGRAM, ahead)
    if (ahead && handle === -Errno.AGAIN) return
    if (isFull(handle)) return
    // A call that broke down may have closed one with this number, and `closeKept` hasn't looked since. This one is still in use.
    this.nameless.delete(handle)
    const checked = program.openedProgram(handle, ahead)
    if (checked === handle) await nextTurn()
    else if (!ahead || checked !== -Errno.AGAIN) throw new Error("an open program is not there")
    if (ahead) return this.core.forgetAhead(handle, this.kernel.mutex)
    this.forget(handle)
  }
  async seek(): Promise<void> {
    const found = this.own.program.openProgram(MISSING)
    if (found !== -Errno.NOENT) throw new Error(`${MISSING} is there: ${found}`)
  }
  /** After a call that broke down. */
  closeKept(): void {
    const { core, host, nameless, descriptors } = this
    if (!host) return
    if (!core.releaseFiles(host.slot)) throw new Error("the files of a call stay open")
    for (const handle of Array.from(nameless)) {
      if (this.hasOpen(handle)) this.forget(handle)
      nameless.delete(handle)
    }
    for (const fd of Array.from(descriptors)) this.closeAgain(fd)
  }
}
