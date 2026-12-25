/**
 * The first module of each thread. The kernel's Workers are written for browsers, so this gives the thread what a browser's Worker
 * has and they use, and then loads the one that is wanted. The page's own globals stay as the host has made them.
 */
import { parentPort, workerData } from "node:worker_threads"
import { Handler } from "./handler.ts"
import { locksFrom } from "./locks.ts"
import { askOver, type FromThread, type ThreadSetup } from "./messages.ts"
import { placeOf } from "./places.ts"
import { HostWorker } from "./thread.ts"

/** As a browser makes them. */
class UncaughtError extends Event {
  readonly message: string
  constructor(readonly error: unknown) {
    super("error", { cancelable: true })
    this.message = String(error)
  }
}
class UnhandledRejection extends Event {
  constructor(readonly reason: unknown) {
    super("unhandledrejection", { cancelable: true })
  }
}

const page = parentPort!
const { entry, control } = workerData as ThreadSetup
const events = new EventTarget()
const onMessage = new Handler<MessageEvent>(events, "message")
const ask = askOver(control)
// The page ends this thread. Until then its own port keeps it alive.
control.unref()

/** To the page, unless somebody here says that it is no error. */
function reportError(error: unknown): void {
  if (!events.dispatchEvent(new UncaughtError(error))) return
  control.postMessage({ uncaught: String(error) } satisfies FromThread)
}
function reject(reason: unknown): void {
  if (events.dispatchEvent(new UnhandledRejection(reason))) reportError(reason)
}

/** What comes while the module is still loading waits for its listeners. */
let early: MessageEvent[] | undefined = []
const hear = (type: string) => (data: unknown) => {
  const event = new MessageEvent(type, { data })
  if (early) early.push(event)
  else events.dispatchEvent(event)
}
page.on("message", hear("message"))
page.on("messageerror", hear("messageerror"))
process.on("uncaughtException", reportError)
process.on("unhandledRejection", reject)

const own = (value: unknown): PropertyDescriptor => ({ value, configurable: true, writable: true })
Object.defineProperties(globalThis, {
  postMessage: own((message: unknown, transfer?: Parameters<typeof page.postMessage>[1]) =>
    page.postMessage(message, transfer),
  ),
  onmessage: {
    get: () => onMessage.get(),
    set(listener: ((event: MessageEvent) => unknown) | null) {
      onMessage.set(listener)
    },
    configurable: true,
  },
  addEventListener: own(events.addEventListener.bind(events)),
  removeEventListener: own(events.removeEventListener.bind(events)),
  reportError: own(reportError),
  Worker: own(
    class extends HostWorker {
      constructor(script: string | URL) {
        super(placeOf(script), ask)
      }
    },
  ),
})
Object.defineProperty(navigator, "locks", own(locksFrom(ask)))

await import(entry).catch(reportError)
for (const event of early) events.dispatchEvent(event)
early = undefined
