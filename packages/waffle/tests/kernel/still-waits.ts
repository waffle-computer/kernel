import type { Note, Seat } from "../../kernel/abi/placement.ts"
import type { Task } from "./core.ts"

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
