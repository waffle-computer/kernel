import { NodeKinds } from "../../../core/node-kinds.js"
import { encodeBytePath } from "../../bytes.js"
import type { VfsEngine } from "../../engine.js"
import { ROOT_CALLER, type WatchBatch } from "../../types.js"
import { closedHostWatchNotification, toHostWatchNotification } from "../page-replies.js"
import type { KernelEventSink } from "../protocol.js"

type WatchRoot = Awaited<ReturnType<VfsEngine["openRoot"]>>

/**
 * The page's filesystem watches. Each pumps one rooted watch into host notifications until the
 * page closes it, its mount goes away, or disposal ends every watch.
 */
export class HostWatches {
  private readonly watches = new Map<
    number,
    { readonly controller: AbortController; readonly done: Promise<void> }
  >()
  private nextId = 1
  /** Disposal ended every watch: a later one ends at once. */
  private ended = false

  constructor(
    private readonly engine: VfsEngine,
    private readonly emitEvent: () => KernelEventSink | undefined,
  ) {}

  /** Watch `path`: a directory, recursively if asked, or one file through its parent. */
  async open(path: string, recursive: boolean): Promise<number> {
    const raw = encodeBytePath(path)
    const st = await this.engine.statPath(raw, { follow: true })
    let root: WatchRoot
    let watchRecursive = recursive
    let filterFile: string | undefined
    if (st.kind === NodeKinds.DIRECTORY) {
      root = await this.engine.openRoot(raw, {}, ROOT_CALLER)
    } else {
      const parent = await this.engine.openParentRootForPath(raw, ROOT_CALLER)
      root = parent.parentRoot
      watchRecursive = false
      filterFile = st.version.file
    }
    const watchId = this.nextId++
    const ac = new AbortController()
    if (this.ended) ac.abort()
    const done = Promise.resolve().then(() =>
      this.pump(watchId, root, watchRecursive, filterFile, ac.signal),
    )
    this.watches.set(watchId, { controller: ac, done })
    return watchId
  }

  async close(watchId: number): Promise<void> {
    const watch = this.watches.get(watchId)
    if (!watch) return
    watch.controller.abort()
    await watch.done
  }

  /** End every watch now, and every later one at once. */
  endAll(): void {
    this.ended = true
    for (const { controller } of this.watches.values()) controller.abort()
    this.watches.clear()
  }

  private async pump(
    watchId: number,
    root: WatchRoot,
    recursive: boolean,
    filterFile: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      for await (const batch of root.watch({ recursive, signal })) {
        this.emitBatch(watchId, batch, filterFile)
      }
    } catch {
      // Aborted or unmounted
    } finally {
      await root.close().catch(() => {})
      this.watches.delete(watchId)
      this.emitEvent()?.(closedHostWatchNotification(watchId))
    }
  }

  private emitBatch(watchId: number, batch: WatchBatch, filterFile: string | undefined): void {
    const notification = toHostWatchNotification(watchId, batch, filterFile)
    if (notification) this.emitEvent()?.(notification)
  }
}
