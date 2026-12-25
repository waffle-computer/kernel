/** Programs whose libraries are files of their own. The page joins them when somebody first runs one. */
import { linkedSource } from "../../../../../kernel/linking/linked-source.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { ProgramPackage } from "../../../../../kernel/page/types/programs.ts"
import { describeProgram } from "../../../runner/linked-members.ts"
import { type PageCase, textOf } from "../case.ts"

/** As the test's build leaves them. Nobody has prepared either for the kernel. */
const CORE_URL = "/parts.raw"
const LIBRARY_URL = "/parts.side"

/** The program, and which of its files the page has asked for. */
function program(isBroken = false) {
  const seen: string[] = []
  const get = (url: string) => async (signal: AbortSignal) => {
    const isFirst = !seen.includes(url)
    seen.push(url)
    if (isBroken && isFirst && url === LIBRARY_URL) throw new Error("the first load fails")
    return new Uint8Array(await (await fetch(url, { signal })).arrayBuffer())
  }
  const source = linkedSource(
    describeProgram(get(CORE_URL), [{ id: "library", source: get(LIBRARY_URL) }]),
  )
  const pkg: ProgramPackage = { name: "parts", programs: [{ path: "/usr/bin/parts", source }] }
  return { pkg, seen }
}

export const partsCases: readonly PageCase[] = [
  {
    name: "a program and its library are two files, and each is loaded once, for the first start",
    right: [[], "the library: 6\n", " 8 the library: 6\n", [CORE_URL, LIBRARY_URL]],
    async got(place) {
      const { pkg, seen } = program()
      await installPrograms(place.runtime, [pkg])
      const before = seen.slice()
      const { stdout } = await place.runtime.run("/usr/bin/parts")
      const many = "for i in 1 2 3 4 5 6 7 8; do parts & done | sort | uniq -c | tr -s ' '; wait"
      return [before, textOf(stdout.bytes), (await place.sh(many)).out, seen.toSorted()]
    },
  },
  {
    name: "a library that doesn't come ends one start, and the next one works",
    right: ["failed\nthe library: 6\n", 4],
    async got(place) {
      const { pkg, seen } = program(true)
      await installPrograms(place.runtime, [pkg])
      const { out } = await place.sh("parts 2>/dev/null || echo failed; parts")
      return [out, seen.length]
    },
  },
  {
    name: "a signal ends a program whose library computes and never looks for one",
    right: "143\nthe library: 6\n",
    async got(place) {
      await installPrograms(place.runtime, [program().pkg])
      // The signal comes once the program has said something, however long its start takes.
      const untilTold = "until [ -s /tmp/told ]; do sleep 0.1; done"
      const script = `parts compute >/tmp/told & ${untilTold}; kill $!; wait $!; echo $?; cat /tmp/told`
      return (await place.sh(script)).out
    },
  },
]
