/** The page's own look at the files, in both versions, for the scripts of this folder. */
import type { RustCore } from "../../../kernel/core/core.ts"
import { type Facts, factsAt } from "../../../kernel/core/facts-in-rust.ts"
import { PAGE_ITSELF, PageCore } from "../../../kernel/core/page.ts"
import { PageFilesInRust } from "../../../kernel/core/page-files-in-rust.ts"
import { ActsAs, PathHow } from "../../../kernel/core/shared-numbers.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { ROOT_INO, type Stat as StoreStat } from "../../../kernel/tables/files.ts"
import { newWorker, type World } from "../world.ts"

const fail = (error: unknown): never => {
  throw error
}

/** The other Worker may run immediately before a hold, as well as between the core's steps. */
class FilesOfPage extends PageFiles {
  beforeHold: (() => void) | undefined
  override begin(): void {
    this.beforeHold?.()
    super.begin()
  }
}

export class OwnPage {
  readonly files: FilesOfPage
  readonly core: PageCore
  readonly rust: PageFilesInRust
  /** `step` runs at every step of what the page does. */
  constructor(
    readonly world: World,
    step?: () => void,
  ) {
    const own = newWorker(world.kernel.memory, world.at, PAGE_OWNER, world.tasks, step)
    const { kernel } = own
    kernel.mutex.mayPark = own.files.lock.mayPark = false
    const core = kernel.core as RustCore
    this.core = new PageCore(kernel, core.modules, fail, () => core)
    this.rust = new PageFilesInRust(this.core)
    this.files = new FilesOfPage(kernel.memory, world.at, new LastCalls(0), this.rust)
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
