/** Programs whose libraries are files of their own. The page joins them when somebody first runs one. */
import {
  installPrograms,
  linkedSource,
  type ProgramPackage,
} from "../../../../../programs/index.ts"
import { describeProgram } from "../../../runner/linked-members.ts"
import { type PageCase, textOf } from "../case.ts"
import { fails, ioError, isCutOff, isRight, startTwice } from "./first-load.ts"

/** As the test's build leaves them. Nobody has prepared either for the kernel. */
const CORE_URL = "/parts.raw"
const LIBRARY_URL = "/parts.side"
const PARTS = "/usr/bin/parts"
const bytesOf = async (url: string, signal: AbortSignal): Promise<Uint8Array> =>
  new Uint8Array(await (await fetch(url, { signal })).arrayBuffer())

/** The program, and which of its files the page has asked for. `first` is what happens to its library. */
function program(first = isRight) {
  const seen: string[] = []
  const get = (url: string) => async (signal: AbortSignal) => {
    const isFirst = !seen.includes(url)
    seen.push(url)
    const bytes = await bytesOf(url, signal)
    return isFirst && url === LIBRARY_URL ? first(bytes) : bytes
  }
  const source = linkedSource(
    describeProgram(get(CORE_URL), [{ id: "library", source: get(LIBRARY_URL) }]),
  )
  const pkg: ProgramPackage = { name: "parts", programs: [{ path: PARTS, source }] }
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
      const { stdout } = await place.runtime.run(PARTS)
      const many = "for i in 1 2 3 4 5 6 7 8; do parts & done | sort | uniq -c | tr -s ' '; wait"
      return [before, textOf(stdout.bytes), (await place.sh(many)).out, seen.toSorted()]
    },
  },
  {
    name: "a library that doesn't come ends one start, and the next one works",
    right: ["failed\nthe library: 6\n", 4],
    async got(place) {
      const { pkg, seen } = program(fails)
      await installPrograms(place.runtime, [pkg])
      const { out } = await place.sh("parts 2>/dev/null || echo failed; parts")
      return [out, seen.length]
    },
  },
  {
    name: "a program whose library arrives cut off is no script for a shell, and the next start loads it again",
    right: [{ out: "126\nthe library: 6\n", err: ioError(PARTS), refused: ["ENOEXEC"] }, 4],
    async got(place) {
      const { pkg, seen } = program(isCutOff)
      return [await startTwice(place, PARTS, pkg), seen.length]
    },
  },
  {
    name: "a library that is no module ends each start, and the page hears which part it is",
    right: [["start-failed 5", "start-failed 5"], 2, true],
    async got({ runtime }) {
      const html = async () => new TextEncoder().encode("<!doctype html>")
      const core = (signal: AbortSignal) => bytesOf(CORE_URL, signal)
      const source = linkedSource(describeProgram(core, [{ id: "library", source: html }]))
      const heard: string[] = []
      await installPrograms(runtime, [{ name: "parts", programs: [{ path: PARTS, source }] }], {
        onLoad: (_, state) => void ("error" in state && heard.push(String(state.error))),
      })
      const ends: string[] = []
      while (ends.length < 2) {
        const { exit } = await runtime.run(PARTS)
        ends.push(`${exit!.kind} ${exit!.code}`)
      }
      const isNamed = heard.every((error) => error.includes("link library: "))
      return [ends, heard.length, isNamed]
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
