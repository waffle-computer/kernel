/** What a page has in the place of `page-core.ts` in a site that has the core in Rust. */
import { sourceOf } from "../core/source.ts"
import type { pageCore as inTypeScript } from "./page-core.ts"

/** Where the site has it. `runner/sites.ts` writes that in when it builds the page. */
declare const CORE_PLACE: string

export const pageCore: typeof inTypeScript = {
  core: sourceOf(async (file) => (await fetch(`${CORE_PLACE}/${file}`)).arrayBuffer()),
}
