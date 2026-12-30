/**
 * Nobody sleeps on while its call could go on. The kernel calls everybody who waits for what has changed, so this holds for each of
 * several. That somebody was called is what the simulator saw, and not what the kernel notes about those who wait.
 */
import { KernelRows as K } from "../../../kernel/core.ts"
import { LOCK_OWNER } from "../../../../kernel/tables/store.ts"
import type { Note, Rules } from "../../threads.ts"
import { Comes } from "./model.ts"
import type { Party } from "./party.ts"
import { actorAt, N } from "./plan.ts"
import { SocketMoment as Moment, SocketProperty as Property } from "./properties.ts"

/** What it says of a sleep, by the call that sleeps. */
const SLEEPS: ReadonlyMap<N, string> = new Map([
  [N.CONNECTS, Moment.FULL],
  [N.ACCEPTS, Moment.EMPTY],
  [N.READS, Moment.SILENT],
  [N.WRITES, Moment.CROWDED],
])

export class Sleepers {
  /** Something has changed since the last look at them. */
  private isNew = false
  constructor(
    private readonly rules: Rules,
    private readonly parties: readonly Party[],
  ) {}
  /** Who sleeps in this call now. */
  areIn(call: N): boolean {
    return this.parties.some(({ isAsleep, call: its }) => isAsleep && its?.does === call)
  }
  changes(party: Party): void {
    this.isNew = true
    party.isBusy = party.hasChanged = true
  }
  locks({ a: old, b: now }: Note, party: Party): void {
    if ((old & LOCK_OWNER) === (now & LOCK_OWNER)) return
    if (now !== 0) {
      party.isBusy = party.isAsleep = party.hasChanged = false
      return
    }
    const { call } = party
    // It has looked, and hears of whatever comes after that. A call that has made a change was asked at that moment.
    if (!party.hasChanged && call?.answer === undefined) call?.looks()
    party.isCalled = false
  }
  /** Somebody has changed this word. */
  calls(word: number): void {
    const at = word - K.PROC_BASE
    if (at < 0 || at % K.P.WORDS !== K.P.Wake) return
    const party = this.parties[actorAt(Math.floor(at / K.P.WORDS))]
    if (party) party.isCalled = true
  }
  sleeps({ actor, step }: Note, party: Party): void {
    const { call } = party
    const waits = call?.answer === undefined && call?.seen?.comes === Comes.WAITS && !call.tries
    const what = call ? N[call.does] : "no call"
    this.rules.always(
      Property.WAITS,
      waits,
      call?.tries ? "somebody sleeps who doesn't want to wait" : "a call sleeps that could go on",
      `actor ${actor} at step ${step}, in ${what}`,
    )
    if (!waits) return
    this.rules.sometimes(SLEEPS.get(call.does)!)
    party.isBusy = false
    party.isAsleep = this.isNew = true
  }
  dies(party: Party): void {
    party.isAsleep = false
    party.isGone = true
    // It may have ended before it called anybody. The page looks after that.
    party.isBusy = true
    party.call = undefined
  }
  /** After each note. Whoever has changed something may still be about to call them. */
  look(note: Note): void {
    const { parties } = this
    if (!this.isNew || parties.some(({ isBusy }) => isBusy)) return
    this.isNew = false
    this.haveReasons(note, ({ isCalled }) => !isCalled)
  }
  /** Nobody has done anything for a long time, so whoever was called has looked again too. */
  finish(note: Note): void {
    this.haveReasons(note, () => true)
  }
  private haveReasons({ step }: Note, counts: (party: Party) => boolean): void {
    for (const [actor, party] of this.parties.entries()) {
      const { call, isAsleep } = party
      if (!isAsleep || !counts(party)) continue
      this.rules.always(
        Property.WAITS,
        call!.mayWait(),
        "somebody sleeps on although its call could go on",
        `actor ${actor} at step ${step}, in ${N[call!.does]}`,
      )
    }
  }
}
