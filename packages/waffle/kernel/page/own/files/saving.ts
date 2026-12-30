/** What the disk has of the page's files. */
import { isClosed } from "../../../../store/disk/disk-hold.ts"
import { changeOrLook } from "../../../events/page-waits.ts"
import { FIRST_VOLUME, Head } from "../../../tables/store.ts"
import { Errno as StoreErrno } from "../../../tables/files.ts"
import { volumesOf } from "../../../tables/mounts.ts"
import type { PageFiles } from "../../page-files.ts"
import { canceled } from "../last-calls.ts"
import type { Notices } from "../notices.ts"
import { failure, type Steps } from "./steps.ts"

/** The disk tells when it is done. A wake-up can be lost, so the page also looks by itself. */
const LOOK_MS = 100

/** What a finished `sync` stands for. */
export interface Saved {
  readonly isDurable: boolean
  readonly commits: number
  /** Counts the changes that were made before it. */
  readonly through: number
  /** Volumes that are only in memory. */
  readonly volatile: number
}

export class Saving {
  constructor(
    private readonly files: PageFiles,
    /** Lets calls in until the runtime ends. */
    private readonly steps: Pick<Steps, "admitSaving">,
  ) {}

  get isDurable(): boolean {
    return this.files.isDurable
  }
  /** Whether the files of this volume are still there after the page. */
  keeps(volume: number): boolean {
    return this.isDurable && volume === FIRST_VOLUME
  }
  /** `sync`, and what it stands for. Files in memory are as safe as they get at once, unless they are lost already. */
  async all(): Promise<Saved> {
    const { files, isDurable } = this
    if (!isDurable) {
      const { isLost } = files
      files.mustBeWhole()
      if (isLost) throw failure(StoreErrno.IO, "/")
    }
    const through = Atomics.load(files.w, Head.CHANGES) >>> 0
    const commits = isDurable ? await this.sync() : 0
    const others = volumesOf(files.w).length
    return { isDurable, commits, through, volatile: isDurable ? others : others + 1 }
  }
  /** Settled once the disk has all that was written before the call. Answers how many commits there were by then. */
  sync(): Promise<number> {
    return this.steps.admitSaving(async () => {
      const { files } = this
      const { w } = files
      const ticket = files.askSync()
      const isTooLate = files.lastCalls.waiting(w)
      for (;;) {
        const seen = Atomics.load(w, Head.SYNC_DONE)
        const { isLost } = files
        // Nobody answers any more once a table is broken. That is noted before the disk is lost, so this looks for it after that.
        files.mustBeWhole()
        if (isLost) throw failure(StoreErrno.IO, "/")
        if (((seen - ticket) | 0) >= 0) break
        if (isTooLate(true)) throw canceled()
        await changeOrLook(w, Head.SYNC_DONE, seen, LOOK_MS)
      }
      const errno = Atomics.load(w, Head.SYNC_ERRNO)
      if (errno !== 0) throw failure(errno, "/")
      return Atomics.load(w, Head.COMMITS)
    })
  }

  /** The disk is closed for another tab or while the page is hidden. Programs live on. */
  get isParked(): boolean {
    return isClosed(this.files.w)
  }
  /** Calls `look` when `isParked` may have changed. Answers how to end that. */
  watch(notices: Notices, look: () => void): () => void {
    return notices.watch(this.files.at.base + Head.FILE_STATE, look)
  }
}
