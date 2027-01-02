/** Behind `runtime.programs`: the programs of one runtime by name, each with its state. Every program is an installation of its own, so each can go alone. */
import type {
  PackageProgram,
  ProgramHandle,
  ProgramInstallation,
  ProgramMode,
  ProgramPackage,
  ProgramState,
} from "../../types/programs.ts"
import { ProgramConflictError, ProgramRollbackError } from "../../types/programs.ts"
import { ProgramLoadKind } from "../../../../proc/types.ts"
import type { Page } from "../page.ts"
import { bareName, isCalled } from "./definition.ts"
import type { ProgramPlan } from "./plan.ts"
import type { FamilyPlan, Initial, Selection } from "./selection.ts"
import type { Installer } from "./installer.ts"

const Mode = { OnDemand: "onDemand", Preload: "preload" } as const satisfies Record<
  string,
  ProgramMode
>
const REMOVED: ProgramState = Object.freeze({ kind: ProgramLoadKind.REMOVED })

/** All programs of one package that are here. What the package has prepared goes with the last one. */
interface Family {
  readonly name: string
  readonly identity: object
  readonly members: Set<Member>
  readonly dispose: ProgramPackage["dispose"]
}
interface Member {
  readonly family: Family
  readonly plan: ProgramPlan
  readonly handle: ProgramHandle
  mode: ProgramMode
  state: ProgramState
  installing?: Promise<ProgramInstallation>
  removal?: Promise<void>
}
/** What one call adds, before any of it is there. */
interface Plan {
  readonly fresh: Member[]
  readonly families: Map<string, Family>
}

export class Collection {
  /** Settled when the programs of the options can be found, or could not be put there. */
  readonly installed: Promise<unknown>
  readonly ready: Promise<void>
  private readonly members = new Map<PackageProgram, Member>()
  private readonly families = new Map<string, Family>()
  /** One call at a time changes what there is. */
  private last: Promise<unknown>

