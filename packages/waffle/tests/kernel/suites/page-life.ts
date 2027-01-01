/** How a page starts and ends when the server or the browser's storage fails it. Cases that a page can't play by itself. */
import { join } from "node:path"
import { TABLES_VERSION } from "../../../kernel/tables-version.ts"
import type { LifeOfPage, Step } from "../page/api/life/in-page.ts"
import type { LosingPage, Times, Told } from "../page/api/life/losing.ts"
import type { Over } from "../page/api/life/over.ts"
import type { DiskChecks } from "../../page/page-life/disk.ts"
import type { ClearedEnd } from "../../page/page-life/cleared-end.ts"
import type { EndAfterNote, EndBesideStuck } from "../../page/page-life/stuck.ts"
import { guestOf } from "../runner/guests.ts"
import { kernelGuests } from "../runner/kernel-guests.ts"
import { Engine, When } from "../runner/names.ts"
import { CLEAR, TestPage } from "../runner/page.ts"
import { planned } from "../runner/plan.ts"
import { isSilenced, silenceFirst } from "../runner/silent-worker.ts"
import { Site } from "../runner/sites.ts"
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { SITE_SIGN } from "../../../store/disk/site-sign.ts"
import { untilObserved } from "../../../testing/page-wait.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun, Work } from "../runner/test-run.ts"
import { KEPT_CASES } from "./page-life-kept.ts"
import { STARTING_CASES } from "./page-life-starting.ts"
import { STOPPED_CASES } from "./page-life-stopped.ts"

const READY = "life"
/** Chromium with a broken storage takes many seconds for each answer. */
const LIMIT_MS = 2 * MINUTE_MS
/** Twice as long as the disk Worker goes without asking whether the file is still there. */
const BUSY_MS = 2000
const PROGRAMS = "/worker.js"
const DISK = "/disk-worker.js"
const MANIFEST = "/programs/manifest.json"
/** What starts the Workers. The page asks for it when a runtime starts. */
const MACHINE = "/machine.js"
/** What the page's calls about files need. The page asks for it when a program has first said something, or with the first such call. */
const FILE_CALLS = "/code.js"
/** What programs with an adapter need. The page asks for it with the first of them. */
const LANES = "/lanes.js"
/** Has asked for them. The browser doesn't say which file it waits for. */
const PAGE = "/page.js"
const SAVED = { filesystem: { storage: "opfs", name: "life" } } as const
/** The disk gets less time at the end. */
const IMPATIENT = { filesystem: { ...SAVED.filesystem, shutdownTimeoutMs: 2000 } }
const RESTART = "STORAGE_RESTART_REQUIRED"
const JAVASCRIPT = "text/javascript"
/** EAGAIN, as Linux counts. */
const NOT_NOW = "start-failed 11"
const NEEDS_RELOAD =
  "Error: The site's data was cleared, so this page needs a reload before it can start anything."
/** With nothing, the page gets the file. */
type Answer = () => Response | Promise<Response | undefined>
interface InPage {
  readonly life: LifeOfPage
  readonly losing: LosingPage
  readonly clearedEnd: ClearedEnd
  readonly endBesideStuck: EndBesideStuck
  readonly endBesideMapped: EndBesideStuck
  readonly endAfterNote: EndAfterNote
  readonly diskChecks: DiskChecks
  kept?: string
}

/** What the server says instead of its files. */
class Server {
  private readonly answers = new Map<string, (asked: number) => ReturnType<Answer> | undefined>()
  private readonly asked = new Map<string, number>()

  readonly respond = (path: string): ReturnType<Answer> | undefined => {
    const asked = this.askedFor(path) + 1
    this.asked.set(path, asked)
    return this.answers.get(path)?.(asked)
  }
  askedFor(path: string): number {
    return this.asked.get(path) ?? 0
  }
  /** `asked` is how often the page has asked for it, and counts from now on. Without an answer it gets the file. */
  answer(path: string, answer: (asked: number) => ReturnType<Answer> | undefined): void {
    this.asked.delete(path)
    this.answers.set(path, answer)
  }
  whenAsked(path: string, times: number): Promise<void> {
    return untilObserved(
      () => Promise.resolve(this.askedFor(path) >= times),
      `request ${times} for ${path}`,
    )
  }
  behave(): void {
    this.answers.clear()
    this.asked.clear()
  }
}
interface Bench {
  readonly run: TestRun
  readonly tab: TestPage
  readonly server: Server
}
/** These run in the page. */
const afterCase = (): Promise<number> => (globalThis as unknown as InPage).diskChecks.afterCase()
const threaded = (name: string): Promise<readonly unknown[]> =>
  (globalThis as unknown as InPage).diskChecks.threaded(name)
const begin = (options: Parameters<LifeOfPage["begin"]>[0]): Promise<string | undefined> =>
  (globalThis as unknown as InPage).life.begin(options)
const beginAcrossClear = ([options, path]: readonly [
  Parameters<LifeOfPage["begin"]>[0],
  string,
]): Promise<string | undefined> =>
  (globalThis as unknown as InPage).life.beginAcrossClear(options, path)
const beginIntoClear = (
  given: Readonly<Parameters<LifeOfPage["beginIntoClear"]>>,
): Promise<string | undefined> => (globalThis as unknown as InPage).life.beginIntoClear(...given)
const beginAsCleared = (
  given: Readonly<Parameters<LifeOfPage["beginAsCleared"]>>,
): ReturnType<LifeOfPage["beginAsCleared"]> =>
  (globalThis as unknown as InPage).life.beginAsCleared(...given)
