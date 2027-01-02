/** Behind `runtime.programs`: the programs of one runtime by name, each with its state. Every program is an installation of its own, so each can go alone. */
import type {
  PackageProgram,
  ProgramHandle,
  ProgramInstallation,
  ProgramMode,
  ProgramPackage,
  ProgramsOptions,
  ProgramState,
} from "../../types/programs.ts"
import { ProgramConflictError, ProgramRollbackError } from "../../types/programs.ts"
import { ProgramLoadKind } from "../../../../proc/types.ts"
import type { Page } from "../page.ts"
import { bareName, identityOf, isCalled, pathsOf } from "./definition.ts"
import { plansFor, type Plans, type ProgramPlan } from "./plan.ts"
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
  readonly program: PackageProgram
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
  private readonly members = new Set<Member>()
  private readonly families = new Map<string, Family>()
  /** One call at a time changes what there is. */
  private last: Promise<unknown>

  constructor(
    private readonly page: Page,
    private readonly installer: Installer,
    { onDemand, preload }: Required<Pick<ProgramsOptions, "onDemand" | "preload">>,
  ) {
    this.last = page.started
    const added = this.add(onDemand.concat(preload), undefined, preload)
    this.installed = added.catch(() => {})
    this.ready = added.then(() => this.loadAll(preload))
    // Whoever doesn't ask need not hear of it.
    this.ready.catch(() => {})
  }
  get handles(): readonly ProgramHandle[] {
    return Array.from(this.members, ({ handle }) => handle)
  }
  get(name: string): ProgramHandle | undefined {
    return this.find(name)?.handle
  }
  async onDemand(packages: readonly ProgramPackage[], plans: Plans): Promise<void> {
    await this.add(packages, plans)
    for (const member of packages.flatMap((pkg) => this.select(pkg))) member.mode = Mode.OnDemand
  }
  async preload(targets: readonly (ProgramPackage | string)[], plans: Plans): Promise<void> {
    await this.add(
      targets.filter((target) => typeof target !== "string"),
      plans,
      targets,
    )
    await this.loadAll(targets)
  }
  /** Takes everything away, and lets each package release what it has. */
  async close(): Promise<void> {
    const results = await Promise.allSettled(Array.from(this.members, (each) => this.remove(each)))
    const errors = errorsIn(results)
    if (errors.length > 0) throw new AggregateError(errors, "Program removal failed")
  }

  private find(name: string): Member | undefined {
    const all = Array.from(this.members)
    return (
      all.find(({ program }) => program.path === name) ??
      all.find(({ program }) => isCalled(program, name))
    )
  }
  private select(target: ProgramPackage | string): readonly Member[] {
    if (typeof target !== "string") {
      const programs = new Set(target.programs)
      return Array.from(this.members).filter(({ program }) => programs.has(program))
    }
    const member = this.find(target)
    if (!member) throw new Error(`Program is not installed: ${target}`)
    return [member]
  }

  // Adding

  private async add(
    packages: readonly ProgramPackage[],
    plans?: Plans,
    eager: readonly (ProgramPackage | string)[] = [],
  ): Promise<void> {
    this.page.ending.mustGoOn()
    if (packages.length === 0) return void (await this.last)
    const captured = plans ?? plansFor(packages)
    const work = this.last.then(() => this.addNow(packages, captured, eager))
    this.last = work.catch(() => {})
    return work
  }
  private async addNow(
    packages: readonly ProgramPackage[],
    plans: Plans,
    eager: readonly (ProgramPackage | string)[],
  ): Promise<void> {
    this.page.ending.mustGoOn()
    const plan: Plan = { fresh: [], families: new Map() }
    for (const pkg of packages) this.planPackage(plan, pkg, pkg.programs)
    for (const [name, family] of plan.families) this.families.set(name, family)
    for (const member of plan.fresh) {
      this.members.add(member)
      member.family.members.add(member)
    }
    try {
      const explicit = new Set(eager.flatMap((target) => this.select(target)))
      for (const member of plan.fresh) {
        const captured = plans.get(member.program)!
        await this.install(
          member,
          explicit.has(member) ? { ...captured, preload: false } : captured,
        )
      }
    } catch (error) {
      const removed = await Promise.allSettled(plan.fresh.map((member) => this.remove(member)))
      const errors = errorsIn(removed)
      if (errors.length === 0) throw error
      throw new ProgramRollbackError([error].concat(errors), "Program collection rollback failed")
    }
  }
  /** `programs` are those wanted of the package. One that consists of others only says what belongs together. */
  private planPackage(plan: Plan, pkg: ProgramPackage, programs: readonly PackageProgram[]): void {
    if (programs.length === 0) return
    if (!pkg.packages) return this.planFamily(plan, pkg, programs)
    for (const part of pkg.packages) {
      const wanted = part.programs.filter((program) => programs.includes(program))
      this.planPackage(plan, part, wanted)
    }
  }
  private planFamily(plan: Plan, pkg: ProgramPackage, programs: readonly PackageProgram[]): void {
    const { name, dispose } = pkg
    const identity = identityOf(pkg)
    const known = plan.families.get(name) ?? this.families.get(name)
    const isGoing = known !== undefined && known.members.size > 0 && all(known.members, isRemoved)
    if (known && (known.identity !== identity || isGoing))
      throw new ProgramConflictError(name, "another package has this name")
    const family = known ?? { name, identity, members: new Set(), dispose }
    plan.families.set(name, family)
    for (const program of programs) this.planProgram(plan, family, program)
  }
  private planProgram({ fresh }: Plan, family: Family, program: PackageProgram): void {
    const there = Array.from(this.members).concat(fresh)
    const isHere = (member: Member): boolean =>
      member.program === program && member.family === family && !member.removal
    if (there.some(isHere)) return
    const known = new Set(there.flatMap((member) => pathsOf(member.program)))
    const taken = pathsOf(program).find((path) => known.has(path))
    if (taken !== undefined)
      throw new ProgramConflictError(taken, "another program has it, or had it until now")
    fresh.push(this.makeMember(family, program))
  }
  private makeMember(family: Family, program: PackageProgram): Member {
    const { path, aliases = [] } = program
    const handle: ProgramHandle = Object.freeze({
      name: bareName(path),
      path,
      aliases: Object.freeze(aliases.slice()),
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
      program,
      handle,
      mode: Mode.OnDemand,
      state: Object.freeze({ kind: ProgramLoadKind.REGISTERED }),
    }
    return member
  }
  private async install(member: Member, plan: ProgramPlan): Promise<void> {
    if (member.removal) return
    // The package's own `dispose` waits for the last of its programs.
    member.installing = this.installer.install(plan, (_, state) => this.tell(member, state))
    await member.installing
  }

  // Loading and removing

  private async loadAll(targets: readonly (ProgramPackage | string)[]): Promise<void> {
    const members = new Set(targets.flatMap((target) => this.select(target)))
    await Promise.all(Array.from(members, (member) => this.load(member)))
  }
  private async load(member: Member): Promise<void> {
    this.page.ending.mustGoOn()
    if (member.removal) throw new Error("Program was removed")
    member.mode = Mode.Preload
    // It may be about to get its files.
    await this.last
    try {
      await this.installer.preload(member.program.path)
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
    if (family.members.size > 0) return void this.members.delete(member)
    // Whoever adds the package again meanwhile gets a conflict.
    family.members.add(member)
    await family.dispose?.()
    family.members.delete(member)
    if (this.families.get(family.name) === family) this.families.delete(family.name)
    this.members.delete(member)
  }
}
const isRemoved = ({ removal }: Member): boolean => removal !== undefined
const all = <T>(items: Iterable<T>, test: (item: T) => boolean): boolean =>
  Array.from(items).every(test)
const errorsIn = (results: readonly PromiseSettledResult<unknown>[]): unknown[] =>
  results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
