/** The core of a page with its calls by what they are about, so that whoever has it needs no other code. */
import { EventsInRust } from "./events-in-rust.ts"
import { PageCore } from "./page.ts"
import { PageFilesInRust } from "./page-files-in-rust.ts"
import { PipesInRust } from "./pipes-in-rust.ts"
import { QuestionsInRust } from "./questions-in-rust.ts"
import { SocketsInRust } from "./sockets-in-rust.ts"
import { TerminalsInRust } from "./terminals-in-rust.ts"
import { WatchesInRust } from "./watches-in-rust.ts"
import type { Sockets } from "../core-ts/terminals/kernel/sockets.ts"
import type { Terminals } from "../core-ts/terminals/kernel/tty.ts"

export class PageInRust extends PageCore {
  readonly files = new PageFilesInRust(this)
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
  /** Of the process that has the descriptors. `known` are the same tables. */
  socketsOf(slot: number, known: Sockets): SocketsInRust {
    return new SocketsInRust(this, slot, known)
  }
  /** `inTypeScript` makes what can't be made here at the moment. */
  terminalsOf(inTypeScript: Terminals): TerminalsInRust {
    return new TerminalsInRust(this, inTypeScript)
  }
}