const beginBeforeSign = (
  given: Readonly<Parameters<LifeOfPage["beginBeforeSign"]>>,
): Promise<string | undefined> => (globalThis as unknown as InPage).life.beginBeforeSign(...given)
const beginLongBeforeSign = (
  options: Parameters<LifeOfPage["begin"]>[0],
): Promise<string | undefined> =>
  (globalThis as unknown as InPage).life.beginLongBeforeSign(options)
const hideAtTurn = (
  given: Readonly<Parameters<LifeOfPage["hideAtTurn"]>>,
): Promise<readonly string[]> => (globalThis as unknown as InPage).life.hideAtTurn(...given)
const beginBeside = (options: Parameters<LifeOfPage["begin"]>[0]): Promise<string | undefined> =>
  (globalThis as unknown as InPage).life.beginBeside(options)
const isLost = (): boolean => (globalThis as unknown as InPage).life.isLost()
const say = (script: string): Promise<string> => (globalThis as unknown as InPage).life.sh(script)
const end = (): Promise<string | undefined> => (globalThis as unknown as InPage).life.end()
const signOpens = (): Promise<boolean> => (globalThis as unknown as InPage).life.signOpens()
const locks = (): Promise<string[]> => (globalThis as unknown as InPage).life.heldLocks()
const type = (text: string): void => void ((globalThis as unknown as InPage).kept = text)
const typed = (): string | undefined => (globalThis as unknown as InPage).kept
const takeVolume = (name: string): Promise<void> =>
  (globalThis as unknown as InPage).life.takeVolume(name)
const giveVolume = (): void => (globalThis as unknown as InPage).life.giveVolume()
const loop = (): void => (globalThis as unknown as InPage).life.loop()
const killed = (script: string): Promise<unknown> =>
  (globalThis as unknown as InPage).life.killed(script)
const saveForGood = (): void =>
  void (globalThis as unknown as InPage).life
    .sh("while :; do echo new >/work/file; sync; done")
    .catch(() => {})
const beBusy = (ms: number): void => {
  for (const end = performance.now() + ms; performance.now() < end;);
}
const trouble = (): Promise<string | undefined> =>
  (globalThis as unknown as InPage).life.storageTrouble()
const leaveOther = (): Promise<void> => (globalThis as unknown as InPage).life.leaveOther()
const leave = (what: Over): Promise<void> => (globalThis as unknown as InPage).life.leave(what)
const isGone = (): boolean => (globalThis as unknown as InPage).life.isGone()
const clearWithLateFile = (path: string): Promise<void> =>
  (globalThis as unknown as InPage).life.clearWithLateFile(path)
const connectAfterClear = (path: string): ReturnType<LifeOfPage["connectAfterClear"]> =>
  (globalThis as unknown as InPage).life.connectAfterClear(path)
const lateFileBesideOther = ([path, options]: readonly [
  string,
  Parameters<LifeOfPage["begin"]>[0],
]): ReturnType<LifeOfPage["lateFileBesideOther"]> =>
  (globalThis as unknown as InPage).life.lateFileBesideOther(path, options)
const change = (volume: string): Promise<Times> =>
  (globalThis as unknown as InPage).losing.change(volume, "hanging")
const changeInWindow = (volume: string): Promise<Times> =>
  (globalThis as unknown as InPage).losing.changeInWindow(volume)
const told = ([volume, times]: readonly [string, Times]): Promise<Told> =>
  (globalThis as unknown as InPage).losing.told(volume, times)
const clearedEnd = (path: string): ReturnType<ClearedEnd> =>
  (globalThis as unknown as InPage).clearedEnd(path)

const forget = (database: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const deleting = indexedDB.deleteDatabase(database)
    deleting.onsuccess = () => resolve()
    deleting.onerror = () => reject(deleting.error)
  })

const found = (kind: string): Promise<unknown> => (globalThis as unknown as InPage).life.found(kind)
const write = (path: string): Promise<readonly string[] | undefined> =>
  (globalThis as unknown as InPage).life.write(path)
const adapted = (name: string): ReturnType<LifeOfPage["adapted"]> =>
  (globalThis as unknown as InPage).life.adapted(name)

const unlike = (got: unknown, right: unknown): string | undefined =>
  JSON.stringify(got) === JSON.stringify(right)
    ? undefined
    : `got ${JSON.stringify(got)}, not ${JSON.stringify(right)}`

const GONE: Readonly<Record<string, Answer>> = {
  "is gone": () => new Response("", { status: 404 }),
  "fails on the server": () => new Response("", { status: 503 }),
  // `respond` serves everything as Wasm, which is no script either.
  "is another file": () => new Response("<!doctype html><p>Not found"),
}
/** The start says which file is missing. The page goes on, and has a runtime once the file is there. */
const scriptIsMissing =
  (path: string, answer: Answer) =>
  async ({ tab, server }: Bench): Promise<string | undefined> => {
    server.answer(path, answer)
    await tab.evaluate(type, "a text that nobody has saved")
    const why = await tab.evaluate(begin, SAVED)
    if (!why?.includes(path)) return `the start says ${why}, and doesn't name ${path}`
    const ended = await tab.evaluate(end, undefined)
    server.behave()
    const again = await tab.evaluate(begin, SAVED)
    const said = await tab.evaluate(say, "echo hi")
    await tab.evaluate(end, undefined)
    return unlike(
      [ended, again, said, await tab.evaluate(typed, undefined)],
      [undefined, undefined, "hi\n", "a text that nobody has saved"],
    )
  }
