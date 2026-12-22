/** The one-Worker prototype, behind the interface that every measured system has. */
import { CaseId } from "../../lib/cases.ts"
import { type GuestAdapter, runOne } from "../suite.ts"
import { inputFiles } from "./inputs.ts"

const DIR = "/work"
interface Reply {
  readonly id: number
  readonly value?: unknown
  readonly error?: string
  readonly text?: string
}
interface Waiting {
  readonly resolve: (value: never) => void
  readonly reject: (error: Error) => void
  readonly onText?: (text: string) => void
}

class Remote {
  private readonly worker = new Worker("/home-worker.js", { type: "module" })
  private readonly waiting = new Map<number, Waiting>()
  private nextId = 0
  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<Reply>) => this.receive(data)
    this.worker.onerror = (event) => {
      for (const { reject } of this.waiting.values()) reject(new Error(event.message))
    }
  }
  private receive({ id, value, error, text }: Reply): void {
    const waiting = this.waiting.get(id)!
    if (text !== undefined) return waiting.onText?.(text)
    this.waiting.delete(id)
    if (error === undefined) waiting.resolve(value as never)
    else waiting.reject(new Error(error))
  }
  call<T>(op: string, args: readonly unknown[], onText?: (text: string) => void): Promise<T> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, onText })
      this.worker.postMessage({ id, op, args })
    })
  }
  stop(): void {
    this.worker.terminate()
  }
}

export function createAdapter(query: URLSearchParams): GuestAdapter {
  const borrow = query.get("borrow") !== "0"
  const meta: Record<string, unknown> = { storage: "memory", shell: "dash", cpus: "one Worker for everything", borrow }
  const remote = new Remote()
  const guest: GuestAdapter = {
    meta,
    async boot() {
      await remote.call("boot", [{ borrow, pooled: true, meteredCalls: 256 }])
      const { out } = await remote.call<{ out: string }>("sh", ["echo READY"])
      if (out !== "READY\n") throw new Error(`dash printed ${JSON.stringify(out)}`)
    },
    async prepare(note = () => {}) {
      note("input files")
      await remote.call("install", [(await inputFiles()).map(({ rel, bytes }) => ({ path: `${DIR}/${rel}`, bytes }))])
      note("first commands")
      await remote.call("sh", ["sha256sum /dev/null; :"])
      note("input check")
      meta.check = (await runOne(guest, CaseId.CHECK)).result
    },
    async start(caseId, id, onText) {
      let text = ""
      const { status, err } = await remote.call<{ status: number; err: string }>("stream", [[`${DIR}/b.sh`, caseId, String(id)], DIR], (more) => onText((text += more)))
      if (status !== 0) throw new Error(`dash ended ${status}: ${err}`)
    },
    async dispose() {
      remote.stop()
    },
  }
  return guest
}
