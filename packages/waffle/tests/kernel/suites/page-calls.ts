/** What the page can ask for, as a product asks for it. The cases stand in `../page/api/GROUP/cases.ts`. */
import { join } from "node:path"
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { companionOf } from "../../../kernel/worker/compile.ts"
import { packed, usualAndRest } from "../packed.ts"
import { WAFFLIFY } from "../places.ts"
import type { PageCases } from "../page/api/browser.ts"
import { type Guest, guestOf, pathOf } from "../runner/guests.ts"
import { type MainProgram, mainPrograms } from "../runner/main-c-programs.ts"
import { When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { releasedPrograms } from "../runner/places.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const API = join(import.meta.dir, "../page/api")
const tool = guestOf(join(API, "catalog/tool.c"))
/** The page brings these itself, as it would programs from somewhere else. All but the first are prepared, and have a receipt. */
const BROUGHT: readonly Guest[] = [
  { ...tool, isUnprepared: true },
  { ...tool, name: "prepared" },
  guestOf(join(API, "catalog/forks.c")),
  guestOf(join(API, "catalog/counting-threads.c")),
].map((guest) => ({ ...guest, isApart: true }))
const GUESTS = BROUGHT.concat(
  ["commands/tree.c", "rooted/rival.c", "streams/yes.c", "terminals/glass.c"].map((file) =>
    guestOf(join(API, file)),
  ),
)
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
const olderPrograms = async (): Promise<MainProgram[]> =>
  (await mainPrograms()).filter(({ name }) => WITH_RUN.includes(name))
/** The page's name for `PageCases`. */
const READY = "pageCases"
const HANG_MS = 60_000
interface InPage {
  readonly pageCases: PageCases
}

/** The shell for a page that starts everything at once. It takes only programs that its build has finished, and the released ones aren't. */
const QUICK_SHELL = "/start/dash.wasm"
async function quickShell(): Promise<Uint8Array<ArrayBuffer>> {
  const source = await Bun.file(join(await releasedPrograms(), "dash.wasm")).bytes()
  const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
  const all = (program: typeof source) => companionOf(program, (whole) => synthesize(whole).bytes)
  return (await packed("dash", source, { all, parts: usualAndRest })).bytes
}

async function pageCalls(run: TestRun): Promise<void> {
  let shell: ReturnType<typeof quickShell> | undefined
  const respond = async (path: string): Promise<Response | undefined> =>
    path === QUICK_SHELL ? new Response(await (shell ??= quickShell())) : undefined
  const tab = await TestPage.open(run, Site.Calls, { ready: READY, respond })
  const names = await tab.evaluate(
    () => (globalThis as unknown as InPage).pageCases.names(),
    undefined,
  )
  const inPage = names.map((name) => ({ name, work: () => tab.evaluate(runInPage, name) }))
  const programs = (await olderPrograms()).map((program) => ({
    name: `run: ${program.name}`,
    work: () => check(tab, program),
  }))
  for (const { name, work } of run.choose(shareOf(run, inPage.concat(programs))))
    await run.test(name, work, {
      limitMs: HANG_MS,
      describe: () => tab.evaluate(describeInPage, undefined),
      recover: () => tab.reload(),
    })
}
async function check(tab: TestPage, { guest, expected }: MainProgram): Promise<string | undefined> {
  const got = await tab.evaluate(startInPage, pathOf(guest))
  const wanted = JSON.stringify([await Bun.file(expected!).text(), 0])
  return got === wanted ? undefined : `got ${got}, not ${wanted}`
}
// These run in the page.
const startInPage = (path: string): Promise<string> =>
  (globalThis as unknown as InPage).pageCases.start(path)
const runInPage = (name: string): Promise<string | undefined> =>
  (globalThis as unknown as InPage).pageCases.run(name)
const describeInPage = (): string => (globalThis as unknown as InPage).pageCases.describe()

const suite: Suite = {
  about: "The page's own calls: commands, files, terminals and the like",
  engines: PAGES,
  kernels: ONLY_NEW,
  parts: shares(2),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Calls,
  guests: async () => GUESTS.concat((await olderPrograms()).map(({ guest }) => guest)),
  run: pageCalls,
}
export default suite
