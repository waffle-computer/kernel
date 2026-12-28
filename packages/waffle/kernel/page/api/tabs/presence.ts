/**
 * One tab's part in a workspace that several tabs have open. The tab whose runtime has the volume leads, and the browser decides
 * which one that is: it has one lock for each volume. The others start nothing. They wait until the leader has it no more, as long as
 * somebody looks at them, and whoever finds it free starts its own runtime. No page ever waits for that lock itself: a page can be busy
 * when it gets one, and then nobody else could have the volume.
 *
 * What tabs say to each other only tells who leads. A word can be old, so a tab follows somebody new only when the browser says that
 * this one has the lock.
 */
import { RuntimeAvailabilityState } from "../../../../core/control/page-owner.ts"
import { OPFS_VFS, OwnerLossReason, VfsError, VfsErrorCode } from "../../../../vfs/runtime-error.ts"
import type { OwnerLoss } from "../../../../vfs/runtime-error.ts"
import { RuntimeStartupStage as Stage } from "../../../../vfs/shared/startup-stage.ts"
import { Listeners, reportLater } from "../../own/callbacks.ts"
import {
  type JoinWorkspaceOptions,
  type LeaderLease,
  type LeaderRuntime,
  PresenceRole as Role,
  type PresenceState,
  PresenceWait as Wait,
  type RuntimeView,
  type WorkspacePresence,
} from "../../types/tabs.ts"
import { Sight } from "../life/parking.ts"
import { Fate, type VolumeNews } from "../life/volume-news.ts"
import { LeaderView } from "./leader-view.ts"
import { type Here, type Message, Phase, readMessage, Say } from "./messages.ts"
import type { Channel, Surroundings } from "./surroundings.ts"
import { Turn } from "./turn.ts"

const HIDDEN = "The page hid before its runtime could start"
const LEFT = "This page left the workspace's presence"
const ANOTHER_LEADER = "Another page leads the workspace"
const PARKED = "The leader parked its storage"
/** Nobody has begun or stopped to look at the page then. */
const SAYS_NOTHING: ReadonlySet<Sight> = new Set([Sight.Focused, Sight.Stopped, Sight.Resumed])
const STORAGE_ENDED = "The leader's runtime no longer holds the workspace's storage"
const CLEARED =
  "The site's data was cleared while this page was open. Reload the page to open the workspace again."

/** The question who leads, until there is an answer or it is clear that none comes. */
interface Question {
  patience: ReturnType<typeof setTimeout> | undefined
}

/** A tab's place in line behind the runtime with this `life`. */
interface Place {
  readonly life: string
  readonly over: AbortController
}

export class Presence implements WorkspacePresence {
  onChange: ((state: PresenceState) => void) | undefined
  private current: PresenceState = { role: Role.Joining }
  /** One who changes something while it listens hears of that afterwards. */
  private readonly listeners = new Listeners<[PresenceState]>()
  private readonly channel: Channel<Message>
  private readonly stopListening: readonly (() => void)[]
  private isSeen: boolean
  private question: Question | undefined
  /** The last word of each tab that says it leads, until the browser has said whether that is so. */
  private readonly words = new Map<string, Here>()
  /** Only while somebody looks at this tab. */
  private place: Place | undefined
  /** Whom this tab follows, or followed last. */
  private leaderLife = ""
  private leader: LeaderView | undefined
  private turn: Turn | undefined
  /** One start after the other. Settled when the last one is ready, or everything that it made has ended. */
  private starts: Promise<void> = Promise.resolve()
  private readonly ends = new Set<Promise<void>>()
  private ending: Promise<void> | undefined
  /** The app waits for the end, and hears from it what went wrong. */
  private isAwaited = false
  /** What the end of a runtime has said since this tab began to leave: not all files are saved. */
  private failure: { readonly error: unknown } | undefined

