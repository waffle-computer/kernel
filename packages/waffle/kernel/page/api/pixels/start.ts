/** What `registry.ts` loads: the reader and how it opens a file by its name. */
import type { Page } from "../page.ts"
import { PixelReads } from "./handles.ts"
import { openPixelFile } from "./source.ts"

export const openPixels = (page: Page): PixelReads =>
  new PixelReads(page.ending, (path, signal) => openPixelFile(page, path, signal))

/** For a listener, which gets its files from messages and not by a name. */
export { retainPixelFile } from "./source.ts"