/** The start says so before that Worker has touched anything, and the next one is right once all files are of one build again. */
const scriptIsOld =
  (path: string) =>
  async ({ run, tab, server }: Bench): Promise<string | undefined> => {
    const script = await Bun.file(join(planned.site(run.plan.folder, Site.Calls), path)).text()
    const old = script.replaceAll(String(TABLES_VERSION), String(TABLES_VERSION + 1))
    if (old === script) return `${path} doesn't say which tables it has`
    server.answer(path, () => new Response(old, { headers: { "content-type": JAVASCRIPT } }))
    const why = await tab.evaluate(begin, SAVED)
    if (!why?.includes("from another build")) return `the start says ${why}`
    const ended = await tab.evaluate(end, undefined)
    server.behave()
    const again = await tab.evaluate(begin, SAVED)
    const said = await tab.evaluate(say, "echo hi")
    return unlike(
      [ended, again, said, await tab.evaluate(end, undefined)],
      [undefined, undefined, "hi\n", undefined],
    )
  }
/** Until the case is over, the page waits for the script. */
async function held(
  { server }: Bench,
  path: string,
  since: number,
  work: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const over = Promise.withResolvers<void>()
  // Each request needs an answer of its own.
  const gone = (): Promise<Response> => over.promise.then(() => new Response("", { status: 404 }))
  server.answer(path, (asked) => (asked < since ? undefined : gone()))
  try {
    return await work()
  } finally {
    over.resolve()
  }
}
/** As the browser says. A Worker that nobody has told anything holds no lock. */
const noWorkerIsLeft = ({ page }: TestPage): Promise<void> =>
  untilObserved(() => Promise.resolve(page.workers().length === 0), "a browser without Workers")
const startIsHeld =
  (path: string) =>
  async (bench: Bench): Promise<string | undefined> => {
    const { tab, server } = bench
    const wrong = await held(bench, path, 1, async () => {
      const starting = tab.evaluate(begin, SAVED)
      await server.whenAsked(path, 1)
      const ended = await tab.evaluate(end, undefined)
      // A browser ends a Worker a moment after it was told to, also those of the page before this one.
      await untilObserved(
        async () => (await tab.evaluate(locks, undefined)).length === 0,
        "the end of all Workers",
      )
      return unlike([await starting, ended], ["Runtime is disposed", undefined])
    })
    // Only now, because Firefox has a Worker that was ended on its list until the script comes.
    await noWorkerIsLeft(tab)
    return wrong
  }
/** The start says so at once, and keeps nothing for it. */
async function volumeIsTaken({ tab }: Bench): Promise<string | undefined> {
  await tab.evaluate(takeVolume, SAVED.filesystem.name)
  const why = await tab.evaluate(begin, SAVED)
  await noWorkerIsLeft(tab)
  const ended = await tab.evaluate(end, undefined)
  await tab.evaluate(giveVolume, undefined)
  const again = await tab.evaluate(begin, SAVED)
  return unlike(
    [why, ended, again, await tab.evaluate(end, undefined)],
    ["WORKSPACE_BUSY", undefined, undefined, undefined],
  )
}
/**
 * A Worker has nothing to do while it compiles a large program, so it takes the next one too, and both stay there. So the shell
 * is compiled before, and the second one finds the first at work.
 */
async function twoLoops(tab: TestPage): Promise<void> {
  await tab.evaluate(say, "true")
  await tab.evaluate(loop, undefined)
  await tab.evaluate(loop, undefined)
}
const secondIsHeld = (bench: Bench): Promise<string | undefined> =>
  held(bench, PROGRAMS, 2, async () => {
    const { tab, server } = bench
    await tab.evaluate(begin, {})
    await twoLoops(tab)
    await server.whenAsked(PROGRAMS, 2)
    const stopped = await tab.evaluate(killed, "sleep 1000")
    return unlike([stopped, await tab.evaluate(end, undefined)], ["kill", undefined])
  })
/** The page gives it 20 seconds. */
async function silentProgram({ tab }: Bench): Promise<string | undefined> {
  await silenceFirst(tab, PROGRAMS)
  const why = await tab.evaluate(begin, SAVED)
  const wasSilent = await tab.evaluate(isSilenced, undefined)
  const said = await tab.evaluate(say, "echo hi")
  return unlike(
    [why, wasSilent, said, await tab.evaluate(end, undefined)],
    [undefined, true, "hi\n", undefined],
  )
}
/** The first disk is replaced. Its charge must not keep a second runtime from starting threads. */
async function silentDisk({ tab }: Bench): Promise<string | undefined> {
  await silenceFirst(tab, DISK)
  const first = await tab.evaluate(threaded, "life")
  const wasSilent = await tab.evaluate(isSilenced, undefined)
  const next = await tab.evaluate(threaded, "again")
  const right = ["hi\n4000\n", 0]
  return unlike([first, wasSilent, next], [right, true, right])
}
/** The start says what it waited for, and the page can try again. */
const neverComes =
  (path: string, named = path) =>
  (bench: Bench): Promise<string | undefined> =>
    held(bench, path, 1, async () => {
      const { tab, server } = bench
      const why = await tab.evaluate(begin, SAVED)
      if (!why?.includes(named)) return `the start says ${why}, and doesn't name ${named}`
      const ended = await tab.evaluate(end, undefined)
      server.behave()
      // A page that asks for a module again waits for the same request.
      if (path === MACHINE) await tab.reload()
      const again = await tab.evaluate(begin, SAVED)
      return unlike(
        [ended, again, await tab.evaluate(end, undefined)],
        [undefined, undefined, undefined],
      )
    })
