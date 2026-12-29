/** What a page does for a test that stands outside of it, see `../../../suites/page-life.ts`, or in another page. */
import { type PageView, pageView, Sight } from "../../../../../kernel/page/api/life/parking.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import { lifeLock } from "../../../../../store/disk/disk-watch.ts"
import { openSign } from "../../../../../store/disk/site-sign.ts"
import { holdLock } from "../../../../../store/disk/web-locks.ts"
import { Errno, type ErrnoCode, isVfsErrnoError } from "../../../../../vfs/errno.ts"
import { ADAPTERS } from "../../../adapters/folder.ts"
import { DASH, ENV, sleep, textOf } from "../case.ts"
import { holdSign } from "./held-sign.ts"
import { OVER, type Over } from "./over.ts"

/** By then a program has its process, also when no Worker has room for it. */
export const STARTED_MS = 300

export async function sh(runtime: Runtime, script: string): Promise<string> {
  const { stdout, stderr } = await runtime.run(DASH, ["-c", script], { env: ENV })
  return textOf(stdout.bytes) + textOf(stderr.bytes)
}
const errnoName = (errno: ErrnoCode): string =>
  Object.entries(Errno).find(([, value]) => value === errno)![0]
/** The name of an error, the reason for it if it has one, and its message. */
function partsOf(error: Error & { readonly reason?: string }): readonly string[] {
  const { name, reason, message } = error
  return [name, String(reason), message]
}
/** Nothing, or why it failed. */
export async function codeOf(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work
    return undefined
  } catch (error) {
    const { code, message } = error as Error & { readonly code?: string }
    return code ?? (isVfsErrnoError(error) ? errnoName(error.errno) : message)
  }
}
/** Its Web Locks: each Worker holds one as long as it lives, and so do an open volume and the page itself. */
export async function heldLocks(): Promise<string[]> {
  const { held = [] } = await navigator.locks.query()
  return held
    .map(({ name }) => String(name))
    .filter((name) => /^(page|start|disk|volume)[-:]/.test(name))
}

const LOOK_MS = 10
/** A disk Worker that is busy for so long hears of nothing meanwhile. */
const NO_TIME_MS = 300
/** All browsers but Firefox have cleared a site by then. */
const CLEAR_MS = 1000

/** A browser that hasn't opened a database by then never does. */
const NEVER_OPENS_MS = 10_000

/** A disk Worker gives databases up that have said nothing for 20 s. */
const NOT_EXPECTED_MS = 21_000

/** Something that a disk Worker asks the browser for, for the first or a later time. */
export interface Step {
  readonly owner: string
  readonly method: string
  /** Only the calls whose first argument begins like this count. */
  readonly of?: string
  readonly time: number
}

export const volumeLock = (volume: string): string => `volume:${volume}`
/**
 * Somebody else has the volume until the answer is called. Like every owner it has the lock of a living disk Worker too. Who has none is
 * a page that the browser has stopped, and loses the volume to whoever waits for it.
 */
export async function ownVolume(name: string): Promise<() => void> {
  const endLife = await holdLock(navigator.locks, lifeLock(crypto.randomUUID()))
  const endVolume = await holdLock(navigator.locks, volumeLock(name))
  return () => void endVolume().then(endLife)
}

/** As on a phone, where a page that nobody looks at gives its volume away. */
function createHiding(options: RuntimeOptions) {
  let tell = (_: Sight): void => {}
  const listen: PageView["listen"] = (listener) => {
    tell = listener
    return () => {}
  }
  const created = createRuntime(options, undefined, {
    ...pageView()!,
    isStoppedWhenHidden: () => true,
    listen,
  })
  runtime = created
  const hide = async (): Promise<void> => {
    tell(Sight.Hidden)
    while ((await heldLocks()).some((name) => name.startsWith(volumeLock("")))) await sleep(LOOK_MS)
  }
  return { ready: created.filesystem.ready(), hide, see: (sight: Sight) => tell(sight) }
}

