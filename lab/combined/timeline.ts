/** Everything that the kernel does for one command of a shell script, with times. Only to look at: the notes cost time themselves. */
import { type Runner, sh } from "./driver.ts"
import type { Host } from "./host.ts"

export interface Event {
  readonly what: string
  /** From the shell's first mark. */
  readonly from: number
  readonly ms: number
  readonly depth: number
}
const MARK = "MARK"
const events: { what: string; from: number; ms: number; depth: number }[] = []
let depth = 0
function noted<T>(what: string, work: () => T): T {
  const event = { what, from: performance.now(), ms: 0, depth: depth++ }
  events.push(event)
  try {
    return work()
  } finally {
    depth--
    event.ms = performance.now() - event.from
  }
}
function watch(target: object, name: string): void {
  for (let from = Object.getPrototypeOf(target) as object; from !== Object.prototype; from = Object.getPrototypeOf(from) as object) {
    for (const [key, { value }] of Object.entries(Object.getOwnPropertyDescriptors(from))) {
      if (typeof value !== "function" || key === "constructor" || Object.hasOwn(target, key)) continue
      const call = value as (...args: unknown[]) => unknown
      Object.defineProperty(target, key, { configurable: true, writable: true, value: (...args: unknown[]) => noted(`${name}.${key}`, () => call.apply(target, args)) })
    }
  }
}
/** What happens from one mark to the next while `command` runs between them for the first time, and then for the second. */
export async function timeline(host: Host & Runner, command: string): Promise<readonly (readonly Event[])[]> {
  watch(host, "host")
  watch(host.kernel, "kernel")
  watch(host.files, "files")
  watch(host.slots, "slots")
  const { compile, Module, Instance } = WebAssembly
  Object.assign(WebAssembly, { compile: (source: Uint8Array<ArrayBuffer>) => noted("compile", () => compile(source)).finally(() => noted("compiled", () => {})) })
  WebAssembly.Module = new Proxy(Module, { construct: (target, args: [Uint8Array<ArrayBuffer>]) => noted("Module", () => new target(...args)) })
  WebAssembly.Instance = new Proxy(Instance, { construct: (target, args: [WebAssembly.Module]) => noted("Instance", () => new target(...args)) })
  const marks: number[] = []
  const onOutput = (bytes: Uint8Array): void => {
    for (const _ of new TextDecoder().decode(bytes).matchAll(new RegExp(MARK, "g"))) marks.push(performance.now())
  }
  await sh(host, `cat /dev/null; cat /dev/null; cat /dev/null; echo ${MARK}; ${command}; echo ${MARK}; ${command}; echo ${MARK}`, { stdout: onOutput, atOnce: true })
  return marks.slice(1).map((end, i) => events.filter(({ from }) => from >= marks[i]! && from <= end).map((event) => ({ ...event, from: event.from - marks[i]! })).concat({ what: "end", from: end - marks[i]!, ms: 0, depth: 0 }))
}