  constructor(
    private readonly options: JoinWorkspaceOptions,
    private readonly around: Surroundings,
  ) {
    const { view } = around
    this.listeners.add((state) => this.onChange?.(state))
    this.isSeen = !view?.isHidden()
    this.channel = around.openChannel((data) => this.hear(data))
    this.stopListening = [
      around.hearOfVolume((news) => this.hearOfVolume(news)),
      view?.listen((sight) => this.see(sight)) ?? (() => {}),
    ]
    this.join()
  }
  get state(): PresenceState {
    return this.current
  }
  get lease(): LeaderLease | undefined {
    return this.turn?.lease
  }
  get view(): RuntimeView | undefined {
    return this.leader
  }
  async leave(): Promise<void> {
    this.isAwaited = true
    await this.end()
    if (this.failure) throw this.failure.error
  }

  // Who leads

  private join(): void {
    if (this.ending) return
    const question: Question = { patience: undefined }
    this.stopAsking()
    this.question = question
    this.channel.post({ kind: Say.Probe, rev: this.around.revision })
    void this.look(question)
    this.update({ role: Role.Joining })
  }
  /** Nobody has to be waited for when the lock is free. */
  private async look(question: Question): Promise<void> {
    const isTaken = await this.asked(this.around.lock.isTaken())
    if (this.question !== question) return
    if (!isTaken) return this.nobodyLeads()
    question.patience = setTimeout(() => this.nobodyLeads(), this.around.answerMs)
  }
  /** A site that may have no locks can't share anything. */
  private async asked(answer: Promise<boolean>): Promise<boolean> {
    try {
      return await answer
    } catch (error) {
      void this.end(error)
      return false
    }
  }
  private stopAsking(): void {
    clearTimeout(this.question?.patience)
    this.question = undefined
  }
  /** Or its leader is stopped, and then the runtime waits in line. A tab that nobody looks at asks again once it is seen. */
  private nobodyLeads(): void {
    this.stopAsking()
    if (this.isSeen) this.start()
  }

  private hear(data: unknown): void {
    const message = readMessage(data, this.around.revision)
    if (message?.kind === Say.Probe) this.sayHere()
    if (message?.kind === Say.Here) void this.hearLeader(message)
    if (message?.kind === Say.Show && message.leaderId === this.around.id)
      this.turn?.lease?.show(message.viewer)
  }
  private sayHere(): void {
    const { turn, around } = this
    if (!turn?.lease || !turn.life) return
    this.channel.post({
      kind: Say.Here,
      rev: around.revision,
      leaderId: around.id,
      life: turn.life,
      phase: turn.runtime ? Phase.Ready : Phase.Starting,
      published: turn.lease.published,
      isServing: turn.lease.isServing,
    })
  }
  /**
   * The word may be old: a page that was busy answers before it hears that its disk Worker has ended. Or it is from a tab that was
   * open when the site's data was cleared, and whose lock means nothing here. The leader that this tab follows can only repeat
   * itself, so its word needs no look at the lock. A tab that leads or has parked has no use for the word, and must not ask: at that
   * question Chromium ends every page of the site that it keeps for going back and that has a lock.
   */
  private async hearLeader(here: Here): Promise<void> {
    if (!this.mayFollow) return
    const { words, around } = this
    const { leaderId, life } = here
    words.set(leaderId, here)
    const isTrue = this.isFollowing(leaderId) || (await this.asked(around.lock.isWith(life)))
    // A later word of the same tab says more.
    if (words.get(leaderId) !== here) return
    words.delete(leaderId)
    if (!isTrue || !this.mayFollow) return
    this.stopAsking()
    this.endTurn(ANOTHER_LEADER)
    this.follow(here)
  }
  private isFollowing(id: string): boolean {
    const { role, leaderId } = this.current
    return role === Role.Follower && leaderId === id
  }
  private get mayFollow(): boolean {
    return this.isSeeking || this.current.role === Role.Follower
  }
  /** It joins or starts, and has no volume. */
  private get isSeeking(): boolean {
    const { role } = this.current
    return (role === Role.Joining || role === Role.Starting) && !this.turn?.lease
  }

  // Following

