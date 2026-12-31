/** Stops one call before each of its stores and atomic accesses, as `lab/combined/core/stops.ts` does for the calls of programs.
 * First the shared tables have to be as before the call or as after it. Then whoever goes on makes the call again, or the page
 * buries the Worker, and nothing of the mapping may be left. What the call put on its own stage is no part of that. */
import { strict as assert } from "node:assert"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { Fate, type Stop, tryAll } from "../../../../../../lab/combined/core/stops.ts"
import { orphansOf } from "../../audit/handles.ts"
import { PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { copyOf, type Tables, tablesOf } from "../../compared-tables.ts"
import { broken, newWorker, OTHER, WORKER } from "../../world.ts"
import { Core, coreNamed } from "../builds.ts"
import type { Findings } from "../findings.ts"
import type { By, Mapped } from "./scene.ts"
import { AS_BEFORE, type State, stateOf, strayBytes } from "./states.ts"

/** What the tables may be like where the call was stopped. */
export const Between = {
  /** As before it or as after it. */
  NOTHING: "nothing",
  /** The same, but the page that is saved has some of its new bytes. The home still has all of them. */
  BYTES: "bytes",
  /** As before it or as one of `states`, and nothing else. */
  STEPS: "steps",
  /** The call changes nothing for others at all. */
  READS: "reads",
} as const
export type Between = (typeof Between)[keyof typeof Between]

export interface Check {
  readonly prepare: (h: Hand) => Mapped
  /** Says itself whether the answer is right. */
  readonly call: (m: Mapped, by: By) => void
  /** What a caller does that goes on and doesn't know whether the call was over. It ends with Busy and the turn given back. */
  readonly again: (m: Mapped, by: By) => void
  readonly between: Between
  /** What the tables come to be like, one after the other. The last one is what the call leaves. */
  readonly states?: (m: Mapped) => readonly State[]
  /** Which page of the file is saved. All other pages stay as they are. */
  readonly saves?: number
  /** Holds at every stop, and says what is wrong. */
  readonly during?: (m: Mapped) => readonly string[]
  /** Right after the burial, before the page frees anything. */
  readonly buried?: (m: Mapped) => void
  /** Only the page makes this call. When the page ends, all of its tables do. */
  readonly byPage?: boolean
  /** It needs a disk Worker. */
  readonly onDisk?: boolean
}
/** What is on the stage before a call. A caller that got nothing new finds these, and never what another call has left. */
export const Scratch = { FIRST: 0x3c, CALL: 0x5a, AGAIN: 0xa5 } as const
const isStepped = coreNamed(process.env.LAB_CORE) === Core.CHECKED

function lines(work: () => void): readonly string[] {
  try {
    work()
    return []
  } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error
    return [error.message]
  }
}

class Trial {
  private made: Mapped | undefined
  private states: readonly State[] = []
  private readonly seen = new Set<string>()
  constructor(
    private readonly name: string,
    private readonly check: Check,
    private readonly durable: boolean,
  ) {}
  private get mapped(): Mapped {
    assert.ok(this.made)
    return this.made
  }
  private get by(): By {
    return this.mapped.by(this.mapped.h.world)
  }
  private readonly prepare = (h: Hand): void => {
    this.made = this.check.prepare(h)
    this.states = this.check.states?.(this.made) ?? [AS_BEFORE]
  }
  private readonly call = (): void => {
    const { by } = this
    by.calls.stage.fill(Scratch.CALL)
    this.check.call(this.mapped, by)
  }
  private get stop(): Stop {
    const { between, byPage } = this.check
    return {
      prepare: this.prepare,
      call: this.call,
      worker: byPage ? PAGE_OWNER : WORKER,
      several: between === Between.STEPS,
      inPlace: between === Between.BYTES,
      quiet: between === Between.READS,
    }
  }
  /** What may not be so after a stop, next to the tables from before the call. */
  private compare(now: Tables, before: Tables, fate: Fate): readonly string[] {
    return this.stateIn(now, before, fate).concat(this.pagesIn(now, before))
  }
  private stateIn(now: Tables, before: Tables, fate: Fate): readonly string[] {
    const { between } = this.check
    if (between !== Between.STEPS && between !== Between.READS) return []
    // One that goes on wakes whom its change was for, also when that is taken back. They look, and sleep again.
    const wakes = fate === Fate.ENDS ? undefined : this.states.find((state) => state.wakes)?.wakes
    const unchanged: State = { ...AS_BEFORE, wakes }
    const { names, wrong } = stateOf(now, before, [unchanged].concat(this.states))
    for (const name of names) this.seen.add(name)
    return wrong
  }
  private pagesIn(now: Tables, before: Tables): readonly string[] {
    const { saves, between } = this.check
    if (saves === undefined) return []
    const m = this.mapped
    const stray = strayBytes(now, before, m.pageOf(saves))
    if (between !== Between.BYTES) return stray
    const [old, wanted] = [m.bytesAt(saves, before), m.inHome(saves)]
    const isMixed = m.bytesAt(saves).every((byte, i) => byte === old[i] || byte === wanted[i])
    return isMixed ? stray : stray.concat("the page has bytes that nobody wrote")
  }

