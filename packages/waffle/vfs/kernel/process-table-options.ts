import type { BootClock } from "../../core/control/boot-clock.js"
import type { ContextKey } from "../types.js"
import type { DescriptionCellBinding } from "./endpoint-resource.js"
import type { EndpointHoldHooks } from "./endpoint-holds.js"
import type { FifoPipes } from "./fifo.js"
import type { CanonicalOfd, LastRefDrop } from "./ofd.js"
import type { PinWordRegistry } from "./slot-table.js"
import type { SystemLoad } from "./sysinfo.js"

/** What the filesystem kernel wires into its context table (`process-table.ts`). */
export interface FsContextTableOptions {
  readonly openWithContent?: <T>(
    attempt: () => Promise<T>,
    suspend: () => AbortSignal | undefined,
  ) => Promise<T>
  readonly pinRegistry?: PinWordRegistry
  readonly onLastFdClosed?: (drop: LastRefDrop) => void
  readonly onLastRef?: (drop: LastRefDrop) => void
  readonly onFinalRelease?: (ofd: CanonicalOfd) => void
  readonly onCellRelease?: (cellId: string) => void
  readonly onContextInherited?: (sourceContextKey: ContextKey, childContextKey: ContextKey) => void
  readonly onContextRetired?: (contextKey: ContextKey) => void
  /** Hold the endpoints lanes hand over (`EndpointHolds`). */
  readonly endpointHolds?: EndpointHoldHooks
  /** Where FIFO pipes come from, once a page serves them. */
  readonly fifoPipes?: () => FifoPipes | undefined
  /** Loads the FIFO table's code; the production import by default. */
  readonly importFifos?: () => Promise<typeof import("./fifo.js")>
  /** Read a description's shared 4-byte flags word (e.g. live TTY fdflags cell). */
  readonly readFlagsCell?: (ofd: CanonicalOfd, flags: DescriptionCellBinding) => Promise<number>
  /** What stamps a new process's start time. Absent: the realm's boot clock. */
  readonly clock?: BootClock
  /** What `sysinfo` reports now. Absent: `sysinfo` answers `ENOSYS`. */
  readonly systemLoad?: () => SystemLoad
}
