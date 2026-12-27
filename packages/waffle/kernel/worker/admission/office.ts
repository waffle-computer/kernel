import { createModuleWorker, type WorkerSource } from "../../../browser/worker/source.ts"
import type { FromAdmission, ToAdmission } from "../messages.ts"
import type { Admission } from "../compile.ts"
import type { Prepared } from "../first-memory.ts"
import { ownScript } from "../script/own.ts"
import { reasonOf } from "../script/error.ts"

/** The Worker is ended when nobody asked it for this long. */
const IDLE_MS = 5000
const GONE = "nobody waits for the program any more"

interface Question extends ToAdmission {
  readonly answer: PromiseWithResolvers<Prepared>
}
/** Sends large programs to a Worker of its own, which is there only while there are some, and gets one at a time. */
export class AdmissionOffice {
  private worker: Worker | undefined
  /** The Worker has the first one. */
  private readonly asked: Question[] = []
  private idle: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly source: WorkerSource) {}

  /** `source` is gone afterwards. The signal says that nobody wants the answer any more. */
  prepare(
    source: Uint8Array<ArrayBuffer>,
    checked: boolean,
    signal?: AbortSignal,
  ): Promise<Prepared> {
    // The signal has come before the question, and doesn't come again.
    if (signal?.aborted) return Promise.reject(new Error(GONE))
    const question = { source, checked, answer: Promise.withResolvers<Prepared>() }
    signal?.addEventListener("abort", () => this.withdraw(question), { once: true })
    if (this.asked.push(question) === 1) this.next()
    return question.answer.promise
  }
  private next(): void {
    clearTimeout(this.idle)
    const [first] = this.asked
    if (!first) {
      this.idle = setTimeout(() => this.close(), IDLE_MS)
      return
    }
    const { source, checked } = first
    try {
      this.worker ??= this.open()
      this.worker.postMessage({ source, checked } satisfies ToAdmission, [source.buffer])
    } catch (error) {
      this.fail(error as Error)
    }
  }
  private fail(error: Error): void {
    this.asked.shift()!.answer.reject(error)
    this.next()
  }
  /** One that is at work on it may never come back, and others wait behind it. */
  private withdraw(question: Question): void {
    const at = this.asked.indexOf(question)
    if (at < 0) return
    const gone = new Error(GONE)
    if (at === 0) {
      this.close()
      return this.fail(gone)
    }
    this.asked.splice(at, 1)
    question.answer.reject(gone)
  }

  private open(): Worker {
    const worker = createModuleWorker(this.source)
    worker.onmessage = ({ data }: MessageEvent<FromAdmission>) => {
      if (this.worker !== worker) return
      if (!("prepared" in data))
        return this.fail(
          data.isWrong ? new WebAssembly.CompileError(data.refused) : new Error(data.refused),
        )
      this.asked.shift()!.answer.resolve(data.prepared)
      this.next()
    }
    worker.onerror = (event) => {
      if (this.worker !== worker) return
      this.close()
      if (this.asked.length > 0)
        this.fail(new Error(`admission Worker: ${reasonOf(this.source, event)}`))
    }
    return worker
  }
  private close(): void {
    this.worker?.terminate()
    this.worker = undefined
  }
}

const bundled = ownScript(
  () => new Worker(new URL("./worker.ts", import.meta.url), { type: "module" }),
)
/** For a Worker of the page. Each part is loaded with the first program that needs it. */
export function admissionBy(source: WorkerSource = bundled): Admission {
  const office = new AdmissionOffice(source)
  return {
    admitter: async () => (await import("./admit.ts")).admit,
    away: (program, checked, signal) => office.prepare(program, checked, signal),
  }
}