/** All of it takes longer than a server may be silent. */
const PIECES = 12
const PIECE_MS = 2000
const PIECE = " ".repeat(1 << 16)
const slowly = (text: string): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      async start(out) {
        const bytes = new TextEncoder()
        for (let i = 0; i < PIECES; i++) {
          out.enqueue(bytes.encode(PIECE))
          await Bun.sleep(PIECE_MS)
        }
        out.enqueue(bytes.encode(text))
        out.close()
      },
    }),
  )
const textAt = async (path: string): Promise<string> => (await fetch(path)).text()
async function serverIsSlow({ tab, server }: Bench): Promise<string | undefined> {
  const list = await tab.evaluate(textAt, MANIFEST)
  server.answer(MANIFEST, () => slowly(list))
  const why = await tab.evaluate(begin, SAVED)
  const said = await tab.evaluate(say, "echo hi")
  return unlike([why, said, await tab.evaluate(end, undefined)], [undefined, "hi\n", undefined])
}
/** Programs share the Workers that there are, and the page asks again. */
async function secondFailsOnce({ tab, server }: Bench): Promise<string | undefined> {
  server.answer(PROGRAMS, (asked) => (asked === 2 ? new Response("", { status: 503 }) : undefined))
  await tab.evaluate(begin, {})
  await twoLoops(tab)
  await server.whenAsked(PROGRAMS, 2)
  let said = ""
  await untilObserved(async () => {
    said = await tab.evaluate(say, "echo hi")
    return server.askedFor(PROGRAMS) > 2
  }, "another request for the second Worker")
  return unlike([said, await tab.evaluate(end, undefined)], ["hi\n", undefined])
}
/** Firefox keeps the promise of an unfinished wait, and with it the page that waits. */
async function otherGoes({ run, tab }: Bench): Promise<void> {
  if (run.plan.engine === Engine.WebKit)
    return run.note("a closed page's memory isn't looked at: WebKit keeps even an empty frame")
  await tab.evaluate(leaveOther, undefined)
  await untilForgotten(tab, "a closed page")
}
const untilForgotten = (tab: TestPage, what: string): Promise<void> =>
  untilObserved(async () => {
    await tab.page.requestGC()
    return tab.evaluate(isGone, undefined)
  }, `${what} that the browser has forgotten`)
/** WebKit frees no stream whose source leads back to it, see `core/control/outlet.ts`. */
const WHAT_ENDS: readonly Over[] = [
  "a runtime without a terminal",
  "a runtime with a terminal",
  "a runtime whose terminal was closed before",
  "a terminal of another tab",
  "a terminal that other tabs may show",
  "a response of a preview",
]
const goesAtEnd =
  (what: Over) =>
  async ({ tab }: Bench): Promise<void> => {
    await tab.evaluate(leave, what)
    await untilForgotten(tab, what)
  }
/** The browser may take seconds to say that a site's storage is broken. The start itself must not wait for anybody then. */
const AFTER_CLEAR = { ...SAVED, workspaceOwnership: { handoffTimeoutMs: 10 * MINUTE_MS } }
const clear = (path: string): Promise<void> => fetch(path).then(() => {})
async function startAgain(tab: TestPage): Promise<string | undefined> {
  await tab.reload()
  const failure = await tab.evaluate(begin, AFTER_CLEAR)
  await tab.evaluate(end, undefined)
  return failure
}
/** Chromium before 161 can lose the storage of a site when somebody uses an old folder after a clear. */
async function clearWithOldFolder(bench: Bench): Promise<string | undefined> {
  await bench.tab.evaluate(clearWithLateFile, `/${CLEAR}`)
  return startAfterOldFolder(bench)
}
/** What a disk Worker asks for until its volume is open. */
const STEPS: Readonly<Record<string, Step>> = {
  "the look for the site's folder": { owner: "StorageManager", method: "getDirectory", time: 1 },
  "the disk Worker's first lock": { owner: "LockManager", method: "request", time: 1 },
  "the volume's lock": { owner: "LockManager", method: "request", of: "volume:", time: 1 },
  "the second look for the folder": { owner: "StorageManager", method: "getDirectory", time: 2 },
  "the look for the volume's file": {
    owner: "FileSystemDirectoryHandle",
    method: "getFileHandle",
    time: 1,
  },
  "the opening of its file": {
    owner: "FileSystemFileHandle",
    method: "createSyncAccessHandle",
    time: 1,
  },
}
/** Another page waits only so long for a file that somebody has open. */
const HASTY = { ...SAVED, workspaceOwnership: { handoffTimeoutMs: 1000 } }
const TRIES = 5
/**
 * The start fails with the right word, or that page has the volume from after the clear for itself. Any other page finds it taken then, and
 * can have it otherwise.
 */
