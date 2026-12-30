import { endLeft, type Note, type Seat } from "../../kernel/abi/placement.ts"
import type { Task } from "../../kernel/worker/task/task.ts"

/**
 * What a test throws where a thread would sleep. For the test the call is over, but the thread still waits: what the call has noted
 * stays, as it would in a sleep. An exception of the program itself would end that too. `over` gives the seat to the next call.
 */
export class StillWaits extends Error {
  private readonly notes: readonly Note[]
  constructor(private readonly seat: Seat<Task>) {
    super("the call has to wait")
    this.notes = seat.notes.splice(0)
  }
  over(): void {
    this.seat.notes.push(...this.notes)
  }
}
/** While the call of this seat waits, a signal handler runs and jumps out of it, as with `siglongjmp`. The program goes on. */
export function jumpOut(seat: Seat<Task>): void {
  for (const note of seat.notes) note.putAside()
  endLeft(seat)
}
