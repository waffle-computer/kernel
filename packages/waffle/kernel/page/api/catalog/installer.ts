/** Installs packages, all of what one call names or nothing, and takes them away again. */
import {
  type InstallProgramsOptions,
  type ProgramInstallation,
  ProgramRollbackError,
} from "../../types/programs.ts"
import { ErrnoName } from "../../../../core/control/errno-name.ts"
import type { Machine, Page } from "../page.ts"
import { afterFirstCommand } from "./first-command.ts"
import { loadOf } from "./loads.ts"
import { directoriesOf, type Owners } from "./owners.ts"
import { Payload, type PayloadParts } from "./payload.ts"
import { Places } from "./places.ts"
import {
  cancelled,
  failureOf,
  type InstallOrder,
  claim,
  reportFailure,
  pathsIn,
  type ProgramPlan,
  release,
} from "./plan.ts"
import { type Used, Users } from "./users.ts"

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
type Collect = (error: unknown) => void

export class Installer {
  private readonly parts: Promise<Parts>
  private closed = false
  /** Files are being made or taken away. */
  private readonly changes = new Set<Promise<unknown>>()

  constructor(
    private readonly page: Page,
    private readonly owners: Owners,
  ) {
    this.parts = page.started.then((started) => {
      const {
        files,
        image,
        bring,
        placeCopies,
        offerBytes,
        packedProblem,
        compileAhead,
        openLanes,
      } = started
      const users = new Users(started)
      const places = new Places(files.inRust.placesOf(files), image)
      const forKernel = {
        image,
        bring,
        placeCopies,
        offerBytes,
        packedProblem,
        compileAhead,
        openLanes,
      }
      return {
        ...forKernel,
        compiler: started.compiler,
        remember: started.remember,
        later: page.later,
        places,
        users,
      }
    })
    // Whoever installs something hears of a failed start.
    this.parts.catch(() => {})
  }

