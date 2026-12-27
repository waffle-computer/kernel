/** Where a site has the core in Rust. `runner/sites.ts` writes that in when it builds one that has it. */
declare const CORE_PLACE: string | undefined

export const hasCore = typeof CORE_PLACE !== "undefined"
/** Beside the page, or beside the runtime's other files when one of those is given. */
export const coreAt = (file: string, beside?: string): string =>
  beside === undefined
    ? new URL(`${CORE_PLACE}/${file}`, document.baseURI).href
    : new URL(`.${CORE_PLACE}/${file}`, beside).href
