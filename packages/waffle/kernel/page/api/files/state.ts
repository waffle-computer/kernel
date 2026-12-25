/** What a page can show of its files: whether they can be used, and whether the disk is let go of for now. */
import {
  type SharedFilesystemState,
  type SharedFilesystemStateObserver,
  SharedFilesystemStatus,
} from "../../types/files.ts"
import { report } from "../../own/callbacks.ts"
import type { Page, Started } from "../page.ts"

const asError = (reason: unknown): Error =>
  reason instanceof Error ? reason : new Error(String(reason))

export class FilesState {
  current: SharedFilesystemState = Object.freeze({ status: SharedFilesystemStatus.Opening })
  observer: SharedFilesystemStateObserver | undefined

  constructor({ options, started, life }: Page) {
    const { lost } = life.ownership
    this.observer = options.filesystem?.onStateChange
    void life.lockWaiting.then(() => this.change({ status: SharedFilesystemStatus.Waiting }))
    // From the beginning: a start can lose its volume too, and then these files are never ready.
    lost.addEventListener("abort", () => this.fail(lost.reason), { once: true })
    started.then(
      (all) => {
        if (!lost.aborted) this.begin(all)
      },
      (reason: unknown) => this.fail(reason),
    )
  }
  end(): void {
    this.change({ status: SharedFilesystemStatus.Disposed })
  }

  private fail(reason: unknown): void {
    this.change({ status: SharedFilesystemStatus.Failed, error: asError(reason) })
  }
  private begin({ store: { saving }, notices }: Started): void {
    const status = SharedFilesystemStatus.Ready
    if (!saving.isDurable) return this.change({ status })
    const ready = { status, lockGrantedAt: performance.now() }
    let wasParked = saving.isParked
    const tell = (): void => this.change(wasParked ? { ...ready, parked: true } : ready)
    tell()
    // Ends with the page's other waits.
    saving.watch(notices, () => {
      if (saving.isParked === wasParked) return
      wasParked = !wasParked
      tell()
    })
  }
  private change(next: SharedFilesystemState): void {
    const { status } = this.current
    if (status === SharedFilesystemStatus.Disposed) return
    // A volume that is lost doesn't come back, whatever its file does.
    if (status === SharedFilesystemStatus.Failed && next.status !== SharedFilesystemStatus.Disposed)
      return
    this.current = Object.freeze(next)
    try {
      const told = this.observer?.(next)
      // Nobody waits for the one who looks on, and an error there is none of the files'.
      if (told) told.then(undefined, () => {})
    } catch (error) {
      report(error)
    }
  }
}
