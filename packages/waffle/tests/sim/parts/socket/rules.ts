/**
 * What the sockets of one computer do, compared with a model of Linux, see `model.ts`. The simulator sees each change of the tables
 * at the moment at which it is made, and the rules make the same call then. So they know what the call has to say, which bytes go
 * where, and who has nothing to wait for any more. Of what the kernel notes they take which sockets are connected, which pipe brings
 * the bytes of each, how many find room there, and who has a block on loan for a long write. They never look at its errors, at the
 * queue of the listener or at who waits.
 */
import { AREA } from "../../../../kernel/core/area.ts"
import { BLOCK_BYTES, Errno, NetErrno } from "../../../kernel/core.ts"
import { Seen } from "../../lock/watch.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { joined, type Run, textOf } from "../runs.ts"
import { Changes } from "./changes.ts"
import { SocketKnown } from "./known.ts"
import { Comes, type End, Listener, type Result } from "./model.ts"
import { Call, GIVES_FILE, Party } from "./party.ts"
import { actorsOf, N, pageOf, Saw, type SocketPlan } from "./plan.ts"
import { CLEARED, SocketMoment as Moment, SocketProperty as Property } from "./properties.ts"
import { Sleepers } from "./sleepers.ts"
import { Sockets } from "./sockets.ts"

const WORKS: Result = { comes: Comes.ANSWERS, answer: 0, change: () => {} }
const HEARD: ReadonlyMap<number, string> = new Map([
  [-NetErrno.CONNREFUSED, Moment.REFUSED],
  [-NetErrno.INPROGRESS, Moment.LATER],
  [-Errno.NFILE, Moment.NO_PIPES],
  [-NetErrno.CONNRESET, Moment.RESET],
  [-Errno.PIPE, Moment.BROKEN],
])
const TURNED_AWAY: ReadonlyMap<N, string> = new Map([
  [N.CONNECTS, Moment.TURNED_AWAY],
  [N.ACCEPTS, Moment.NOBODY],
])

/** So many bytes go in with one step of a write. */
const mostOf = ({ hasBlock }: Party): number => (hasBlock ? BLOCK_BYTES : AREA.STAGE_BYTES)

export interface Left {
  readonly sockets: number
  readonly files: number
  readonly pipes: number
  readonly blocks: number
  /** Processes that still have a file which they are about to close. */
  readonly closing: number
}

class Story {
  readonly parts: PartRules
  private readonly changes = new Changes()
  private readonly parties: readonly Party[]
  private readonly listener: Listener
  private readonly sockets: Sockets
  private readonly sleepers: Sleepers
  /** What a reader should have got with its last call, and what it says of it. */
  private readonly due = new Map<number, readonly Run[]>()
  private readonly got = new Map<number, Run[]>()
  /** Servers that have not closed the listener yet. */
  private readonly holders: Set<number>
  /** The page ends whoever is left, and nobody has to go on any more. */
  private isFinished = false

  constructor(
    private readonly rules: Rules,
    private readonly plan: SocketPlan,
  ) {
    this.parts = new PartRules(rules, pageOf(plan))
    this.parties = Array.from({ length: actorsOf(plan) }, () => new Party())
    this.listener = new Listener(plan.isLocal, plan.backlog)
    this.holders = new Set(plan.servers.keys())
    const { parties, listener, changes } = this
    this.sockets = new Sockets(rules, plan, parties, listener, changes)
    this.sleepers = new Sleepers(rules, parties)
  }
  add(note: Note): void {
    this.parts.add(note)
    const { actor, kind } = note
    if (kind >= Saw.FILE_KIND && kind < Saw.COMMIT) return this.changes.see(note)
    const party = this.parties[actor]!
    if (kind > 0 && kind <= N.BURIED) this.says(note, party)
    else this.sees(note, party)
    if (!this.isFinished) this.sleepers.look(note)
  }
  private sees(note: Note, party: Party): void {
    switch (note.kind) {
      case Saw.COMMIT:
        return this.commits(note, party)
      case Seen.LOCK:
        return this.sleepers.locks(note, party)
      case Called.CHANGED:
        return this.sleepers.calls(note.a)
      case Called.SLEEPS:
        return this.sleepers.sleeps(note, party)
      case Happened.DIED:
        this.compare(note.actor)
        return this.sleepers.dies(party)
    }
  }
  private commits(note: Note, party: Party): void {
    const made = this.changes.commit()
    if (made.isTakenBack && note.actor === pageOf(this.plan)) this.rules.sometimes(Moment.UNDONE)
    if (made.hasClearedFree) this.rules.sometimes(CLEARED)
    this.reaches(party.call?.does)
    this.sleepers.changes(party)
    this.sockets.made(made, note, party)
  }

  /** Whom a change of the listener finds asleep. */
  private reaches(does: N | undefined): void {
    const { rules, sleepers } = this
    const connects = sleepers.areIn(N.CONNECTS)
    if (does === N.LISTENS && connects) rules.sometimes(Moment.LONGER)
    if (does === N.STOPS && (connects || sleepers.areIn(N.ACCEPTS))) rules.sometimes(Moment.STOPPED)
  }

  // What a program says

