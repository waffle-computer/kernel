/** The core of a page with its calls by what they are about, so that whoever has it needs no other code. */
import { FilesInRust } from "./files-in-rust.ts"
import { LocksInRust } from "./locks-in-rust.ts"
import { PageCore } from "./page.ts"
import { PipesInRust } from "./pipes-in-rust.ts"
import { SocketsInRust } from "./sockets-in-rust.ts"
import { TerminalsInRust } from "./terminals-in-rust.ts"
import type { Terminals } from "../core-ts/terminals/kernel/tty.ts"

export class PageInRust extends PageCore {
  readonly files = new FilesInRust(this)
  readonly locks = new LocksInRust(this)
  /** Of the process that has the descriptors. */
  pipesOf(slot: number): PipesInRust {
    return new PipesInRust(this, slot)
  }
  /** Of the process that has the descriptors. */
  socketsOf(slot: number): SocketsInRust {
    return new SocketsInRust(this, slot)
  }
  /** `inTypeScript` makes what can't be made here at the moment. */
  terminalsOf(inTypeScript: Terminals): TerminalsInRust {
    return new TerminalsInRust(this, inTypeScript)
  }
}
