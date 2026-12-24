/** What the disk has of the page's files. */
import { fileState } from "../../../../store/disk/disk-hold.ts"
import { changeOrLook } from "../../../events/page-waits.ts"
import {
  type Files,
  FileState,
  FIRST_VOLUME,
  Head,
  ROOT_INO,
  StoreErrno,
  volumeIn,
  volumesOf,
} from "../../../core.ts"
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
    private readonly files: Files,
    private readonly steps: Steps,
  ) {}

  /** Whether there is a saved volume. The files of a page without one have a Worker too, but it saves nothing. */
  get isDurable(): boolean {
    return this.files.isDurable && this.rootVolume === FIRST_VOLUME
  }
  private get rootVolume(): number {
    const { w, at } = this.files
    return volumeIn(w, at, ROOT_INO)
  }
  /** Whether the files of this volume are still there after the page. */
  keeps(volume: number): boolean {
    return this.isDurable && volume === FIRST_VOLUME
  }
  /** `sync`, and what it stands for. Files in memory are as safe as they get at once. */
  async all(): Promise<Saved> {
    const { files, isDurable } = this
    const through = Atomics.load(files.w, Head.CHANGES) >>> 0
    const commits = isDurable ? await this.sync() : 0
    const volumes = new Set(volumesOf(files.w).concat(this.rootVolume))
    return { isDurable, commits, through, volatile: isDurable ? volumes.size - 1 : volumes.size }
  }
  /** Settled once the disk has all that was written before the call. Answers how many commits there were by then. */
  sync(): Promise<number> {
    return this.steps.admit(async () => {
      const { files } = this
      const { w } = files
      const ticket = files.askSync()
      for (;;) {
        const seen = Atomics.load(w, Head.SYNC_DONE)
        if (files.isLost) throw failure(StoreErrno.IO, "/")
        if (seen - ticket >= 0) break
        this.steps.mustGoOn()
        await changeOrLook(w, Head.SYNC_DONE, seen, LOOK_MS)
      }
      const errno = Atomics.load(w, Head.SYNC_ERRNO)
      if (errno !== 0) throw failure(errno, "/")
      return Atomics.load(w, Head.COMMITS)
    })
  }

  /** The disk is closed for another tab or while the page is hidden. Programs live on. */
  get isParked(): boolean {
    return fileState(this.files.w) === FileState.CLOSED
  }
  /** Calls `look` when `isParked` may have changed. Answers how to end that. */
  watch(notices: Notices, look: () => void): () => void {
    return notices.watch(this.files.at.base + Head.FILE_STATE, look)
  }
}
