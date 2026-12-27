/**
 * What a following tab sees of the leading one. For now it can run a command there and gets what it prints. A real
 * one shows the leader's terminals over the same channel. Nothing said here decides who leads.
 */
import { BroadcastChannelConstructor } from "../../proc/intrinsics/channels.ts"
import type { Lost } from "./news.ts"

const Kind = {
  WHO: "who",
  LEADING: "leading",
  LOST: "lost",
  RUN: "run",
  RESULT: "result",
} as const
type Message =
  | { readonly kind: typeof Kind.WHO }
  /** `lost`: what the leader's volume has lost. Its app can only tell the person who looks at that tab. */
  | { readonly kind: typeof Kind.LEADING; readonly tab: string; readonly lost?: Lost | undefined }
  /** Just found, by a tab that may not lead yet, or no longer. */
  | { readonly kind: typeof Kind.LOST; readonly lost: Lost }
  | { readonly kind: typeof Kind.RUN; readonly id: string; readonly script: string }
  | {
      readonly kind: typeof Kind.RESULT
      readonly id: string
      readonly value?: unknown
      readonly error?: string
    }

export class View {
  private readonly channel: BroadcastChannel
  private readonly waiting = new Map<
    string,
    { resolve(value: unknown): void; reject(error: Error): void }
  >()
  /** Runs a command here, while this tab leads. */
  private runs: ((script: string) => Promise<unknown>) | undefined
  /** The tab that last said it leads. */
  leader: string | undefined
  private readonly tellLeader = new Set<() => void>()
  /** What is missing in the volume that this tab has mounted. */
  private lost: Lost | undefined
  /** What `onLost` was called with last. Whoever leads next finds the same. */
  private told: Lost | undefined

  constructor(
    volume: string,
    private readonly tab: string,
    /** Hears of each loss once, whichever tab has found it. */
    private readonly onLost: (lost: Lost) => void,
  ) {
    this.channel = new BroadcastChannelConstructor(`view:${volume}`)
    this.channel.onmessage = ({ data }: MessageEvent<Message>) => this.receive(data)
    this.post({ kind: Kind.WHO })
  }
  private post(message: Message): void {
    this.channel.postMessage(message)
  }

  private receive(message: Message): void {
    if (message.kind === Kind.LEADING) {
      if (this.leader !== message.tab) this.giveUpWaiting()
      this.follow(message.tab)
      this.tellLost(message.lost)
    } else if (message.kind === Kind.LOST) this.tellLost(message.lost)
    else if (message.kind === Kind.RESULT) this.settle(message.id, message.value, message.error)
    else if (!this.runs) return
    else if (message.kind === Kind.WHO) this.sayLeading()
    else void this.answer(message.id, message.script, this.runs)
  }
  private async answer(
    id: string,
    script: string,
    run: (script: string) => Promise<unknown>,
  ): Promise<void> {
    try {
      this.post({ kind: Kind.RESULT, id, value: await run(script) })
    } catch (error) {
      this.post({ kind: Kind.RESULT, id, error: String(error) })
    }
  }
  private settle(id: string, value: unknown, error: string | undefined): void {
    const waiting = this.waiting.get(id)
    this.waiting.delete(id)
    if (error === undefined) waiting?.resolve(value)
    else waiting?.reject(new Error(error))
  }

  /** Settled when some tab says that it leads. */
  seen(): Promise<void> {
    return this.leader ? Promise.resolve() : new Promise((resolve) => this.tellLeader.add(resolve))
  }
  run<T>(script: string): Promise<T> {
    const id = crypto.randomUUID()
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject })
      this.post({ kind: Kind.RUN, id, script })
    })
  }
  /** This tab leads now, or no longer. Whatever it had asked the last leader has no answer any more. */
  lead(run: ((script: string) => Promise<unknown>) | undefined): void {
    this.runs = run
    if (!run) {
      if (this.leader === this.tab) this.leader = undefined
      return
    }
    this.follow(this.tab)
    this.giveUpWaiting()
    this.sayLeading()
  }
  /**
   * What is missing in the volume that this tab has mounted. The others hear of it at once, because the next tab that leads may not find
   * it any more: a save writes the place again that the device didn't give. It may be the last save of a tab that is hidden and leads no
   * longer. Those that come later hear it when they ask who leads, if it is still this tab.
   */
  hasFound(lost: Lost | undefined): void {
    this.lost = lost
    if (!lost) return
    this.tellLost(lost)
    this.post({ kind: Kind.LOST, lost })
  }
  private sayLeading(): void {
    this.post({ kind: Kind.LEADING, tab: this.tab, lost: this.lost })
  }
  private tellLost(lost: Lost | undefined): void {
    const { told } = this
    if (!lost || (lost.since === told?.since && lost.isInDoubt === told.isInDoubt)) return
    this.told = lost
    this.onLost(lost)
  }
  private follow(leader: string): void {
    this.leader = leader
    for (const tell of this.tellLeader) tell()
    this.tellLeader.clear()
  }
  private giveUpWaiting(): void {
    for (const { reject } of this.waiting.values()) reject(new Error("the leading tab is gone"))
    this.waiting.clear()
  }
  close(): void {
    this.channel.close()
  }
}
