/**
 * The programs of one runtime as its page sees them. This is there from the start. What installs, loads and removes them comes with
 * the first of them, see `later.ts`.
 */
import { memoizeLoad } from "../../../../core/control/memoize-load.ts"
import { unlessAborted } from "../../own/aborts.ts"
import type {
  InstallProgramsOptions,
  ProgramHandle,
  ProgramInstallation,
  ProgramPackage,
  ProgramsOptions,
  RuntimePrograms,
} from "../../types/programs.ts"
import type { Page } from "../page.ts"
import type { Collection } from "./collection.ts"
import type { Installer } from "./installer.ts"
import { Owners } from "./owners.ts"
import { cancelled, type InstallOrder, orderOf, pathsIn } from "./plan.ts"

interface Parts {
  readonly installer: Installer
  readonly collection: Collection
}

export class Catalog {
  readonly view: RuntimePrograms
  readonly owners = new Owners()
  /** Settled when the programs of the options can be found, or could not be put there. */
  readonly installed: Promise<unknown>
  /** Those who asked first go on first. One that failed is asked for again. */
  readonly parts: () => Promise<Parts>
  private loaded: Parts | undefined

  constructor(page: Page, { onDemand = [], preload = [] }: ProgramsOptions) {
    const { ending, later, started } = page
    const given = { onDemand: onDemand.slice(), preload: preload.slice() }
    this.parts = memoizeLoad(async () => {
      const { Installer, Collection } = await unlessAborted(later.code(), ending.signal)
      const installer = new Installer(page, this.owners)
      return (this.loaded = { installer, collection: new Collection(page, installer, given) })
    })
    // The first command waits for these programs, so their code loads beside what starts the system.
    const first = onDemand.length + preload.length > 0 ? this.parts() : undefined
    const all = first?.then(({ collection }) => collection.installed) ?? started
    this.installed = all.catch(() => {})
    const ready = (first?.then(({ collection }) => collection.ready) ?? started).then(() => {})
    // Whoever doesn't ask need not hear of it.
    ready.catch(() => {})
    this.view = this.makeView(page, ready)
  }
  async install(
    packages: readonly ProgramPackage[],
    options?: InstallProgramsOptions,
  ): Promise<ProgramInstallation> {
    const order = orderOf(this.owners, packages, options)
    return (await this.installerFor(order)).carryOut(order)
  }
  /** When it can't be loaded, or nobody wants the programs any more, nothing of the call was done yet, and others get its paths. */
  private async installerFor({ plans, signal }: InstallOrder): Promise<Installer> {
    try {
      return (await unlessAborted(this.parts(), signal)).installer
    } catch (error) {
      this.owners.free(pathsIn(plans))
      throw signal?.aborted ? cancelled() : error
    }
  }
  /** The programs are over by then. What a package releases may be files, which are still there. */
  async close(): Promise<void> {
    if (!this.loaded) return
    const { installer, collection } = this.loaded
    await installer.endWaiting()
    await collection.close()
    await installer.close()
  }

  private makeView({ ending }: Page, ready: Promise<void>): RuntimePrograms {
    const { owners } = this
    const all = (): readonly ProgramHandle[] => this.loaded?.collection.handles ?? []
    const running = async (): Promise<Collection> => {
      ending.mustGoOn()
      return (await this.parts()).collection
    }
    return Object.freeze({
      ready,
      get path() {
        return owners.directories
      },
      onDemand: async (...packages: ProgramPackage[]) => (await running()).onDemand(packages),
      preload: async (...targets: (ProgramPackage | string)[]) =>
        (await running()).preload(targets),
      get: (name: string) => this.loaded?.collection.get(name),
      status: all,
      forEach: (callback: (program: ProgramHandle) => void) => {
        for (const handle of all()) callback(handle)
      },
      [Symbol.iterator]: () => all()[Symbol.iterator](),
    })
  }
}
