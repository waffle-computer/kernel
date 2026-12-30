/** What the page can ask for, as a product asks for it. The cases stand in `../page/api/GROUP/cases.ts`. */
import { join } from "node:path"
import { isInRust } from "../core/files.ts"
import type { PageCases } from "../page/api/browser.ts"
import type { Fails } from "../page/api/case.ts"
import { divided, groupOf } from "../runner/divided.ts"
import { type Guest, guestOf, pathOf } from "../runner/guests.ts"
import { guestsApart, kernelGuests } from "../runner/kernel-guests.ts"
import { type MainProgram, mainPrograms } from "../runner/main-c-programs.ts"
import { Kernel, When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { planned } from "../runner/plan.ts"
import { ran } from "../runner/ran.ts"
import { Site } from "../runner/sites.ts"
import { LARGE, MINUTE_MS, ONLY_NEW, PAGES, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { answerTo } from "./page-answers.ts"
import { emptyDisk, noteDiskUse } from "./site-disk.ts"

const API = join(import.meta.dir, "../page/api")
const tool = guestOf(join(API, "catalog/tool.c"))
const threads = guestOf(join(API, "catalog/counting-threads.c"))
/** The page brings these itself, as it would programs from somewhere else. Those that are prepared have a receipt. */
const BROUGHT: readonly Guest[] = [
  { ...tool, isUnprepared: true },
  { ...tool, name: "prepared" },
  guestOf(join(API, "catalog/forks.c")),
  guestOf(join(API, "catalog/forking-threads.c")),
  threads,
  { ...threads, name: "strange-threads", isUnprepared: true },
  // It begins with 512 MiB and may have 1 GiB.
  {
    ...threads,
    name: "large-threads",
    flags: ["-Wl,--initial-memory=536870912", "-Wl,--max-memory=1073741824"],
  },
  // The page gets its two files, `/parts.raw` and `/parts.side`, and joins them itself.
  {
    ...guestOf(join(API, "catalog/parts.c")),
    libraries: [join(API, "catalog/parts.library.c")],
    isUnprepared: true,
  },
].map((guest) => ({ ...guest, isApart: true }))
/** What the groups' cases run beside the system's programs, in a page as in Node and Bun. */
export const OF_CASES: readonly Guest[] = [
  "../../../fixtures/libc-dns.c",
  "../../../fixtures/libc-egress.c",
  "../../../fixtures/libc-egress-spawner.c",
  "../../../fixtures/libc-udp-egress.c",
  "../../../fixtures/pid1-boot-guest.c",
  "../../../page/network/outside-datagrams.c",
  "../../../page/network/saves.c",
  "../../../page/network/ways.c",
  "../../guests/memory/many-files.c",
  "boot/first.c",
  "commands/tree.c",
  "life/ticking-threads.c",
  "life/zone-calls.c",
  "mounts/fills-mount.c",
  "mounts/service.c",
  "network/addresses.c",
  "network/crew.c",
  "network/dials.c",
  "network/images.c",
  "network/serves.c",
  "observe/ends-with-input.c",
  "rooted/rival.c",
  "streams/threaded-generator.c",
  "streams/yes.c",
  "terminals/glass.c",
  "windows/card.c",
  "windows/card-signals.c",
  "windows/card-threads.c",
]
  .map((file) => guestOf(join(API, file)))
  .concat(kernelGuests("names"))
/** These wait for programs and files that only a page's server has. */
const LATE = ["exec-waits.c", "open-waits.c"].map((file) =>
  guestOf(join(import.meta.dir, "../../page/page-life", file)),
)
const GUESTS = BROUGHT.concat(guestsApart("jsguest"), OF_CASES, LATE)
/** Older C programs that a product's `run` starts here. The suite `c-programs` has all of them, and starts them in its own way. */
const WITH_RUN = [
  "libc-popen",
  "libc-fork-proc",
  "libc-fork-self",
  "libc-fork-limits",
  "libc-posix-spawn-exec",
  "libc-ppoll",
  "libc-ppoll-threads",
  "libc-poll-fd-state",
  "libc-socket-unconnected",
  "libc-descriptor-io",
  "s2a-sigchld-waitid",
  "s2b-sigpipe",
].map((name) => `linux/${name}`)
export const olderPrograms = async (): Promise<MainProgram[]> =>
  (await mainPrograms()).filter(({ name }) => WITH_RUN.includes(name))
/** So many pages, side by side where there is room for them. */
const PARTS = shares(3)
/** How long each group takes in the browsers, on average. A number that is wrong only makes one part longer than the others. */
const SECONDS: Readonly<Record<string, number>> = {
  life: 114,
  windows: 42,
  "late programs": 40,
  "page files": 35,
  terminals: 29,
  "start and end": 29,
  programs: 28,
  catalog: 27,
  commands: 21,
  streams: 20,
  boot: 18,
  mounts: 16,
  network: 14,
  files: 13,
  run: 13,
  rooted: 8,
  images: 7,
  "late-files": 7,
  observe: 14,
}
/** The page's name for `PageCases`. */
const READY = "pageCases"
const HANG_MS = 60_000
interface InPage {
  readonly pageCases: PageCases
}

interface Case {
  readonly name: string
  readonly isLarge: boolean
}
/** The large ones are a part of their own, and the groups of all others are shared out by their time. */
function partOf<T extends Case>({ plan }: TestRun, all: readonly T[]): readonly T[] {
  if (plan.part === LARGE) return all.filter(({ isLarge }) => isLarge)
  const others = all.filter(({ isLarge }) => !isLarge)
  const places = divided(
    others.map(({ name }) => groupOf(name)),
    SECONDS,
    PARTS.length,
  )
  const part = PARTS.indexOf(plan.part)
  return others.filter(({ name }) => places.get(groupOf(name)) === part)
}
/** Why the core of this run is known to fail a case. */
export const knownIn = ({ fails, failsInTypeScript }: Fails): string | undefined =>
  fails ?? (isInRust() ? undefined : failsInTypeScript)

async function pageCalls(run: TestRun): Promise<void> {
  const respond = (path: string): Promise<Response | undefined> => answerTo(path, () => tab.url)
  const tab: TestPage = await TestPage.open(run, Site.Calls, { ready: READY, respond })
  const listed = await tab.evaluate(
    () => (globalThis as unknown as InPage).pageCases.list(),
    undefined,
  )
  const inPage = listed.map((one) => ({
    name: one.name,
    limitMs: one.limitMs ?? HANG_MS,
    known: knownIn(one),
    isLarge: one.isLarge,
    work: () => tab.evaluate(runInPage, one.name),
  }))
  const programs = (await olderPrograms()).map((program) => ({
    name: `run: ${program.name}`,
    limitMs: HANG_MS,
    known: undefined,
    isLarge: false,
    work: () => check(tab, program),
  }))
  const all = inPage.concat(programs)
  for (const { name, work, known, limitMs } of run.choose(partOf(run, all))) {
    await run.test(name, work, {
      limitMs,
      known,
      describe: () => tab.describe(describeInPage),
      recover: () => startAnew(tab),
    })
    // One that failed can leave a runtime behind, and then no other case could have one. A page that has crashed answers nothing.
    const isFree = await tab.evaluate(isFreeInPage, undefined).catch(() => false)
    if (!isFree) await startAnew(tab)
  }
  await noteDiskUse(run, tab)
}
async function startAnew(tab: TestPage): Promise<void> {
  await tab.reload()
  await emptyDisk(tab)
}
const check = (tab: TestPage, program: MainProgram): Promise<string | undefined> =>
  checkOutput(program, (path) => tab.evaluate(startInPage, path))
/** What is wrong with the output and the status of an older program, or nothing. */
export async function checkOutput(
  { guest, expected }: MainProgram,
  start: (path: string) => Promise<string>,
): Promise<string | undefined> {
  const got = await start(pathOf(guest))
  const wanted = JSON.stringify([await Bun.file(expected!).text(), 0])
  return got === wanted ? undefined : `got ${got}, not ${wanted}`
}
// These run in the page.
const startInPage = (path: string): Promise<string> =>
  (globalThis as unknown as InPage).pageCases.start(path)
const runInPage = (name: string): Promise<string | undefined> =>
  (globalThis as unknown as InPage).pageCases.run(name)
const isFreeInPage = (): boolean => (globalThis as unknown as InPage).pageCases.isFree()
const describeInPage = (): Promise<string> => (globalThis as unknown as InPage).pageCases.describe()

const suite: Suite = {
  about: "The page's own calls: commands, files, terminals and the like",
  engines: PAGES,
  kernels: ONLY_NEW,
  parts: [LARGE].concat(PARTS),
  // For what hangs. On a busy machine it takes more than five.
  limitMs: 15 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Calls,
  guests: async () => GUESTS.concat((await olderPrograms()).map(({ guest }) => guest)),
  build: (folder) =>
    ran([
      process.execPath,
      join(import.meta.dir, "../runner/shell-package.ts"),
      planned.programs(folder, Kernel.New),
    ]),
  run: pageCalls,
}
export default suite
