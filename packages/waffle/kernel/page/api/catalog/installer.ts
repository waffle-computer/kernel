/** Installs packages, all of what one call names or nothing, and takes them away again. */
import {
  type InstallProgramsOptions,
  type PackageProgram,
  ProgramConflictError,
  type ProgramInstallation,
  type ProgramPackage,
  ProgramRollbackError,
} from "../../types/programs.ts"
import { readCopies } from "../../../../core/wasi/prepared-receipt.ts"
import { ProgramLoadKind } from "../../../../proc/types.ts"
import { ErrnoName } from "../../../../core/control/errno-name.ts"
import { tell } from "../../own/callbacks.ts"
import { refuse } from "../not-built.ts"
import type { PageAdapter } from "../../../lane/adapters.ts"
import type { Machine, Page } from "../page.ts"
import { directoryOf, pathsOf } from "./definition.ts"
import { loadOf } from "./loads.ts"
import { Payload, type PayloadParts } from "./payload.ts"
import { Places } from "./places.ts"
import { type Used, Users } from "./users.ts"

/** A `launch` answers a Worker, and the kernel starts its own. `argv0` needs a word of the kernel's. */
const LATER_IN_PROGRAM = ["launch", "argv0"] as const
const LATER_IN_OPTIONS = ["launcher", "launchInterpreter"] as const

export interface Entry {
  readonly paths: readonly [string, ...string[]]
  readonly interpreter: string | undefined
  readonly payload: Payload
  /** While a Worker compiles it. All who want that wait for the same one. */
  compiling?: Promise<void>
}
interface Parts extends PayloadParts, Pick<Machine, "compileAhead"> {
  readonly users: Users
}
/** One call. */
interface Installed {
  readonly entries: readonly Entry[]
  readonly hooks: readonly (() => Promise<void>)[]
  /** Files that this call has made. */
  readonly made: string[]
  /** Files of an earlier page that it has taken over. They stay when the programs go. */
  readonly kept: { readonly path: string; readonly payload: Payload }[]
}
export interface Registered {
  /** Settled when a command can find it, or when that failed. */
  readonly placed: Promise<void>
  /** Loads and compiles it, unless it was released, or the runtime has ended or lost its files. */
  readonly preload: () => Promise<void>
  readonly release: () => void
}
type Collect = (error: unknown) => void

export class Installer {
  /** Each path that a program has, until everything about it is gone. */
  private readonly owners = new Map<string, Entry>()
  private readonly parts: Promise<Parts>
  /** Files are being made or taken away. */
  private readonly changes = new Set<Promise<unknown>>()

  constructor(private readonly page: Page) {
    this.parts = page.started.then((started) => {
      const { files, image, store, bring, placeCopies, packedProblem, compileAhead } = started
      const { openLanes } = started
      const users = new Users(started)
      const places = new Places(files, image)
      const forKernel = { image, bring, placeCopies, packedProblem, compileAhead, openLanes }
      return { ...forKernel, store, places, users }
    })
    // Whoever installs something hears of a failed start.
    this.parts.catch(() => {})
  }

