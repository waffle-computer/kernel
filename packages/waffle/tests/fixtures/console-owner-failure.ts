import { createRuntime } from "../../index.js"
import { OwnerControlType, OwnerPageType } from "../../proc/owner/message-types.js"
import type { OwnerControlMessage, OwnerPageMessage } from "../../proc/owner/service.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { FAILURE, type reported } from "./console-owner-failure-report.js"
import { consoleWriterWat, DONE_FILE, Ending, QUEUE } from "./console-writer.js"
import { compileWat } from "./preview1-runtime.js"

// The host reads the console while the system stops, and the process owner fails right after that
// read, before the stop ends the terminals. Prints what each promise then reports.

const INIT = "/sbin/init"

/** The process owner's Worker, which reports an error of its own right after a read it was sent. */
class FailingOnRead extends Worker {
  #onRead: (() => void) | undefined

  constructor() {
    super(new URL("../../browser/process-owner-worker.ts", import.meta.url))
  }

  failOnNextRead(message: string): void {
    this.#onRead = () => this.onerror?.(new ErrorEvent("error", { message }))
  }

  override postMessage(
    message: OwnerControlMessage,
    transfer?: Transferable[] | StructuredSerializeOptions,
  ): void {
    if (Array.isArray(transfer)) super.postMessage(message, transfer)
    else super.postMessage(message, transfer)
    if (message.type !== OwnerControlType.HOST_TTY_READ) return
    const onRead = this.#onRead
    this.#onRead = undefined
    // After the page has taken note of the read.
    if (onRead) queueMicrotask(onRead)
  }
}

const reason = (work: Promise<unknown>) =>
  work.then(
    (value) => `settled with ${JSON.stringify(value)}`,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )

let owner: FailingOnRead | undefined
const runtime = createRuntime({
  filesystem: { storage: "memory" },
  workers: { processOwner: () => (owner = new FailingOnRead()) },
})
const source = await compileWat("console-writer", consoleWriterWat(QUEUE, Ending.STAY))
const programs = [{ path: INIT, source: async () => source }]
await installPrograms(runtime, [defineProgramPackage({ name: "console-writer", programs })])
const booted = await runtime.boot(INIT)
const terminal = booted.openTerminal()
await terminal.ready
while (!(await runtime.filesystem.readFile(`/${DONE_FILE}`))) await Bun.sleep(1)

const reader = booted.console.output.getReader()
const read = Promise.withResolvers<unknown>()
// The page's own handler came first, so its shutdown is under way and no drain has begun. A read
// that fails now was not part of the drain, which would end the stream without an error.
owner!.addEventListener("message", ({ data }: MessageEvent<OwnerPageMessage>) => {
  if (data.type !== OwnerPageType.BOOT_TRANSITION) return
  owner!.failOnNextRead(FAILURE)
  read.resolve(reader.read())
})
const forceStop = reason(booted.forceStop())
const report: typeof reported = {
  read: await reason(read.promise),
  forceStop: await forceStop,
  result: await reason(booted.result),
  secondTerminalBytes: (await new Response(terminal.output).bytes()).length,
  closedAgain: (
    await Promise.allSettled([booted.console.closeAndDrain(), terminal.closeAndDrain()])
  ).map(({ status }) => status),
}
console.log(JSON.stringify(report))
process.exit(0)