const clearBeforeStep =
  (step: Step) =>
  async (bench: Bench): Promise<string | undefined> => {
    const { run, tab } = bench
    await tab.evaluate(begin, SAVED)
    await tab.evaluate(end, undefined)
    const from = performance.now()
    const why = await tab.evaluate(beginIntoClear, [SAVED, `/${CLEAR}`, step] as const)
    run.note(`the start says ${why ?? "nothing"} after ${Math.round(performance.now() - from)} ms`)
    if (why !== undefined && why !== "OWNER_LOST") return `the start says ${why}`
    const seen: string[] = []
    while (seen.length < TRIES) {
      const other = await tab.evaluate(beginBeside, HASTY)
      const has = why === undefined && !(await tab.evaluate(isLost, undefined))
      if (other === (has ? "WORKSPACE_BUSY" : undefined)) return undefined
      // A disk Worker can't always help to use the old folder.
      if (other === RESTART && !has) return startAfterOldFolder(bench)
      seen.push(`${other} beside a page that ${has ? "has" : "lost"} the volume`)
    }
    return `another page says ${seen.join(", ")}`
  }
async function startAfterOldFolder({ run, tab }: Bench): Promise<string | undefined> {
  const first = await startAgain(tab)
  const isBroken = first !== undefined && (await tab.evaluate(trouble, undefined)) !== undefined
  if (!isBroken) return unlike(first, undefined)
  run.note(`${run.version} lost the site's storage in a clear`)
  await tab.evaluate(clear, `/${CLEAR}`)
  return unlike([first, await startAgain(tab)], [RESTART, undefined])
}
/** The page itself must not be the reason for that. */
async function clearWhileOpen({ tab }: Bench): Promise<string | undefined> {
  await tab.evaluate(begin, SAVED)
  await tab.evaluate(say, "echo old >/work/file; sync")
  await tab.evaluate(clear, `/${CLEAR}`)
  return unlike(await startAgain(tab), undefined)
}
/** By then the page has only had the browser note the site. It asks for its first lock after the clear, as its Workers do. */
const clearWhileLoading =
  (options: typeof SAVED | object, isOld: boolean) =>
  async ({ tab }: Bench): Promise<string | undefined> => {
    if (isOld) {
      await tab.evaluate(begin, SAVED)
      await tab.evaluate(say, "echo old >/work/file; sync")
      await tab.evaluate(end, undefined)
      await tab.reload()
    }
    const seen = await tab.evaluate(beginAsCleared, [options, `/${CLEAR}`] as const)
    return unlike([seen, await tab.evaluate(end, undefined)], [[undefined, "hi\n"], undefined])
  }
/** A database that a disk Worker opened once more just then, Chromium 159 opened for nobody after that. */
async function leaveInClear({ tab }: Bench): Promise<string | undefined> {
  await tab.evaluate(begin, SAVED)
  await tab.evaluate(say, "echo old >/work/file; sync")
  await tab.evaluate(clear, `/${CLEAR}`)
  await tab.reload()
  const opens = await tab.evaluate(signOpens, undefined)
  return unlike([opens, await startAgain(tab)], [true, undefined])
}
/** Nobody tells a page of what came before its first look at the site's data. */
async function clearBeforeLook({ tab }: Bench): Promise<string | undefined> {
  await tab.evaluate(begin, SAVED)
  await tab.evaluate(say, "echo old >/work/file; sync")
  await tab.reload()
  const why = await tab.evaluate(beginAcrossClear, [SAVED, `/${CLEAR}`] as const)
  if (why !== undefined && why !== "OWNER_LOST") return `the start says ${why}`
  await untilObserved(() => tab.evaluate(isLost, undefined), "a page that knows of the clear")
  return unlike(await startAgain(tab), undefined)
}
/** A start doesn't wait for databases that answer late. The disk Worker has to hear their answer all the same. Firefox waits for that one. */
const clearAfterLateSign =
  (isLeft: boolean) =>
  async ({ tab }: Bench): Promise<string | undefined> =>
    clearStarted(tab, await tab.evaluate(beginBeforeSign, [SAVED, isLeft] as const))
/** `why` its start has failed, if it has. */
async function clearStarted(tab: TestPage, why: string | undefined): Promise<string | undefined> {
  if (why !== undefined) return `the start says ${why}`
  const clearing = tab.evaluate(clear, `/${CLEAR}`)
  // The page may be gone before that comes.
  clearing.catch(() => {})
  await untilObserved(() => tab.evaluate(isLost, undefined), "a page that knows of the clear")
  await clearing
  return unlike(await startAgain(tab), undefined)
}
/** The disk Worker sleeps by then, and can't tell a clear from other trouble when its page wakes it up. */
const clearAfterLostSign = async ({ tab }: Bench): Promise<string | undefined> =>
  clearStarted(tab, await tab.evaluate(beginLongBeforeSign, SAVED))