  /** A collection member owns its paths separately so it can be removed on its own. */
  async install(
    plan: ProgramPlan,
    onLoad: InstallProgramsOptions["onLoad"],
  ): Promise<ProgramInstallation> {
    this.page.ending.mustGoOn()
    const plans = [plan]
    claim(this.owners, plans)
    return this.carryOut({ plans, hooks: [], onLoad })
  }
  /** What a package of the same name has prepared for others stays: whoever gives an order has its paths before anything is taken back. */
  async carryOut({ plans, hooks, signal, onLoad }: InstallOrder): Promise<ProgramInstallation> {
    const entries = this.entriesOf(plans, onLoad)
    const installed: Installed = { entries, hooks, made: [], kept: [] }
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
      if (signal?.aborted) throw cancelled()
    } catch (error) {
      reportFailure(plans, onLoad, error)
      throw failureOf(error, await uninstall())
    }
    let gone: Promise<void> | undefined
    const executables = entries.flatMap(({ paths }) => paths)
    const dispose = async (): Promise<void> => {
      const errors = await uninstall()
      if (errors.length > 0) throw new ProgramRollbackError(errors, "Program uninstall failed")
    }
    return { path: directoriesOf(executables), executables, dispose: () => (gone ??= dispose()) }
  }
  /** Only after every program of the call is there, including a script's interpreter. */
  schedule({ preload, paths: [path] }: ProgramPlan): void {
    if (!preload) return
    const entry = this.owners.at(path)
    if (entry) void this.preloadLater(entry).catch(() => {})
  }
  /** The first start retries a failed background load. A replacement must never inherit it. */
  private async preloadLater(entry: Entry): Promise<void> {
    await afterFirstCommand(this.page)
    const { ending, life } = this.page
    if (ending.hasBegun || life.ownership.isLost) return
    const [path] = entry.paths
    if (this.owners.at(path) === entry) await this.preload(path)
  }
  /** Loads and compiles the program at `path`, and what runs it if that was installed too. */
  async preload(path: string): Promise<void> {
    const entry = this.owners.at(path)
    if (!entry) throw new Error(`Program is not installed: ${path}`)
    const [{ compileAhead, places }] = await Promise.all([this.parts, this.page.afterFileCalls()])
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
    await Promise.all(this.owners.entries().map(({ payload }) => payload.close()))
    // One that failed may begin to take its files back.
    while (this.changes.size > 0) await Promise.allSettled(this.changes)
    this.closed = true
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

  private entryOf(
    { program, origin, ...plan }: ProgramPlan,
    onLoad: InstallProgramsOptions["onLoad"],
  ): Entry {
    const tellOne = onLoad && ((state: Parameters<typeof onLoad>[1]) => onLoad(program, state))
    const all = { ...plan, load: loadOf(origin), onLoad: tellOne }
    const payload = new Payload(all, this.page.supplies, this.parts)
    return { paths: plan.paths, interpreter: origin.script?.interpreter, payload }
  }

  /** Gives the paths of these plans to their programs. */
  private entriesOf(
    plans: readonly ProgramPlan[],
    onLoad: InstallProgramsOptions["onLoad"],
  ): readonly Entry[] {
    const entries: Entry[] = []
    try {
      for (const plan of plans) entries.push(this.entryOf(plan, onLoad))
    } catch (error) {
      for (const { payload } of entries) void payload.close()
      this.owners.free(pathsIn(plans))
      throw error
    }
    for (const entry of entries) this.owners.give(entry)
    return entries
  }

  // The change

  private async place(installed: Installed, signal: AbortSignal | undefined): Promise<void> {
    const [{ places, compiler }] = await Promise.all([this.parts, this.page.afterFileCalls()])
    for (const { paths, payload } of installed.entries) {
      if (compiler) payload.offerDigest(compiler)
      for (const path of paths) {
        this.page.ending.mustGoOn()
        if (signal?.aborted) throw cancelled()
        if (await places.take(path, payload.unknown)) installed.made.push(path)
        else installed.kept.push({ path, payload })
      }
    }
  }
  /** Answers what went wrong. Whatever does, the other steps are done, and nobody gets the paths before the last one. */
  private async uninstall({ entries, hooks, made, kept }: Installed): Promise<unknown[]> {
    const errors: unknown[] = []
    const collect: Collect = (error) => void errors.push(error)
    for (const { payload } of entries) payload.stop()
    // Without a system there is nothing to take away. Whoever installed heard of that already.
    const parts = await this.parts.catch(() => undefined)
    if (parts && !this.closed) await this.clear(parts, { entries, made, kept }, collect)
    for (const error of await release(hooks)) collect(error)
    for (const { paths } of entries) this.owners.free(paths)
    return errors
  }
  private async clear(
    { places, users }: Parts,
    { entries, made, kept }: Omit<Installed, "hooks">,
    collect: Collect,
  ): Promise<void> {
    // A process at the conflicting path belongs to somebody else. Never wait for it.
    const placed = new Set(made.concat(kept.map(({ path }) => path)))
    const used = await Promise.all(
      entries.flatMap((entry) => {
        const paths = entry.paths.filter((path) => placed.has(path))
        return paths.length ? [this.usedOf(users, entry, paths, collect)] : []
      }),
    )
    await Promise.all(entries.map(({ payload }) => payload.endOffers()))
    for (const path of made.toReversed()) await places.leave(path).catch(collect)
    await Promise.all(entries.map(({ payload }) => payload.close()))
    for (const { path, payload } of kept) await places.empty(path, payload.unknown).catch(collect)
    await Promise.all(used.map((each) => users.areGone(each)))
  }
  private async usedOf(
    users: Users,
    entry: Entry,
    placed: readonly string[],
    collect: Collect,
  ): Promise<Used> {
    const namesOf = async (paths: readonly string[]): Promise<readonly string[]> => {
      try {
        return await users.namesOf(paths)
      } catch (error) {
        // These are still known.
        collect(error)
        return paths
      }
    }
    // What runs a script can be a script too.
    const runner = this.chainOf(entry).findLast(({ interpreter }) => interpreter !== undefined)
    const interpreter = runner?.interpreter
    const [paths, interpreters] = await Promise.all([
      namesOf(placed),
      interpreter === undefined ? undefined : namesOf([interpreter]),
    ])
    return { paths, interpreters }
  }
  /** A program, what runs it if it is a script, and so on, as far as they were installed here. */
  private chainOf(entry: Entry): readonly Entry[] {
    const chain: Entry[] = []
    let next: Entry | undefined = entry
    for (; next && !chain.includes(next); next = this.interpreterOf(next)) chain.push(next)
    return chain
  }
  private interpreterOf({ interpreter }: Entry): Entry | undefined {
    return interpreter === undefined ? undefined : this.owners.at(interpreter)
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
  const program = await entry.payload.preload()
  // A script has nothing to compile.
  if (entry.interpreter !== undefined || program === undefined) return
  entry.compiling ??= compileAhead(program).finally(() => (entry.compiling = undefined))
  await entry.compiling
}
/** Waits for all, and then fails if one did. */
async function settleAll(all: readonly Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(all)).find(({ status }) => status === "rejected")
  if (failed) throw (failed as PromiseRejectedResult).reason
}
