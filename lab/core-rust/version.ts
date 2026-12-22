/**
 * The Rust module as a version of the five calls for the contract test, which has no programs. Programs get it from
 * `RustCore.beside`, where nothing is between them and the part beside them.
 */
import type { CombinedCalls } from "../combined/calls.ts"
import { type Caller, type FiveCalls, general, type Version } from "../combined/core/five.ts"
import { buildOf, Core, MODULES, RustCore } from "./core.ts"

/** The imports that a program would have, by the names of the contract. */
const IMPORTS = {
  open: ["runtime_fs", "path_open_mode"],
  dup: ["runtime_proc", "fd_dup"],
  close: ["wasi_snapshot_preview1", "fd_close"],
  stat: ["runtime_fs", "path_filestat_ext"],
  mask: ["runtime_proc", "signal_mask"],
} as const satisfies Record<keyof FiveCalls, readonly [string, string]>
type Call = (...args: unknown[]) => number
const names = Object.keys(IMPORTS) as (keyof FiveCalls)[]

/** From the server in a browser, and from the disk in Bun. */
const bytesOf = async (path: string): Promise<BufferSource> =>
  typeof location === "undefined" ? Bun.file(`${import.meta.dir}/out/${path}`).bytes() : (await fetch(`/core/${path}`)).arrayBuffer()

export interface RustVersion extends Version {
  /** Calls that were answered without JavaScript since the start, in the build for tests. */
  taken(): number
}
export function rustVersion(core: Core): RustVersion {
  let modules: readonly WebAssembly.Module[] = []
  const started: RustCore[] = []
  return {
    name: core,
    async load() {
      modules = await Promise.all(MODULES.map(async (name) => WebAssembly.compile(await bytesOf(`${buildOf(core)}/${name}.wasm`))))
    },
    taken: () => started.reduce((sum, { taken }) => sum + taken, 0),
    start(calls: CombinedCalls, step?: () => void) {
      const [kernel, bridge] = modules as [WebAssembly.Module, WebAssembly.Module]
      const rust = new RustCore({ kernel, bridge, tables: calls.kernel.memory }, calls.kernel.worker)
      rust.onStep = step
      started.push(rust)
      const slow = general.start(calls, step)
      return (caller: Caller): FiveCalls => {
        const others = slow(caller)
        const imports: Record<string, Record<string, WebAssembly.ImportValue>> = { runtime_fs: {}, runtime_proc: {}, wasi_snapshot_preview1: {} }
        for (const name of names) imports[IMPORTS[name][0]]![IMPORTS[name][1]] = others[name] as WebAssembly.ImportValue
        const beside = rust.beside(caller.guest.memory, imports)
        const through = (name: keyof FiveCalls): Call => {
          const call = imports[IMPORTS[name][0]]![IMPORTS[name][1]] as unknown as Call
          return (...args) => {
            beside.enter(caller.seat.proc.slot)
            return call(...args)
          }
        }
        return Object.fromEntries(names.map((name) => [name, through(name)])) as unknown as FiveCalls
      }
    },
  }
}
export const rust = rustVersion(Core.RUST)
export const rustChecked = rustVersion(Core.CHECKED)
