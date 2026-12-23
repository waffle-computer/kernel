/** One step of a start more each time, so that the difference shows what a step costs a page: memory, time, bytes. */
import { kernelLayout, newMemory } from "../../combined/kernel/memory.ts"
import { Runtime } from "../runtime.ts"
import { EXTERNAL } from "./guest.ts"
import packed from "packed-programs"

export const Part = {
  /** The page's own code and nothing else. */
  PAGE: "page",
  /** Two Workers with an empty script. */
  WORKERS: "workers",
  /** Our two Workers with their code, before anybody tells them anything. */
  CODE: "code",
  /** The same with the shared memory. */
  MEMORY: "memory",
  /** The same with every page of that memory written once. */
  TOUCHED: "touched",
  /** The same as `memory` with a compiled shell. */
  SHELL: "shell",
  /** The whole start, until the shell has printed something. */
  START: "start",
  CLEAR: "clear",
  /** Twenty programs, one after the other. */
  TWENTY: "twenty",
} as const
type Part = (typeof Part)[keyof typeof Part]

const PAGE_BYTES = 4096
const TWENTY = 20
/** Whatever a step makes has to stay. */
const kept: unknown[] = []

/** Resolves once the Worker's script has run. */
function worker(script: string): Promise<void> {
  const made = new Worker(URL.createObjectURL(new Blob([script + "postMessage(1)"], { type: "text/javascript" })), { type: "module" })
  kept.push(made)
  return new Promise((resolve, reject) => {
    made.onmessage = () => resolve()
    made.onerror = ({ message }) => reject(new Error(`${script}: ${message}`))
  })
}
function makeMemory(write: boolean): void {
  const memory = new Uint8Array(newMemory(kernelLayout()))
  kept.push(memory)
  for (let at = 0; write && at < memory.length; at += PAGE_BYTES) memory[at] = 1
}
const ours = (): Promise<unknown> => Promise.all(["worker.js", "disk.js"].map((name) => worker(`import "${location.origin}/start/${name}";`)))

const STEPS: Readonly<Record<Part, () => unknown>> = {
  [Part.PAGE]: () => {},
  [Part.WORKERS]: () => Promise.all([worker(""), worker("")]),
  [Part.CODE]: ours,
  [Part.MEMORY]: () => {
    makeMemory(false)
    return ours()
  },
  [Part.TOUCHED]: () => {
    makeMemory(true)
    return ours()
  },
  [Part.SHELL]: async () => {
    makeMemory(false)
    const [module] = await Promise.all([WebAssembly.compileStreaming(fetch("/start/dash.wasm")), ours()])
    kept.push(module)
  },
  [Part.START]: () => start("echo READY"),
  [Part.CLEAR]: () => start(EXTERNAL),
  [Part.TWENTY]: () => start(Array(TWENTY).fill("clear").join("; ")),
}
async function start(script: string): Promise<void> {
  const runtime = new Runtime({ programs: packed, base: "/start/", volume: "parts" })
  kept.push(runtime)
  const { status, err } = await runtime.sh(["-c", script])
  if (status !== 0) throw new Error(`dash ended ${status}: ${err}`)
}

const query = new URLSearchParams(location.search)
const run = query.get("run")
const post = (path: string, body: unknown): Promise<unknown> => fetch(path, { method: "POST", body: JSON.stringify(body) })
const started = performance.now()
Promise.resolve(STEPS[query.get("part") as Part]()).then(
  () => post("/booted", { run, ms: performance.now() - started }),
  (error: unknown) => post("/booted", { run, error: String(error) }),
)
