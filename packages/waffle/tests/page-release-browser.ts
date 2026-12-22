import { atomicsWaitAsync } from "../proc/intrinsics.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { guestModule, spawnImport } from "./threads-guest-module.js"
import { createThreadRuntime } from "./threads-runtime-host.js"

const PROGRAM = "/bin/done"

/**
 * @browserEntry Leaves the page as a user would: a program has run, and the page waits for more to
 * do. Imported by the script that `startIn` adds to a frame.
 */
export async function startIdlePage(): Promise<readonly string[]> {
  const errors: string[] = []
  const runtime = createThreadRuntime(false, errors)
  const programs = [
    { path: PROGRAM, source: () => Promise.resolve(guestModule({ imports: [spawnImport] })) },
  ]
  await installPrograms(runtime, [defineProgramPackage({ name: "done", programs })])
  await runtime.spawn(PROGRAM, []).result
  const word = new Int32Array(new SharedArrayBuffer(4))
  // What runs after the wait can reach the memory it watches, as in the runtime's own loops.
  const loop = async () => {
    while (Atomics.load(word, 0) === 0) await atomicsWaitAsync(word, 0, 0).value
  }
  void loop()
  return errors
}

const PAGES = 3
/** The `Object` constructor of each page that is gone. A page holds its own for as long as it lives. */
const gone: WeakRef<object>[] = []

/** Runs `startIdlePage` in the frame's own realm. */
function startIn(frame: HTMLIFrameElement): Promise<readonly string[]> {
  const page = frame.contentDocument!
  const script = page.createElement("script")
  script.type = "module"
  script.textContent = `
    import { startIdlePage } from "${import.meta.url}"
    startIdlePage().then((errors) => parent.postMessage(errors), (error) => parent.postMessage([String(error)]))
  `
  const started = Promise.withResolvers<readonly string[]>()
  addEventListener("message", ({ data }) => started.resolve(data), { once: true })
  page.head.append(script)
  return started.promise
}

/** @browserEntry Opens and leaves a few pages that ran a program. Resolves to what went wrong. */
export async function leaveIdlePages(): Promise<readonly string[]> {
  const errors: string[] = []
  for (let index = 0; index < PAGES; index++) {
    const frame = document.createElement("iframe")
    frame.src = "/"
    const loaded = new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }))
    document.body.append(frame)
    await loaded
    errors.push(...(await startIn(frame)))
    const realm = frame.contentWindow as Window & typeof globalThis
    gone.push(new WeakRef(realm.Object))
    frame.remove()
  }
  return errors
}

/** @browserEntry How many of those pages are still in memory. */
export const pagesAlive = (): number => gone.filter((page) => page.deref() !== undefined).length
