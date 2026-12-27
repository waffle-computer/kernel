import type { FakeLocks } from "../../../../../tools/waffle-sim/origin/locks.ts"

/** Has a lock that such a page had, while the line for it stands still. A look at who has which lock doesn't show it. */
const NOBODY = "nobody"
/**
 * From now on Chromium keeps a page for a person who goes back. `clients` are the page and its disk Worker. The browser ends both once
 * somebody asks for a lock that one of them has, unless both ask for it in shared mode. That lock is free then. But if others wait for it
 * already, their line stands still until one of them leaves it. The other locks are free a moment later, and their lines move on. Whoever
 * asks for one of those within that moment makes its line stand still too.
 */
export function keepForGoingBack(locks: FakeLocks, clients: readonly string[]): void {
  const { request, query } = locks
  /** What the first one to have it since then has in shared mode. All that the page had before counts as exclusive. */
  const shared = new Set<string>()
  const lines = new Map<string, () => void>()
  const end = (): void => {
    for (const client of clients) locks.exit(client)
  }
  const standStill = (name: string): void => {
    const { promise, resolve } = Promise.withResolvers<void>()
    lines.set(name, resolve)
    void locks.as(NOBODY, () => request.call(locks, name, { steal: true }, () => promise))
    setTimeout(end)
  }
  locks.request = (name, options, use) => {
    const isShared = typeof options !== "function" && options.mode === "shared"
    if (clients.includes(locks.holder(name) ?? NOBODY) && !(isShared && shared.has(name))) {
      if (locks.queued(name).length === 0) end()
      else standStill(name)
    }
    if (isShared && !locks.held(name)) shared.add(name)
    const answer = request.call(locks, name, options, use)
    if (typeof options !== "function")
      options.signal?.addEventListener("abort", () => lines.get(name)?.(), { once: true })
    return answer
  }
  locks.query = async () => {
    const { held, pending } = await query.call(locks)
    return { held: held.filter(({ clientId }) => clientId !== NOBODY), pending }
  }
}
