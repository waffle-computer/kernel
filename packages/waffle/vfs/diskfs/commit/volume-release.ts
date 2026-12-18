import { Errno, VfsErrnoError } from "../../errno.js"
import { throwFailures } from "../../shared/failures.js"

/** What a release needs from its volume. */
export interface VolumeReleaseHost {
  readOnly(): boolean
  /** Why the volume can save nothing anymore, if so. */
  fault(): Error | undefined
  /** The volume let go of its storage for good, so it commits nothing. */
  relinquished(): boolean
  hasUncommittedWork(): boolean
  sync(): Promise<unknown>
  /** After the last commit: take no more work, and drop everything kept in memory. */
  retire(): Promise<void>
  closeDisk(): Promise<void>
}

/** How the last commit ended: why it failed, and why writes may be unsaved. */
interface LastCommit {
  readonly failed: readonly unknown[]
  readonly unsaved: readonly unknown[]
}

const COMMITTED: LastCommit = { failed: [], unsaved: [] }

/** A volume's one release: its last commit, then closing its disk, and who hears what of it. */
export class VolumeRelease {
  private readonly committed = Promise.withResolvers<readonly unknown[]>()
  private readonly closed = Promise.withResolvers<readonly unknown[]>()

  constructor(private readonly host: VolumeReleaseHost) {}

  /** Resolves once the last commit has landed or failed, with why writes may be lost. */
  whenCommitted(): Promise<readonly unknown[]> {
    return this.committed.promise
  }

  /**
   * Resolves once the disk has closed, with everything that failed: why writes the volume
   * acknowledged may be unsaved, and why the disk did not close cleanly. Leaves out work a
   * relinquished volume dropped.
   */
  whenClosed(): Promise<readonly unknown[]> {
    return this.closed.promise
  }

  /** A failed last commit still closes the disk, then rejects. */
  async run(): Promise<void> {
    const { host } = this
    const { failed, unsaved } = await this.commit()
    this.committed.resolve(failed.length > 0 ? failed : unsaved.concat(this.dropped()))
    await host.retire()
    const unclosed = await host.closeDisk().then(
      () => [],
      (error: unknown) => [error],
    )
    this.closed.resolve(unsaved.concat(unclosed))
    throwFailures(failed.concat(unclosed), "Volume release failed")
  }

  private async commit(): Promise<LastCommit> {
    const { host } = this
    const fault = host.fault()
    if (host.readOnly() || host.relinquished()) return COMMITTED
    if (fault) return { failed: [], unsaved: [fault] }
    // Operations admitted before `closing`, and a collection already running, are queued ahead
    // of this sync's chain turn. A whole-volume sync: the release covers whatever survived, not
    // one mutation, even on a clean volume.
    try {
      await host.sync()
      return COMMITTED
    } catch (error) {
      // Relinquishing meanwhile cancelled this commit, and dropping its work is no failure.
      return { failed: [error], unsaved: host.relinquished() ? [] : [error] }
    }
  }

  /** Work a relinquished volume let go of before any commit held it. */
  private dropped(): readonly Error[] {
    if (!this.host.relinquished() || !this.host.hasUncommittedWork()) return []
    return [new VfsErrnoError(Errno.EIO, "The volume lost its storage before it was saved")]
  }
}
