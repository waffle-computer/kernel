interface GrantLifecycle {
  dispose(): void
  retired(): Promise<void>
}

/**
 * Only a private claimant can post the connection and take responsibility for
 * guest exit proof. A page wrapper's collection says nothing about Worker clones.
 */
export class GrantHandoff<Public extends GrantLifecycle, Owned extends Public> {
  readonly #pending = new WeakMap<GrantLifecycle, () => Owned>()

  constructor(private readonly rollback: (unused: Owned) => void) {}

  publish(owned: Owned, fields: Omit<Public, keyof GrantLifecycle>) {
    let live: Owned | undefined = owned
    let claimed = false
    const handle = Object.freeze({
      ...fields,
      dispose: () => {
        this.#pending.delete(handle)
        live?.dispose()
      },
      retired: (): Promise<void> => retired,
    })
    const retired = owned.retired().then(() => {
      this.#pending.delete(handle)
      if (!claimed && live) this.rollback(live)
      live = undefined
    })
    this.#pending.set(handle, () => {
      claimed = true
      return live!
    })
    return handle
  }

  claim(handle: Public): Owned {
    const take = this.#pending.get(handle)
    if (!take) throw new Error("Grant already claimed or retired")
    this.#pending.delete(handle)
    return take()
  }
}
