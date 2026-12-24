/** The kernel's core that a page gets. `runner/sites.ts` says which when it builds the page. */
import type { SystemOptions } from "../../../kernel/page/system.ts"

/** Where the site has the core in Rust. Without it the page gets the one in TypeScript. */
declare const CORE_PLACE: string | undefined
const place = typeof CORE_PLACE === "undefined" ? undefined : CORE_PLACE

export const pageCore: Pick<SystemOptions, "core"> =
  place === undefined
    ? {}
    : { core: async (file) => (await fetch(`${place}/${file}`)).arrayBuffer() }
