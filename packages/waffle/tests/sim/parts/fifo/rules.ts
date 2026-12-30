import { Access, Errno } from "../../../../kernel/tables/layout.ts"
import { ENXIO } from "../../../../kernel/abi/wire.ts"
import { HandleField, KernelRows, ModuleRows } from "../../../kernel/core.ts"
import { Seen } from "../../lock/watch.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { AT, usedRows } from "../tables.ts"
import { Ends } from "./ends.ts"
import { BOTH, type FifoPlan, FIRST, N, pageOf, Saw, SIGNAL, type Visit } from "./plan.ts"
import { FifoMoment as Moment, FifoProperty as Property } from "./properties.ts"

interface Opening {
  readonly visit: Visit
  readonly index: number
  slept: boolean
  missing: boolean
  noReader: boolean
  handled: boolean
}

class Story {
  readonly parts: PartRules
  readonly unburied = new Set<number>()
  private readonly ends: Ends
  private readonly opening = new Map<number, Opening>()
  private readonly done = new Set<number>()
  private finishing = false
  private readonly opened = new Set<number>()
  /** The initial name is present. The first change tells us its inode. */
  private named: number | undefined
  private interrupted = false

  constructor(
    private readonly rules: Rules,
    private readonly plan: FifoPlan,
  ) {
    this.parts = new PartRules(rules, pageOf(plan))
    this.ends = new Ends(rules)
  }

  add(note: Note): void {
    const { actor, kind, a, b, d, step } = note
    this.parts.add(note)
    switch (kind) {
      case Saw.NAME:
        this.named = a
        if (a === 0) for (const one of this.opening.values()) one.missing = true
        return
      case Saw.WRONG:
        return this.rules.always(
          Property.NAME,
          false,
          "a FIFO belongs to another inode",
          `actor ${a} has inode ${b}, FIFO of ${d} at step ${step}`,
        )
      case Saw.HELD:
        return this.ends.hold(note, this.named!, (this.ends.of(a) ?? this.opening.get(a))!.visit)
      case Saw.FREE:
        return this.ends.free(a)
      case Seen.LOCK:
        if (b === 0) this.looked(actor)
        return
      case N.OPENS:
        return this.begin(actor, a)
      case N.OPENED:
        return this.answer(note)
      case Called.SLEEPS:
        return this.sleeps(note)
      case N.HANDLES:
        this.opening.get(actor)!.handled = true
        return this.rules.always(
          Property.SIGNAL,
          this.plan.interrupt === true && actor === FIRST && a === SIGNAL,
          "an unexpected handler ran",
          `actor ${actor} handled ${a} at step ${step}`,
        )
      case N.SENT:
        return this.rules.always(Property.SIGNAL, a === 0, "the signal was refused", `answer ${a}`)
      case N.WRITES:
      case N.READS:
        return this.ends.begin(note)
      case Saw.PUT:
      case Saw.TOOK:
        return this.ends.move(note, kind === Saw.PUT)
      case N.WROTE:
      case N.READ:
        return this.ends.answer(note)
      case N.CLOSED:
        return this.rules.always(
          Property.LEFT,
          a === 0 && !this.ends.of(actor),
          "close did not give up the FIFO",
          `actor ${actor} at step ${step}`,
        )
      case Happened.DIED:
      case N.GONE:
        this.done.add(actor)
        if (kind === Happened.DIED) this.unburied.add(actor)
        return
      case N.BURIED:
        this.unburied.delete(a)
        if (!this.finishing && this.opening.has(a)) this.rules.sometimes(Moment.DIED)
        return this.parts.buried(a)
      case N.FINISH:
        return this.finish()
    }
  }

  private begin(actor: number, index: number): void {
    const visit = this.plan.programs[actor]![index]!
    this.opening.set(actor, {
      visit,
      index,
      slept: false,
      missing: this.named === 0,
      noReader: false,
      handled: false,
    })
  }

  private looked(actor: number): void {
    const one = this.opening.get(actor)
    if (one) one.noReader = this.named ? !this.ends.has(this.named, Access.Read) : false
    this.ends.looked(actor)
  }

  private sleeps({ actor, step }: Note): void {
    const one = this.opening.get(actor)
    if (!one) return
    one.slept = true
    this.rules.always(
      Property.TRY,
      !one.visit.nonblock && one.visit.access !== BOTH,
      "an open that cannot block fell asleep",
      `actor ${actor} at step ${step}`,
    )
  }

