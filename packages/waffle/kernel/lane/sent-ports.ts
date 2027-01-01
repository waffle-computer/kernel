/**
 * A `MessagePort` that is sent to a Worker leaves an object behind here. In WebKit both have one entry in a table, and the collector
 * that frees the object here looks at the other one while it has the lock of that table. When the Worker ends in just that moment, it
 * waits for its own lock, and the page stands still for good (WebKit bug 334558, repaired in its main branch on 2026-12-22). So the object
 * here has to stay until the one in the Worker is gone, and two Workers that may end together have no port between them at all.
 */
import { Handing } from "./handing.ts"

/** What the HTML standard has every WebKit say, also in each browser on iOS. A page with another user agent says it too, and Bun doesn't. */
const WEBKIT = "Apple Computer, Inc."
/** Nobody else asks for the browser. */
export const safeHanding = (vendor: string | undefined = navigator.vendor): Handing =>
  vendor === WEBKIT ? Handing.Page : Handing.Port

/** The Worker's lock is free a little before its objects are gone. */
const LONGER_MS = 1000
const letGo = (_sent: MessagePort): void => {}

/** Keeps what a sent port has left here for a while after its Worker has ended. Until then whoever sent it keeps it. */
export function outlive(sent: MessagePort): void {
  const timer: unknown = setTimeout(letGo, LONGER_MS, sent)
  // Node and Bun would wait for it before they end.
  ;(timer as { unref?: () => void }).unref?.()
}
