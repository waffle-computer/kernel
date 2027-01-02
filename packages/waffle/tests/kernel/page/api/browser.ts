/** The page of the suite `page-calls`. Each folder beside this file may have `cases.ts`, and needs a line here. */
import { startCases } from "../../../page/page-life/cases.ts"
import { runtimeAvailability } from "../../../../kernel/page/api/start.ts"
import { lateProgramCases } from "../../../page/page-life/late-cases.ts"
import { ENV, type PageCase, Place, sleep, textOf } from "./case.ts"
import { aheadCases } from "./adapters/ahead-cases.ts"
import { adapterCases } from "./adapters/cases.ts"
import { handingCases } from "./adapters/handing-cases.ts"
import { memoryCases } from "./adapters/memory-cases.ts"
import { portCases } from "./adapters/port-cases.ts"
import { siteDisk } from "./site-disk.ts"
import { bootCases } from "./boot/cases.ts"
import { bootEndCases } from "./boot/end-cases.ts"
import { catalogCases } from "./catalog/cases.ts"
import { copiesCases } from "./catalog/copies-cases.ts"
import { imagePreloadCases } from "./catalog/image-preload-cases.ts"
import { lostCopiesCases } from "./catalog/lost-copies-cases.ts"
import { partsCases } from "./catalog/parts-cases.ts"
import { rememberedCases } from "./catalog/remembered-cases.ts"
import { streamingCases } from "./catalog/streaming-cases.ts"
import { streamFailureCases } from "./catalog/stream-failure-cases.ts"
import { commandCases } from "./commands/cases.ts"
import { filesCases } from "./files/cases.ts"
import { lateFileCases } from "./late-files/cases.ts"
import { imagesCases } from "./images/cases.ts"
import { describeLastDisk, watchDisks } from "./last-disk.ts"
import { terminalCases } from "./terminals/cases.ts"
import { pageTests } from "./terminals/page-tests.ts"
import { brokenCases } from "./life/broken-cases.ts"
import { lifeCases } from "./life/cases.ts"
import { diskCases } from "./life/linked-disk.ts"
import { endCases } from "./life/end-cases.ts"
import { foreignCases } from "./life/foreign-cases.ts"
import { leftCases } from "./life/left-cases.ts"
import { lostCases } from "./life/lost-cases.ts"
import { nameCases } from "./life/names-cases.ts"
import { noteCases } from "./life/note-cases.ts"
import { waitingCases } from "./life/waiting-cases.ts"
import { mountCases } from "./mounts/cases.ts"
import { networkCases } from "./network/cases.ts"
import { outsideCases } from "../../../page/network/cases.ts"
import { observeCases } from "./observe/cases.ts"
import { clockCases } from "./observe/clock-cases.ts"
import { refusedCases } from "./observe/refused-cases.ts"
import { pageFilesCases } from "./page-files/cases.ts"
import { signalCases } from "./page-files/signal-cases.ts"
import { rootedCases } from "./rooted/cases.ts"
import { streamCases } from "./streams/cases.ts"
import { besideAdapters } from "./windows/adapter-cases.ts"
import { windowsCases } from "./windows/cases.ts"
import { programCases } from "../../../page/programs/cases.ts"
// For the suite `page-tabs`.
import "./tabs/in-page.ts"
// For the suite `page-life`.
import "../../../page/page-life/cleared-end.ts"
import "../../../page/page-life/disk.ts"
import "../../../page/page-life/kept.ts"
import "../../../page/page-life/kept-start.ts"
import "../../../page/page-life/stopped.ts"
import "../../../page/page-life/stuck.ts"

const CASES: Readonly<Record<string, readonly PageCase[]>> = {
  adapters: adapterCases.concat(portCases, aheadCases, handingCases, memoryCases),
  boot: bootCases.concat(bootEndCases),
  catalog: catalogCases.concat(
    partsCases,
    copiesCases,
    lostCopiesCases,
    rememberedCases,
    streamingCases,
    streamFailureCases,
    imagePreloadCases,
  ),
  commands: commandCases,
  files: filesCases,
  "late-files": lateFileCases,
  "late programs": lateProgramCases,
  images: imagesCases,
  terminals: terminalCases.concat(pageTests),
  "start and end": startCases,
  life: lifeCases.concat(
    brokenCases,
    diskCases,
    endCases,
    foreignCases,
    leftCases,
    lostCases,
    nameCases,
    noteCases,
    waitingCases,
  ),
  mounts: mountCases,
  network: networkCases,
  outside: outsideCases,
  observe: observeCases.concat(refusedCases, clockCases),
  "page files": pageFilesCases.concat(signalCases),
  programs: programCases,
  rooted: rootedCases,
  streams: streamCases,
  windows: windowsCases.concat(besideAdapters),
}
const all: ReadonlyMap<string, PageCase> = new Map(
  Object.entries(CASES).flatMap(([part, cases]) =>
    cases.map((one) => [`${part}: ${one.name}`, one] as const),
  ),
)
watchDisks()
/** Where the suite `c-programs` starts them too. */
const WORK = "/work"
const LOOKS = 200
const LOOK_MS = 25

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
  const { held, pending } = await locksNow()
  return held.concat(pending)
}
async function locksNow() {
  const { held = [], pending = [] } = await navigator.locks.query()
  const names = (all: readonly LockInfo[]) => all.map(({ name }) => name)
  return { held: names(held), pending: names(pending) }
}

const pageCases = {
  list: () =>
    Array.from(all, ([name, { fails, isLarge = false, limitMs }]) => ({
      name,
      fails,
      isLarge,
      limitMs,
    })),
  /** Answers what is wrong, or nothing. The volumes that the case has made are gone then. */
  async run(name: string): Promise<string | undefined> {
    const { right, got } = all.get(name)!
    const before = await siteDisk.names()
    const own = new Place()
    const answer = await got(own).then((answer) => JSON.stringify(answer), String)
    const left = await endOf(own)
    const kept = await siteDisk.removeOthers(before)
    const wanted = JSON.stringify(right)
    return answer === wanted ? (left ?? kept) : `got ${answer}, not ${wanted}`
  },
  /** What a program prints, and its status. */
  async start(path: string): Promise<string> {
    const { runtime } = new Place()
    try {
      const { exit, stdout } = await runtime.run(path, [], { cwd: WORK, env: ENV })
      return JSON.stringify([textOf(stdout.bytes), exit?.status])
    } finally {
      await runtime.dispose()
    }
  },
  /** No runtime has the page, so the next case can have one. */
  isFree: (): boolean => runtimeAvailability().state === "free",
  /** For one that hangs. A lock that somebody only waits for is `pending`. */
  async describe(): Promise<string> {
    const { state } = runtimeAvailability()
    return JSON.stringify({ tables: describeLastDisk(), page: state, locks: await locksNow() })
  },
}
export type PageCases = typeof pageCases
Object.assign(globalThis, { pageCases })
