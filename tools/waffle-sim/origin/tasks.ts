/** What a task the browser runs later is for. */
export const OriginTaskKind = Object.freeze({
  /** Run a lock request's callback, with its lock or with null for `ifAvailable`. */
  Grant: "grant",
  /** Deliver one BroadcastChannel message to one subscriber. */
  Message: "message",
  /** A message a client posted reaches the browser, which passes it on to whoever listens. */
  Broadcast: "broadcast",
  /** Free one file that a stopped client held open. The client is already gone. */
  Unlock: "unlock",
  /** A client's request, withdrawal, release or query reaches the lock manager. */
  LockCall: "lock-call",
  /** A client hears of a decision already made: a snapshot, a theft or its own suspension. */
  LockReply: "lock-reply",
} as const)
export type OriginTaskKind = (typeof OriginTaskKind)[keyof typeof OriginTaskKind]

/**
 * Runs what the browser does in a later task. Every model asks this instead of queueing work
 * itself, so its owner decides when a grant, a message or an unlock happens.
 */
export interface OriginTasks {
  /** Run `task` in a later task of `client`. Never run it before this returns. */
  post(client: string, task: () => void, why: OriginTaskKind): void
  /**
   * Run `task` once news has crossed between `client` and the browser. It may run before this
   * returns, as if both were in one place, or later, when others have acted in the meantime. News
   * that crosses one way arrives in order.
   */
  relay(client: string, task: () => void, why: OriginTaskKind): void
}

/**
 * This realm's own queues: a message takes a timer task, anything else a microtask. The browser is
 * the realm itself, so news needs no time to reach it or to come back.
 */
export const realmTasks: OriginTasks = {
  post(_client, task, why) {
    if (why === OriginTaskKind.Message) setTimeout(task)
    else queueMicrotask(task)
  },
  relay(_client, task) {
    task()
  },
}
