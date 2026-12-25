/** One run of this page's own runtime for a workspace, from the wish to start it to its end. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import type {
  JoinWorkspaceOptions,
  JsonValue,
  LeaderLease,
  LeaderRuntime,
  PresenceStartup,
} from "../../types/tabs.ts"
import { notBuilt } from "../not-built.ts"
import type { Published } from "./messages.ts"

const canceled = (reason: string): VfsErrnoError => new VfsErrnoError(Errno.ECANCELED, reason)

/** While the page has the volume. */
class Lease implements LeaderLease {
  published: Published | undefined
  readonly serve = notBuilt("lease.serve")
  private readonly over = new AbortController()

  constructor(
    private readonly nextCount: () => number,
    private readonly onPublished: () => void,
  ) {}
  get signal(): AbortSignal {
    return this.over.signal
  }
  readonly publish = (state: JsonValue): void => {
    // The app may change its own one later. What can't be sent to another tab throws here.
    this.published = { count: this.nextCount(), state: structuredClone(state) }
    this.onPublished()
  }
  end(reason: string): void {
    this.over.abort(canceled(reason))
  }
}

export class Turn {
  /** The app's start was called. */
  isLaunched = false
  /** Its runtime waits for the volume behind somebody else. */
  isInLine = false
  /** The runtime gave its own start up, because the page was hidden. */
  isGivenUp = false
  /** The runtime has ended before the app's start has answered. */
  hasEnded = false
  /** The runtime has parked. */
  isAway = false
  /** As soon as the app's start has answered. */
  runtime: LeaderRuntime | undefined
  /** While it has the volume. */
  lease: Lease | undefined
  private published = 0
  private patience: ReturnType<typeof setTimeout> | undefined
  private readonly over = new AbortController()

  /** `onPublished`: the app has something new for the other tabs. */
  constructor(private readonly onPublished: () => void) {}
  /** Aborted when nobody waits for the start any more. */
  get signal(): AbortSignal {
    return this.over.signal
  }
  async launch(
    start: JoinWorkspaceOptions["start"],
    onStartupStage: PresenceStartup["onStartupStage"],
  ): Promise<LeaderRuntime> {
    this.isLaunched = true
    return start({ signal: this.signal, onStartupStage })
  }
  answered(runtime: LeaderRuntime): void {
    this.runtime = runtime
  }
  giveUp(): void {
    this.isGivenUp = true
  }
  /** The app may have made another runtime after one that ended. */
  lead(): void {
    this.leaveLine()
    this.isGivenUp = this.hasEnded = false
    this.lease = new Lease(() => ++this.published, this.onPublished)
  }
  loseRuntime(reason: string): void {
    this.hasEnded = true
    this.endLease(reason)
  }
  park(reason: string): void {
    this.isAway = true
    this.endLease(reason)
  }
  comeBack(): void {
    this.isAway = false
  }
  /** Calls `onSilence` when it has waited for so long. */
  standInLine(ms: number, onSilence: () => void): void {
    this.leaveLine()
    this.isInLine = true
    this.patience = setTimeout(onSilence, ms)
  }
  private leaveLine(): void {
    this.isInLine = false
    clearTimeout(this.patience)
  }
  private endLease(reason: string): void {
    this.lease?.end(reason)
    this.lease = undefined
  }
  end(reason: string): void {
    this.leaveLine()
    this.endLease(reason)
    if (!this.runtime) this.over.abort(canceled(reason))
  }
}
