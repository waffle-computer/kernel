/** A Worker's view of the program that it is starting. A missing Rust answer must not open or close it in TypeScript. */
import type { HostCalls } from "../../kernel/core/host-calls.ts"
import {
  type CombinedCalls,
  NO_THREAD,
  type ProgramFacts,
  ProgramFiles,
  type Task,
  Unfinished,
} from "./core.ts"

function answered<T>(answer: T | undefined, what: string): T {
  if (answer === undefined) throw new Error(`the host did not ${what}`)
  return answer
}

function opened(answer: ProgramFacts | number | undefined): ProgramFacts | number {
  const facts = answered(answer, "open the program")
  if (typeof facts === "number" && facts < 0) return facts
  if (typeof facts === "number" || !(facts.handle > 0)) throw new Error("no program handle")
  return facts
}

/** A Worker opening an ordinary file for itself has no thread or process. */
export function openForWorker(host: HostCalls, path: string): ProgramFacts | number {
  return opened(host.openProgram(NO_THREAD, path, new Unfinished(NO_THREAD)))
}

/** StoredContents needs a ProgramFiles. Only the comparison implementation uses its local operations. */
class InRust extends ProgramFiles {
  constructor(calls: CombinedCalls, private readonly host: HostCalls) {
    super(calls)
  }
  override find(task: Task, path: string, by: Unfinished): ProgramFacts | number {
    return answered(this.host.findProgram(task.slot, path, by), "find the program")
  }
  override open(task: Task, path: string, by: Unfinished): ProgramFacts | number {
    return opened(this.host.openProgram(task.slot, path, by))
  }
  override now(slot: number, handle: number): ProgramFacts | number {
    return answered(this.host.openedProgram(slot, handle), "look at the open program")
  }
  override read(slot: number, handle: number, into: Uint8Array, at: number, by: Unfinished): number {
    const count = answered(this.host.readProgram(slot, handle, into, at, by), "read the program")
    if (count > into.length) throw new Error(`read ${count} bytes into ${into.length}`)
    return count
  }
  override bring(handle: number, by: Unfinished): number {
    return this.read(by.waiter, handle, new Uint8Array(), 0, by)
  }
  override keep(slot: number, handle: number): number {
    return answered(this.host.keepProgram(slot, handle), "keep the program")
  }
  override close(slot: number, handle: number): void {
    const result = answered(this.host.forgetProgram(slot, handle), "close the program")
    if (result !== 0) throw new Error(`closing program ${handle}: ${result}`)
  }
}

export function programFilesFor(calls: CombinedCalls): ProgramFiles {
  const { core } = calls.kernel
  return core ? new InRust(calls, core) : new ProgramFiles(calls)
}