/** Versions up to 0.0.212 never made that database, and a browser can throw away a site's databases alone. */
async function startWithoutSign({ tab }: Bench): Promise<string | undefined> {
  await tab.evaluate(begin, SAVED)
  await tab.evaluate(say, "echo old >/work/file")
  await tab.evaluate(end, undefined)
  await tab.evaluate(forget, SITE_SIGN)
  const failure = await tab.evaluate(begin, SAVED)
  const said = await tab.evaluate(say, "cat /work/file; echo new >/work/file; sync; echo synced")
  return unlike(
    [failure, said, await tab.evaluate(isLost, undefined), await tab.evaluate(end, undefined)],
    [undefined, "old\nsynced\n", false, undefined],
  )
}
/** A page that has no time doesn't hear of the clear. Meanwhile its disk Worker, which saves all the time, has asked for the file. */
async function clearWhileBusy({ tab }: Bench): Promise<string | undefined> {
  await tab.evaluate(begin, SAVED)
  await tab.evaluate(say, "echo old >/work/file; sync")
  await tab.evaluate(saveForGood, undefined)
  const saved = async (): Promise<boolean> =>
    (await tab.evaluate(say, "cat /work/file")) === "new\n"
  await untilObserved(saved, "a program that saves")
  const other = await tab.context.newPage()
  const isFree = tab.evaluate(beBusy, BUSY_MS)
  await navigateTestPage(other, `${tab.url}${CLEAR}`)
  await isFree
  await other.close()
  return unlike(await startAgain(tab), undefined)
}
/** Chromium before 161 deletes what the other page has saved, and that one hears of it. Nobody has to wait for its volume then. */
async function lateFileOfOldPage({ run, tab }: Bench): Promise<string | undefined> {
  const seen = await tab.evaluate(lateFileBesideOther, [`/${CLEAR}`, IMPATIENT] as const)
  const isLost = seen.ended !== undefined
  if (isLost) run.note(`${run.version} deleted the files of a page that opened after a clear`)
  if (isLost) await tab.evaluate(clear, `/${CLEAR}`)
  const { started, ended, again, found } = seen
  if (isLost && run.plan.engine === Engine.Chromium)
    return unlike([started, ended, again], [undefined, "OWNER_LOST", undefined])
  return unlike([started, ended, again, found], [undefined, undefined, undefined, "new\n"])
}
/** The page's last change isn't on the disk when it goes. */
const lossIsTold =
  (volume: string, go: (tab: TestPage) => Promise<Times>) =>
  async ({ tab }: Bench): Promise<string | undefined> => {
    const times = await go(tab)
    const all = [
      await tab.evaluate(told, [volume, times]),
      await tab.evaluate(told, [volume, times]),
    ]
    const found = "saved\n"
    return unlike(all, [
      { heard: [`lost the last change of ${volume}`], found },
      { heard: [], found },
    ])
  }
async function changeAndLoadAgain(tab: TestPage): Promise<Times> {
  const times = await tab.evaluate(change, "loaded-again")
  await tab.reload()
  return times
}
/** Chromium gives the Workers of this page other Web Locks after a clear, so the page could not tell when such a program is gone. */
async function portsAfterClear({ run, tab }: Bench): Promise<string | undefined> {
  const { before, last, heard } = await tab.evaluate(connectAfterClear, `/${CLEAR}`)
  const isRefused = run.plan.engine === Engine.Chromium
  const right = ["exited 0", isRefused ? NOT_NOW : "exited 0", isRefused ? [NEEDS_RELOAD] : []]
  return unlike([before, last, heard], right)
}
/** The page that ends has to give its file back at once. Else Chromium before 161 deletes what others have saved since the clear. */
async function clearWhileEnding({ tab }: Bench): Promise<string | undefined> {
  const seen = await tab.evaluate(clearedEnd, `/${CLEAR}`)
  const { refused, wasEnding, stillEnding, said, started, ended, again, found } = seen
  return unlike(
    [refused, wasEnding, stillEnding, said, started, ended, again, found],
    ["ENOSPC", true, false, "OWNER_LOST", undefined, undefined, undefined, "new\n"],
  )
}

const endBesideStuck = (): ReturnType<EndBesideStuck> =>
  (globalThis as unknown as InPage).endBesideStuck()
/**
 * Ending the programs needed the lock, and the stuck Worker had it. EAGAIN, as Linux counts. An end that also loses changes has a second
 * error, and says more than this.
 */
const KEPT = "somebody keeps the lock: errno 6"
/** The browser needs a while to end a script that computes for ever. Only then can the page save. */
async function saveBesideStuck({ tab }: Bench): Promise<string | undefined> {
  const seen = await tab.evaluate(endBesideStuck, undefined)
  return seen.isFound && seen.said === KEPT ? undefined : JSON.stringify(seen)
}

const endBesideMapped = (): ReturnType<EndBesideStuck> =>
  (globalThis as unknown as InPage).endBesideMapped()
/** That Worker has only the file. So everything else ends as usual, and the disk waits for this one. */
async function saveBesideMapped({ tab }: Bench): Promise<string | undefined> {
  const seen = await tab.evaluate(endBesideMapped, undefined)
  return seen.isFound && seen.said === undefined ? undefined : JSON.stringify(seen)
}

const endAfterNote = (): ReturnType<EndAfterNote> =>
  (globalThis as unknown as InPage).endAfterNote()
async function endTakesNoteBack({ tab }: Bench): Promise<string | undefined> {
  const { noted, isClosed, isWaiting, said, left, isFound, heard } = await tab.evaluate(
    endAfterNote,
    undefined,
  )
  return unlike(
    [noted, isClosed, isWaiting, said, left, isFound, heard.join()],
    [1, true, true, undefined, 0, true, ""],
  )
}