  private says(note: Note, party: Party): void {
    const { actor, kind, a, b, d, step } = note
    if (kind === N.RUN) return void this.got.get(actor)?.push({ writer: a, first: b, length: d })
    this.compare(actor)
    party.isBusy = party.isAsleep = false
    if (party.call) return this.answers(note, party, party.call)
    switch (kind) {
      case N.CLOSES:
        return void (party.hasClosed = true)
      case N.CLOSED:
        return this.rules.always(
          Property.OPEN,
          a === 0 && party.end === undefined,
          "a side of a connection is still there after its close",
          `actor ${actor} heard ${a} at step ${step}`,
        )
      case N.LEAVES:
        return void (party.hasLeft = true)
      case N.LEFT:
        return this.leaves(actor, a, step)
      case N.ENDS:
        return void (party.hasLeft = party.hasClosed = true)
      case N.GONE:
        return void (party.isGone = true)
      case N.FINISH:
        this.isFinished = true
        return this.sleepers.finish(note)
      case N.BURIED:
        this.parties[a]!.isBusy = false
        if (this.holders.has(a)) this.leaves(a, 0, step)
        return this.parts.buried(a)
      case N.MAKES:
      case N.ACCEPTS:
        party.hasClosed = false
        party.tries = a !== 0
    }
    party.call = this.callOf(note, party)
  }
  /** This server has closed the listener, or the page has closed it for one that ended. */
  private leaves(actor: number, answer: number, step: number): void {
    const { holders, rules, sockets } = this
    holders.delete(actor)
    rules.always(
      Property.OPEN,
      answer === 0 && (holders.size > 0 || !sockets.isListenerOpen),
      "the listener is still open after its close",
      `actor ${actor} heard ${answer} at step ${step}, and ${holders.size} others have it`,
    )
  }
  private callOf({ actor, kind, a, b, d }: Note, party: Party): Call | undefined {
    const { listener, plan, rules } = this
    const { end, tries } = party
    const { listenerTries } = plan
    const sent = (length: number): void => {
      if (end!.isTooLate) rules.sometimes(SocketKnown.LATE_BYTES)
      end!.peer!.inbox.put([{ writer: actor, first: d, length }])
    }
    const shut = (): void => {
      if (end!.wasReset) rules.sometimes(SocketKnown.SHUT_AFTER_RESET)
    }
    const accepted = (child: End): void => void (party.end = child)
    switch (kind) {
      case N.MAKES:
        return new Call(kind, false, () => WORKS)
      case N.CONNECTS:
        return new Call(kind, tries, () => end!.connect(listener, !tries, this.sockets.hasPipes))
      case N.ACCEPTS:
        return new Call(kind, listenerTries, () => listener.accept(!listenerTries, accepted))
      case N.WRITES:
        return new Call(
          kind,
          tries,
          (hasWaited) => end!.write(a, a < b, hasWaited, mostOf(party), sent),
          () => end!.isShort(a),
        )
      case N.READS:
        return new Call(kind, tries, () => end!.read(a, (runs) => void this.due.set(actor, runs)))
      case N.SHUTS:
        return new Call(kind, false, () => end!.shutdown(a, shut))
      case N.LISTENS:
        return new Call(kind, false, () => listener.listen(a))
      case N.STOPS:
        return new Call(kind, false, () => listener.shutdown(a))
    }
    return undefined
  }
  private answers({ actor, a, step }: Note, party: Party, call: Call): void {
    const { does } = call
    party.call = undefined
    const due = call.due()
    const said = GIVES_FILE.has(does) && a > 0 ? 0 : a
    const should = due === undefined ? "before its call was over" : `and not ${due}`
    this.rules.always(
      Property.ANSWERS,
      said === due,
      "a call says something else than it should",
      `actor ${actor} heard ${a} ${should}, in ${N[does]} at step ${step}`,
    )
    const heard = a === -Errno.AGAIN ? TURNED_AWAY.get(does) : HEARD.get(a)
    if (heard !== undefined) this.rules.sometimes(heard)
    if (does === N.WRITES) this.hasNoLoan(actor, step, party)
    if (does !== N.READS) return
    if (a === 0) this.rules.sometimes(Moment.END)
    if (a > 0) this.got.set(actor, [])
  }
  private hasNoLoan(actor: number, step: number, { hasBlock }: Party): void {
    this.rules.always(
      Property.LEFT,
      !hasBlock,
      "a write is over, and its Worker still has a block for it",
      `actor ${actor} at step ${step}`,
    )
  }
  /** Once a reader does something else, it has told all that it got. */
  private compare(actor: number): void {
    const got = this.got.get(actor)
    if (got === undefined) return
    const [should, has] = [joined(this.due.get(actor) ?? []), joined(got)].map(textOf)
    this.due.delete(actor)
    this.got.delete(actor)
    this.rules.always(
      Property.BYTES,
      should === has,
      "a reader got other bytes than the other side has sent",
      `actor ${actor} got ${has} and not ${should}`,
    )
  }
  end(): void {
    for (const actor of Array.from(this.got.keys())) this.compare(actor)
  }
}

export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: SocketPlan,
  memory: SharedArrayBuffer,
  left: Left,
): void {
  const story = new Story(rules, plan)
  for (const note of notes) story.add(note)
  story.end()
  const { sockets, files, pipes, blocks, closing } = left
  rules.always(
    Property.LEFT,
    sockets === 0 && files === 0 && pipes === 0 && blocks === 0 && closing === 0,
    "something is still taken by sockets that nobody has",
    `${sockets} sockets, ${files} files, ${pipes} pipes, ${blocks} blocks, and ${closing} to be closed`,
  )
  story.parts.end(memory)
}
