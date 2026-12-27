/** The core of a page with its calls by what they are about, so that whoever has it needs no other code. */
import { EventsInRust } from "./events-in-rust.ts"
import { LocksInRust } from "./locks-in-rust.ts"
import { PageCore } from "./page.ts"
import { PageFilesInRust } from "./page-files-in-rust.ts"
import { ProcessInRust } from "./process-in-rust.ts"
import { PipesInRust } from "./pipes-in-rust.ts"
import { QuestionsInRust } from "./questions-in-rust.ts"
import { SocketsInRust } from "./sockets-in-rust.ts"
import { TerminalsInRust } from "./terminals-in-rust.ts"
import { WatchesInRust } from "./watches-in-rust.ts"

export class PageInRust extends PageCore {
  readonly files = new PageFilesInRust(this)
  readonly locks = new LocksInRust(this)
  readonly questions = new QuestionsInRust(this)
  readonly watches = new WatchesInRust(this)
  /** Of the process that has the descriptors. */
  pipesOf(slot: number): PipesInRust {
    return new PipesInRust(this, slot)
  }
  /** Of the process that has the descriptors. */
  eventsOf(slot: number): EventsInRust {
    return new EventsInRust(this, slot)
  }
  /** Of the process that has the descriptors. */
  socketsOf(slot: number): SocketsInRust {
    return new SocketsInRust(this, slot)
  }
  openProcess(): ProcessInRust | number {
    return ProcessInRust.open(this)
  }
  readonly terminals = new TerminalsInRust(this)
}
