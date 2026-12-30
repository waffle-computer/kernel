/**
 * The one reader of pixels that a page has. The page's own calls and its local listeners share its numbers, so whoever needs it
 * first loads it for all.
 */
import { memoizeLoad } from "../../../../core/control/memoize-load.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import { loadScript } from "../../runtime-files.ts"
import type { Page } from "../page.ts"
import type { PixelReads } from "./handles.ts"

type Download = () => Promise<Pick<typeof import("./start.ts"), "openPixels">>
const download: Download = () => import("./start.ts")

export class PixelRegistry {
  private reads: PixelReads | undefined
  private readonly open: () => Promise<PixelReads>

  constructor(
    private readonly page: Page,
    get = download,
  ) {
    const { ending, started } = page
    // A download that failed is asked for again. A start that failed says why to each call, as it does to those about files.
    this.open = memoizeLoad(async () => {
      await unlessAborted(started, ending.signal)
      const { openPixels } = await loadScript(get, import.meta.url, { signal: ending.signal })
      // A reader that comes after the end has nobody to close its files.
      ending.mustGoOn()
      return (this.reads = openPixels(page))
    })
  }
  /** Undefined until the page has started and somebody has loaded it. No number can be in use before. */
  get loaded(): PixelReads | undefined {
    return this.reads
  }
  readonly load = async (): Promise<PixelReads> => {
    this.page.ending.mustGoOn()
    return this.open()
  }
}

const registries = new WeakMap<Page, PixelRegistry>()

export function pixelsFor(page: Page): PixelRegistry {
  const known = registries.get(page)
  if (known) return known
  const made = new PixelRegistry(page)
  registries.set(page, made)
  return made
}
