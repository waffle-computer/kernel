/** What a Worker does during the first line that somebody types, step by step. Only for a measurement: it stands in front of the engine's functions. */
import type { Runner } from "../combined/driver.ts"
import type { Host } from "../combined/host.ts"
import type { Program } from "../combined/program.ts"
import { prompts } from "../combined/prompt.ts"

export interface Mark {
  readonly what: string
  /** Milliseconds since the line was typed. */
  readonly from: number
  readonly ms: number
}
export interface Marked {
  /** When the line was typed, in milliseconds since 1970. */
  readonly typed: number
  readonly linesMs: readonly number[]
  readonly marks: readonly Mark[]
  /** Memories of Wasm that this Worker has made up to the line, and during it. */
  readonly memories: readonly [before: number, during: number]
}

const marks: { what: string; from: number; ms: number }[] = []
function timed<T>(what: string, work: () => T): T {
  const from = performance.now()
  try {
    return work()
  } finally {
    marks.push({ what, from, ms: performance.now() - from })
  }
}
const PARTS = { bridge: "path_filestat_ext", kernel: "take_bytes", program: "_start" } as const
/** What a module is, by what it exports. */
function kindOf(module: WebAssembly.Module): string {
  const names = WebAssembly.Module.exports(module).map(({ name }) => name)
  return Object.entries(PARTS).find(([, name]) => names.includes(name))?.[0] ?? "wrapper"
}
function watch(): void {
  const { Instance, Module, Memory, compile } = WebAssembly
  const kinds = new WeakMap<WebAssembly.Module, string>()
  const known = (module: WebAssembly.Module): string => {
    const kind = kinds.get(module) ?? kindOf(module)
    kinds.set(module, kind)
    return kind
  }
  const statics = Module
  WebAssembly.Instance = new Proxy(Instance, {
    construct(target, args: [WebAssembly.Module, WebAssembly.Imports]) {
      const kind = known(args[0])
      return timed(`instance of ${kind}`, () => new target(...args))
    },
  })
  WebAssembly.Module = new Proxy(statics, { construct: (target, args: [BufferSource]) => timed("compile now", () => new target(...args)) })
  WebAssembly.Memory = new Proxy(Memory, { construct: (target, args: [WebAssembly.MemoryDescriptor]) => timed("memory", () => new target(...args)) })
  WebAssembly.compile = (async (source: BufferSource) => {
    const from = performance.now()
    const module = await compile(source)
    marks.push({ what: "compile", from, ms: performance.now() - from })
    return module
  }) as typeof compile
}
/** The host's own steps. A measurement may look behind `private`. */
interface Steps {
  make(program: Program): unknown
  launch(...args: unknown[]): { start: () => unknown } | undefined
  runOne(...args: unknown[]): unknown
  left(...args: unknown[]): unknown
}
function watchHost(host: Host): void {
  const steps = host as unknown as Steps
  const { make, launch, runOne, left } = steps
  steps.make = (program) => timed(`make ${program.name}`, () => make.call(host, program))
  steps.launch = (...args) => timed("launch", () => launch.apply(host, args))
  steps.runOne = (...args) => timed("run", () => runOne.apply(host, args))
  steps.left = (...args) => timed("left", () => left.apply(host, args))
  const { core } = host
  if (!core) return
  const { beside, fork, end } = core
  core.beside = (...args) => timed("beside", () => beside.apply(core, args))
  core.fork = (...args) => timed("fork", () => fork.apply(core, args))
  core.end = (...args) => timed("end", () => end.apply(core, args))
}
const REST_MS = 300
export async function firstMarks(host: Host & Runner, line: string): Promise<Marked> {
  watch()
  watchHost(host)
  let typed = 0
  let before = 0
  const count = (): number => marks.filter(({ what }) => what === "memory").length
  const linesMs = await prompts(host, line, 2, REST_MS, async () => {
    before = count()
    marks.length = 0
    typed = performance.now() + REST_MS
  })
  const first = marks.filter(({ from }) => from < typed + linesMs[0]! + REST_MS / 2)
  return { typed: performance.timeOrigin + typed, linesMs, marks: first.map(({ what, from, ms }) => ({ what, from: from - typed, ms })), memories: [before, count()] }
}