const RELOAD = "Load the page again"
/** EIO, as Linux counts. */
const UNREADABLE = "start-failed 5"
/** The script never comes while `answer` is what the server says. Only a page that is older than the server has to be loaded again. */
const fileCallsFail =
  (answer: Answer, reason: string) =>
  async ({ tab, server }: Bench): Promise<string | undefined> => {
    server.answer(FILE_CALLS, answer)
    await tab.evaluate(begin, {})
    const [name, why, message] = (await tab.evaluate(write, "/tmp/file")) ?? []
    server.behave()
    const again = await tab.evaluate(write, "/tmp/file")
    const said = await tab.evaluate(say, "cat /tmp/file")
    return unlike(
      [name, why, message?.includes(RELOAD), again, said],
      ["RuntimeFileError", reason, reason === "other-version", undefined, "text"],
    )
  }
/** The page hears why. To the program that starts it, the file can't be read. */
async function adapterCodeIsGone({ tab, server }: Bench): Promise<string | undefined> {
  server.answer(LANES, GONE["is gone"]!)
  await tab.evaluate(begin, {})
  const { end: first, wrong } = await tab.evaluate(adapted, "first")
  const heard = wrong.map(([name, why, message]) => [name, why, message?.includes(RELOAD)])
  server.behave()
  return unlike(
    [first, heard, await tab.evaluate(adapted, "second")],
    [UNREADABLE, [["RuntimeFileError", "other-version", true]], { end: "exited 0", wrong: [] }],
  )
}
const CUT_AFTER_MS = 50
/** What goes wrong once with a script that the server has all the time. */
const ONCE: Readonly<Record<string, Answer>> = {
  "that the server refuses once": () => new Response("", { status: 503 }),
  "that breaks off once": () => {
    const body = new ReadableStream<Uint8Array>({
      async start(out) {
        out.enqueue(new TextEncoder().encode("export const a = 1;\n"))
        await Bun.sleep(CUT_AFTER_MS)
        out.error(new Error("the line broke"))
      },
    })
    return new Response(body, { headers: { "content-type": "text/javascript" } })
  },
}
/** No reason to load the page again: it may have something that nobody has saved. */
const fileCallsFailOnce =
  (answer: Answer) =>
  async ({ tab, server }: Bench): Promise<string | undefined> => {
    server.answer(FILE_CALLS, (asked) => (asked === 1 ? answer() : undefined))
    await tab.evaluate(begin, {})
    const failure = await tab.evaluate(write, "/tmp/file")
    const said = await tab.evaluate(say, "cat /tmp/file")
    return unlike(
      [failure, said, await tab.evaluate(end, undefined)],
      [undefined, "text", undefined],
    )
  }
const LINE_MS = 300
/** What each kind of call says that comes right after a write, while the code for that is on its way. */
const RIGHT_AFTER = {
  command: "just written",
  terminal: 0,
  root: "found",
  handle: "found",
  install: "Cannot install program at /tmp/a/b/file: another entry already exists",
} as const
type Kind = keyof typeof RIGHT_AFTER
const KINDS = Object.keys(RIGHT_AFTER) as readonly Kind[]
const fileCallsAreSlow =
  (kind: Kind) =>
  async ({ tab, server }: Bench): Promise<string | undefined> => {
    server.answer(FILE_CALLS, () => Bun.sleep(LINE_MS).then(() => undefined))
    await tab.evaluate(begin, {})
    const got = await tab.evaluate(found, kind)
    return unlike([got, await tab.evaluate(end, undefined)], [RIGHT_AFTER[kind], undefined])
  }

