/** Programs from outside that do harm if they can. `foreign-long` has their calls too, and one Worker for all. */
import { attemptAll, Way } from "../foreign/in-pages.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"

const SHARES = 2

const suite: Suite = {
  about: "Programs from outside that do harm if they can, beside one that must not notice",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Array.from({ length: SHARES }, (_, at) => `${at + 1}`),
  limitMs: 10 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  run: (run) =>
    attemptAll(run, Way.FOUR, ["loops", "shapes", "faults"], [Number(run.plan.part), SHARES]),
}
export default suite
