import { SigchldCode } from "../../../proc/sigchld.js"
import { ProcessExitKind, Signal, type ProcessExit } from "../../../proc/types.js"
import type { CommandModel } from "./command-model.ts"
import { BrokenPromise } from "./promises.ts"
import { TreeCheck, TreeWitness } from "./tree-checks.ts"
import { childName, ROOT, StepKind, Told, type Line, type Plan } from "./tree-plan.ts"

/** One process of the plan, with all that is known about it from what was told. */
class Life {
  readonly children: readonly Life[]
  pid: number | undefined
  /** The number its parent got for it. */
  spawnedAs: number | undefined
  started: Extract<Line, { readonly told: typeof Told.STARTED }> | undefined
  /** It said that it was about to exit. */
  ending = false
  /** Its parent has heard of its end. */
  waited = false
  /** A signal reached it before it could exit, so it cannot exit any more. */
  doomed = false
  /** The signals that may have reached it. */
  readonly signals = new Set<number>()
  /** Whom the signal that it is sending reaches for sure, unless they end first. */
  targets: readonly Life[] = []

  constructor(
    readonly name: string,
    readonly plan: Plan,
    readonly leads: boolean,
    readonly parent: Life | undefined,
  ) {
    const spawns = plan.steps.filter((step) => step.kind === StepKind.SPAWN)
    this.children = spawns.map(
      (step, index) => new Life(childName(name, index), step.plan, step.leads, this),
    )
  }

  get family(): readonly Life[] {
    return [this as Life].concat(this.children.flatMap(({ family }) => family))
  }

  /** The process whose group it is in from its start. Nobody changes groups later. */
  get leader(): Life {
    return this.leads || !this.parent ? this : this.parent.leader
  }

  /** Everybody in the group that it leads. */
  get group(): readonly Life[] {
    return this.family.filter(({ leader }) => leader === this)
  }

  get exists(): boolean {
    return this.started !== undefined || this.spawnedAs !== undefined
  }
}

type LineOf<T extends Line["told"]> = Extract<Line, { readonly told: T }>

/** Every process of the tree tells each thing that it does. */
export class TreeModel implements CommandModel {
  private readonly lives: ReadonlyMap<string, Life>
  private readonly root: Life
  private readonly numbers = new Map<number, Life>()
  /** The signals that the user began to send to the whole command. */
  private readonly signals = new Set<number>()

  constructor(
    plan: Plan,
    private readonly witness: (witness: TreeWitness) => void,
  ) {
    this.root = new Life(ROOT, plan, true, undefined)
    this.lives = new Map(this.root.family.map((life) => [life.name, life]))
  }

  get hasRunning(): boolean {
    return this.root.family.some((life) => this.mayRun(life))
  }

  signalled(signal: number): void {
    this.signals.add(signal)
  }

  read(line: unknown): void {
    this.readLine(line as Line)
  }

  end(exit: ProcessExit | null | Error): void {
    if (exit instanceof Error)
      throw new BrokenPromise(TreeCheck.END, "the command failed", String(exit))
    this.checkEnd(this.root, exit?.kind === ProcessExitKind.EXITED, exit?.code ?? 0, TreeCheck.END)
    const left = this.root.family.filter((life) => this.mayRun(life))
    const names = left.map(({ name }) => name).join(", ")
    if (names) throw new BrokenPromise(TreeCheck.END, "some processes outlive the command", names)
  }

  private mayRun(life: Life): boolean {
    return (
      life.exists && !life.ending && !life.waited && life.signals.size + this.signals.size === 0
    )
  }

  private readLine(line: Line): void {
    const life = this.lives.get(line.who)
    if (!life) throw new BrokenPromise(TreeCheck.KIN, "nobody started the process", line.who)
    if (life.ending || life.waited)
      throw new BrokenPromise(TreeCheck.WAIT, "a process went on after its end", line.who)
    if (line.told !== Told.STARTED && !life.started)
      throw new BrokenPromise(TreeCheck.KIN, "a process spoke before its start", line.who)
    if (line.told === Told.STARTED) return this.started(life, line)
    if (line.told === Told.SPAWNED) return this.spawned(life, line)
    if (line.told === Told.WAITED) return this.waited(life, line)
    if (line.told === Told.CHILDLESS) return this.childless(life)
    if (line.told === Told.KILLING || line.told === Told.KILLED) return this.killed(life, line)
    if (line.told === Told.ENDING) return this.ends(life)
    throw new BrokenPromise(
      TreeCheck.CALLS,
      `a valid ${line.step} failed`,
      `${line.who}: ${line.error}`,
    )
  }

