/** All attempts of programs from outside: every call with numbers at every border too, and one Worker for all as well as four. */
import { attemptAll, Way } from "../foreign/in-pages.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { LARGE, MINUTE_MS, ONLY_NEW, PAGES, partOf, shares, type Suite } from "../runner/suite.ts"

/** Which way each part goes, by its name. */
const PARTS: ReadonlyMap<string, Way> = new Map(
  Object.values(Way).flatMap((way) =>
    [LARGE].concat(shares(3)).map((which) => [`${which} ${way}`, way] as const),
  ),
)

const suite: Suite = {
  about: "All that programs from outside can try, also with one Worker for everybody",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Array.from(PARTS.keys()),
  limitMs: 10 * MINUTE_MS,
  when: When.Night,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  run: (run) =>
    attemptAll(run, PARTS.get(run.plan.part)!, (all) =>
      partOf(run, all, ({ attempt }) => attempt.isLarge),
    ),
}
export default suite
