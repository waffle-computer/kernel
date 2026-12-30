/** The calls of one process by the names of their imports, for those that `callers.ts` has no name for. */
import { failureOf } from "../../../kernel/lane/shapes.ts"
import { type Given, importOf, Program } from "../compare/program.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { World } from "../world.ts"

/** What `fd_flock` does. */
export enum Flock {
  SHARED = 1,
  EXCLUSIVE = 2,
  NONBLOCK = 4,
  UNLOCK = 8,
}
/** What `fd_lock` does with a lock of the process. */
export enum Command {
  GET = 0,
  SET = 1,
  SET_WAIT = 2,
}

export class ProgramCalls {
  private readonly program: Program
  constructor(
    private readonly world: World,
    readonly task: Task,
  ) {
    this.program = new Program(world, false)
  }
  /** What a call answers: 0 or a number that was asked for, and a negative errno. */
  call(name: string, ...given: readonly Given[]): number {
    const { seat } = this.world
    const { proc } = seat
    try {
      const answer = this.program.as(this.task).call(name, ...given)
      if (typeof answer !== "number") throw new Error(`${name} doesn't return: it ${answer}`)
      return failureOf(importOf(name).full, 1) < 0 ? answer : 0 - answer
    } finally {
      seat.proc = proc
    }
  }
  /** The first `length` bytes of what the last call has written. `which` counts its results. */
  result(length: number, which = 0): Uint8Array<ArrayBuffer> {
    const at = this.program.outs[which]!
    return new Uint8Array(this.program.bytes.slice(at, at + length))
  }
  /** A word that the last call has written. */
  word(which = 0): number {
    return new DataView(this.result(4, which).buffer).getInt32(0, true)
  }
}
