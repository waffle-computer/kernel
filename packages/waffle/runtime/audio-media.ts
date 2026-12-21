import type { RuntimeAudio } from "../browser/audio/owner.js"
import type { RuntimeMedia } from "../browser/media/owner.js"
import type { WorkerSource } from "../browser/worker/source.js"
import type { RuntimeReservations } from "../memory/reservations.js"

interface ManagedLazyOwner<TFacade> {
  readonly facade: TFacade
  retained(): boolean
  suspend(): void
  dispose(): Promise<void>
}

/** Lazily activated page service slot with synchronous suspend and fenced async disposal. */
export interface LazyHardwareSlot<TFacade> {
  activate(): Promise<TFacade>
  suspend(failures: unknown[]): void
  retire(attempt: (operation: () => unknown) => Promise<void>, failures: unknown[]): Promise<void>
}

interface LazySlotConfig<TFacade> {
  readonly label: string
  readonly isDisposed: () => boolean
  readonly assertLive: () => void
  readonly attachOwned: (pending: Promise<unknown>) => void
  readonly load: () => Promise<ManagedLazyOwner<TFacade> | undefined>
}

function createLazyHardwareSlot<TFacade>({
  label,
  isDisposed,
  assertLive,
  attachOwned,
  load,
}: LazySlotConfig<TFacade>): LazyHardwareSlot<TFacade> {
  let owned: Promise<ManagedLazyOwner<TFacade> | undefined> | undefined
  let current: ManagedLazyOwner<TFacade> | undefined
  let activation: Promise<TFacade> | undefined

  return {
    activate() {
      if (isDisposed()) return Promise.reject(new Error("Runtime is disposed"))
      if (activation) return activation
      const pendingOwner = load().then((created) => {
        if (!created) return undefined
        current = created
        return created
      })
      owned = pendingOwner
      attachOwned(pendingOwner)
      const pendingFacade = pendingOwner.then((created) => {
        assertLive()
        if (!created) throw new Error("Runtime is disposed")
        return created.facade
      })
      const guarded = pendingFacade.catch((error: unknown) => {
        if (!isDisposed() && activation === guarded) {
          activation = undefined
          owned = undefined
        }
        throw error
      })
      activation = guarded
      return guarded
    },
    suspend(failures) {
      if (!current) return
      try {
        current.suspend()
      } catch (error) {
        failures.push(error)
      }
    },
    async retire(attempt, failures) {
      const pending = owned
      if (!pending) return
      const before = failures.length
      await attempt(async () => (await pending)?.dispose())
      if (current?.retained() && failures.length === before) {
        failures.push(new Error(`${label} retirement is retained`))
      }
    },
  }
}

export function createAudioSlot({
  reservations,
  workletUrl,
  isDisposed,
  assertLive,
  attachOwned,
  loadOwner = () => import("../browser/audio/owner.js"),
}: {
  readonly reservations: RuntimeReservations
  readonly workletUrl: string | URL | undefined
  readonly isDisposed: () => boolean
  readonly assertLive: () => void
  readonly attachOwned: (pending: Promise<unknown>) => void
  readonly loadOwner?: () => Promise<typeof import("../browser/audio/owner.js")>
}): LazyHardwareSlot<RuntimeAudio> {
  return createLazyHardwareSlot({
    label: "Audio",
    isDisposed,
    assertLive,
    attachOwned,
    load: async () => {
      const { createAudioOwner } = await loadOwner()
      if (isDisposed()) return undefined
      const created = createAudioOwner({ reservations, workletUrl, assertLive })
      return {
        facade: created.audio,
        retained: () => created.retained(),
        suspend: () => created.suspend(),
        dispose: () => created.dispose(),
      }
    },
  })
}

export function createMediaSlot({
  reservations,
  bounded,
  worker,
  isDisposed,
  assertLive,
  attachOwned,
  loadOwner = () => import("../browser/media/owner.js"),
}: {
  readonly reservations: RuntimeReservations
  readonly bounded: boolean
  readonly worker: WorkerSource | undefined
  readonly isDisposed: () => boolean
  readonly assertLive: () => void
  readonly attachOwned: (pending: Promise<unknown>) => void
  readonly loadOwner?: () => Promise<typeof import("../browser/media/owner.js")>
}): LazyHardwareSlot<RuntimeMedia> {
  return createLazyHardwareSlot({
    label: "Media",
    isDisposed,
    assertLive,
    attachOwned,
    load: async () => {
      const { createMediaOwner } = await loadOwner()
      if (isDisposed()) return undefined
      const created = createMediaOwner(assertLive, { reservations, bounded, worker })
      return {
        facade: created.media,
        retained: () => created.retained(),
        suspend: () => created.suspend(),
        dispose: () => created.dispose(),
      }
    },
  })
}
