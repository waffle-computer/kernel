/**
 * How a page and a new Worker find out that they have the same Web Locks. Otherwise the page could not see that the Worker lives, and
 * would take its number and its memory for free ones.
 *
 * The page looks for the Worker's lock, and no Worker asks for one that its page has. Chromium keeps a page for a person who goes back,
 * and ends it there as soon as anybody asks for a lock that it holds. A Worker that is just starting then would end its own page.
 */
import { holdLock, type Locks, type Taken, watchLock } from "../../store/disk/web-locks.ts"

/** A Worker has its lock, and touches nothing that others use before the page has answered. */
export interface Here {
  readonly here: true
}
/**
 * The page's answer. False when it finds the Worker's lock free. The Worker may have ended by then, and only one that lives can answer
 * that with `OtherLocksSaid`. A page that has given the Worker up says nothing, and may have started another one.
 */
export interface GoAhead {
  readonly goAhead: boolean
}
/** The Worker has other Web Locks than the page. It does nothing. */
export interface OtherLocksSaid {
  readonly otherLocks: true
}

// The Worker's side

const answer = Promise.withResolvers<boolean>()
export const hearAnswer = ({ goAhead }: GoAhead): void => answer.resolve(goAhead)

/** From here on whoever ends this Worker can tell when it is gone. */
export async function showLife(lockName: string, post: (message: Here) => void): Promise<void> {
  await holdLock(navigator.locks, lockName)
  post({ here: true })
}
/** Whether the page sees that this Worker lives. */
export async function isSeen(post: (message: OtherLocksSaid) => void): Promise<boolean> {
  const mayGoAhead = await answer.promise
  if (!mayGoAhead) post({ otherLocks: true })
  return mayGoAhead
}

// The page's side

/** Answers a Worker that has said `here`, unless `isGivenUp` by then. Undefined when its lock is free. */
export async function answerWorker(
  worker: Pick<Worker, "postMessage">,
  lockName: string,
  locks: Locks,
  isGivenUp: () => boolean,
): Promise<Taken | undefined> {
  const taken = await watchLock(locks, lockName)
  if (!isGivenUp()) worker.postMessage({ goAhead: taken !== undefined } satisfies GoAhead)
  return taken
}