interface Beside {
  readonly window: Window
  readonly life: LifeOfPage
  /** One that this makes ends with that page. */
  readonly Worker: typeof Worker
  readonly close: () => void
}
/** This page once more, beside itself. For the browser that is another page, with Web Locks and Workers of its own. */
export async function openBeside(): Promise<Beside> {
  const frame = document.createElement("iframe")
  frame.src = location.href
  document.body.append(frame)
  await new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }))
  const window = frame.contentWindow!
  const { life, Worker } = window as unknown as Pick<Beside, "life" | "Worker">
  return { window, life, Worker, close: () => frame.remove() }
}
/** Each kind of call that starts a program, opens a folder or installs something. All find what `written` has written, or say what is missing. */
const FINDERS: Readonly<Record<string, (runtime: Runtime) => Promise<unknown>>> = {
  command: (runtime) => sh(runtime, "cat /tmp/a/b/file"),
  terminal: async (runtime) => {
    const terminal = runtime.openTerminal({ cols: 80, rows: 24 })
    const { exit } = await runtime.run(DASH, ["-c", "test -e /tmp/a/b/file"], {
      env: ENV,
      terminal,
    })
    return exit?.status
  },
  root: async ({ filesystem }) => {
    const folder = await filesystem.root("/tmp/a/b")
    await folder.close()
  },
  handle: async ({ filesystem }) => (await filesystem.directoryHandle("/tmp/a/b")).release(),
  install: (runtime) => {
    const program = {
      path: "/tmp/a/b/file",
      source: () => Promise.reject(new Error("never asked")),
    }
    return installPrograms(runtime, [{ name: "taken", programs: [program] }])
  },
}
const CONNECTED = "/usr/bin/connected"
/** So long after a clear, new Workers have other Web Locks in Chromium. */
const CLEARED_MS = 1000
/** When startup waits for the programs before asking for a lock there will be no answer. */
const EARLY_LOCK_MS = 2000
/** One Worker waits from before the clear. */
const STARTS = 3

/** Doesn't keep it. */
let left: WeakRef<object> | undefined

