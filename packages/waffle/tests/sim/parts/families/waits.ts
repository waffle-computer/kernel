/** The tree is fixed at birth. Nobody forks again or changes group. */
import { CONTINUED, stoppedBy } from "../../../../kernel/abi/child-status.ts"
import { Errno, ProcState, Signal, WOULD_BLOCK } from "../../../../kernel/tables/layout.ts"
import { WaitEvent, WaitFor } from "../../../../kernel/tables/process.ts"
import { Sleeps } from "./sleeps.ts"
import { FamilyKnown } from "./known.ts"
import type { Note, Rules } from "../../threads.ts"
import {
  CHILD,
  children,
  extra,
  type Family,
  How,
  INIT,
  inGroup,
  N,
  News,
  Orphan,
  pageOf,
  PARENT,
  Saw,
} from "./plan.ts"
import { FamilyProperty as Rule, Moment, Order } from "./properties.ts"

const EXIT_SHIFT = 8
interface Child {
  readonly actor: number
  readonly pid: number
  readonly status: number
  parent: number
  ended: boolean
}
function statusOf(plan: Family, actor: number): number {
  if (actor === CHILD && plan.how === How.LOST) return Signal.KILL
  if (actor === CHILD && plan.how === How.SIGNAL) return Signal.QUIT
  if (plan.how === How.GROUP && inGroup(actor)) return Signal.QUIT
  return (plan.codes[actor - CHILD] ?? 0) << EXIT_SHIFT
}
interface Try {
  readonly ask: Note
  readonly eligible: readonly Child[]
  readonly ready: readonly Child[]
  readonly zombie: boolean
}

/** An end and a wait take the same lock. Compare them in the order in which they give it back, even if
 * the program that made the call has not yet seen its answer. */
export class Waits {
  private readonly sleeps: Sleeps
  private readonly group: number
  private readonly left = new Map<number, Child>()
  private readonly asking = new Map<number, Note>()
  private readonly tries = new Map<number, Try>()
  private readonly ending = new Set<number>()
  private news: WaitEvent | undefined
  private state = ProcState.Running
  private readonly sending = new Map<number, number>()
  constructor(
    private readonly rules: Rules,
    private readonly plan: Family,
    private readonly rust: boolean,
    pidOf: (actor: number) => number,
  ) {
    this.group = pidOf(CHILD)
    this.sleeps = new Sleeps(rules, plan)
    const add = (actor: number, parent: number) => {
      this.left.set(actor, {
        actor,
        parent,
        pid: pidOf(actor),
        status: statusOf(plan, actor),
        ended: false,
      })
    }
    add(PARENT, INIT)
    for (const actor of children(plan)) add(actor, PARENT)
    if (plan.orphan !== Orphan.NONE) add(extra(plan), CHILD)
  }
  add(note: Note): void {
    this.sleeps.add(note)
    const { actor, kind, a } = note
    switch (kind) {
      case N.ASKS:
        this.asking.set(actor, note)
        break
      case N.ANSWER:
        this.answer(note)
        break
      case N.ENDS:
        this.ending.add(actor)
        break
      case N.SEND:
        this.sending.set(actor, a)
        break
      case N.SENT:
        this.sending.delete(actor)
        break
      case Saw.STATE:
        this.state = a
        break
    }
  }
  released(actor: number): void {
    const ask = this.asking.get(actor)
    if (ask) this.tries.set(actor, this.look(ask))
    const signal = this.sending.get(actor)
    if (signal === Signal.STOP) this.news = WaitEvent.Stopped
    if (signal === Signal.CONT) this.news = WaitEvent.Continued
    if (actor === CHILD && this.plan.how === How.LOST && this.state === ProcState.Running) return
    if (this.ending.delete(actor)) this.end(actor)
    // A takeover can undo the last part of exit before burial. Only use the state to date that
    // change. The Worker died by SIGKILL either way, and its parent must still collect it.
    if (actor === pageOf(this.plan) && this.state !== ProcState.Running) this.end(CHILD)
  }
  private end(actor: number): void {
    const child = this.left.get(actor)
    if (!child || child.ended) return
    child.ended = true
    if (child.parent === PARENT && this.plan.news === News.IGNORE) this.left.delete(actor)
    if (actor === CHILD && this.plan.orphan !== Orphan.NONE)
      this.left.get(extra(this.plan))!.parent = INIT
  }
  private look(ask: Note): Try {
    const { actor, a: which, b: id, d } = ask
    const matches = Array.from(this.left.values()).filter((child) => {
      if (child.parent !== actor) return false
      if (which === WaitFor.Pid) return child.pid === id
      return which === WaitFor.Any || (id === this.group && inGroup(child.actor))
    })
    const event = Math.abs(d)
    const ends = event === WaitEvent.Ended
    const eligible = matches.filter((child) => ends || !child.ended)
    const ready = eligible.filter((child) =>
      ends ? child.ended : child.actor === CHILD && event === this.news,
    )
    const zombie = matches.length === 1 && !eligible.length
    if (zombie) this.rules.sometimes(Order.ZOMBIE)
    return { ask, ready, eligible, zombie }
  }
  private answer({ actor, a: answer, b: pid, d: status, step }: Note): void {
    const { rules } = this
    const { ask, ready, eligible, zombie } = this.tries.get(actor)!
    this.asking.delete(actor)
    this.tries.delete(actor)
    const detail = `actor ${actor} got ${answer}, pid ${pid}, status ${status} at step ${step}`
    if (
      !this.rust &&
      zombie &&
      ask.d === -WaitEvent.Stopped &&
      answer === 0 &&
      pid === 0 &&
      status === 0
    ) {
      rules.sometimes(FamilyKnown.ZOMBIE)
      return
    }
    if (!eligible.length) {
      rules.always(
        Rule.WAIT,
        answer === -Errno.CHILD,
        "a wait without a child did not give ECHILD",
        detail,
      )
      return
    }
    if (!ready.length) {
      const right = ask.d > 0 ? answer === WOULD_BLOCK : answer === 0 && pid === 0 && status === 0
      rules.always(Rule.WAIT, right, "a child can change but none has news yet", detail)
      if (ask.d < 0) rules.sometimes(Moment.EMPTY)
      if (answer === WOULD_BLOCK)
        this.sleeps.waits(
          ask,
          eligible.map((child) => child.actor),
        )
      return
    }
    const child = ready.find((one) => one.pid === pid)
    rules.always(
      Rule.CHILD,
      answer === 0 && child !== undefined,
      "wait missed a child or returned one it could not collect",
      detail,
    )
    if (!child) return
    const event = Math.abs(ask.d)
    if (event === WaitEvent.Ended) {
      rules.always(Rule.STATUS, status === child.status, "wrong exit status", detail)
      this.left.delete(child.actor)
      if (child.actor === extra(this.plan)) rules.sometimes(Moment.ADOPTED)
      if (actor === PARENT && ask.d < 0) rules.sometimes(Moment.READY)
      return
    }
    const expected = event === WaitEvent.Stopped ? stoppedBy(Signal.STOP) : CONTINUED
    rules.always(Rule.RESUME, status === expected, "wrong stop or continue status", detail)
    this.news = undefined
  }
  finish(): void {
    this.rules.always(
      Rule.CHILD,
      !this.left.size,
      "a child was never collected",
      Array.from(this.left.keys()).join(", "),
    )
  }
}