  private follow(here: Here): void {
    // Whoever hears that its start is over may have left.
    if (this.ending) return
    const { leaderId, life, rev } = here
    const isSame = rev === this.around.revision
    this.leaderLife = life
    // First, because the app may leave when it hears the rest. Nobody would take this tab out of the line afterwards.
    this.standInLine()
    if (this.leader?.leaderId !== leaderId) this.forgetLeader()
    // The terminals of the last leader end here, and the app may leave when it hears of that.
    if (this.ending) return
    if (isSame) this.leader ??= this.viewOf(leaderId)
    this.leader?.hear(here)
    this.update({ role: Role.Follower, leaderId, ...waitFor(here, isSame) })
  }
  private viewOf(leaderId: string): LeaderView {
    const { links, newId, revision: rev } = this.around
    const ask = (viewer: string): void =>
      this.channel.post({ kind: Say.Show, rev, leaderId, viewer })
    return new LeaderView(leaderId, this.isSeen, {
      links,
      newId,
      ask,
      format: this.options.terminalFormat,
    })
  }
  private forgetLeader(): void {
    const { leader } = this
    this.leader = undefined
    leader?.lost()
  }
  /** Only while somebody looks at the tab. A hidden one starts nothing, and has nothing to look for. */
  private standInLine(): void {
    const { isSeen, leaderLife: life } = this
    if (!isSeen || this.place?.life === life) return
    this.leaveLine()
    const place: Place = { life, over: new AbortController() }
    const { signal } = place.over
    this.place = place
    this.around.lock.whenLeft(life, signal).then(
      () => {
        if (this.place !== place) return
        this.place = undefined
        this.join()
      },
      (error: unknown) => {
        if (!signal.aborted) void this.end(error)
      },
    )
  }
  private leaveLine(): void {
    this.place?.over.abort()
    this.place = undefined
  }

  // Whether somebody looks

  private see(sight: Sight): void {
    if (SAYS_NOTHING.has(sight)) return
    this.isSeen = sight !== Sight.Hidden && sight !== Sight.Left && !this.around.view?.isHidden()
    this.leader?.see(this.isSeen)
    if (this.isSeen) this.isShown()
    else this.isHidden()
  }
  private isShown(): void {
    const { role } = this.current
    // Another tab may have asked while this one was stopped.
    if (role === Role.Leader) this.sayHere()
    if (role === Role.Follower) this.standInLine()
    if (role === Role.Joining && !this.question) this.join()
  }
  private isHidden(): void {
    this.leaveLine()
    if (this.turn && (!this.turn.isLaunched || this.turn.isInLine)) this.putOff()
  }
  /** Until the tab is seen again. */
  private putOff(): void {
    this.endTurn(HIDDEN)
    this.update({ role: Role.Joining })
  }

  // This page's own runtime

  private start(): void {
    const turn = new Turn(this.around.links, () => this.sayHere())
    this.turn = turn
    this.starts = this.starts.then(() => this.run(turn))
    this.update({ role: Role.Starting })
  }
  private async run(turn: Turn): Promise<void> {
    while (this.turn === turn) {
      const owner = this.around.runtimeAvailability()
      const isFree = owner.state === RuntimeAvailabilityState.Free
      // Whoever hears that the wait is over may take the page.
      if (isFree && !this.current.wait) return this.launch(turn)
      this.update({ role: Role.Starting, ...(!isFree && { wait: Wait.Retirement }) })
      if (!isFree) await owner.released(turn.signal).catch(() => {})
    }
  }
  private async launch(turn: Turn): Promise<void> {
    const { start } = this.options
    let runtime: LeaderRuntime
    try {
      runtime = await turn.launch(start, (stage) => this.hearStage(turn, stage))
    } catch (error) {
      return this.failed(turn, error)
    }
    return this.started(turn, runtime)
  }
  private hearStage(turn: Turn, stage: Stage): void {
    if (this.turn !== turn) return
    if (stage === Stage.LockAcquired) return this.lead(turn)
    if (stage !== Stage.LockWaiting) return
    turn.standInLine(this.around.silenceMs, () =>
      this.update({ role: Role.Starting, wait: Wait.SuspendedLeader }),
    )
    if (!this.isSeen) this.putOff()
  }
  private lead(turn: Turn): void {
    if (turn.lease) return
    turn.lead()
    this.sayHere()
    this.update({ role: Role.Leader, leaderId: this.around.id })
  }
  private async started(turn: Turn, runtime: LeaderRuntime): Promise<void> {
    if (this.turn !== turn) return this.dispose(runtime)
    turn.answered(runtime)
    if (turn.hasEnded) return void this.end()
    if (this.current.role !== Role.Starting) return this.sayHere()
    // An app that tells no stages leads from here, unless its runtime has parked meanwhile.
    if (turn.isAway) this.isParked()
    else this.lead(turn)
  }
  private failed(turn: Turn, error: unknown): void {
    if (this.turn !== turn) return
    this.endTurn(STORAGE_ENDED)
    if (turn.isGivenUp) this.join()
    else void this.end(error)
  }

