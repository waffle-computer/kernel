/** What a page has in the place of `page-core.ts` in a site that has the core in Rust. */
import { sourceOf } from "../core/source.ts"
import type { pageCore as inTypeScript } from "./page-core.ts"

/** Where the site has it. `runner/sites.ts` writes that in when it builds the page. */
declare const CORE_PLACE: string

/** The test modules live beside the runtime's other files, even when the app supplies a folder. */
export const coreBeside = (forkTool?: () => string) =>
  sourceOf(async (file) => {
    const path = `${CORE_PLACE}/${file}`
    const url = forkTool ? new URL(`.${path}`, forkTool()) : path
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${response.url}: ${response.status}`)
    return response.arrayBuffer()
  })

export const pageCore: typeof inTypeScript = { core: coreBeside() }