let runtime: Runtime | undefined
let giveBack = (): void => {}
let goOn = (): void => {}
/** From now on this page gets no file, until `goOn`. */
function holdLoading(): void {
  const { fetch } = globalThis
  const going = Promise.withResolvers<void>()
  const late = (...given: Parameters<typeof fetch>): Promise<Response> =>
    going.promise.then(() => fetch(...given))
  globalThis.fetch = late as typeof fetch
  goOn = () => {
    globalThis.fetch = fetch
    going.resolve()
  }
}
const live = (): Runtime => {
  if (!runtime) throw new Error("nothing was begun")
  return runtime
}
/** The part of a site's storage that Chromium can break. Undefined when it works. */
const storageTrouble = async (): Promise<string | undefined> => {
  const root = await navigator.storage.getDirectory()
  return codeOf(root.getDirectoryHandle(`probe-${crypto.randomUUID()}`, { create: true }))
}
const inPage = {
  createRuntime,
  /** When its page is left, it waits so long for the last save. */
  createPatientRuntime: (options: RuntimeOptions, lastSaveMs: number): Runtime =>
    createRuntime(options, undefined, { ...pageView()!, lastSaveMs }),
  /** Nothing once it is ready, or why it isn't. */
  begin(options: RuntimeOptions): Promise<string | undefined> {
    runtime = createRuntime(options)
    return codeOf(runtime.filesystem.ready())
  },
  /**
   * The same, and everything that the site has is deleted between the opening of the volume and the moment when the page hears of
   * that. Firefox finishes this only when the page does something about it.
   */
  beginAcrossClear(options: RuntimeOptions, path: string): Promise<string | undefined> {
    const disk = (): Worker => {
      const worker = new Worker("/disk-worker.js", { type: "module" })
      const holdBack = (event: MessageEvent<object>): void => {
        if (!("ready" in event.data)) return
        event.stopImmediatePropagation()
        worker.removeEventListener("message", holdBack)
        const { data } = event
        void Promise.race([fetch(path), sleep(CLEAR_MS)]).then(() =>
          worker.dispatchEvent(new MessageEvent("message", { data })),
        )
      }
      worker.addEventListener("message", holdBack)
      return worker
    }
    return inPage.begin({ ...options, workers: { disk } })
  },
  /**
   * The same, and the site is cleared while the page still loads what its start needs. Tells what the page then says, too. Nothing here
   * may ask about locks before the clear: in Chromium, the page would keep those of the old site.
   */
  async beginAsCleared(options: RuntimeOptions, path: string): Promise<readonly unknown[]> {
    const { has } = CacheStorage.prototype
    const entry = Promise.withResolvers<void>()
    CacheStorage.prototype.has = function (this: CacheStorage, name) {
      return has.call(this, name).finally(entry.resolve)
    }
    const { fetch } = globalThis
    const { request } = LockManager.prototype
    const answered = Promise.withResolvers<void>()
    LockManager.prototype.request = function (this: LockManager, ...given: never[]) {
      const result = (request as (...args: never[]) => Promise<unknown>).apply(this, given)
      void result.then(
        () => answered.resolve(),
        () => answered.resolve(),
      )
      return result
    } as typeof request
    holdLoading()
    let failure: Promise<string | undefined>
    try {
      failure = inPage.begin(options)
      // Let an early lock bind the page to the old site before the clear.
      await entry.promise
      await Promise.race([answered.promise, sleep(EARLY_LOCK_MS)])
      await fetch(path)
    } finally {
      CacheStorage.prototype.has = has
      LockManager.prototype.request = request
      goOn()
    }
    const why = await failure
    return [why, why === undefined && (await sh(live(), "echo hi"))]
  },
  /** The same, and the site is cleared just before the disk Worker takes this step. */
  beginIntoClear(
    options: RuntimeOptions,
    path: string,
    { owner, method, of = "", time }: Step,
  ): Promise<string | undefined> {
    const script = `
      import ${JSON.stringify(new URL("/disk-worker.js", location.href).href)}
      const { prototype } = ${owner}
      const { ${method}: real } = prototype
      let calls = 0
      prototype.${method} = async function (...given) {
        const counts = String(given[0]).startsWith(${JSON.stringify(of)})
        if (counts && ++calls === ${time}) await fetch(${JSON.stringify(new URL(path, location.href).href)})
        return real.apply(this, given)
      }`
    const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
    const disk = (): Worker => new Worker(url, { type: "module" })
    return inPage.begin({ ...options, workers: { disk } })
  },
  /**
   * The same on a site whose databases answer only once that is ready. When this is over, the page and its disk Worker know the
   * site's sign, and nobody looks at the page any more if it `isLeft`.
   */
  async beginBeforeSign(options: RuntimeOptions, isLeft: boolean): Promise<string | undefined> {
    const letGo = await holdSign()
    const { ready, hide } = createHiding(options)
    const failure = await codeOf(ready)
    await letGo()
    if (failure !== undefined) return failure
    // The page has told its disk Worker by now, and that one answers no sync before it has looked itself.
    await sh(live(), "echo old >/work/file; sync")
    if (isLeft) await hide()
    return undefined
  },
  /** Nobody looks at the page any more, and its disk Worker expects no answer of the databases when they do answer. */
  async beginLongBeforeSign(options: RuntimeOptions): Promise<string | undefined> {
    const letGo = await holdSign()
    const { ready, hide } = createHiding(options)
    const failure = await codeOf(ready)
    if (failure === undefined) {
      await sh(live(), "echo old >/work/file; sync")
      await hide()
      await sleep(NOT_EXPECTED_MS)
    }
    await letGo()
    return failure
  },
  /**
   * The page is hidden while it waits for its volume, and its turn comes before the disk Worker has said that it waits no more. Tells who
   * has the volume when all of that is over, or why the start has failed.
   */
  async hideAtTurn(options: RuntimeOptions, volume: string): Promise<readonly string[]> {
    const script = `
      import ${JSON.stringify(new URL("/disk-worker.js", location.href).href)}
      const { abort } = AbortController.prototype
      AbortController.prototype.abort = function (...why) {
        for (const end = performance.now() + ${NO_TIME_MS}; performance.now() < end;);
        return abort.apply(this, why)
      }`
    const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
    const disk = (): Worker => new Worker(url, { type: "module" })
    const { ready, hide, see } = createHiding({ ...options, workers: { disk } })
    const failure = await codeOf(ready)
    if (failure !== undefined) return [failure]
    await sh(live(), "echo old >/work/file; sync")
    await hide()
    const giveBack = await ownVolume(volume)
    const lock = volumeLock(volume)
    see(Sight.Visible)
    const waits = async (): Promise<boolean> =>
      (await navigator.locks.query()).pending!.some(({ name }) => name === lock)
    while (!(await waits())) await sleep(LOOK_MS)
    see(Sight.Hidden)
    await sleep(NO_TIME_MS / 2)
    giveBack()
    await sleep(2 * NO_TIME_MS)
    return (await heldLocks()).filter((name) => name === lock)
  },
  /** Another page starts with the same volume and ends again. Tells how it started. */
  async beginBeside(options: RuntimeOptions): Promise<string | undefined> {
    const { life, close } = await openBeside()
    const failure = await life.begin(options)
    if (failure === undefined) await life.end()
    close()
    return failure
  },
  /** The browser has taken its volume away. */
  isLost: (): boolean => live().filesystem.ownershipLost,
  sh: (script: string): Promise<string> => sh(live(), script),
  /** What a call of this kind says when the page has written something just before, and hasn't waited for that. */
  async found(kind: string): Promise<unknown> {
    const { filesystem } = live()
    const writing = [
      filesystem.writeFile("/tmp/large", new Uint8Array(1 << 20)),
      filesystem.writeFile("/tmp/a/b/file", "just written"),
    ]
    const found = await FINDERS[kind]!(live()).then(
      (answer) => answer ?? "found",
      (error: Error) => error.message,
    )
    await Promise.all(writing)
    return found
  },
  /** Nothing, or what is wrong. */
  write: (path: string): Promise<readonly string[] | undefined> =>
    live()
      .filesystem.writeFile(path, "text")
      .then(() => undefined, partsOf),
  /** How a program with an adapter ends, and what goes wrong while it is loaded. */
  async adapted(name: string) {
    const module = new Blob(["export default () => ({ imports: {} })"], { type: "text/javascript" })
    const path = `/usr/bin/${name}`
    const wrong: (readonly string[])[] = []
    live().registerAdapter(name, URL.createObjectURL(module))
    live().registerProgram(path, {
      adapter: name,
      source: async () => new Uint8Array(await (await fetch("/programs/echo.wasm")).arrayBuffer()),
      onLoad: (state) => state.kind === "error" && wrong.push(partsOf(state.error as Error)),
    })
    const { exit } = await live().run(path)
    return { end: `${exit?.kind} ${exit?.code}`, wrong }
  },
  /** Kills it once it has a process, whether a Worker has that yet or not. */
  async killed(script: string): Promise<unknown> {
    const command = live().spawn(DASH, ["-c", script], { env: ENV })
    await sleep(STARTED_MS)
    return (await command.kill()).stopRequested
  },
  /** Goes on for good. */
  loop(): void {
    void live()
      .run(DASH, ["-c", "while :; do :; done"], { env: ENV })
      .catch(() => {})
  },
  end: (): Promise<string | undefined> => codeOf(live().dispose()),
  /** Whether this page can have the site's sign. */
  signOpens: (): Promise<boolean> =>
    Promise.race([
      openSign(indexedDB).then((database) => {
        database.close()
        return true
      }),
      sleep(NEVER_OPENS_MS).then(() => false),
    ]),
  heldLocks,
  /** As if another page had it. */
  async takeVolume(name: string): Promise<void> {
    giveBack = await ownVolume(name)
  },
  giveVolume: (): void => giveBack(),
  storageTrouble,
  /** Another page has a runtime with a program that sleeps, and is closed. */
  async leaveOther(): Promise<void> {
    const { life, close } = await openBeside()
    await life.begin({})
    void life.sh("sleep 1000")
    await sleep(STARTED_MS)
    left = new WeakRef(life)
    close()
  },
  /** It ends, and the page goes on. */
  async leave(what: Over): Promise<void> {
    left = new WeakRef(await OVER[what]())
  },
  isGone: (): boolean => left !== undefined && left.deref() === undefined,
  /**
   * Everything that the site has is deleted, and another page saves something after that. Then this one makes a file in a
   * folder from before. Tells how that page started and ended, how the next one did, and what that one finds.
   */
  async lateFileBesideOther(path: string, options: RuntimeOptions) {
    const root = await navigator.storage.getDirectory()
    const old = await root.getDirectoryHandle("old", { create: true })
    await fetch(path)
    const other = await openBeside()
    const started = await other.life.begin(options)
    await other.life.sh("echo new >/work/file; sync")
    await codeOf(old.getFileHandle("late", { create: true }))
    const ended = await other.life.end()
    const next = await openBeside()
    const again = await next.life.begin(options)
    const found = again === undefined ? await next.life.sh("cat /work/file") : undefined
    const last = await next.life.end()
    other.close()
    next.close()
    return { started, ended, again, found, last }
  },
  /** Deletes everything that the site has while programs with a port to the page can start. Tells how one before that ended, how the last one after it, and what `onError` heard. */
  async connectAfterClear(path: string) {
    const heard: string[] = []
    const onError = (error: unknown): void => void heard.push(String(error))
    const own = createRuntime({ onError })
    own.registerAdapter("nothing", `/${ADAPTERS}/nothing.js`, { connect() {} })
    const source = async (): Promise<Uint8Array> =>
      new Uint8Array(await (await fetch("/programs/echo.wasm")).arrayBuffer())
    own.registerProgram(CONNECTED, { adapter: "nothing", source })
    const endOfOne = async (): Promise<string> => {
      const { exit } = await own.run(CONNECTED)
      return `${exit!.kind} ${exit!.code}`
    }
    const before = await endOfOne()
    await fetch(path)
    await sleep(CLEARED_MS)
    const after: string[] = []
    for (let start = 0; start < STARTS; start++) after.push(await endOfOne())
    await own.dispose()
    return { before, last: after.at(-1), heard }
  },
  /** Deletes everything that the site has, and then makes a file in a folder from before, as the Worker of a page that is closing can. */
  async clearWithLateFile(path: string): Promise<void> {
    const root = await navigator.storage.getDirectory()
    const old = await root.getDirectoryHandle("old", { create: true })
    await fetch(path)
    await codeOf(old.getFileHandle("late", { create: true }))
  },
}
export type LifeOfPage = typeof inPage
Object.assign(globalThis, { life: inPage })
