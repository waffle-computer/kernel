/** The page of the suite `page-calls`. Each folder beside this file may have `cases.ts`, and needs a line here. */
import { ENV, type PageCase, Place, sleep, textOf } from "./case.ts"
import { bootCases } from "./boot/cases.ts"
import { bootEndCases } from "./boot/end-cases.ts"
import { catalogCases } from "./catalog/cases.ts"
import { partsCases } from "./catalog/parts-cases.ts"
import { commandCases } from "./commands/cases.ts"
import { filesCases } from "./files/cases.ts"
import { imagesCases } from "./images/cases.ts"
import { terminalCases } from "./terminals/cases.ts"
import { pageTests } from "./terminals/page-tests.ts"
import { lifeCases } from "./life/cases.ts"
import { endCases } from "./life/end-cases.ts"
import { lostCases } from "./life/lost-cases.ts"
import { nameCases } from "./life/names-cases.ts"
import { mountCases } from "./mounts/cases.ts"
import { networkCases } from "./network/cases.ts"
import { observeCases } from "./observe/cases.ts"
import { pageFilesCases } from "./page-files/cases.ts"
import { signalCases } from "./page-files/signal-cases.ts"
import { rootedCases } from "./rooted/cases.ts"
import { streamCases } from "./streams/cases.ts"
import { programCases } from "../../../page/programs/cases.ts"
// For the suite `page-tabs`.
import "./tabs/in-page.ts"

const CASES: Readonly<Record<string, readonly PageCase[]>> = {
  boot: bootCases.concat(bootEndCases),
  catalog: catalogCases.concat(partsCases),
  commands: commandCases,
  files: filesCases,
  images: imagesCases,
  terminals: terminalCases.concat(pageTests),
  life: lifeCases.concat(endCases, lostCases, nameCases),
  mounts: mountCases,
  network: networkCases,
  observe: observeCases,
  "page files": pageFilesCases.concat(signalCases),
  programs: programCases,
  rooted: rootedCases,
  streams: streamCases,
}
const all: ReadonlyMap<string, PageCase> = new Map(
  Object.entries(CASES).flatMap(([part, cases]) =>
    cases.map((one) => [`${part}: ${one.name}`, one] as const),
  ),
)
/** Where the suite `c-programs` starts them too. */
const WORK = "/work"
const LOOKS = 200
const LOOK_MS = 25
/** Where it stands, for one that hangs. */
let place: Place | undefined

/** Every Worker of a system holds a lock of the browser for as long as it lives. */
async function endOf({ runtime }: Place): Promise<string | undefined> {
  await runtime.dispose()
  for (let look = 0; look < LOOKS; look++) {
    if ((await locks()).length === 0) return undefined
    await sleep(LOOK_MS)
  }
  return `left after dispose(): ${(await locks()).join(" ")}`
}
async function locks(): Promise<(string | undefined)[]> {
  const { held = [], pending = [] } = await navigator.locks.query()
  return held.concat(pending).map(({ name }) => name)
}
/** The volumes of the cases before would take all that a browser gives this site, which can be less than a gigabyte. */
async function deleteVolumes(): Promise<void> {
  const root = await navigator.storage.getDirectory()
  const names = await Array.fromAsync((root as unknown as { keys(): AsyncIterable<string> }).keys())
  // A file that something still has open stays until the next case.
  await Promise.allSettled(names.map((name) => root.removeEntry(name, { recursive: true })))
}

const pageCases = {
  names: (): string[] => Array.from(all.keys()),
  /** Answers what is wrong, or nothing. */
  async run(name: string): Promise<string | undefined> {
    const { right, got } = all.get(name)!
    const own = (place = new Place())
    const answer = await got(own).then((answer) => JSON.stringify(answer), String)
    const left = await endOf(own)
    await deleteVolumes()
    const wanted = JSON.stringify(right)
    return answer === wanted ? left : `got ${answer}, not ${wanted}`
  },
  /** What a program prints, and its status. */
  async start(path: string): Promise<string> {
    const { runtime } = (place = new Place())
    try {
      const { exit, stdout } = await runtime.run(path, [], { cwd: WORK, env: ENV })
      return JSON.stringify([textOf(stdout.bytes), exit?.status])
    } finally {
      await runtime.dispose()
    }
  },
  describe: (): string => JSON.stringify(place?.counts()),
}
export type PageCases = typeof pageCases
Object.assign(globalThis, { pageCases })
