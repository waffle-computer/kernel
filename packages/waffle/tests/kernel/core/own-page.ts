/** The page's own look at the files, in both versions, for the scripts of this folder. */
import { RustCore } from "../../../kernel/core/core.ts"
import { type Facts, factsAt } from "../../../kernel/core/facts-in-rust.ts"
import { PAGE_ITSELF, PageCore } from "../../../kernel/core/page.ts"
import { PageFilesInRust } from "../../../kernel/core/page-files-in-rust.ts"
import type { PageOwner } from "../../../kernel/core/page-in-rust.ts"
import { ActsAs, PathHow } from "../../../kernel/core/shared-numbers.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { pageFiles, type PageFiles } from "../../../kernel/page/page-files.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { ROOT_INO, type Stat as StoreStat } from "../../../kernel/tables/files.ts"
import { newWorker, type World } from "../world.ts"

const fail = (error: unknown): never => {
  throw error
}

export class OwnPage {
  readonly kernel: PageOwner
  readonly files: PageFiles
  readonly core: PageCore
  readonly rust: PageFilesInRust
  /** `step` runs at every step of what the page does. */
  constructor(
    readonly world: World,
    step?: () => void,
    lastCalls = new LastCalls(0),
  ) {
    const own = newWorker(world.kernel.memory, world.at, PAGE_OWNER, world.tasks, step)
    const { kernel } = own
    this.kernel = kernel
    kernel.mutex.mayPark = own.files.lock.mayPark = false
    const { core } = kernel
    if (!(core instanceof RustCore)) throw new Error("the test page needs the Rust core")
    this.core = new PageCore(kernel, core.modules, fail, () => core)
    this.rust = new PageFilesInRust(this.core)
    this.files = pageFiles(kernel.memory, world.at, lastCalls, this.rust)
  }
  /** All that is known of a file, also when its contents changed last. `FilesInRust.stat` leaves that out. */
  factsOf(path: string): StoreStat {
    const moved = this.files.w[Head.MOVED]!
    const rooted = { how: PathHow.IS_ROOTED, moved }
    let told: Facts | number | undefined
    this.core.make(
      PAGE_ITSELF,
      (_, core, process) => {
        told = factsAt(core, core.caller(process), path)
        return 0
      },
      { acts: ActsAs.Itself, from: ROOT_INO, rooted },
    )
    if (typeof told !== "object") throw new Error(`no look at ${path}: ${told}`)
    if (!told.stat) throw new Error(`${path} isn't there`)
    return told.stat
  }
}
