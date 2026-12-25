/** The page's own look at the files, in both versions, for the scripts of this folder. */
import type { RustCore } from "../../../kernel/core/core.ts"
import { FilesInRust } from "../../../kernel/core/files-in-rust.ts"
import { PageCore } from "../../../kernel/core/page.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import { PAGE_OWNER } from "../core.ts"
import { newWorker, type World } from "../world.ts"

const fail = (error: unknown): never => {
  throw error
}

export class OwnPage {
  readonly files: PageFiles
  readonly core: PageCore
  readonly rust: FilesInRust
  /** `step` runs at every step of what the page does. */
  constructor(world: World, step?: () => void) {
    const own = newWorker(world.kernel.memory, world.at, PAGE_OWNER, world.tasks, step)
    const { kernel } = own
    kernel.mutex.mayPark = own.files.lock.mayPark = false
    const core = kernel.core as RustCore
    this.core = new PageCore(kernel, core.modules, fail, () => core)
    this.rust = new FilesInRust(this.core)
    this.files = new PageFiles(kernel.memory, world.at, new LastCalls(0), this.rust)
  }
}
