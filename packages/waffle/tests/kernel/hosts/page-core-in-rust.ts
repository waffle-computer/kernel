/** What a page has in the place of `page-core.ts` in a site that has the core in Rust. */
import { loadModules } from "../../../kernel/core/load.ts"
import { PageInRust } from "../../../kernel/core/page-in-rust.ts"
import { fetchModule } from "../../../kernel/page/first-core.ts"
import { coreAt } from "./core-place.ts"
import type { pageCore as inTypeScript } from "./page-core.ts"

export const pageCore: typeof inTypeScript = {
  core: { addressOf: coreAt, getModule: fetchModule, loadModules, PageInRust },
}
