import { ChannelHub } from "./channels.ts"
import { OriginLocalStorage } from "./local-storage.ts"
import { FakeLocks } from "./locks.ts"
import type { FakeOpfsHooks } from "./opfs-handles.ts"
import { FakeOpfsDirectory } from "./opfs.ts"
import { realmTasks, type OriginTasks } from "./tasks.ts"

/**
 * One origin: what its pages and Workers share. The site's data can be cleared while pages are
 * open, with what Chromium does then: pages opened later and Workers started later get another
 * lock manager and an empty storage, and when a client from before the clear closes its files,
 * every file written since is deleted.
 */
export class Origin {
  /** The lock manager pages and Workers get now. */
  locks: FakeLocks
  readonly channels: ChannelHub
  readonly localStorage = new OriginLocalStorage()
  /** The site's files. Give each client a root handle of its own with `opfs.handle(client)`. */
  readonly opfs: FakeOpfsDirectory
  /** Goes up each time the site's files are cleared. */
  filesVersion = 0
  /** The files clients hold open now. */
  readonly openFiles = new Set<ClientFiles>()

  constructor(
    private readonly tasks: OriginTasks = realmTasks,
    hooks: FakeOpfsHooks = {},
  ) {
    this.locks = new FakeLocks(tasks)
    this.channels = new ChannelHub(tasks)
    this.opfs = new FakeOpfsDirectory(hooks)
  }

  /** Clear the site's data under the open pages. */
  clearSiteData(): void {
    this.locks = new FakeLocks(this.tasks)
    this.localStorage.clear()
    this.opfs.clearBucket()
    this.filesVersion++
  }

  /**
   * Clear the site's data as Firefox and WebKit do, and as Chromium clears a site's files alone: old
   * and new pages still share their locks, and closing an old handle deletes nothing.
   */
  clearKeepingLocks(): void {
    this.opfs.clearFiles()
    this.filesVersion++
  }
}

/**
 * The site's files as one client found them when it started, for a stand-in such as a fake runtime
 * that opens none in `opfs` itself.
 */
export class ClientFiles {
  /** The browser deleted these files under the client. */
  deleted = false
  /** The lock manager the client got; its files are as old. */
  readonly locks: FakeLocks
  private readonly version: number
  private held = false

  constructor(private readonly origin: Origin) {
    this.locks = origin.locks
    this.version = origin.filesVersion
  }

  /** The client holds handles on the files. */
  get open(): boolean {
    return this.held
  }

  /** The files are still the site's own. */
  get current(): boolean {
    return !this.deleted && this.version === this.origin.filesVersion
  }

  hold(): void {
    this.held = true
    this.origin.openFiles.add(this)
  }

  /** Let the files go. From before a clear, that deletes the files of every client since. */
  close(): void {
    if (!this.held) return
    this.held = false
    this.origin.openFiles.delete(this)
    if (this.locks === this.origin.locks) return
    for (const files of this.origin.openFiles)
      if (files.locks === this.origin.locks) files.deleted = true
  }
}
