/** Where a site has the core in Rust. `runner/sites.ts` writes that in when it builds one that has it. */
declare const CORE_PLACE: string | undefined

export const hasCore = typeof CORE_PLACE !== "undefined"
export const coreAt = (file: string): string =>
  new URL(`${CORE_PLACE}/${file}`, document.baseURI).href
