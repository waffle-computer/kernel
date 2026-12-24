/** All attempts of programs from outside: every call with numbers at every border too, and one Worker for all as well as four. */
import { ATTEMPTS } from "../foreign/attempts.ts"
import { attemptAll, Way } from "../foreign/in-pages.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"

const SHARES = 3
/** What each part does, by its name. */
const PARTS: ReadonlyMap<string, { readonly way: Way; readonly share: number }> = new Map(
  Object.values(Way).flatMap((way) =>
    Array.from({ length: SHARES }, (_, at) => [`${way} ${at + 1}`, { way, share: at + 1 }]),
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
  async run(run) {
    const { way, share } = PARTS.get(run.plan.part)!
    await attemptAll(run, way, Object.keys(ATTEMPTS), [share, SHARES])
  },
}
export default suite