  constructor(
    private readonly page: Page,
    private readonly installer: Installer,
    initial?: Initial,
  ) {
    this.last = page.started
    if (!initial) {
      this.installed = this.ready = Promise.resolve()
      return
    }
    if ("error" in initial) {
      this.ready = Promise.reject(initial.error)
      this.installed = this.ready.catch(() => {})
      return
    }
    const added = this.add(
      initial.onDemand.families.concat(initial.preload.families),
      initial.preload,
    )
    this.installed = added.catch(() => {})
    this.ready = added.then(() => this.loadAll(initial.preload))
    // Whoever doesn't ask need not hear of it.
    this.ready.catch(() => {})
  }
  get handles(): readonly ProgramHandle[] {
    return Array.from(this.members.values(), ({ handle }) => handle)
  }
  get(name: string): ProgramHandle | undefined {
    return this.find(name)?.handle
  }
  known(program: PackageProgram): ProgramPlan | undefined {
    const member = this.members.get(program)
    return member?.removal ? undefined : member?.plan
  }
  async onDemand(selection: Selection): Promise<void> {
    await this.add(selection.families)
    for (const member of this.select(selection)) member.mode = Mode.OnDemand
  }
  async preload(selection: Selection): Promise<void> {
    await this.add(selection.families, selection)
    await this.loadAll(selection)
  }
  /** Takes everything away, and lets each package release what it has. */
  async close(): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(this.members.values(), (each) => this.remove(each)),
    )
    const errors = errorsIn(results)
    if (errors.length > 0) throw new AggregateError(errors, "Program removal failed")
  }

  private find(name: string): Member | undefined {
    const all = Array.from(this.members.values())
    return (
      all.find(({ handle }) => handle.path === name) ??
      all.find(({ handle }) => isCalled(handle, name))
    )
  }
  private select({ plans, names }: Selection): Set<Member> {
    const selected = new Set<Member>()
    for (const program of plans.keys()) {
      const member = this.members.get(program)
      if (member) selected.add(member)
    }
    for (const name of names) {
      const member = this.find(name)
      if (!member) throw new Error(`Program is not installed: ${name}`)
      selected.add(member)
    }
    return selected
  }

  // Adding

  private async add(families: readonly FamilyPlan[], eager?: Selection): Promise<void> {
    this.page.ending.mustGoOn()
    if (families.length === 0) return void (await this.last)
    const work = this.last.then(() => this.addNow(families, eager))
    this.last = work.catch(() => {})
    return work
  }
  private async addNow(families: readonly FamilyPlan[], eager?: Selection): Promise<void> {
    this.page.ending.mustGoOn()
    const plan: Plan = { fresh: [], families: new Map() }
    for (const family of families) this.planFamily(plan, family)
    for (const [name, family] of plan.families) this.families.set(name, family)
    for (const member of plan.fresh) {
      this.members.set(member.plan.program, member)
      member.family.members.add(member)
    }
    try {
      for (const member of plan.fresh) await this.install(member)
    } catch (error) {
      const removed = await Promise.allSettled(plan.fresh.map((member) => this.remove(member)))
      const errors = errorsIn(removed)
      if (errors.length === 0) throw error
      throw new ProgramRollbackError([error].concat(errors), "Program collection rollback failed")
    }
    // An unknown name stops loadAll before it can start any of the package's own preloads.
    const missing = eager?.names.some((name) => !this.find(name))
    for (const member of plan.fresh) {
      if (!member.removal && (missing || !eager?.plans.has(member.plan.program)))
        this.installer.schedule(member.plan)
    }
  }
  private planFamily(plan: Plan, { name, identity, dispose, programs }: FamilyPlan): void {
    const known = plan.families.get(name) ?? this.families.get(name)
    const isGoing = known !== undefined && known.members.size > 0 && all(known.members, isRemoved)
    if (known && (known.identity !== identity || isGoing))
      throw new ProgramConflictError(name, "another package has this name")
    const family = known ?? { name, identity, members: new Set(), dispose }
    plan.families.set(name, family)
    for (const program of programs) this.planProgram(plan, family, program)
  }
  private planProgram({ fresh }: Plan, family: Family, plan: ProgramPlan): void {
    const there = Array.from(this.members.values()).concat(fresh)
    const isHere = (member: Member): boolean =>
      member.plan.program === plan.program && member.family === family && !member.removal
    if (there.some(isHere)) return
    const known = new Set(there.flatMap((member) => member.plan.paths))
    const taken = plan.paths.find((path) => known.has(path))
    if (taken !== undefined)
      throw new ProgramConflictError(taken, "another program has it, or had it until now")
    fresh.push(this.makeMember(family, plan))
  }
  private makeMember(family: Family, plan: ProgramPlan): Member {
    const [path, ...aliases] = plan.paths
    const handle: ProgramHandle = Object.freeze({
      name: bareName(path),
      path,
      aliases: Object.freeze(aliases),
      get mode() {
        return member.mode
      },
      get state() {
        return member.state
      },
      preload: () => this.load(member),
      remove: () => this.remove(member),
    })
    const member: Member = {
      family,
      plan,
      handle,
      mode: Mode.OnDemand,
      state: Object.freeze({ kind: ProgramLoadKind.REGISTERED }),
    }
    return member
  }
  private async install(member: Member): Promise<void> {
    if (member.removal) return
    // The package's own `dispose` waits for the last of its programs.
    member.installing = this.installer.install(member.plan, (_, state) => this.tell(member, state))
    await member.installing
  }

  // Loading and removing

  private async loadAll(selection: Selection): Promise<void> {
    const members = this.select(selection)
    await Promise.all(Array.from(members, (member) => this.load(member)))
  }
  private async load(member: Member): Promise<void> {
    this.page.ending.mustGoOn()
    if (member.removal) throw new Error("Program was removed")
    member.mode = Mode.Preload
    // It may be about to get its files.
    await this.last
    try {
      await this.installer.preload(member.handle.path)
    } catch (error) {
      this.tell(member, { kind: ProgramLoadKind.ERROR, error })
      throw error
    }
  }
  private tell(member: Member, state: ProgramState): void {
    if (!member.removal) member.state = Object.freeze(state)
  }
  private remove(member: Member): Promise<void> {
    if (member.removal) return member.removal
    member.state = REMOVED
    return (member.removal = this.retire(member))
  }
  /** Its name and its package's name are free again only when all is gone. */
  private async retire(member: Member): Promise<void> {
    const { family, installing } = member
    // One that failed has taken itself back.
    const installation = await installing?.catch(() => undefined)
    await installation?.dispose()
    family.members.delete(member)
    if (family.members.size > 0) return void this.members.delete(member.plan.program)
    // Whoever adds the package again meanwhile gets a conflict.
    family.members.add(member)
    await family.dispose?.()
    family.members.delete(member)
    if (this.families.get(family.name) === family) this.families.delete(family.name)
    this.members.delete(member.plan.program)
  }
}
const isRemoved = ({ removal }: Member): boolean => removal !== undefined
const all = <T>(items: Iterable<T>, test: (item: T) => boolean): boolean =>
  Array.from(items).every(test)
const errorsIn = (results: readonly PromiseSettledResult<unknown>[]): unknown[] =>
  results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
