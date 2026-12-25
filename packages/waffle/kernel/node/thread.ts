/** A Worker as a browser has it, on a thread of Node or Bun. Both hosts have `node:worker_threads`, and its threads end the same way in both. */
import { MessageChannel, type MessagePort, Worker as Thread } from "node:worker_threads"
import { Handler } from "./handler.ts"
import type { Ask } from "./locks.ts"
import type { TableMessage } from "./folder/for-threads.ts"
import { type FromThread, Proxy, type ThreadSetup } from "./messages.ts"

const START = new URL("./entry.ts", import.meta.url)

/** A browser's event says no more either. */
class ThreadError extends Event {
  constructor(readonly message: string) {
    super("error", { cancelable: true })
  }
}
const transferOf = (
  given: readonly Transferable[] | StructuredSerializeOptions = [],
): readonly Transferable[] => ("transfer" in given ? (given.transfer ?? []) : (given as []))

export class HostWorker extends EventTarget implements Worker {
  /** Settled when the thread has ended, whoever ended it. It then changes no memory any more, and its locks are free. */
  readonly exited: Promise<void>
  private readonly thread: Thread
  private readonly onMessage = new Handler<MessageEvent>(this, "message")
  private readonly onMessageError = new Handler<MessageEvent>(this, "messageerror")
  private readonly onError = new Handler<ErrorEvent>(this, "error")
  /** Nothing is heard of it any more, also not what it has said before. */
  private isOver = false
  private hasExited = false
  private readonly folder: MessagePort

  constructor(
    entry: string | URL,
    ask: Ask,
    /** Asked before the thread is ended. Undefined says that this can be done at once, and otherwise it has to wait so long. */
    private readonly stop: () => Promise<void> | undefined = () => undefined,
  ) {
    super()
    const { port1: control, port2 } = new MessageChannel()
    const { port1: folder, port2: toFolder } = new MessageChannel()
    const workerData: ThreadSetup = { entry: String(entry), control: port2, folder: toFolder }
    this.thread = new Thread(START, {
      workerData,
      transferList: [port2, toFolder],
      // The flags of the process are not for these modules. With `--input-type` a thread would not even start.
      execArgv: [],
      // Files of the computer that this one has opened are open for the others too.
      trackUnmanagedFds: false,
    })
    this.folder = folder
    folder.unref()
    const locks = new Proxy(ask, (answer) => control.postMessage(answer))
    control.on("message", (message: FromThread) =>
      "uncaught" in message ? this.fail(message.uncaught) : locks.hear(message),
    )
    // The thread keeps the process alive. This must not do so after it.
    control.unref()
    this.thread.on("message", (data: unknown) => this.tell("message", data))
    this.thread.on("messageerror", (data: unknown) => this.tell("messageerror", data))
    this.thread.on("error", (error) => this.fail(String(error)))
    this.exited = new Promise((resolve) =>
      this.thread.once("exit", (code) => {
        const hadLocks = locks.endAll()
        control.close()
        folder.close()
        // The kernel sees the end of a Worker by its lock, as in a browser. Of a thread without one nobody else would tell.
        if (!hadLocks) this.fail(`the thread has ended with status ${code}`)
        this.isOver = true
        this.hasExited = true
        resolve()
      }),
    )
  }
  postMessage(
    message: unknown,
    given?: readonly Transferable[] | StructuredSerializeOptions,
  ): void {
    this.thread.postMessage(message, transferOf(given) as Parameters<Thread["postMessage"]>[1])
  }
  terminate(): void {
    // Another thread can have what this one had by now, and would be told to stop.
    if (this.hasExited) return
    this.isOver = true
    const isOut = this.stop()
    if (isOut) void isOut.then(() => this.thread.terminate())
    else void this.thread.terminate()
  }
  tellOfFolder(message: TableMessage): void {
    this.folder.postMessage(message)
  }

  get onmessage(): Worker["onmessage"] {
    return this.onMessage.get()
  }
  set onmessage(listener: ((event: MessageEvent) => unknown) | null) {
    this.onMessage.set(listener)
  }
  get onmessageerror(): Worker["onmessageerror"] {
    return this.onMessageError.get()
  }
  set onmessageerror(listener: ((event: MessageEvent) => unknown) | null) {
    this.onMessageError.set(listener)
  }
  get onerror(): Worker["onerror"] {
    return this.onError.get()
  }
  set onerror(listener: ((event: ErrorEvent) => unknown) | null) {
    this.onError.set(listener)
  }

  private tell(type: string, data: unknown): void {
    if (!this.isOver) this.dispatchEvent(new MessageEvent(type, { data }))
  }
  private fail(message: string): void {
    if (!this.isOver) this.dispatchEvent(new ThreadError(message))
  }
}
