/** What a task the browser runs later is for. */
export const OriginTaskKind = Object.freeze({
  /** Run a lock request's callback, with its lock or with null for `ifAvailable`. */
  Grant: "grant",
  /** Deliver one BroadcastChannel message to one subscriber. */
  Message: "message",
  /** Free one file that a stopped client held open. The client is already gone. */
  Unlock: "unlock",
} as const)
export type OriginTaskKind = (typeof OriginTaskKind)[keyof typeof OriginTaskKind]

/**
 * Runs what the browser does in a later task. Every model asks this instead of queueing work
 * itself, so its owner decides when a grant, a message or an unlock happens.
 */
export interface OriginTasks {
  /** Run `task` in a later task of `client`. Never run it before this returns. */
  post(client: string, task: () => void, why: OriginTaskKind): void
}

/** This realm's own queues: a message takes a timer task, anything else a microtask. */
export const realmTasks: OriginTasks = {
  post(_client, task, why) {
    if (why === OriginTaskKind.Message) setTimeout(task)
    else queueMicrotask(task)
  },
}
