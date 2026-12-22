import { ProcessError } from "../../../proc/types.js"
import { programWorker, type ProcessCalls } from "./process-calls.js"
import {
  childName,
  NAME,
  PLAN,
  StepKind,
  Told,
  type Line,
  type Plan,
  type Step,
} from "./tree-plan.js"

interface Child {
  readonly name: string
  readonly pid: number
  /** It leads a group of its own. */
  readonly leads: boolean
}

type Tell<L = Line> = L extends Line ? Omit<L, "who"> : never
type Spawn = Extract<Step, { readonly kind: typeof StepKind.SPAWN }>
type Kill = Extract<Step, { readonly kind: typeof StepKind.KILL }>

/** A process that does what its plan says, and tells its terminal about each step. */
class PlannedProcess {
  private readonly name: string
  private readonly plan: Plan
  private spawned = 0
  /** The children it has not yet heard the end of. */
  private children: readonly Child[] = []

  constructor(private readonly calls: ProcessCalls) {
    this.name = calls.env[NAME]!
    this.plan = JSON.parse(calls.env[PLAN]!) as Plan
  }

  async run(): Promise<number> {
    const { client } = this.calls
    const { pid } = client.processIdentity
    const group = client.getpgid(client.pid, 0)
    await this.tell({ told: Told.STARTED, pid, parent: client.parentProcessId(), group })
    for (const step of this.plan.steps) await this.follow(step)
    while (this.plan.reaps && (await this.awaitChild()));
    await this.tell({ told: Told.ENDING })
    return this.plan.code
  }

  private async follow(step: Step): Promise<void> {
    try {
      await this.perform(step)
    } catch (error) {
      // Any call fails once the process has ended.
      this.calls.image.checkAlive()
      if (!(error instanceof ProcessError)) throw error
      await this.tell({ told: Told.REFUSED, step: step.kind, error: String(error) })
    }
  }

  private async perform(step: Step): Promise<void> {
    if (step.kind === StepKind.SPAWN) return this.spawn(step)
    if (step.kind === StepKind.KILL) return this.kill(step)
    if (step.kind === StepKind.PAUSE) return this.calls.pause(step.ms)
    await this.awaitChild()
  }

  private async spawn({ plan, leads }: Spawn): Promise<void> {
    const child = childName(this.name, this.spawned)
    this.spawned += 1
    const env = { [NAME]: child, [PLAN]: JSON.stringify(plan) }
    const pid = await this.calls.spawn(env, [], leads ? { pgroup: 0 } : {})
    this.children = this.children.concat({ name: child, pid, leads })
    const { client } = this.calls
    await this.tell({ told: Told.SPAWNED, child, pid, group: client.getpgid(client.pid, pid) })
  }

  private async kill({ child: index, signal, group: wantsGroup }: Kill): Promise<void> {
    const { children } = this
    if (children.length === 0) return
    const { name: child, pid, leads } = children[index % children.length]!
    const group = wantsGroup && leads
    await this.tell({ told: Told.KILLING, child, signal, group })
    await (group ? this.calls.killGroup(pid, signal) : this.calls.kill(pid, signal))
    await this.tell({ told: Told.KILLED, child, signal, group })
  }

  /** False when no child is left. */
  private async awaitChild(): Promise<boolean> {
    const ended = await this.calls.awaitChild()
    if (!ended) {
      await this.tell({ told: Told.CHILDLESS })
      return false
    }
    const { pid, code, status } = ended
    this.children = this.children.filter((child) => child.pid !== pid)
    await this.tell({ told: Told.WAITED, pid, code, status })
    return true
  }

  private tell(line: Tell): Promise<void> {
    return this.calls.tell({ who: this.name, ...line })
  }
}

export function preloadImage(): void {}
export function preloadThread(): void {}

export const { bootstrap, bootstrapPreview1, bootstrapObservedPreview1 } = programWorker((calls) =>
  new PlannedProcess(calls).run(),
)