  private hearOfVolume(news: VolumeNews): void {
    const { turn } = this
    // Before the app's start is called, it is about the runtime that the page had before.
    if (!turn?.isLaunched) return
    if (news.fate === Fate.Starting) turn.life = news.life
    else if (news.fate === Fate.GivenUp) turn.giveUp()
    else if (news.fate === Fate.Away) this.park(turn)
    else if (news.fate === Fate.Back) this.comeBack(turn)
    else if (news.fate === Fate.Lost) this.lose(news.loss)
    else this.hasEnded(turn)
  }
  private park(turn: Turn): void {
    const hadLease = turn.lease !== undefined
    turn.park(PARKED)
    if (hadLease && this.turn === turn) this.isParked()
  }
  private isParked(): void {
    this.update({ role: Role.Parked, leaderId: this.around.id })
  }
  private comeBack(turn: Turn): void {
    turn.comeBack()
    if (this.current.role === Role.Parked) this.lead(turn)
  }
  /** When another tab went on with the volume, that one leads. Otherwise this page can't have it any more. */
  private lose(loss: OwnerLoss): void {
    if (loss.reason !== OwnerLossReason.Superseded) return void this.end(errorOf(loss))
    this.endTurn(STORAGE_ENDED)
    this.join()
  }
  /** The app has ended its runtime. Before its start has answered, it may make another one. */
  private hasEnded(turn: Turn): void {
    if (turn.runtime) return void this.end()
    turn.loseRuntime(STORAGE_ENDED)
    if (this.turn === turn) this.update({ role: Role.Starting })
  }
  private endTurn(reason: string): void {
    const { turn } = this
    if (!turn) return
    this.turn = undefined
    if (turn.runtime) this.keepUntil(this.dispose(turn.runtime))
    turn.end(reason)
  }
  /** Somebody always hears that something was not saved: whoever calls `leave()`, or else the page's error handler. */
  private async dispose(runtime: LeaderRuntime): Promise<void> {
    try {
      await runtime.dispose()
    } catch (error) {
      if (this.ending) this.failure ??= { error }
      if (!this.isAwaited || this.failure?.error !== error) reportLater(error)
    }
  }
  private keepUntil(end: Promise<void>): void {
    this.ends.add(end)
    void end.then(() => this.ends.delete(end))
  }

  // The end

  /** Whoever asks for it again waits for the same end. */
  private end(error?: unknown): Promise<void> {
    if (this.ending) return this.ending
    const { promise, resolve } = Promise.withResolvers<void>()
    this.ending = promise
    resolve(this.stop(error))
    return promise
  }
  private async stop(error: unknown): Promise<void> {
    this.stopAsking()
    this.leaveLine()
    for (const stop of this.stopListening) stop()
    this.endTurn(LEFT)
    this.update({ role: Role.Ended, ...(error !== undefined && { error: asError(error) }) })
    await this.starts
    await Promise.all(this.ends)
    this.channel.close()
  }

  private update(next: PresenceState): void {
    const { role, wait, leaderId } = this.current
    if (role === Role.Ended) return
    if (role === next.role && wait === next.wait && leaderId === next.leaderId) return
    const { leader } = this
    if (next.role !== Role.Follower) this.leader = undefined
    this.current = next
    this.listeners.tell(next)
    // Last, because the app may leave when it hears that its terminals end.
    if (this.leader || !leader) return
    if (next.role === Role.Ended) leader.disconnect()
    else leader.lost()
  }
}

function waitFor({ phase }: Here, isSame: boolean): Pick<PresenceState, "wait"> {
  if (!isSame) return { wait: Wait.OtherVersion }
  return phase === Phase.Ready ? {} : { wait: Wait.Leader }
}
const errorOf = ({ reason, message }: OwnerLoss): Error =>
  reason === OwnerLossReason.StorageLost
    ? new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, CLEARED)
    : new Error(message)
const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error))
