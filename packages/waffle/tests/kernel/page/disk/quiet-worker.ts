/** A disk Worker that says what a test has it say, and runs nothing. */
import type { EraseSetup, FromDisk, OwnDiskSetup } from "../../../../kernel/page/disk-messages.ts"
import type { GoAhead } from "../../../../kernel/worker/start/seen.ts"
import { type DiskHooks, OwnDisk } from "../../../../kernel/page/own-disk.ts"

export class QuietWorker {
  onmessage: ((event: { readonly data: FromDisk }) => void) | null = null
  onerror: ((event: { readonly message: string }) => void) | null = null
  readonly told: (OwnDiskSetup | GoAhead)[] = []
  isEnded = false

  postMessage(message: OwnDiskSetup | GoAhead): void {
    this.told.push(message)
  }
  terminate(): void {
    this.isEnded = true
  }
  say(data: FromDisk): void {
    if (!this.isEnded) this.onmessage?.({ data })
  }
  get asWorker(): Worker {
    return this as unknown as Worker
  }
}
/** The page's look at the lock is played too, see `isSeen`. */
export const HERE: FromDisk = { here: true, lockName: "its own" }
/** `setup` goes only to the Worker, and this one doesn't read it. */
export function startQuiet(
  worker: QuietWorker,
  hooks: Partial<DiskHooks> = {},
  setup: OwnDiskSetup | EraseSetup = {} as OwnDiskSetup,
): Promise<OwnDisk> {
  return OwnDisk.start(setup, {
    source: () => worker.asWorker,
    tellStage: () => {},
    onError: (error) => {
      throw error
    },
    signal: undefined,
    isSeen: async () => true,
    whenGone: () => new Promise(() => {}),
    stuck: { isThere: async () => true, free: async () => {} },
    ...hooks,
  })
}
/** One that has mounted its volume. */
export async function startMounted(
  hooks: Partial<DiskHooks>,
  worker = new QuietWorker(),
): Promise<OwnDisk> {
  const starting = startQuiet(worker, hooks)
  worker.say({ ready: 1, lostSince: undefined })
  return starting
}
export const mountedDisk = (worker?: QuietWorker): Promise<OwnDisk> => startMounted({}, worker)
