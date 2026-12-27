import { Signal } from "../../../kernel/core.ts"
import type { Note, Rules } from "../../threads.ts"
import { CAUGHT, CHILD, extra, type Family, How, INIT, N, News, PARENT, Saw } from "./plan.ts"
import { FamilyProperty as Rule, Moment, Order } from "./properties.ts"

export class Signals {
  private readonly handled: number[] = []
  private reports = 0
  private sent = false
  private blocking = false
  private leaving = false
  private unblocked = false
  private resumed = false
  private stopped = false
  private continued = false
  constructor(
    private readonly rules: Rules,
    private readonly plan: Family,
  ) {}
  add(note: Note, holder: number): void {
    const { actor, kind, a, b } = note
    const helper = extra(this.plan)
    switch (kind) {
      case N.SENT:
        this.rules.always(Rule.SIGNAL, b === 0, "a signal could not be sent", String(b))
        if (a === CAUGHT) this.sent = true
        break
      case N.BLOCK:
        this.blocking = this.sent
        break
      case Saw.MASK:
        if (a === helper && holder === INIT && this.plan.how === How.THREAD)
          this.rules.sometimes(Order.MASK)
        break
      case N.BLOCKED:
        this.rules.always(
          Rule.FIRST,
          !this.blocking || this.handled.includes(helper),
          "the last thread blocked a signal that had already arrived",
        )
        this.leaving = true
        break
      case N.UNBLOCK:
        if (actor === CHILD) this.unblocked = true
        if (actor === PARENT)
          this.rules.always(Rule.NEWS, this.reports === 0, "SIGCHLD got through the mask")
        break
      case N.HANDLED:
        this.handle(note)
        break
      case Saw.STOPPED:
        if (a === CHILD && b === Signal.STOP) this.stopped = true
        if (a === CHILD && !b && this.stopped) this.continued = true
        break
      case N.RESUMED:
        this.rules.always(Rule.RESUME, this.continued, "a child went on before SIGCONT")
        this.resumed = true
        this.rules.sometimes(Moment.RESUMED)
        break
    }
  }
  private handle({ actor, a }: Note): void {
    if (actor === PARENT) {
      this.rules.always(Rule.NEWS, a === Signal.CHLD, "another signal reached the parent")
      this.reports++
      return
    }
    const survivor = actor === CHILD
    const eligible = survivor ? this.unblocked : !this.leaving
    this.rules.always(Rule.SIGNAL, eligible && a === CAUGHT, "a thread took a signal it held back")
    this.handled.push(actor)
    this.rules.sometimes(survivor ? Moment.LATE : Moment.EARLY)
  }
  finish(): void {
    const { news, how } = this.plan
    const catches = news === News.BLOCK || news === News.HANDLE
    this.rules.always(
      Rule.NEWS,
      this.reports === Number(catches),
      "wrong number of pending SIGCHLD signals",
      String(this.reports),
    )
    this.rules.always(
      Rule.SIGNAL,
      this.handled.length === Number(how === How.THREAD),
      "a signal was lost or taken twice",
      this.handled.join(", "),
    )
    this.rules.always(
      Rule.RESUME,
      this.resumed === (how === How.STOP),
      "a stopped child did not resume",
    )
  }
}
