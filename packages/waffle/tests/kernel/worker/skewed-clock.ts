/** A Worker that believes to have begun later than it did, as after somebody set the computer's clock. */
import { SKEW_MS } from "./skew.ts"

Object.defineProperty(performance, "timeOrigin", { value: performance.timeOrigin + SKEW_MS })
const { sharedNow, wallNow } = await import("../../../store/clock.ts")
const { takePageClock } = await import("../../../kernel/worker/page-clock.ts")

const before = sharedNow()
takePageClock((question) => postMessage(question))
postMessage({ before, shared: sharedNow(), wall: wallNow() })
