/**
 * For the suite `page-life`: a page is left while one of its Workers is only just starting. That one asks for its first Web Lock when the
 * browser has begun to stop the page, before it stops the Worker too. See `kept-notes.ts`.
 */
import { createRuntime } from "../../../kernel/page/api/start.ts"
import type { Runtime } from "../../../runtime.ts"
import { heldLocks, sh } from "../../kernel/page/api/life/in-page.ts"
import { inVolume, until } from "../../kernel/page/api/life/tools.ts"
import { forget, goElsewhere, note, noteStop, whenBack } from "./kept-notes.ts"
import { Starting, type StartPlan } from "./kept-plan.ts"

const SCRIPTS: Readonly<Record<Starting, string>> = {
  [Starting.Program]: "/worker.js",
  [Starting.Disk]: "/disk-worker.js",
}
const STANDS = "stands before its first lock"
const DONE = "/tmp/done"
const WRITES = `echo first >/work/first; sync; : >${DONE}`
/** Computes until the other program is through. The page starts another Worker when one of these has to wait for its turn. */
const BUSY = `until test -e ${DONE}; do :; done`

const scriptURL = (script: string): string =>
  URL.createObjectURL(new Blob([script], { type: "text/javascript" }))

/** Says so when it asks for its first lock, and then stands until `stopped` is set. */
function standingWorker(script: string, stopped: Int32Array, tell: () => void): Worker {
  // Before the kernel's own script, which must not hear the first message.
  const stand = scriptURL(`
    let stopped
    addEventListener("message", (event) => {
      if (!("stopped" in event.data)) return
      event.stopImmediatePropagation()
      stopped = event.data.stopped
    })
    const { request } = LockManager.prototype
    LockManager.prototype.request = async function (...given) {
      LockManager.prototype.request = request
      // Chromium looks up once for each Worker whether it may have locks. The browser could stop this one before it has that answer.
      await request.call(this, "asked-" + crypto.randomUUID(), () => undefined)
      postMessage(${JSON.stringify(STANDS)})
      Atomics.wait(stopped, 0, 0)
      return request.apply(this, given)
    }`)
  const url = scriptURL(`
    import ${JSON.stringify(stand)}
    import ${JSON.stringify(new URL(script, location.href).href)}`)
  const worker = new Worker(url, { type: "module" })
  // The kernel listens only after this, and must not hear a word that it doesn't know.
  worker.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.data !== STANDS) return
    event.stopImmediatePropagation()
    tell()
  })
  worker.postMessage({ stopped })
  return worker
}

interface Started {
  readonly runtime: Runtime
  /** Has no Worker yet, or no file. */
  readonly program: Promise<string>
}
let started: Started | undefined
/** Until one of the Workers stands. It goes on when the browser begins to stop this page. */
async function start({ volume, starting }: StartPlan): Promise<Started> {
  const stopped = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const stands = Promise.withResolvers<void>()
  let made = 0
  const source = (): Worker => {
    // Without the first Worker for programs a runtime isn't ready, and a page that is left before that gives the start up.
    const isFirst = starting === Starting.Program && made++ === 0
    if (isFirst) return new Worker(SCRIPTS[starting], { type: "module" })
    return standingWorker(SCRIPTS[starting], stopped, stands.resolve)
  }
  const runtime = createRuntime(inVolume(volume, { workers: { [starting]: source } }))
  if (starting === Starting.Program) {
    await runtime.filesystem.ready()
    for (let i = 0; i < 2; i++) void sh(runtime, BUSY).catch(() => undefined)
  }
  await stands.promise
  noteStop(() => {
    Atomics.store(stopped, 0, 1)
    Atomics.notify(stopped, 0)
    return "while a Worker starts"
  })
  return { runtime, program: sh(runtime, WRITES) }
}
async function saved({ runtime, program }: Started): Promise<string> {
  const said = await program
  await runtime.filesystem.sync()
  return said || "saved"
}
async function leave(plan: StartPlan): Promise<void> {
  const left = await start(plan)
  // Nobody hears of it unless somebody goes back.
  left.program.catch(() => undefined)
  whenBack(async () => note(await saved(left)))
  goElsewhere(plan.where)
}

const keptStart = {
  /** Answers at once. The page is left before anybody could hear more of it. */
  begin(plan: StartPlan): void {
    forget()
    void leave(plan).catch((error: unknown) => note(String(error)))
  },
  /** The page isn't left, and answers what became of it. */
  async stand(plan: StartPlan): Promise<void> {
    forget()
    started = await start(plan)
  },
  whenSaved: (): Promise<string> => saved(started!),
  /** In another page. Chromium ends every page that it keeps when somebody asks who has which lock. Nothing, or what is wrong. */
  async drop({ starting }: Pick<StartPlan, "starting">): Promise<string | undefined> {
    // A page that has no volume yet gives that start up when it is left, and may have let go by now.
    const mayBeOver = starting === Starting.Disk
    if (!mayBeOver && (await heldLocks()).length === 0) return "the page that was left had no lock"
    const isFree = await until(async () => (await heldLocks()).length === 0)
    return isFree ? undefined : `still taken: ${(await heldLocks()).join(", ")}`
  },
}
export type KeptStart = typeof keptStart
Object.assign(globalThis, { keptStart })
