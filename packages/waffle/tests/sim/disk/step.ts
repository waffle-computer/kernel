/** A short write can always make progress with one sixteenth of the cache, up to the limit in the layout. */
import { WRITE_PAGES } from "../../../kernel/core-ts/files/src/shared/layout.ts"

const CACHE_SHARE = 16
export const stepPages = ({ pages }: { readonly pages: number }): number =>
  Math.min(WRITE_PAGES, Math.floor(pages / CACHE_SHARE))
