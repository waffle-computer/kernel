/** The process that owns the page's pipes and starts its programs. Each change takes its lock in Rust. */
import { WaitEvent, WaitFor } from "../core-ts/combined/kernel/kernel.ts"
import { USER, WOULD_BLOCK } from "../core-ts/combined/kernel/layout.ts"
import { EventsInRust } from "./events-in-rust.ts"
import type { PipePair } from "./host-calls.ts"
import type { PageCore } from "./page.ts"
import { PipesInRust } from "./pipes-in-rust.ts"
import { InputDemand, WaitHow } from "./shared-numbers.ts"
import { required, StartingInRust } from "./starting-in-rust.ts"

const WAIT_FOR_EXIT = WaitEvent.Ended << WaitHow.EVENTS_SHIFT

export class ProcessInRust {
  private readonly pipes: PipesInRust
  private readonly events: EventsInRust

  private constructor(
    private readonly core: PageCore,
    readonly slot: number,
  ) {
    this.pipes = new PipesInRust(core, slot)
    this.events = new EventsInRust(core, slot)
  }
  static open(core: PageCore): ProcessInRust | number {
    const slot = required(core, "create page process", (rust) => rust.createHost(USER, USER))
    return slot < 0 ? slot : new ProcessInRust(core, slot)
  }
  settleIn(): number {
    return required(this.core, "open process root", (rust) => rust.settleIn(this.slot))
  }
  starting(request: Uint8Array, first: boolean): StartingInRust {
    return new StartingInRust(this.core, this.slot, request, first)
  }
  makePipes(count: number, deferred: boolean): readonly PipePair[] | number {
    return required(this.core, "make pipes", (rust) => rust.pipes(this.slot, count, deferred))
  }
  inputWanted(fd: number): boolean | typeof WOULD_BLOCK {
    const demand = required(this.core, "check input demand", (rust) =>
      rust.inputDemand(this.slot, fd),
    )
    switch (demand) {
      case InputDemand.Gone:
        return false
      case InputDemand.Waiting:
        return WOULD_BLOCK
      case InputDemand.Wanted:
        return true
      default:
        throw new RangeError(`Invalid input demand ${demand}`)
    }
  }
  read(fd: number, most: number): Uint8Array<ArrayBuffer> | number {
    return required(this.core, "read pipe", () => this.pipes.read(fd, most))
  }
  write(fd: number, bytes: Uint8Array): number {
    return required(this.core, "write pipe", () => this.pipes.write(fd, bytes))
  }
  readersGone(fd: number, now: boolean): number {
    return required(this.core, "poll pipe", () => this.events.hasEnded(fd, now))
  }
  close(fd: number): number {
    return required(this.core, "close descriptor", (rust) => rust.close(this.slot, fd))
  }
  signalGroup(group: number, signal: number): number {
    return required(this.core, "signal group", (rust) => rust.signalGroup(group, signal))
  }
  endApp(app: number, signal: number): number {
    return required(this.core, "signal program tree", (rust) => rust.endApp(app, signal))
  }
  appCount(app: number): number {
    return required(this.core, "count program tree", (rust) => rust.appCount(app))
  }
  /** Nothing to collect yet. The process's wake word tells the page when to come back. */
  collect(ended: Int32Array): boolean {
    const { answer, value, status } = required(this.core, "wait for program", (rust) =>
      rust.wait(this.slot, WaitFor.Any, 0, WAIT_FOR_EXIT),
    )
    if (answer < 0 || value === 0) return false
    ended[0] = value
    ended[1] = status
    return true
  }
  endPrograms(): void {
    required(this.core, "end all programs", (rust) => rust.endEverybody())
  }
  end(): void {
    const unplaced = required(this.core, "end page process", (rust) => rust.end(this.slot, 0))
    if (unplaced) this.core.kernel.demandWorker()
  }
}
