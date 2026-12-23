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