  /** Directories with programs, those first that got one first. */
  get path(): readonly string[] {
    return directoriesOf(Array.from(this.owners.keys()))
  }
  async install(
    packages: readonly ProgramPackage[],
    options: InstallProgramsOptions = {},
  ): Promise<ProgramInstallation> {
    this.page.ending.mustGoOn()
    refuse(options, LATER_IN_OPTIONS)
    const { signal, onLoad } = options
    if (signal?.aborted) throw cancelled()
    const programs = packages.flatMap((pkg) => pkg.programs)
    const entries = this.plan(programs, onLoad)
    const hooks = packages.flatMap(({ dispose }) => (dispose ? [dispose] : []))
    const installed: Installed = { entries, hooks, made: [], kept: [] }
    // What a package of the same name has prepared for others stays, so this comes before anything that is taken back.
    this.claim(entries)
    const stop = (): void => {
      for (const { payload } of entries) payload.stop()
    }
    signal?.addEventListener("abort", stop, { once: true })
    const uninstall = async (): Promise<unknown[]> => {
      signal?.removeEventListener("abort", stop)
      return this.change(this.uninstall(installed))
    }
    try {
      await this.change(this.place(installed, signal))
    } catch (error) {
      const more = await uninstall()
      if (more.length === 0) throw error
      throw new ProgramRollbackError([error].concat(more), "Program install rollback failed")
    }
    let gone: Promise<void> | undefined
    const executables = entries.flatMap(({ paths }) => paths)
    const dispose = async (): Promise<void> => {
      const errors = await uninstall()
      if (errors.length > 0) throw new ProgramRollbackError(errors, "Program uninstall failed")
    }
    return { path: directoriesOf(executables), executables, dispose: () => (gone ??= dispose()) }
  }
  /** One program without a package. It throws at once when the path is taken. Whatever goes wrong later, `onLoad` hears of it. */
  register(
    program: PackageProgram,
    onLoad: InstallProgramsOptions["onLoad"],
    adapter?: PageAdapter,
  ): Registered {
    this.page.ending.mustGoOn()
    const entries = this.plan([program], onLoad, adapter)
    const installed: Installed = { entries, hooks: [], made: [], kept: [] }
    this.claim(entries)
    let gone: Promise<unknown> | undefined
    const release = (): void => void (gone ??= placed.then(() => take()))
    const take = (): Promise<unknown> => this.change(this.uninstall(installed))
    const placed = this.change(this.place(installed, undefined)).catch((error: unknown) => {
      if (onLoad) tell(onLoad, program, { kind: ProgramLoadKind.ERROR, error })
      gone ??= take()
    })
    const preload = async (): Promise<void> => {
      const { ending, life } = this.page
      if (ending.hasBegun || life.ownership.isLost) return
      // Another program may have its path by now.
      if (this.owners.get(program.path) === entries[0]) await this.preload(program.path)
    }
    return { placed, preload, release }
  }
  /** Loads and compiles the program at `path`, and what runs it if that was installed too. */
  async preload(path: string): Promise<void> {
    const entry = this.owners.get(path)
    if (!entry) throw new Error(`Program is not installed: ${path}`)
    const { compileAhead, places } = await this.parts
    const chain = this.chainOf(entry)
    const { interpreter } = chain.at(-1)!
    // The file of an installed one may still wait for its bytes, and is there all the same.
    if (interpreter !== undefined && !(await places.isThere(interpreter))) {
      const error = new NoInterpreter(path, interpreter)
      entry.payload.refuse(error)
      throw error
    }
    await settleAll(chain.map((each) => preloadOne(each, compileAhead)))
  }
  /** The runtime ends, and no program runs any more. What was installed stays in a saved volume, but nothing goes on for it. */
  async close(): Promise<void> {
    const entries = new Set(this.owners.values())
    await Promise.all(Array.from(entries, ({ payload }) => payload.close()))
    // One that failed may begin to take its files back.
    while (this.changes.size > 0) await Promise.allSettled(this.changes)
  }
  /** From now on nobody waits for programs that still run. */
  async endWaiting(): Promise<void> {
    const parts = await this.parts.catch(() => undefined)
    parts?.users.stop()
  }
  private change<T>(work: Promise<T>): Promise<T> {
    this.changes.add(work)
    const forget = (): void => void this.changes.delete(work)
    work.then(forget, forget)
    return work
  }

  // Before anything changes

  private plan(
    programs: readonly PackageProgram[],
    onLoad: InstallProgramsOptions["onLoad"],
    adapter?: PageAdapter,
  ): readonly Entry[] {
    const known = new Set<string>()
    for (const path of programs.flatMap(pathsOf)) {
      if (!isCanonical(path)) throw new TypeError(`Program path must be absolute: ${path}`)
      if (known.has(path))
        throw new ProgramConflictError(path, "two programs in this install claim it")
      known.add(path)
    }
    const plans = programs.map((program) => this.planOf(program, onLoad))
    return plans.map(({ interpreter, ...plan }) => {
      const payload = new Payload({ ...plan, adapter }, this.page.supplies, this.parts)
      return { paths: plan.paths, interpreter, payload }
    })
  }
  private planOf(program: PackageProgram, onLoad: InstallProgramsOptions["onLoad"]) {
    refuse(program, LATER_IN_PROGRAM)
    const { path, aliases = [], script } = program
    return {
      paths: [path, ...aliases] as const,
      load: loadOf(program),
      interpreter: script?.interpreter,
      // The page may change its own one later. This throws a `TypeError` when it isn't plain data.
      receipt: receiptOf(program),
      onLoad: onLoad && ((state: Parameters<typeof onLoad>[1]) => onLoad(program, state)),
    }
  }

  // The change

