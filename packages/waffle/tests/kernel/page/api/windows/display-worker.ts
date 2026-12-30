/** The display's Worker as it ships, with a graphics card that every browser has: one that says it has no adapter. */
import { installDisplayServiceWorker } from "../../../../../browser/display/service.ts"

// As in `browser/display/start.ts`, which this Worker does without.
globalThis.TypeError = TypeError
const root = { requestAdapter: () => Promise.resolve(null) }
installDisplayServiceWorker(globalThis, { root })
// Tells the page that this Worker lives, as the kernel's own Workers do.
void navigator.locks.request(`display:${crypto.randomUUID()}`, () => new Promise(() => {}))
