import { SharedMemoryLedger, type SharedMemoryPlatform } from "../../memory/reservations.js"

const PAGE_LEDGER_KEY = Symbol.for("waffle.shared-memory.ledger")
const LEDGER_HOST = globalThis as typeof globalThis & {
  [PAGE_LEDGER_KEY]?: SharedMemoryLedger
}

/** Deterministic `FinalizationRegistry` stand-in for ledger settlement tests. */
export class FakeFinalizer {
  private readonly pending = new Map<number, (id: number) => void>()

  readonly factory = (receive: (id: number) => void) => ({
    register: (_target: object, id: number) => {
      this.pending.set(id, receive)
    },
  })

  fireAll(): number {
    const entries = Array.from(this.pending.entries())
    this.pending.clear()
    for (const [id, receive] of entries) receive(id)
    return entries.length
  }
}

/** Runs `fn` with an isolated page `SharedMemoryLedger` backed by a `FakeFinalizer`. */
export async function withIsolatedLedger<T>(
  platform: SharedMemoryPlatform,
  fn: (controls: {
    readonly ledger: SharedMemoryLedger
    readonly fireAllReceipts: () => number
  }) => Promise<T>,
): Promise<T> {
  const previous = LEDGER_HOST[PAGE_LEDGER_KEY]
  const finalizer = new FakeFinalizer()
  const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
  LEDGER_HOST[PAGE_LEDGER_KEY] = ledger
  try {
    return await fn({ ledger, fireAllReceipts: () => finalizer.fireAll() })
  } finally {
    if (previous === undefined) delete LEDGER_HOST[PAGE_LEDGER_KEY]
    else LEDGER_HOST[PAGE_LEDGER_KEY] = previous
  }
}
