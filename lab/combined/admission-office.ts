import type { FromAdmission, ToAdmission } from "./admission-worker.ts"
import type { Admission } from "./compile.ts"
import type { Prepared } from "./prepare.ts"

/** The Worker is ended when nobody asked it for this long. */
const IDLE_MS = 5000

/** Sends large programs to a Worker of its own, which is there only while there are some. */
export class AdmissionOffice {
  private worker: Worker | undefined
  /** Who waits for an answer. They come in the order of the questions. */
  private readonly asked: PromiseWithResolvers<Prepared>[] = []
  private idle: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly start = (): Worker => new Worker("/admission-worker.js", { type: "module" })) {}

  /** `source` is gone afterwards. */
  prepare(source: Uint8Array<ArrayBuffer>, checked: boolean): Promise<Prepared> {
    clearTimeout(this.idle)
    const answer = Promise.withResolvers<Prepared>()
    this.asked.push(answer)
    this.worker ??= this.open()
    this.worker.postMessage({ source, checked } satisfies ToAdmission, [source.buffer])
    return answer.promise
  }

  private open(): Worker {
    const worker = this.start()
    worker.onmessage = ({ data }: MessageEvent<FromAdmission>) => {
      const answer = this.asked.shift()!
      if ("prepared" in data) answer.resolve(data.prepared)
      else answer.reject(new WebAssembly.CompileError(data.refused))
      if (this.asked.length === 0) this.idle = setTimeout(() => this.close(), IDLE_MS)
    }
    worker.onerror = () => {
      this.close()
      for (const { reject } of this.asked.splice(0)) reject(new Error("no memory to prepare the program"))
    }
    return worker
  }
  private close(): void {
    this.worker?.terminate()
    this.worker = undefined
  }
}

const office = new AdmissionOffice()
/** For a Worker of the page. Each part is loaded with the first program that needs it. */
export const admission: Admission = {
  admitter: async () => (await import("../../packages/waffle/interrupt/rewriter-internal.ts")).rewriteInterruptsOwned,
  away: (source, checked) => office.prepare(source, checked),
}