  private started(life: Life, line: LineOf<typeof Told.STARTED>): void {
    if (life.started) throw new BrokenPromise(TreeCheck.KIN, "a process started twice", life.name)
    life.started = line
    this.identify(life, line.pid)
    const { parent } = life
    if (!parent) return
    const { started } = parent
    if (line.parent !== started?.pid)
      throw new BrokenPromise(TreeCheck.KIN, "a process has another parent", life.name)
    this.checkGroup(life, line)
    if (parent.ending) this.witness(TreeWitness.ORPHAN)
  }

  private spawned(life: Life, line: LineOf<typeof Told.SPAWNED>): void {
    const child = this.lives.get(line.child)
    if (child?.parent !== life || child.spawnedAs !== undefined)
      throw new BrokenPromise(TreeCheck.KIN, "a parent got another child", line.child)
    child.spawnedAs = line.pid
    this.identify(child, line.pid)
    this.checkGroup(child, line)
  }

  private checkGroup(
    life: Life,
    { pid, group }: { readonly pid: number; readonly group: number },
  ): void {
    if (group === (life.leads ? pid : life.parent?.started?.group)) return
    throw new BrokenPromise(TreeCheck.KIN, "a process is in another group", life.name)
  }

  private identify(life: Life, pid: number): void {
    const known = this.numbers.get(pid)
    if ((known && known !== life) || (life.pid !== undefined && life.pid !== pid))
      throw new BrokenPromise(TreeCheck.KIN, "two numbers do not match", `${life.name}: ${pid}`)
    life.pid = pid
    this.numbers.set(pid, life)
  }

  private waited(life: Life, { pid, code, status }: LineOf<typeof Told.WAITED>): void {
    const child = life.children.find(({ spawnedAs }) => spawnedAs === pid)
    if (!child || child.waited)
      throw new BrokenPromise(
        TreeCheck.WAIT,
        "a parent heard of an end that is not news",
        `${life.name}: ${pid}`,
      )
    this.checkEnd(child, code === SigchldCode.CLD_EXITED, status, TreeCheck.WAIT)
    child.waited = true
    const earlier = life.children.slice(0, life.children.indexOf(child))
    if (earlier.some((sibling) => !sibling.waited)) this.witness(TreeWitness.OVERTAKEN)
  }

  /** The terminal hangs up on the group of the first process once that one has ended. */
  private ends(life: Life): void {
    life.ending = true
    if (life !== this.root) return
    for (const member of life.group) if (member !== life) member.signals.add(Signal.SIGHUP)
  }

  private childless(life: Life): void {
    const forgotten = life.children.find((child) => child.spawnedAs !== undefined && !child.waited)
    if (forgotten)
      throw new BrokenPromise(TreeCheck.WAIT, "a parent never heard of a child", forgotten.name)
  }

  private killed(life: Life, line: LineOf<typeof Told.KILLING | typeof Told.KILLED>): void {
    const child = this.lives.get(line.child)!
    if (line.told === Told.KILLING) {
      const targets = line.group ? child.group : [child]
      for (const target of targets) target.signals.add(line.signal)
      life.targets = targets.filter(({ exists, waited }) => exists && !waited)
      return
    }
    // It says so before it exits, and nothing overtakes that on the way to the terminal.
    const reached = life.targets.filter(({ ending }) => !ending)
    for (const target of reached) target.doomed = true
    this.witness(child.ending ? TreeWitness.KILLED_ZOMBIE : TreeWitness.KILLED_CHILD)
    if (reached.length > 1) this.witness(TreeWitness.KILLED_GROUP)
  }

  /** How a process ended has to fit what it said and what was sent to it. */
  private checkEnd(life: Life, exited: boolean, value: number, check: TreeCheck): void {
    const isTrue = exited
      ? life.ending && !life.doomed && value === life.plan.code
      : life.signals.has(value) || this.signals.has(value)
    if (isTrue) return
    const why = exited ? "a process did not exit so" : "a process did not die of that signal"
    throw new BrokenPromise(check, why, `${life.name}: ${value}`)
  }
}
