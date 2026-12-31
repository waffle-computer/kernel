/**
 * For the suite `page-life`: a page is left while one of its Workers is only just starting. That one has its own Web Lock by then, and goes
 * on when the browser has begun to stop the page, before it stops the Worker too. See `kept-notes.ts`.
 */
import { createRuntime } from "../../../kernel/page/api/start.ts"
import { heldLocks, sh } from "../../kernel/page/api/life/in-page.ts"
import { inVolume, until } from "../../kernel/page/api/life/tools.ts"
import { forget, goElsewhere, note, noteStop, whenBack } from "./kept-notes.ts"
import { Starting, type StartPlan } from "./kept-plan.ts"

const SCRIPTS: Readonly<Record<Starting, string>> = {
  [Starting.Program]: "/worker.js",
  [Starting.Disk]: "/disk-worker.js",
}
const LOCK = "kept-page-lock"
const WRITES = "echo first >/work/first; sync"

interface Stands {
  readonly standsWith: string
}
const isStanding = (message: unknown): message is Stands =>
  typeof message === "object" && message !== null && "standsWith" in message

const scriptURL = (script: string): string =>
  URL.createObjectURL(new Blob([script], { type: "text/javascript" }))

/** Tells the name of its first lock once it has that, and then stands until `stopped` is set. */
function standingWorker(
  script: string,
  stopped: Int32Array,
  tell: (lockName: string) => void,
): Worker {
  // Before the kernel's own script, which must not hear the first message.
  const stand = scriptURL(`
    let stopped
    addEventListener("message", (event) => {
      if (!("stopped" in event.data)) return
      event.stopImmediatePropagation()
      stopped = event.data.stopped
    })
    const { request } = LockManager.prototype
    LockManager.prototype.request = function (name, options, use) {
      LockManager.prototype.request = request
      return request.call(this, name, options, (lock) => {
        const kept = use(lock)
        postMessage({ standsWith: name })
        Atomics.wait(stopped, 0, 0)
        return kept
      })
    }`)
  const url = scriptURL(`
    import ${JSON.stringify(stand)}
    import ${JSON.stringify(new URL(script, location.href).href)}`)
  const worker = new Worker(url, { type: "module" })
  // The kernel listens only after this, and must not hear a word that it doesn't know.
  worker.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (!isStanding(event.data)) return
    event.stopImmediatePropagation()
    tell(event.data.standsWith)
  })
  worker.postMessage({ stopped })
  return worker
}

async function open({ volume, starting, where }: StartPlan): Promise<void> {
  const stopped = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const stands = Promise.withResolvers<string>()
  const source = (): Worker => standingWorker(SCRIPTS[starting], stopped, stands.resolve)
  const runtime = createRuntime(inVolume(volume, { workers: { [starting]: source } }))
  if (starting === Starting.Program) await runtime.filesystem.ready()
  const program = sh(runtime, WRITES)
  localStorage.setItem(LOCK, await stands.promise)
  noteStop(() => {
    Atomics.store(stopped, 0, 1)
    Atomics.notify(stopped, 0)
    return "while a Worker starts"
  })
  whenBack(async () => {
    const said = await program
    if (said !== "") note(`the program says ${said}`)
    await runtime.filesystem.sync()
    note("saved")
    note("over")
  })
  goElsewhere(where)
}

const keptStart = {
  /** Answers at once. The page is left before anybody could hear more of it. */
  begin(plan: StartPlan): void {
    forget()
    void open(plan).catch((error: unknown) => note(String(error)))
  },
  /** In another page. Chromium ends every page that it keeps when somebody asks who has which lock. Nothing, or what is wrong. */
  async drop(): Promise<string | undefined> {
    const had = await heldLocks()
    if (!had.includes(localStorage.getItem(LOCK) ?? ""))
      return `the page that was left had ${had.join(", ") || "no lock"}`
    const isFree = await until(async () => (await heldLocks()).length === 0)
    return isFree ? undefined : `still taken: ${(await heldLocks()).join(", ")}`
  },
}
export type KeptStart = typeof keptStart
Object.assign(globalThis, { keptStart })
