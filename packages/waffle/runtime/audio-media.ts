import type { AudioOwner, RuntimeAudio } from "../browser/audio/owner.js"
import type { MediaOwner, RuntimeMedia } from "../browser/media/owner.js"
import type { WorkerSource } from "../browser/worker/source.js"
import type { RuntimeReservations } from "../memory/reservations.js"

interface HardwareOwner {
  retained(): boolean
  suspend(): void
  dispose(): Promise<void>
}

interface LazyHardwareSlot<Facade> {
  activate(): Promise<Facade>
  suspend(failures: unknown[]): void
  retire(attempt: (operation: () => unknown) => Promise<void>, failures: unknown[]): Promise<void>
}

/** Internal test seam for the hardware owners' dynamic imports. */
export interface HardwareOwnerLoaders {
  readonly loadAudio?: () => Promise<typeof import("../browser/audio/owner.js")>
  readonly loadMedia?: () => Promise<typeof import("../browser/media/owner.js")>
  readonly loadDisplay?: () => Promise<typeof import("../browser/display/owner.js")>
}

interface SlotOptions {
  readonly reservations: RuntimeReservations
  readonly isDisposed: () => boolean
  readonly assertLive: () => void
  readonly attachOwned: (pending: Promise<unknown>) => void
}

function createLazyHardwareSlot<Module, Owner extends HardwareOwner, Facade>(
  { isDisposed, assertLive, attachOwned }: SlotOptions,
  label: string,
  load: () => Promise<Module>,
  create: (module: Module) => Owner,
  facade: (owner: Owner) => Facade,
): LazyHardwareSlot<Facade> {
  let current: Owner | undefined
  let activation: Promise<Facade> | undefined

  async function activate(): Promise<Facade> {
    const module = await load()
    // Publish synchronously with construction. Disposal either sees the owner
    // or prevents construction, even if the import never settles.
    assertLive()
    current = create(module)
    return facade(current)
  }

  return {
    activate() {
      if (isDisposed()) return Promise.reject(new Error("Runtime is disposed"))
      if (activation) return activation
      activation = activate().catch((error: unknown) => {
        activation = undefined
        throw error
      })
      attachOwned(activation)
      return activation
    },
    suspend(failures) {
      try {
        current?.suspend()
      } catch (error) {
        failures.push(error)
      }
    },
    async retire(attempt, failures) {
      const owner = current
      if (!owner) return
      const before = failures.length
      await attempt(() => owner.dispose())
      if (owner.retained() && failures.length === before) {
        failures.push(new Error(`${label} retirement is retained`))
      }
    },
  }
}

export function createAudioSlot(
  options: SlotOptions & {
    readonly workletUrl: string | URL | undefined
    readonly loadOwner?: HardwareOwnerLoaders["loadAudio"]
  },
): LazyHardwareSlot<RuntimeAudio> {
  const { reservations, workletUrl, assertLive } = options
  return createLazyHardwareSlot(
    options,
    "Audio",
    options.loadOwner ?? (() => import("../browser/audio/owner.js")),
    ({ createAudioOwner }) => createAudioOwner({ reservations, workletUrl, assertLive }),
    (owner: AudioOwner) => owner.audio,
  )
}

export function createMediaSlot(
  options: SlotOptions & {
    readonly bounded: boolean
    readonly worker: WorkerSource | undefined
    readonly loadOwner?: HardwareOwnerLoaders["loadMedia"]
  },
): LazyHardwareSlot<RuntimeMedia> {
  const { reservations, bounded, worker, assertLive } = options
  return createLazyHardwareSlot(
    options,
    "Media",
    options.loadOwner ?? (() => import("../browser/media/owner.js")),
    ({ createMediaOwner }) => createMediaOwner(assertLive, { reservations, bounded, worker }),
    (owner: MediaOwner) => owner.publicMedia,
  )
}