  private claim(entries: readonly Entry[]): void {
    const taken = entries.flatMap(({ paths }) => paths).find((path) => this.owners.has(path))
    if (taken) {
      for (const { payload } of entries) void payload.close()
      throw new ProgramConflictError(taken, "already registered")
    }
    for (const entry of entries) for (const path of entry.paths) this.owners.set(path, entry)
  }
  private async place(installed: Installed, signal: AbortSignal | undefined): Promise<void> {
    const { places } = await this.parts
    for (const { paths, payload } of installed.entries)
      for (const path of paths) {
        this.page.ending.mustGoOn()
        if (signal?.aborted) throw cancelled()
        if (await places.take(path, payload.unknown)) installed.made.push(path)
        else installed.kept.push({ path, payload })
      }
  }
  /** Answers what went wrong. Whatever does, the other steps are done, and nobody gets the paths before the last one. */
  private async uninstall({ entries, hooks, made, kept }: Installed): Promise<unknown[]> {
    const errors: unknown[] = []
    const collect: Collect = (error) => void errors.push(error)
    for (const { payload } of entries) payload.stop()
    // Without a system there is nothing to take away. Whoever installed heard of that already.
    const parts = await this.parts.catch(() => undefined)
    if (parts) await this.clear(parts, { entries, made, kept }, collect)
    for (const hook of hooks) await Promise.resolve().then(hook).catch(collect)
    for (const entry of entries)
      for (const path of entry.paths) if (this.owners.get(path) === entry) this.owners.delete(path)
    return errors
  }
  private async clear(
    { places, users }: Parts,
    { entries, made, kept }: Omit<Installed, "hooks">,
    collect: Collect,
  ): Promise<void> {
    const used = await Promise.all(entries.map((entry) => this.usedOf(users, entry, collect)))
    for (const path of made.toReversed()) await places.leave(path).catch(collect)
    await Promise.all(entries.map(({ payload }) => payload.close()))
    for (const { path, payload } of kept) await places.empty(path, payload.unknown).catch(collect)
    await Promise.all(used.map((each) => users.areGone(each)))
  }
  private async usedOf(users: Users, entry: Entry, collect: Collect): Promise<Used> {
    let others: readonly string[] = []
    try {
      others = await users.otherPaths(entry.paths)
    } catch (error) {
      // Its own paths are still known.
      collect(error)
    }
    // What runs a script can be a script too.
    const runner = this.chainOf(entry).findLast(({ interpreter }) => interpreter !== undefined)
    return { paths: entry.paths.concat(others), interpreter: runner?.interpreter }
  }
  /** A program, what runs it if it is a script, and so on, as far as they were installed here. */
  private chainOf(entry: Entry): readonly Entry[] {
    const chain: Entry[] = []
    let next: Entry | undefined = entry
    for (; next && !chain.includes(next); next = this.interpreterOf(next)) chain.push(next)
    return chain
  }
  private interpreterOf({ interpreter }: Entry): Entry | undefined {
    return interpreter === undefined ? undefined : this.owners.get(interpreter)
  }
}

class NoInterpreter extends Error {
  /** What a start of the script says. */
  readonly code = ErrnoName.ENOENT
  constructor(path: string, interpreter: string) {
    super(`Program ${path} needs ${interpreter}, which isn't there`)
  }
}
async function preloadOne(entry: Entry, compileAhead: Machine["compileAhead"]): Promise<void> {
  const [path] = entry.paths
  await entry.payload.preload()
  // A script has nothing to compile.
  if (entry.interpreter !== undefined) return
  entry.compiling ??= compileAhead(path).finally(() => (entry.compiling = undefined))
  await entry.compiling
}
const cancelled = (): Error => new Error("Program installation was cancelled")
const directoriesOf = (paths: readonly string[]): readonly string[] =>
  Array.from(new Set(paths.map(directoryOf)))
const isCanonical = (path: string): boolean =>
  path.startsWith("/") &&
  path
    .slice(1)
    .split("/")
    .every((name) => name !== "" && name !== "." && name !== "..")
function copyOf(receipt: unknown): unknown {
  try {
    return structuredClone(receipt)
  } catch (cause) {
    throw new TypeError("A prepared program's receipt must be plain data", { cause })
  }
}
/** A relative address would be one of the page, and not of the package, so it is a mistake in the package. */
function receiptOf({ prepared }: PackageProgram): unknown {
  const receipt = copyOf(prepared) as PackageProgram["prepared"]
  if (receipt?.copies !== undefined) readCopies(receipt.copies)
  return receipt
}
/** Waits for all, and then fails if one did. */
async function settleAll(all: readonly Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(all)).find(({ status }) => status === "rejected")
  if (failed) throw (failed as PromiseRejectedResult).reason
}
