/**
 * What becomes of the volume of this page's runtime, for whoever shares it with other tabs. A page has one runtime at a time, so
 * it has one list of those who listen, and every copy of this code that it has loaded uses the same one.
 */
import type { OwnerLoss } from "../../../../vfs/runtime-error.ts"
import { Listeners } from "../../own/callbacks.ts"

export const Fate = Object.freeze({
  /** A runtime with a volume starts. Others can know its disk Worker by the lock `lifeLock(life)`. */
  Starting: "starting",
  /** The page was hidden before it had the volume, so that start is given up. */
  GivenUp: "given-up",
  /** Nobody looks at the page, and it lets go of the volume. Its programs live on. */
  Away: "away",
  /** It has the volume again, and nobody else has written to it. */
  Back: "back",
  /** It is not this runtime's any more, and never will be. */
  Lost: "lost",
  /** The runtime ends. */
  Ended: "ended",
} as const)
export type VolumeNews =
  | { readonly fate: typeof Fate.Starting; readonly life: string }
  | { readonly fate: typeof Fate.Lost; readonly loss: OwnerLoss }
  | { readonly fate: typeof Fate.GivenUp | typeof Fate.Away | typeof Fate.Back | typeof Fate.Ended }

const KEY = Symbol.for("waffle.runtime.volume")
const page = globalThis as typeof globalThis & { [KEY]?: Listeners<[VolumeNews]> }

export const tellOfVolume = (news: VolumeNews): void => page[KEY]?.tell(news)
/** Answers how to end it. */
export const hearOfVolume = (listener: (news: VolumeNews) => void): (() => void) =>
  (page[KEY] ??= new Listeners()).add(listener)
