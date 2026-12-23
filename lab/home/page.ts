/** The page: owns the Worker and passes calls to it. */
interface Reply {
  readonly id: number
  readonly value?: unknown
  readonly error?: string
}
const worker = new Worker("/worker.js", { type: "module" })
const waiting = new Map<number, (reply: Reply) => void>()
let nextId = 0
worker.onmessage = ({ data }: MessageEvent<Reply>) => {
  waiting.get(data.id)!(data)
  waiting.delete(data.id)
}
worker.onerror = (event) => {
  for (const reply of waiting.values()) reply({ id: 0, error: event.message })
}
export function call(op: string, ...args: unknown[]): Promise<unknown> {
  const id = nextId++
  return new Promise((resolve, reject) => {
    waiting.set(id, ({ value, error }) => (error === undefined ? resolve(value) : reject(new Error(error))))
    worker.postMessage({ id, op, args })
  })
}
Object.assign(globalThis, { lab: call })
