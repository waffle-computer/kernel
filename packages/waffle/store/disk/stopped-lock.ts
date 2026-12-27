/** What a page says with a lock when the browser stops it with its volume. A page loads this at once, so it brings nothing else along. */
import type { Locks } from "./web-locks.ts"

/** A page has this while the browser has stopped it, and its disk Worker in the middle of something. So nobody can have the volume. */
const stoppedLock = (volume: string): string => `stopped:${volume}`
/** So often somebody who waits for a volume asks for that lock. */
export const ASK_AGAIN_MS = 3000
/**
 * For a page that is about to be stopped with its volume. Chromium keeps such a page for a person who goes back, and nobody else gets the
 * volume meanwhile. But it ends the page as soon as somebody asks for a lock that it has. Whoever waits asks for this one, and so a page
 * that hasn't done its last save yet is safe from that. Gives back what the page calls when it goes on.
 */
export function holdStopped(volume: string, locks: Locks): () => void {
  const { promise, resolve } = Promise.withResolvers<void>()
  // Shared, so that a second page of the same volume needn't wait to say it. Whoever asks does so in exclusive mode, or would get it too.
  locks.request(stoppedLock(volume), { mode: "shared" }, () => promise).catch(() => undefined)
  return resolve
}
/** Gives back what ends the asking. When the browser refuses a request, the next one comes soon enough. */
export function askForStopped(volume: string, locks: Locks, ms: number): () => void {
  const ask = (): Promise<void> =>
    locks.request(stoppedLock(volume), { ifAvailable: true }, () => undefined)
  const asking = setInterval(() => void ask().catch(() => undefined), ms)
  return () => clearInterval(asking)
}
