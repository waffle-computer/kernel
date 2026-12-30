/** Stops one call before each of its stores and atomic accesses, as `lab/combined/core/stops.ts` does for the calls of programs.
 * First the shared tables have to be as before the call or as after it. Then whoever goes on makes the call again, or the page
 * buries the Worker, and nothing of the mapping may be left. What the call put on its own stage is no part of that. */
import { strict as assert } from "node:assert"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { Fate, type Stop, tryAll } from "../../../../../../lab/combined/core/stops.ts"
import { orphansOf } from "../../audit/handles.ts"
import { PAGE_OWNER } from "../../core.ts"
import { broken, newWorker, OTHER, WORKER } from "../../world.ts"
import { Core, coreNamed } from "../builds.ts"
import type { Findings } from "../findings.ts"
import type { By, Mapped } from "./scene.ts"

/** What the tables may be like where the call was stopped. */
export const Between = {
  /** As before it or as after it. */
  NOTHING: "nothing",
  /** The same, but for bytes of one page that the home still has. */
  BYTES: "bytes",
  /** The call is several changes. `during` says what holds between them. */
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
  /** Holds at every stop, and says what is wrong. */
  readonly during?: (m: Mapped) => readonly string[]
  /** Right after the burial, before the page frees anything. */
  readonly buried?: (m: Mapped) => void
  /** Only the page makes this call. When the page ends, all of its tables do. */
  readonly byPage?: boolean
}
const SCRATCH = 0xa5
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
  private readonly prepare = (h: Hand): void => void (this.made = this.check.prepare(h))
  private readonly call = (): void => this.check.call(this.mapped, this.by)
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

  /** The tables at each stop, once the lock is free. */
  atomic(f: Findings, fate: Fate): void {
    const during = (): readonly string[] => this.check.during?.(this.mapped) ?? []
    const { steps, old, done, bad } = tryAll(this.name, this.stop, this.durable, fate, during)
    f.wrong.push(...bad)
    f.isTrue(`${this.name} was never stopped`, steps > 0)
    if (this.check.between !== Between.STEPS)
      f.isTrue(`${this.name} was stopped on one side only`, old > 0 && done > 0)
    if (bad.length === 0) this.say(fate, `${steps} stops, ${old} as before, ${done} as after`)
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
    by.calls.stage.fill(SCRATCH)
    this.check.again(this.mapped, by)
  }

  /** Without a stop, which is all that the build for pages can do. */
  whole(f: Findings): void {
    const h = new Hand(this.durable)
    this.prepare(h)
    const { kernel, at, tasks } = h.world
    if (this.check.byPage) h.with(newWorker(kernel.memory, at, PAGE_OWNER, tasks))
    this.call()
    this.again()
    this.mapped.leave(Fate.GOES_ON)
    f.isWhole(h)
  }
  private say(fate: Fate, text: string): void {
    console.log(`${this.name}${this.durable ? " (on disk)" : ""}, it ${fate}: ${text}`)
  }
}

export function stopped(name: string, check: Check): (f: Findings) => void {
  return (f) => {
    const fates = check.byPage ? [Fate.GOES_ON] : [Fate.ENDS, Fate.GOES_ON]
    for (const durable of [false, true]) {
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
