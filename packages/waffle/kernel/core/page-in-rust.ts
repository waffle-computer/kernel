/** The core of a page with its calls by what they are about, so that whoever has it needs no other code. */
import { EventsInRust } from "./events-in-rust.ts"
import { PageCore } from "./page.ts"
import { PageFilesInRust } from "./page-files-in-rust.ts"
import { ProcessInRust } from "./process-in-rust.ts"
import { PipesInRust } from "./pipes-in-rust.ts"
import { SocketsInRust } from "./sockets-in-rust.ts"
import { TerminalsInRust } from "./terminals-in-rust.ts"
import { WatchesInRust } from "./watches-in-rust.ts"
import type { Kernel } from "../core.ts"
import { ring } from "../lane/layout.ts"
import { CommandReader } from "../tables/commands.ts"
import { PAGE_OWNER, W, WORKER_BASE } from "../tables/layout.ts"
import type { KernelLayout } from "../tables/memory.ts"
import type { BellOf } from "../tables/process.ts"
import { Scheduler } from "./host/scheduler.ts"
import { required } from "./starting-in-rust.ts"
import type { SocketRows } from "../sockets/listening.ts"

export type PageOwner = Kernel | RustPageOwner

/** Only the page can grant a Worker its birth stamp or revoke it. Its calls share the page's instance. */
export class RustPageOwner extends Scheduler {
  readonly commands = new CommandReader(this.words, this.at.processes)
  readonly page: PageInRust

  constructor(
    memory: SharedArrayBuffer,
    at: KernelLayout,
    bell: BellOf | undefined,
    make: (owner: Scheduler) => PageInRust,
  ) {
    super(memory, at, PAGE_OWNER, bell)
    this.mutex.mayPark = false
    this.pageCore = this.page = make(this)
  }

  allow(worker: number, birth: number): void {
    this.page.withoutLock.allow(worker, birth)
  }
  retire(worker: number, stamp: number): boolean {
    return required(this.page, "retire Worker", (rust) => rust.endResting(worker, stamp))
  }
  dismissAll(): void {
    required(this.page, "dismiss Workers", (rust) => rust.dismissAll())
  }
  wakeProcess(slot: number): void {
    this.page.withoutLock.wakeProcess(slot)
  }
  /** A lane also waits at its bell, including before it can run its first program. */
  wakeWorker(worker: number): void {
    const at = WORKER_BASE + worker * W.WORDS + W.Wake
    Atomics.add(this.words, at, 1)
    if (worker === this.bell?.worker) return ring(this.bell.words)
    Atomics.notify(this.words, at)
  }

  end(slot: number, status: number): void {
    const unplaced = required(this.page, "end process", (rust) => rust.end(slot, status))
    if (unplaced) this.demandWorker()
  }
  close(slot: number, fd: number): number {
    return required(this.page, "close descriptor", (rust) => rust.close(slot, fd))
  }
  forceStop(): void {
    required(this.page, "stop the system", (rust) => rust.forceStop())
  }
  endEverybody(): void {
    required(this.page, "end all programs", (rust) => rust.endEverybody())
  }
}

export class PageInRust extends PageCore {
  /** The comparison build has no imports of this implementation. */
  static readonly Owner = RustPageOwner
  readonly files = new PageFilesInRust(this)
  readonly questions = this.files.questions
  readonly watches = new WatchesInRust(this)
  /** Of the process that has the descriptors. */
  pipesOf(slot: number): PipesInRust {
    return new PipesInRust(this, slot)
  }
  /** Of the process that has the descriptors. */
  eventsOf(slot: number): EventsInRust {
    return new EventsInRust(this, slot)
  }
  /** Of the process that has the descriptors. `known` are the same tables. */
  socketsOf(slot: number, known: SocketRows): SocketsInRust {
    return new SocketsInRust(this, slot, known)
  }
  openProcess(): ProcessInRust | number {
    return ProcessInRust.open(this)
  }
  readonly terminals = new TerminalsInRust(this)
}
