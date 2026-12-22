import { join } from "node:path"
import { buildProgram, fc, type Actor, type Program, type Suite, type World } from "../simulator.ts"
import { Clock } from "./clock.ts"
import { checkPromises } from "./promises.ts"
import { TerminalCheck, TerminalWitness } from "./terminal-checks.ts"
import { TerminalModel } from "./terminal-model.ts"
import {
  MASTERS,
  NewsKind,
  SLAVES,
  StepKind,
  Withdrawal,
  type Mode,
  type News,
  type Step,
  type Turn,
} from "./terminal-plan.ts"
import type * as terminalProgram from "./terminal-program.ts"

const PROGRAM = join(import.meta.dir, "terminal-program.ts")
const CONTROLLER = join(import.meta.dir, "..", "..", "..", "proc", "tty", "controller.ts")

/** What the model decides after each turn. The rest shows at the end. */
const TURN_CHECKS = Object.values(TerminalCheck).filter((check) => check !== TerminalCheck.CLEAN)

const End = {
  /** Every process that is left ends. */
  LEAVE: "leave",
  /** The owner closes everything at once. */
  DISPOSE: "dispose",
} as const

interface Scenario {
  readonly mode: Mode
  readonly steps: readonly Step[]
  readonly end: (typeof End)[keyof typeof End]
  /** The slaves end before the masters. */
  readonly slavesFirst: boolean
}

const anybody = fc.nat({ max: MASTERS + SLAVES - 1 })
const { READ, WRITE, WITHDRAW, STOP, CONTINUE, LEAVE, PAUSE } = StepKind
const { TOLD, UNTOLD, AT_CLAIM } = Withdrawal

const read = fc.record({
  kind: fc.constant(READ),
  who: anybody,
  size: fc.constantFrom(1, 2, 10, 4096, 65_536),
})
/** Each direction holds 65,536 bytes or more. */
const write = fc.record({
  kind: fc.constant(WRITE),
  who: anybody,
  size: fc.constantFrom(1, 1, 2, 5, 5000, 140_000),
})
const withdraw = fc.record({
  kind: fc.constant(WITHDRAW),
  who: anybody,
  how: fc.constantFrom(TOLD, UNTOLD, AT_CLAIM, AT_CLAIM),
})
const resume = fc.record({ kind: fc.constant(CONTINUE), who: anybody, handled: fc.boolean() })
const pause = fc.record({ kind: fc.constant(PAUSE), ms: fc.constantFrom(1, 50, 100, 150, 400) })

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: read },
  { weight: 5, arbitrary: write },
  { weight: 2, arbitrary: withdraw },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant(STOP), who: anybody }) },
  { weight: 2, arbitrary: resume },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant(LEAVE), who: anybody }) },
  { weight: 3, arbitrary: pause },
)

const input: fc.Arbitrary<Scenario> = fc.record({
  mode: fc.constantFrom(
    { vmin: 1, vtime: 0 },
    { vmin: 1, vtime: 0 },
    { vmin: 3, vtime: 0 },
    { vmin: 0, vtime: 1 },
    { vmin: 3, vtime: 1 },
  ),
  steps: fc.array(step, { minLength: 1, maxLength: 40, size: "max" }),
  end: fc.constantFrom(End.LEAVE, End.LEAVE, End.DISPOSE),
  slavesFirst: fc.boolean(),
})

type Owner = Actor<typeof terminalProgram>

/** The processes of one terminal, which call its owner in turn. */
class TerminalSite {
  private readonly owner: Owner
  private readonly model: TerminalModel
  private readonly clock: Clock

  constructor(
    private readonly world: World,
    program: Program<typeof terminalProgram>,
    private readonly scenario: Scenario,
  ) {
    this.clock = new Clock(world)
    this.owner = world.spawn("owner", program)
    this.model = new TerminalModel(scenario.mode, (witness) => world.sometimes(witness))
  }

  async run(): Promise<void> {
    const { mode, steps, end } = this.scenario
    await this.world.call(this.owner, "open", (owner) => owner.open(mode))
    for (const next of steps) await this.follow(next)
    if (end === End.DISPOSE)
      await this.turn(
        "dispose",
        (owner) => owner.dispose(),
        () => this.model.dispose(),
      )
    else await this.leaveAll()
    await this.checkNothingLeft()
  }

  /** A step that its process cannot take now is left out. */
  private async follow(next: Step): Promise<void> {
    const { model } = this
    if (next.kind === PAUSE) {
      await this.clock.pause(next.ms)
      return this.turn("listen", (owner) => owner.listen())
    }
    if (model.hasEnded(next.who)) return
    if (next.kind === LEAVE) return this.leave(next.who)
    if (next.kind === CONTINUE) return this.resume(next.who, next.handled)
    if (next.kind === WITHDRAW)
      return this.turn("withdraw", (owner) => owner.withdraw(next.who, next.how))
    if (model.isStopped(next.who)) return
    if (next.kind === STOP)
      return this.turn(
        "stop",
        (owner) => owner.stop(next.who),
        () => model.stop(next.who),
      )
    if (model.isWaiting(next.who)) return
    await (next.kind === READ
      ? this.read(next.who, next.size)
      : this.write(next.who, model.bytesOf(next.who, next.size)))
  }

  private read(who: number, size: number): Promise<void> {
    const { nextCall } = this.model
    return this.turn(
      "read",
      (owner) => owner.read(who, nextCall, size),
      (now) => this.model.begin(who, size, undefined, now),
    )
  }

