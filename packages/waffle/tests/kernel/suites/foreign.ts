/** Programs from outside that do harm if they can. `foreign-long` has their calls too, and one Worker for all. */
import { attemptAll, Way } from "../foreign/in-pages.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { LARGE, MINUTE_MS, ONLY_NEW, PAGES, partOf, shares, type Suite } from "../runner/suite.ts"

const suite: Suite = {
  about: "Programs from outside that do harm if they can, beside one that must not notice",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: [LARGE].concat(shares(2)),
  limitMs: 10 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  run: (run) =>
    attemptAll(run, Way.FOUR, (all) => partOf(run, all, ({ attempt }) => attempt.isLarge), [
      "loops",
      "shapes",
      "faults",
    ]),
}
export default suite
