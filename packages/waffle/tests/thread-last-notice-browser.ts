import { WorkerMessageType } from "../browser/worker/message-types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

const PROGRAM = "/bin/last-pipe"

interface LastPipeGuest {
  readonly bytes: Uint8Array<ArrayBuffer>
  /** The word main waits on before it starts the thread. */
  readonly go: number
  /** Where the program keeps the errno of each of its calls on the pipe. */
  readonly answers: readonly number[]
}

interface LastNoticeOutcome {
  /** The browser dropped a message of the thread that the page had yet to read. */
  readonly dropped: boolean
  /** How many of the thread's messages the page read after the thread's end. */
  readonly read: number
  readonly answers: readonly number[]
  readonly errors: readonly string[]
  readonly exit: unknown
}

/**
 * @browserEntry Runs a program whose thread makes a pipe and returns. The page leaves the thread's
 * attachment port unread until the Worker's proof of the thread's end has arrived, as a page that
 * was busy all that time would.
 */
export async function readLastNoticeLate(guest: LastPipeGuest): Promise<LastNoticeOutcome> {
  const images = new ThreadImageWorkers()
  const errors: string[] = []
  const { port1: unread, port2: threadPort } = new MessageChannel()
  const dropped = Promise.withResolvers<true>()
  // A listener doesn't start the port. In Chromium, setting `onmessageerror` does.
  unread.addEventListener("messageerror", () => dropped.resolve(true))
  let read = 0
  let runtimePort: MessagePort | undefined
  images.interceptAttachments = (port) => {
    runtimePort = port
    return threadPort
  }
  images.hold = (message) => {
    const { type } = message as { type?: unknown }
    if (type !== WorkerMessageType.THREAD_ENDED) return undefined
    // Setting the handler starts the port: nothing on it was read before.
    unread.onmessage = ({ data }) => {
      read++
      runtimePort!.postMessage(data)
    }
    return undefined
  }
  const restore = images.install()
  const runtime = createThreadRuntime(false, errors)
  try {
    const programs = [{ path: PROGRAM, source: async () => guest.bytes }]
    await installPrograms(runtime, [defineProgramPackage({ name: "last-pipe", programs })])
    const memory = Promise.withResolvers<void>()
    images.onMemory = () => queueMicrotask(memory.resolve)
    const command = runtime.spawn(PROGRAM)
    await memory.promise
    images.signal(guest.go)
    const result = await Promise.race([command.result, dropped.promise])
    if (result === true) return { dropped: true, read, answers: [], errors, exit: undefined }
    const answers = guest.answers.map((address) => images.word(address))
    return { dropped: false, read, answers, errors, exit: result.exit }
  } finally {
    unread.close()
    await runtime.dispose().finally(restore)
  }
}
