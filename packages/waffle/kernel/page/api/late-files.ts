/** Files whose names or contents come later, and watching files. */
import { memoizeLoad } from "../../../core/control/memoize-load.ts"
import { Errno, VfsErrnoError } from "../../../vfs/errno.ts"
import type { PageWatches } from "../page-watch.ts"
import { type WatchBatch, WatchBatchKind } from "../watch-batch.ts"
import { reportLater, tell } from "../own/callbacks.ts"
import { Registration } from "../own/late/registration.ts"
import type { Fetch } from "../own/supplies.ts"
import type {
  FilesystemWatchHandle,
  FilesystemWatchOptions,
  RuntimeFilesystem,
} from "../types/files.ts"
import type { Page, Started } from "./page.ts"

export type LateFilesApi = Pick<RuntimeFilesystem, "registerLazyPaths" | "servePending" | "watch">

export function lateFilesOf(page: Page): LateFilesApi {
  let isWatching = false
  const watchesOf = ({ openWatches }: Started): PageWatches => {
    const watches = openWatches()
    if (!isWatching) page.ending.onClose(() => watches.stop())
    isWatching = true
    return watches
  }
  return {
    registerLazyPaths: lazyPathsOf(page),
    servePending: serving(page),
    watch: (path, options = {}) => new Watch(page, watchesOf, path, options),
  }
}

/** One handler for all files. It is loaded with what it needs when a program first wants one. */
const serving =
  ({ ending, started, supplies }: Page): LateFilesApi["servePending"] =>
  (handler) => {
    if (typeof handler !== "function") throw new TypeError("Expected a pending file handler")
    ending.mustGoOn()
    if (supplies.fetch)
      throw new VfsErrnoError(Errno.EBUSY, "A pending file handler is already installed")
    const closed = new AbortController()
    const fetch: Fetch = async (handle, signal) => {
      const [{ files }, { serve }] = await Promise.all([started, import("../own/late/serving.ts")])
      await serve(files, handler, handle, signal, closed.signal)
    }
    supplies.fetch = fetch
    return {
      dispose: () => {
        if (supplies.fetch !== fetch) return
        supplies.fetch = undefined
        closed.abort()
      },
    }
  }

type NamesCode = typeof import("../own/late/names.ts")
/** What lazy names need of a page. */
interface NamesPage extends Pick<Page, "ending" | "supplies" | "installed" | "afterFileCalls"> {
  readonly started: Promise<Pick<Started, "files">>
}

export function lazyPathsOf(
  page: NamesPage,
  download = (): Promise<NamesCode> => import("../own/late/names.ts"),
): LateFilesApi["registerLazyPaths"] {
  const { ending, started, supplies } = page
  const registrations = new Set<Registration>()
  // A download that failed is asked for again.
  const load = memoizeLoad(async () => {
    const [{ files }, { LateNames }] = await Promise.all([started, download()])
    const names = new LateNames(files, registrations)
    supplies.names = names
    return names
  })
  /** Every command waits for this, so it never fails. What a look could not do, the next one tries again. */
  const ready = async (): Promise<void> => {
    try {
      const [names] = await Promise.all([load(), page.afterFileCalls()])
      await names.ready()
    } catch (error) {
      const hasStarted = await started.then(
        () => true,
        () => false,
      )
      // That a runtime has not started, or is over, its calls say themselves.
      if (hasStarted && !ending.hasBegun) reportLater(error)
    }
  }
  return (spec, materialize) => {
    if (typeof materialize !== "function")
      throw new TypeError("Lazy path materializer must be a function")
    if (!Array.isArray(spec?.prefixes)) throw new TypeError("Expected directory prefixes")
    ending.mustGoOn()
    const registration = new Registration(spec.prefixes, materialize)
    registrations.add(registration)
    // The next command waits until programs ask for these names.
    page.installed = Promise.all([page.installed, ready()])
    return {
      markMaterialized: ({ prefixes = [] }) => registration.done(prefixes),
      dispose: () => {
        registrations.delete(registration)
        registration.end()
      },
    }
  }
}

class Watch implements FilesystemWatchHandle {
  readonly closed: Promise<void>
  private readonly settle: () => void
  private leave: (() => Promise<void>) | undefined
  private isClosed = false
  /** Of the last event. */
  private id = 0n
  private readonly ending: AbortSignal

  constructor(
    page: Page,
    watchesOf: (started: Started) => PageWatches,
    path: string,
    private readonly options: FilesystemWatchOptions,
  ) {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.closed = promise
    this.settle = resolve
    this.ending = page.ending.signal
    // During the end nobody would close it, and the caller first gets it in hand.
    if (page.ending.hasBegun) queueMicrotask(this.close)
    else {
      this.ending.addEventListener("abort", this.close, { once: true })
      void this.open(page, watchesOf, path)
    }
  }
  private async open(
    page: Page,
    watchesOf: (started: Started) => PageWatches,
    path: string,
  ): Promise<void> {
    const { recursive = true } = this.options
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
    const { onBatch, onEvent } = this.options
    const told =
      batch.kind === WatchBatchKind.events
        ? { kind: batch.kind, events: batch.events.map((event) => ({ ...event, id: ++this.id })) }
        : batch
    if (onBatch) tell(onBatch, told)
    if (onEvent) tell(onEvent, told)
    if (batch.kind === WatchBatchKind.closed) this.close()
  }
  readonly close = (): void => {
    if (this.isClosed) return
    this.isClosed = true
    this.ending.removeEventListener("abort", this.close)
    void this.leave?.().catch(() => {})
    if (this.options.onClose) tell(this.options.onClose)
    this.settle()
  }
}
