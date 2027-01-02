/**
 * The programs of one runtime as its page sees them. This is there from the start. What installs, loads and removes them comes with
 * the first of them, see `later.ts`.
 */
import { memoizeLoad } from "../../../../core/control/memoize-load.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import type {
  InstallProgramsOptions,
  ProgramHandle,
  ProgramInstallation,
  ProgramPackage,
  RuntimePrograms,
} from "../../types/programs.ts"
import type { Page } from "../page.ts"
import type { Adapters } from "./adapters.ts"
import { initialSelection, selectionOf } from "./selection.ts"
import type { Collection } from "./collection.ts"
import type { Installer } from "./installer.ts"
import { Owners } from "./owners.ts"
import {
  cancelled,
  failureOf,
  reportFailure,
  type InstallOrder,
  orderOf,
  pathsIn,
  release,
} from "./plan.ts"

interface Parts {
  readonly installer: Installer
  readonly collection: Collection
}

export class Catalog {
  readonly view: RuntimePrograms
  private readonly owners = new Owners()
  /** Settled when the programs of the options can be found, or could not be put there. */
  readonly installed: Promise<unknown>
  /** Those who asked first go on first. One that failed is asked for again. */
  private readonly parts: () => Promise<Parts>
  private loaded: Parts | undefined
  /** Installations that wait for their code. */
  private readonly coming = new Set<Promise<unknown>>()

  constructor(
    private readonly page: Page,
    private readonly adapters: Adapters,
  ) {
    const { ending, later, started } = page
    const { programs } = page.life.plan
    let initial = initialSelection(programs)
    this.parts = memoizeLoad(async () => {
      const { Installer, Collection } = await unlessAborted(later.code(), ending.signal)
      const installer = new Installer(page, this.owners)
      const collection = new Collection(page, installer, initial)
      initial = undefined
      return (this.loaded = { installer, collection })
    })
    // The first command waits for these programs, so their code loads beside what starts the system.
    const first = initial && this.parts()
    const all = first?.then(({ collection }) => collection.installed) ?? started
    this.installed = all.catch(() => {})
    const ready = (first?.then(({ collection }) => collection.ready) ?? started).then(() => {})
    // Whoever doesn't ask need not hear of it.
    ready.catch(() => {})
    this.view = this.makeView(page, ready)
  }
  mustGoOn(): void {
    this.page.ending.mustGoOn()
  }
  async install(
    packages: readonly ProgramPackage[],
    options?: InstallProgramsOptions,
  ): Promise<ProgramInstallation> {
    const order = orderOf(this.owners, packages, this.adapters, options)
    const coming = this.installerFor(order)
    this.coming.add(coming)
    const forget = (): void => void this.coming.delete(coming)
    coming.then(forget, forget)
    const installer = await coming
    const installed = await installer.carryOut(order)
    for (const plan of order.plans) installer.schedule(plan)
    return installed
  }
  /** When it can't be loaded, or nobody wants the programs any more, no file was made yet. The packages release what they have. */
  private async installerFor({ plans, hooks, signal, onLoad }: InstallOrder): Promise<Installer> {
    try {
      return (await unlessAborted(this.parts(), signal)).installer
    } catch (error) {
      const failure = signal?.aborted ? cancelled() : error
      reportFailure(plans, onLoad, failure)
      const more = await release(hooks)
      this.owners.free(pathsIn(plans))
      throw failureOf(failure, more)
    }
  }
  /** For the end, when the programs are over. What a package releases may be files, which are still there. */
  async removeAll(): Promise<void> {
    // Without their code they fail now, and their packages release what they have.
    await Promise.allSettled(this.coming)
    if (!this.loaded) return
    const { installer, collection } = this.loaded
    await installer.endWaiting()
    await collection.close()
  }
  /** After `removeAll`, also when a package could not release what it has. */
  async endLoads(): Promise<void> {
    await this.loaded?.installer.close()
  }

  private makeView({ ending }: Page, ready: Promise<void>): RuntimePrograms {
    const { owners } = this
    const all = (): readonly ProgramHandle[] => this.loaded?.collection.handles ?? []
    const select = (targets: readonly (ProgramPackage | string)[]) => {
      ending.mustGoOn()
      return selectionOf(targets, this.adapters, (program) =>
        this.loaded?.collection.known(program),
      )
    }
    return Object.freeze({
      ready,
      get path() {
        return owners.directories
      },
      onDemand: async (...packages: ProgramPackage[]) => {
        const selection = select(packages)
        await (await this.parts()).collection.onDemand(selection)
      },
      preload: async (...targets: (ProgramPackage | string)[]) => {
        const selection = select(targets)
        await (await this.parts()).collection.preload(selection)
      },
      get: (name: string) => this.loaded?.collection.get(name),
      status: all,
      forEach: (callback: (program: ProgramHandle) => void) => {
        for (const handle of all()) callback(handle)
      },
      [Symbol.iterator]: () => all()[Symbol.iterator](),
    })
  }
}