  private answer({ actor, a: fd, step }: Note): void {
    const one = this.opening.get(actor)!
    this.opening.delete(actor)
    const { visit, handled, slept } = one
    const end = this.ends.of(actor)
    const detail = `actor ${actor}, open ${one.index}, answer ${fd} at step ${step}`
    if (handled || fd === -Errno.INTR) {
      this.rules.always(
        Property.SIGNAL,
        handled && fd === -Errno.INTR && !end,
        "the handler did not interrupt open and give up its file",
        detail,
      )
      this.interrupted = true
      if (slept) this.rules.sometimes(Moment.INTERRUPTED)
      return
    }
    if (fd < 0) return this.refused(one, fd, !end, detail)
    this.rules.always(Property.NAME, fd === 0 && Boolean(end), "open returned no FIFO", detail)
    if (!end) return
    this.rules.always(
      Property.EARLY,
      visit.nonblock || end.met,
      "a waiting open returned before a peer came",
      detail,
    )
    if (slept) this.rules.sometimes(Moment.WAITED)
    if (slept && !this.ends.hasOther(end)) this.rules.sometimes(Moment.LEFT)
    if (this.opened.has(actor)) this.rules.sometimes(Moment.REOPEN)
    this.opened.add(actor)
    const old = this.ends.of(FIRST)
    if (
      visit.access === Access.Write &&
      old &&
      old.inode !== end.inode &&
      this.opening.get(FIRST)?.slept
    )
      this.rules.sometimes(Moment.REPLACED)
  }

  private refused(one: Opening, fd: number, released: boolean, detail: string): void {
    if (fd === -Errno.NOENT)
      return this.rules.always(
        Property.NAME,
        one.missing && released,
        "a FIFO went missing while it had a name",
        detail,
      )
    // Linux open(2). O_NONBLOCK | O_WRONLY gets ENXIO precisely when no reader is there.
    const tries = one.visit.nonblock && one.visit.access === Access.Write
    this.rules.always(
      Property.TRY,
      tries && one.noReader && released && fd === -ENXIO,
      "wrong refusal of a FIFO open",
      detail,
    )
    if (fd === -ENXIO) this.rules.sometimes(Moment.NO_READER)
  }

  /** The page is about to end the remaining sleepers. All other programs have had their turn. */
  private finish(): void {
    this.finishing = true
    if (this.plan.interrupt)
      this.rules.always(Property.SIGNAL, this.interrupted, "the signal did not reach open")
    for (const actor of this.plan.programs.keys()) {
      if (this.done.has(actor)) continue
      const one = this.opening.get(actor)
      const end = this.ends.of(actor)
      const alone = Boolean(one?.slept && end && !end.met && !one.visit.nonblock)
      this.rules.always(
        Property.WAITS,
        alone,
        "a process did not finish after the other end opened",
        `actor ${actor} on inode ${end?.inode}, visit ${one?.index}`,
      )
      if (alone) this.rules.sometimes(Moment.ALONE)
    }
  }
}

export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: FifoPlan,
  memory: SharedArrayBuffer,
): void {
  const story = new Story(rules, plan)
  for (const note of notes) story.add(note)
  rules.always(
    Property.LEFT,
    story.unburied.size === 0,
    "the page finished before it buried every dead Worker",
    `still waiting for Workers ${Array.from(story.unburied).join(", ")}`,
  )
  const words = new Int32Array(memory)
  const { Fifo, FIFO_BASE, MAX_FIFOS } = ModuleRows
  const { PIPE_BASE, I, FILE_BASE, MAX_FILES, F, BLOCK_BASE } = KernelRows
  const fifos = usedRows(words, FIFO_BASE, MAX_FIFOS, Fifo.WORDS, Fifo.Inode)
  const pipes = usedRows(words, PIPE_BASE, AT.pipes, I.WORDS, I.State)
  const files = usedRows(words, FILE_BASE, MAX_FILES, F.WORDS, F.Kind)
  const handles = usedRows(
    words,
    AT.base + AT.handle,
    AT.handles,
    HandleField.WORDS,
    HandleField.INODE,
  )
  const blocks = usedRows(words, BLOCK_BASE, AT.blocks, 1, 0)
  rules.always(
    Property.LEFT,
    fifos + pipes + files + handles + blocks === 0,
    "a FIFO still has resources after exit",
    `${fifos} FIFOs, ${pipes} pipes, ${files} files, ${handles} handles, ${blocks} blocks`,
  )
  story.parts.end(memory)
}