  /** The tables at each stop, once the lock is free. */
  atomic(f: Findings, fate: Fate): void {
    const during = (): readonly string[] => this.check.during?.(this.mapped) ?? []
    const afterStop: Stop["afterStop"] = (judge, before) =>
      this.compare(tablesOf(judge), before, fate)
    this.seen.clear()
    const stop = { ...this.stop, afterStop }
    const { steps, old, done, bad } = tryAll(this.name, stop, this.durable, fate, during)
    f.wrong.push(...bad)
    f.isTrue(`${this.name} was never stopped`, steps > 0)
    this.isComplete(f, steps, old, done)
    if (bad.length === 0) this.say(fate, `${steps} stops, ${old} as before, ${done} as after`)
  }

  /** Each state that the tables can be in was there at one of the stops. */
  private isComplete(f: Findings, steps: number, old: number, done: number): void {
    const { between } = this.check
    if (between === Between.READS)
      return f.equal(`${this.name}: stops with nothing changed`, old, steps)
    if (between !== Between.STEPS)
      return f.isTrue(`${this.name} was stopped on one side only`, old > 0 && done > 0)
    for (const { name } of [AS_BEFORE].concat(this.states))
      f.isTrue(`${this.name} was never stopped with the tables ${name}`, this.seen.has(name))
  }

  /** What comes after each of them. */
  goesOn(f: Findings, fate: Fate): void {
    const stop = { ...this.stop, several: true }
    const { steps, bad } = tryAll(this.name, stop, this.durable, fate, (judge) =>
      lines(() => this.finish(fate)).concat(broken(judge, orphansOf(judge.files, OTHER))),
    )
    f.wrong.push(...bad)
    f.isTrue(`${this.name} went on after no stop`, steps > 0)
  }
  private finish(fate: Fate): void {
    if (fate === Fate.GOES_ON) this.again()
    this.mapped.leave(fate, this.check.buried)
  }
  private again(): void {
    const { by } = this
    // Nothing that the stopped call has put there may matter.
    by.calls.stage.fill(Scratch.AGAIN)
    this.check.again(this.mapped, by)
  }

  /** Without a stop, which is all that the build for pages can do. */
  whole(f: Findings): void {
    const h = new Hand(this.durable)
    this.prepare(h)
    const { kernel, at, tasks } = h.world
    if (this.check.byPage) h.with(newWorker(kernel.memory, at, PAGE_OWNER, tasks))
    const before = copyOf(tablesOf(h.world))
    this.call()
    f.wrong.push(...this.leaves(tablesOf(h.world), before).map((text) => `${this.name}: ${text}`))
    this.again()
    this.mapped.leave(Fate.GOES_ON)
    f.isWhole(h)
  }
  /** The same for a call that nobody stops. */
  private leaves(now: Tables, before: Tables): readonly string[] {
    const { between } = this.check
    const stray = this.pagesIn(now, before)
    if (between !== Between.STEPS && between !== Between.READS) return stray
    return stateOf(now, before, this.states.slice(-1)).wrong.concat(stray)
  }
  private say(fate: Fate, text: string): void {
    console.log(`${this.name}${this.durable ? " (on disk)" : ""}, it ${fate}: ${text}`)
  }
}

export function stopped(name: string, check: Check): (f: Findings) => void {
  return (f) => {
    const fates = check.byPage ? [Fate.GOES_ON] : [Fate.ENDS, Fate.GOES_ON]
    for (const durable of check.onDisk ? [true] : [false, true]) {
      const trial = new Trial(name, check, durable)
      trial.whole(f)
      if (!isStepped) continue
      for (const fate of fates) {
        trial.atomic(f, fate)
        trial.goesOn(f, fate)
      }
    }
  }
}

/** The answer of a call that is made once more: it is done now, or it was done already. */
export function eitherWay(answer: number, already: number): void {
  assert.ok(answer === 0 || answer === already, `made again, it answers ${answer}`)
}
