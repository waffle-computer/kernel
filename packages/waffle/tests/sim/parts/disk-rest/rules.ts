/** What the page has to know in the end. Whether something is unsaved is worked out here from the files, not from what the kernel says of it. */
import { FileState, Head, InodeField } from "../../../../kernel/tables/store.ts"
import { nsAt } from "../../../../store/time.ts"
import { AT, storeWords } from "../../lock/tables.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { PartRules } from "../rules.ts"
import { LeftLook } from "./look.ts"
import { Act, diskOf, isLasting, N, PAGE, type RestPlan, Saw } from "./plan.ts"
import {
  NOTE_DROPPED,
  RestExtra as Extra,
  RestMoment as Moment,
  RestProperty as Property,
} from "./properties.ts"

/** The disk never takes anything here. So a file or directory with a name that was changed after the start is unsaved. */
function isAnyUnsaved(memory: SharedArrayBuffer): boolean {
  const w = storeWords(memory)
  const saved = nsAt(w, Head.LATEST_SAVED)
  return Array.from({ length: AT.inodes }, (_, ino) => AT.inode + ino * InodeField.WORDS).some(
    (row) =>
      w[row + InodeField.MODE] !== 0 &&
      w[row + InodeField.NLINK] !== 0 &&
      nsAt(w, row + InodeField.CTIME) > saved,
  )
}

/** An act of a program, from its beginning until its call is back or what is left of it is put right. */
interface Deed {
  readonly actor: number
  readonly act: number
  readonly from: number
  until: number
  isDone: boolean
}
class Deeds {
  readonly all: Deed[] = []
  private readonly open = new Map<number, Deed>()
  add({ actor, kind, a, b, step }: Note): void {
    if (kind === N.CHANGES) {
      const deed = { actor, act: a, from: step, until: Infinity, isDone: false }
      this.all.push(deed)
      this.open.set(actor, deed)
    }
    if (kind === N.CHANGED) this.end(actor, step, b >= 0)
    if (kind === N.BURIED) this.end(a, step, false)
  }
  private end(actor: number, step: number, isDone: boolean): void {
    const deed = this.open.get(actor)
    this.open.delete(actor)
    if (deed) Object.assign(deed, { until: step, isDone })
  }
  isOpen(actor: number): boolean {
    return this.open.has(actor)
  }
  asksForSave(actor: number): boolean {
    return this.open.get(actor)?.act === Act.SYNC
  }
  /** Lasting changes only. */
  some(isIt: (deed: Deed) => boolean): boolean {
    return this.all.some((deed) => isLasting(deed.act) && isIt(deed))
  }
}

class RestRules {
  private readonly part: PartRules
  private readonly deeds = new Deeds()
  private readonly disk: number
  /** In whose change the disk Worker looks, and whether that program has ended with the lock. */
  private middle: number | undefined
  private hasLostMiddle = false
  private isInLine = false
  /** How often programs have woken the disk Worker in line, and at all. */
  private readonly wakes = { inLine: 0, all: 0 }
  private leftFrom = 0
  /** A page that is left looks through the files. */
  private isLeaving = false
  private readonly look = new LeftLook()
  private hasNote = false
  constructor(
    private readonly rules: Rules,
    plan: RestPlan,
  ) {
    this.part = new PartRules(rules, PAGE)
    this.disk = diskOf(plan)
  }
  add(note: Note): void {
    const { actor, kind, a } = note
    this.part.add(note)
    this.deeds.add(note)
    this.look.add(note)
    if (kind === N.BURIED) this.part.buried(a)
    if (kind === Saw.FILE) this.isInLine = a === FileState.RETURNING
    if (kind === Saw.WAKES) this.wakesDisk(actor)
    if (kind === Happened.DIED) this.died(actor)
    if (kind === Saw.UNDONE && this.hasLostMiddle) this.rules.sometimes(Moment.TAKEN_BACK)
    if (kind === N.ASKS) this.asks()
    if (kind === N.ANSWERED) this.answered()
    if (kind === N.LEAVES) this.leaves(note)
    if (kind === Saw.NAME_LOST && this.isLeaving) this.rules.sometimes(Moment.REMOVED)
    if (kind === N.LEFT) this.left(note)
    if (kind === N.OVER) this.hasNote = a !== 0
  }
  private leaves({ step }: Note): void {
    this.leftFrom = step
    this.isLeaving = true
  }
  private asks(): void {
    const { holder } = this.part.lock.owners
    if (holder !== PAGE && holder !== this.disk && this.deeds.isOpen(holder)) this.middle = holder
    if (this.middle !== undefined) this.rules.sometimes(Moment.MIDDLE)
  }
  /** Whoever has given the lock back before that leaves nothing half done. */
  private died(actor: number): void {
    if (actor === this.middle && actor === this.part.lock.owners.holder) this.hasLostMiddle = true
  }
  private answered(): void {
    this.middle = undefined
    this.hasLostMiddle = false
  }
  private wakesDisk(actor: number): void {
    if (actor === PAGE || actor === this.disk) return
    // That is not for a change, and may happen as often as programs like.
    if (this.deeds.asksForSave(actor)) return this.rules.sometimes(Moment.ASKED)
    this.wakes.all++
    if (!this.isInLine) return
    this.wakes.inLine++
    this.rules.sometimes(Moment.IN_LINE)
    this.rules.always(
      Extra.ONCE,
      this.wakes.inLine === 1,
      "a program wakes the disk Worker again, which waits in line and looks by itself",
      `actor ${actor}`,
    )
  }
  /**
   * What goes on meanwhile may count or not. But a change that was over before counts, also when another one follows. `LeftLook` has the
   * only way in which the kernel misses both.
   */
  private left({ a, step }: Note): void {
    const { rules, deeds, leftFrom } = this
    const hasNote = a !== 0
    this.isLeaving = false
    if (hasNote) rules.sometimes(Moment.LEFT)
    if (!deeds.some(({ from }) => from < step))
      rules.always(
        Extra.LEFT_QUIET,
        !hasNote,
        "a page that is left notes a loss, and nothing was changed",
      )
    if (!deeds.some(({ isDone, until }) => isDone && until <= leftFrom)) return
    if (this.look.hasMissedBoth && !hasNote) return rules.sometimes(NOTE_DROPPED)
    rules.always(Extra.LEFT, hasNote, "a page that is left notes nothing of what isn't saved")
  }
  end(memory: SharedArrayBuffer): void {
    const { rules, deeds, wakes, hasNote } = this
    const isUnsaved = isAnyUnsaved(memory)
    if (wakes.all > 0 && !isUnsaved) rules.sometimes(Moment.NAMELESS)
    if (hasNote) rules.sometimes(Moment.NOTED)
    rules.always(
      Property.KEPT,
      isUnsaved || !deeds.some(({ isDone }) => isDone),
      "a change is gone although its call has worked",
    )
    rules.always(
      Property.HEARD,
      hasNote || !isUnsaved,
      "a change would be lost with this tab, and nobody has heard of it",
    )
    rules.always(
      Property.QUIET,
      isUnsaved || !hasNote,
      "the tab says that something is lost, and everything is saved",
    )
    this.part.end(memory)
  }
}
export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: RestPlan,
  memory: SharedArrayBuffer,
): void {
  const all = new RestRules(rules, plan)
  for (const note of notes) all.add(note)
  all.end(memory)
}
