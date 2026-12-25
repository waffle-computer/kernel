/** One run of this page's own runtime for a workspace, from the wish to start it to its end. */
import type { JoinWorkspaceOptions, LeaderRuntime, PresenceStartup } from "../../types/tabs.ts"
import { canceled, Lease } from "./lease.ts"
import type { ViewLinks } from "./surroundings.ts"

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
  /** The name that the browser's locks have for its runtime, as soon as that starts. */
  life: string | undefined
  /** As soon as the app's start has answered. */
  runtime: LeaderRuntime | undefined
  /** While it has the volume. */
  lease: Lease | undefined
  private published = 0
  private patience: ReturnType<typeof setTimeout> | undefined
  private readonly over = new AbortController()

  /** `onNews`: the other tabs have to hear something. */
  constructor(
    private readonly links: ViewLinks,
    private readonly onNews: () => void,
  ) {}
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
    this.lease = new Lease(this.links, () => ++this.published, this.onNews)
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
