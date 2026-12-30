/**
 * The page's calls whose code no first prompt needs: those about files, and whatever installs and loads programs. They are one
 * piece. It begins to load when a program has first said something, because all that a prompt needs is there by then. A call that
 * comes earlier begins it, and one that comes while it loads waits for it.
 */
import { memoizeLoad } from "../../../core/control/memoize-load.ts"
import type { Ending } from "../own/ending.ts"
import { loadScript } from "../runtime-files.ts"
import type { StartLimit } from "../start-limit.ts"
import type { FileCalls } from "./files/calls.ts"
import { ComingCalls } from "./files/coming.ts"
import type { Life, Page, Started } from "./page.ts"

export type LaterCode = typeof import("./later/code.ts")
export type Download = () => Promise<LaterCode>
const download: Download = () => import("./later/code.ts")
/** What this needs of its page. */
interface Surroundings extends Pick<Page, "ending" | "supplies"> {
  readonly life: Pick<Life, "ownership">
}

export class Later {
  /** One that failed is asked for again. A server that doesn't answer holds no call up for good. */
  readonly code: () => Promise<LaterCode>
  /** For all groups the same, because it lets those who use whole files in one after another. */
  readonly files: () => Promise<FileCalls>
  /** The page's own calls. */
  readonly calls: ComingCalls
  private readonly ending: Pick<Ending, "hasBegun">

  constructor(
    started: Promise<Started>,
    { ending, life, supplies }: Surroundings,
    get = download,
    startLimit?: StartLimit,
  ) {
    this.ending = ending
    this.code = memoizeLoad(() =>
      loadScript(get, import.meta.url, { signal: this.calls.signal, startLimit }),
    )
    this.files = memoizeLoad(async () => {
      const [all, { FileCalls }] = await Promise.all([started, this.code()])
      return new FileCalls(all, supplies, life.ownership.lost)
    })
    this.calls = new ComingCalls(this.files)
    started.then(({ process }) => process.spoken.then(this.prepare)).catch(() => {})
  }
  /** For calls that may come. When it fails, the first of them tries again. */
  private readonly prepare = (): void => {
    if (!this.ending.hasBegun) this.code().catch(() => {})
  }
}
