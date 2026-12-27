/** What a page has in the place of `page-core.ts` in a site that has the core in Rust. */
import { compileForLanes, loadModules } from "../../../kernel/core/load.ts"
import { PageInRust } from "../../../kernel/core/page-in-rust.ts"
import type { CoreSource } from "../../../kernel/core/source.ts"
import { fetchModule } from "../../../kernel/page/first-core.ts"
import { coreAt } from "./core-place.ts"
import type { pageCore as inTypeScript } from "./page-core.ts"

/** The test modules live beside the runtime's other files, even when the app supplies a folder. */
export const coreBeside = (forkTool?: () => string): CoreSource => ({
  addressOf: (file) => coreAt(file, forkTool?.()),
  getModule: fetchModule,
  loadModules,
  compileForLanes,
  PageInRust,
})

export const pageCore: typeof inTypeScript = { core: coreBeside() }
