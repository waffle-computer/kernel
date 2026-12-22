import { leaderLockName } from "../../../vfs/ownership/presence-protocol.js"
import { pagePresenceHost, type PresenceHost } from "../../../vfs/ownership/presence.js"
import type { StorageChange } from "../../../vfs/ownership/page-lifecycle.js"
import type { OwnerLoss } from "../../../vfs/runtime-error.js"

/** What the simulation hears of a page's presence, each at the moment the page itself does. */
export interface HostWatch {
  /** The page has, or no longer has, the lock that shows it leads. */
  leaderLock(held: boolean): void
  /** The page's runtime parked, resumed or ended its storage. */
  storage(change: StorageChange, loss: OwnerLoss | undefined): void
  posted(channel: string, message: unknown): void
  heard(channel: string, message: unknown): void
  /** The page has done what it does at once about a message it heard. */
  handled(channel: string, message: unknown): void
  closed(channel: string): void
  /** The page remembers in `localStorage` that it led. */
  remembered(): void
  /** Whether the browser turns this request for the leader lock down. */
  refusesLeaderLock(): boolean
}

type Locks = PresenceHost["locks"]

function observedLocks(locks: Locks, leaderLock: string, watch: HostWatch): Locks {
  const hold = async (
    options: LockOptions,
    callback: (lock: Lock | null) => Promise<unknown>,
  ): Promise<unknown> => {
    if (watch.refusesLeaderLock())
      throw new DOMException("The browser turned the request down", "AbortError")
    try {
      return await locks.request(leaderLock, options, async (lock) => {
        watch.leaderLock(true)
        await callback(lock)
        watch.leaderLock(false)
      })
    } catch (error) {
      watch.leaderLock(false)
      throw error
    }
  }
  const request = (
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => Promise<unknown>,
  ): Promise<unknown> =>
    name === leaderLock && options.mode === "exclusive"
      ? hold(options, callback)
      : locks.request(name, options, callback)
  return { query: () => locks.query(), request: request as Locks["request"] }
}

/** The page's own presence host. It behaves the same, and `watch` hears what goes through it. */
export function observedHost(
  workspace: string,
  revision: number,
  newId: () => string,
  watch: HostWatch,
): PresenceHost {
  const host = pagePresenceHost()
  const { lifecycle } = host
  return {
    ...host,
    revision,
    newId,
    locks: observedLocks(host.locks, leaderLockName(workspace), watch),
    lifecycle: {
      get visible() {
        return lifecycle.visible
      },
      get outdated() {
        return lifecycle.outdated
      },
      outdate: () => lifecycle.outdate(),
      stopped: () => lifecycle.stopped(),
      checkStorage: () => lifecycle.checkStorage(),
      observe: (observer) =>
        lifecycle.observe({
          visibility: (visible) => observer.visibility(visible),
          storage: (change, loss) => {
            watch.storage(change, loss)
            observer.storage(change, loss)
          },
        }),
    },
    rememberLed: (id) => {
      host.rememberLed(id)
      watch.remembered()
    },
    channel: (name, receive) => {
      const channel = host.channel(name, (message) => {
        watch.heard(name, message)
        receive(message)
        watch.handled(name, message)
      })
      return {
        post: (message) => {
          watch.posted(name, message)
          channel.post(message as never)
        },
        close: () => {
          channel.close()
          watch.closed(name)
        },
      }
    },
  }
}