interface LifeCase {
  readonly name: string
  readonly work: (bench: Bench) => ReturnType<Work>
  /** One that takes long, and that no other browser can fail. */
  readonly onlyIn?: Engine
  /** The browser stops its tabs. */
  readonly isPlain?: boolean
}
const stepCases = Object.entries(STEPS).map(([name, step]): LifeCase => ({
  name: `a clear before ${name}`,
  work: clearBeforeStep(step),
}))
const CASES: readonly LifeCase[] = [PROGRAMS, DISK, MANIFEST]
  .flatMap((path): LifeCase[] =>
    Object.entries(GONE)
      .map(([what, answer]) => ({ name: `${path} ${what}`, work: scriptIsMissing(path, answer) }))
      .concat({
        name: `a runtime ends while ${path} doesn't come`,
        work: startIsHeld(path),
      }),
  )
  .concat(
    { name: `${PROGRAMS} is from another build`, work: scriptIsOld(PROGRAMS) },
    { name: `${DISK} is from another build`, work: scriptIsOld(DISK) },
    {
      name: "a runtime ends while its page still loads what starts the Workers",
      work: startIsHeld(MACHINE),
    },
    { name: "a start that is refused because another page has the volume", work: volumeIsTaken },
    { name: "a program is killed while the second Worker doesn't come", work: secondIsHeld },
    { name: "a second Worker that fails once is asked for again", work: secondFailsOnce },
    { name: "a first Worker for programs that stays silent", work: silentProgram },
    { name: "a disk Worker that stays silent", work: silentDisk },
    { name: "a server that never answers", work: neverComes(MANIFEST) },
    { name: "a server that never sends what starts the Workers", work: neverComes(MACHINE, PAGE) },
    {
      name: "the server has no script for calls about files any more",
      work: fileCallsFail(GONE["is gone"]!, "other-version"),
    },
    {
      name: "the server has something else in place of the script for calls about files",
      work: fileCallsFail(GONE["is another file"]!, "other-version"),
    },
    {
      name: "the server refuses the script for calls about files each time",
      work: fileCallsFail(GONE["fails on the server"]!, "refused"),
    },
    {
      name: "the script for calls about files breaks off each time",
      work: fileCallsFail(ONCE["that breaks off once"]!, "unreachable"),
    },
    {
      name: "the server has no script for programs with an adapter any more",
      work: adapterCodeIsGone,
    },
    ...Object.entries(ONCE).map(([what, answer]) => ({
      name: `a script for calls about files ${what} is asked for again`,
      work: fileCallsFailOnce(answer),
    })),
    { name: "a server that needs longer than it may be silent", work: serverIsSlow },
    { name: "a closed page goes from memory, with a program that slept", work: otherGoes },
    ...WHAT_ENDS.map((what) => ({
      name: `${what} goes from memory at its end`,
      work: goesAtEnd(what),
    })),
    {
      name: "a start after a clear in which somebody used an old folder",
      work: clearWithOldFolder,
    },
    {
      name: "a start after a clear while the volume was open",
      work: clearWhileOpen,
    },
    {
      name: "a clear while a page still loads",
      work: clearWhileLoading({}, false),
    },
    {
      name: "a clear while a page still loads that is about to open a volume",
      work: clearWhileLoading(SAVED, false),
    },
    {
      name: "a clear while a page still loads, on a site that had files",
      work: clearWhileLoading(SAVED, true),
    },
    {
      name: "the site's databases after a page that was left right after a clear",
      work: leaveInClear,
    },
    {
      name: "a clear before the page has looked for the first time",
      work: clearBeforeLook,
    },
    {
      name: "a clear after a start that the site's databases answered too late",
      work: clearAfterLateSign(false),
    },
    {
      name: "a hidden page and a clear after a start that the databases answered too late",
      work: clearAfterLateSign(true),
    },
    {
      name: "a hidden page and a clear after databases that nobody expected to answer any more",
      work: clearAfterLostSign,
      onlyIn: Engine.Firefox,
    },
    { name: "a volume without the site's sign", work: startWithoutSign },
    {
      name: "a page that is hidden just as its turn for the volume comes keeps nobody out",
      work: async ({ tab }) =>
        unlike(await tab.evaluate(hideAtTurn, [SAVED, SAVED.filesystem.name] as const), []),
    },
    {
      name: "a start after a clear while the page was busy and a program saved",
      work: clearWhileBusy,
    },
    {
      name: "a page from before a clear uses its old folder beside a new one",
      work: lateFileOfOldPage,
    },
    {
      name: "a page that is loaded again before its last change was saved says that it is lost",
      work: lossIsTold("loaded-again", changeAndLoadAgain),
    },
    {
      // WebKit gives a window that is closed like this no `localStorage` at its end, unless it has asked before.
      name: "a window that a script closes before its last change was saved leaves word of it",
      work: lossIsTold("window", (tab) => tab.evaluate(changeInWindow, "window")),
    },
    {
      name: "a program with a port to the page starts after a clear only when the page can tell its end",
      work: portsAfterClear,
    },
    ...stepCases,
    ...KINDS.map((kind) => ({
      name: `what the page has just written is found by its next call, over a slow line: ${kind}`,
      work: fileCallsAreSlow(kind),
    })),
    {
      name: "a clear while the end of a runtime asks a full disk again",
      work: clearWhileEnding,
    },
    {
      name: "a runtime that ends while a Worker computes for ever in the middle of a change saves what was written before",
      work: saveBesideStuck,
    },
    {
      name: "a runtime that ends while a Worker computes for ever with a mapped file for itself saves that file too",
      work: saveBesideMapped,
    },
    {
      name: "a hidden page that ends before it hears of its last save takes back what it has noted of a mapped file, also when another page has read that",
      work: endTakesNoteBack,
    },
  )
  .concat(STOPPED_CASES, KEPT_CASES, STARTING_CASES)

async function pageLife(run: TestRun): Promise<void> {
  const chosen = run.choose(
    CASES.filter(({ onlyIn = run.plan.engine }) => onlyIn === run.plan.engine),
  )
  for (const isPlain of [false, true])
    await casesIn(
      run,
      isPlain,
      chosen.filter((one) => (one.isPlain ?? false) === isPlain),
    )
}
async function casesIn(run: TestRun, isPlain: boolean, cases: readonly LifeCase[]): Promise<void> {
  if (cases.length === 0) return
  const server = new Server()
  const { respond } = server
  const tab = await TestPage.open(run, Site.Calls, { ready: READY, respond, isPlain })
  for (const { name, work } of cases) {
    server.behave()
    await tab.reload()
    await run.test(
      name,
      async () => {
        const wrong = await work({ run, tab, server })
        const left = await tab.evaluate(afterCase, undefined)
        return wrong ?? (left ? `${left} shared bytes still charged after disposal` : undefined)
      },
      { limitMs: LIMIT_MS },
    )
  }
}
const suite: Suite = {
  about: "A page whose Workers don't come, or whose storage is broken",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: ["all"],
  // For what hangs. On a busy machine it takes more than five.
  limitMs: 15 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Calls,
  guests: () =>
    [guestOf(join(import.meta.dir, "../page/api/catalog/counting-threads.c"))].concat(
      kernelGuests("maps"),
    ),
  run: pageLife,
}
export default suite
