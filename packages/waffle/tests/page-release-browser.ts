import { atomicsWaitAsync } from "../proc/intrinsics.js"
import { PipeController } from "../proc/pipes.js"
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

async function openFrame(): Promise<HTMLIFrameElement> {
  const frame = document.createElement("iframe")
  frame.src = "/"
  const loaded = new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }))
  document.body.append(frame)
  await loaded
  return frame
}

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
    const frame = await openFrame()
    errors.push(...(await startIn(frame)))
    const realm = frame.contentWindow as Window & typeof globalThis
    gone.push(new WeakRef(realm.Object))
    frame.remove()
  }
  return errors
}

/** @browserEntry How many of those pages are still in memory. */
export const pagesAlive = (): number => gone.filter((page) => page.deref() !== undefined).length

/** Waits on a fresh word, and fails at once when nothing really waits there. */
async function expectWorkingWait(after: string): Promise<void> {
  const word = new Int32Array(new SharedArrayBuffer(4))
  const waiting = atomicsWaitAsync(word, 0, 0)
  if (Atomics.notify(word, 0) !== 1) throw new Error(`after ${after} a wait was not begun`)
  await waiting.value
}

/**
 * @browserEntry A `pagehide` that a script made ends no wait: neither one that bubbles up from an
 * element nor one sent to the window. A pipe goes on working.
 */
export async function scriptedPageHides(): Promise<readonly string[]> {
  const element = document.body.appendChild(document.createElement("div"))
  const bubbles = { bubbles: true }
  const events: readonly (readonly [string, EventTarget, Event])[] = [
    ["an element's own event", element, new CustomEvent("pagehide", bubbles)],
    ["an element's page event", element, new PageTransitionEvent("pagehide", bubbles)],
    ["an event sent to the window", window, new PageTransitionEvent("pagehide")],
  ]
  for (const [name, target, event] of events) {
    const word = new Int32Array(new SharedArrayBuffer(4))
    const before = atomicsWaitAsync(word, 0, 0)
    target.dispatchEvent(event)
    if (Atomics.notify(word, 0) !== 1) throw new Error(`${name} ended a wait`)
    await before.value
    await expectWorkingWait(name)
    await expectWorkingPipe()
  }
  element.remove()
  return events.map(([name]) => name)
}

async function expectWorkingPipe(): Promise<void> {
  const pipe = new PipeController({ capacity: 8 })
  const reader = pipe.retain(1, "read")
  const writer = pipe.retain(2, "write")
  const readable = reader.waitReadable()
  writer.tryWrite([new Uint8Array(1)])
  await readable
  pipe.dispose()
}