  private write(who: number, bytes: Uint8Array): Promise<void> {
    const { nextCall } = this.model
    return this.turn(
      "write",
      (owner) => owner.write(who, nextCall, bytes),
      (now) => this.model.begin(who, bytes.length, bytes, now),
    )
  }

  private async resume(who: number, handled: boolean): Promise<void> {
    if (!this.model.isStopped(who)) return
    await this.turn(
      "continue",
      (owner) => owner.resume(who, handled),
      (now) => this.model.resume(who, handled, now),
    )
  }

  private leave(who: number): Promise<void> {
    return this.turn(
      "leave",
      (owner) => owner.leave(who),
      () => this.model.leave(who),
    )
  }

  private async leaveAll(): Promise<void> {
    const everybody = Array.from({ length: MASTERS + SLAVES }, (_, index) => index)
    if (this.scenario.slavesFirst) everybody.reverse()
    for (const who of everybody) if (!this.model.hasEnded(who)) await this.leave(who)
  }

  private async turn(
    label: string,
    run: (owner: typeof terminalProgram) => Turn,
    apply: (now: number) => void = () => {},
  ): Promise<void> {
    const { before, after, now, unread } = await this.world.call(this.owner, label, run)
    const hear = () => {
      this.model.hear(before)
      apply(now)
      this.witnessLostClaims(after)
      this.model.hear(after)
      this.model.endTurn(now, unread)
    }
    const heard = before.concat(after).map(spell).join("\n")
    checkPromises(this.world, TURN_CHECKS, hear, `${label} at ${now}\n${heard}`)
  }

  private witnessLostClaims(news: readonly News[]): void {
    const lost = news.filter(({ kind }) => kind === NewsKind.WITHDRAWN)
    if (lost.length > 0 && news.length > lost.length)
      this.world.sometimes(TerminalWitness.LOST_CLAIM)
  }

  private async checkNothingLeft(): Promise<void> {
    const kept = await this.world.call(this.owner, "kept", (owner) => owner.kept())
    const { timers, waiters } = this.world.resources(this.owner as Actor)
    const left = { ...kept, timers, asyncWaits: waiters }
    const isEmpty = Object.values(left).every((count) => count === 0)
    this.world.always(TerminalCheck.CLEAN, isEmpty, "something is left", JSON.stringify(left))
  }
}

function spell(news: News): string {
  const head = `${news.at} process ${news.who} call ${news.call} ${news.kind}`
  return news.kind === NewsKind.ANSWER ? `${head} ${news.result}` : head
}

/** The owner of a raw pseudo-terminal, whose processes read, write, stop, and end at any time. */
export const terminalSuite: Suite<Scenario> = {
  name: "proc-terminals",
  input,
  always: Object.values(TerminalCheck),
  sometimes: Object.values(TerminalWitness),
  delays: [0, 100, 5000],
  mutants: [
    {
      name: "a-read-takes-bytes-before-its-claim",
      file: CONTROLLER,
      find: `if (!waiter.park.tryClaim()) return this.withdrawWaiter(pair, waiter)
    this.clearWaiterTimer(waiter)
    waiter.settled = true
    const outcome = this.readForWaiter(pair.discipline, waiter)`,
      replace: `const outcome = this.readForWaiter(pair.discipline, waiter)
    if (!waiter.park.tryClaim()) return this.withdrawWaiter(pair, waiter)
    this.clearWaiterTimer(waiter)
    waiter.settled = true`,
      caughtBy: TerminalCheck.DATA,
    },
    {
      name: "a-write-is-answered-without-a-claim",
      file: CONTROLLER,
      find: `if (!hasSpace) return "waiting"
    if (!waiter.park.tryClaim()) return this.dropOrFailWaiter(waiter)`,
      replace: `if (!hasSpace) return "waiting"
    waiter.park.tryClaim()`,
      caughtBy: TerminalCheck.ANSWERS,
    },
    {
      name: "the-last-slave-leaves-unnoticed",
      file: CONTROLLER,
      find: `pair.discipline.slaveHolds = pair.slaveHolds
      this.wakeWaiters(pair)`,
      replace: "pair.discipline.slaveHolds = pair.slaveHolds",
      caughtBy: TerminalCheck.WAITS,
    },
    {
      name: "the-time-of-a-read-is-over-at-once",
      file: CONTROLLER,
      find: "const delay = Math.max(0, Math.ceil(Number(deadline - this.now()) / NS_PER_MS))",
      replace: "const delay = 0",
      caughtBy: TerminalCheck.TIME,
    },
    {
      name: "a-master-gives-up-beside-a-slave",
      file: CONTROLLER,
      find: "(d.hadSlave && d.slaveHolds === 0)",
      replace: "d.hadSlave",
      caughtBy: TerminalCheck.ERRORS,
    },
    {
      name: "the-timer-of-an-ended-process-stays",
      file: CONTROLLER,
      find: `if (!isParked(waiter) || waiter.imageKey !== imageKey) continue
      this.clearWaiterTimer(waiter)`,
      replace: "if (!isParked(waiter) || waiter.imageKey !== imageKey) continue",
      caughtBy: TerminalCheck.CLEAN,
    },
  ],
  async prepare(mutant) {
    const program = await buildProgram<typeof terminalProgram>(PROGRAM, mutant)
    return {
      fingerprint: program.fingerprint,
      run: (world, scenario) => new TerminalSite(world, program, scenario).run(),
    }
  },
}
