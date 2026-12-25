/** Files whose names or contents come later, and watching files. */
import type { PageWatches } from "../page-watch.ts"
import { type WatchBatch, WatchBatchKind } from "../watch-batch.ts"
import { tell } from "../own/callbacks.ts"
import type {
  FilesystemWatchHandle,
  FilesystemWatchOptions,
  RuntimeFilesystem,
} from "../types/files.ts"
import { notBuilt } from "./not-built.ts"
import type { Page, Started } from "./page.ts"

export type LateFilesApi = Pick<RuntimeFilesystem, "registerLazyPaths" | "servePending" | "watch">
/** The new kernel says what happened to which name, but not to which file. */
const NO_ID = 0n

export function lateFilesOf(page: Page): LateFilesApi {
  let watches: PageWatches | undefined
  const watchesOf = ({ openWatches }: Started): PageWatches => {
    if (watches) return watches
    watches = openWatches()
    page.ending.onClose(() => watches?.stop())
    return watches
  }
  return {
    registerLazyPaths: notBuilt("filesystem.registerLazyPaths"),
    servePending: notBuilt("filesystem.servePending"),
    watch: (path, options = {}) => new Watch(page, watchesOf, path, options),
  }
}

class Watch implements FilesystemWatchHandle {
  readonly closed: Promise<void>
  private readonly settle: () => void
  private leave: (() => Promise<void>) | undefined
  private isClosed = false

  constructor(
    page: Page,
    watchesOf: (started: Started) => PageWatches,
    path: string,
    private readonly options: FilesystemWatchOptions,
  ) {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.closed = promise
    this.settle = resolve
    // During the end nobody would close it, and the caller first gets it in hand.
    if (page.ending.hasBegun) queueMicrotask(this.close)
    else {
      page.ending.signal.addEventListener("abort", this.close, { once: true })
      void this.open(page, watchesOf, path)
    }
  }
  private async open(
    page: Page,
    watchesOf: (started: Started) => PageWatches,
    path: string,
  ): Promise<void> {
    const { recursive = false } = this.options
    try {
      const watches = watchesOf(await page.started)
      const leave = await watches.watch(path, { recursive, onBatch: (batch) => this.hear(batch) })
      if (this.isClosed) return await leave()
      this.leave = leave
    } catch (error) {
      if (this.isClosed) return
      if (this.options.onError) tell(this.options.onError, error as Error)
      this.close()
    }
  }
  private hear(batch: WatchBatch): void {
    if (this.isClosed) return
    if (batch.kind === WatchBatchKind.closed) return this.close()
    const { onBatch, onEvent } = this.options
    const told =
      batch.kind === WatchBatchKind.events
        ? { kind: batch.kind, events: batch.events.map((event) => ({ ...event, id: NO_ID })) }
        : batch
    if (onBatch) tell(onBatch, told)
    if (onEvent) tell(onEvent, told)
  }
  readonly close = (): void => {
    if (this.isClosed) return
    this.isClosed = true
    void this.leave?.().catch(() => {})
    if (this.options.onClose) tell(this.options.onClose)
    this.settle()
  }
}
