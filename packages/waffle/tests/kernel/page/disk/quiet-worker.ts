/** A disk Worker that says what a test has it say, and runs nothing. */
import type { FromDisk, OwnDiskSetup } from "../../../../kernel/page/disk-messages.ts"
import { type DiskHooks, OwnDisk } from "../../../../kernel/page/own-disk.ts"

export class QuietWorker {
  onmessage: ((event: { readonly data: FromDisk }) => void) | null = null
  onerror: ((event: { readonly message: string }) => void) | null = null
  readonly told: OwnDiskSetup[] = []
  isEnded = false

  postMessage(setup: OwnDiskSetup): void {
    this.told.push(setup)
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
/** `setup` goes only to the Worker, and this one doesn't read it. */
export function startQuiet(
  worker: QuietWorker,
  hooks: Partial<DiskHooks> = {},
  setup = {} as OwnDiskSetup,
): Promise<OwnDisk> {
  return OwnDisk.start(setup, {
    source: () => worker.asWorker,
    tellStage: () => {},
    onError: (error) => {
      throw error
    },
    signal: undefined,
    whenGone: () => new Promise(() => {}),
    stuck: { isThere: async () => true, isHeld: async () => false, free: async () => {} },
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
