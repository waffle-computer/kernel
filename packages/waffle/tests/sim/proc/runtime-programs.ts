import { join, relative } from "node:path"
import wabt from "wabt"
import { PREPARE_SLEEP_EXPORT, WasmSleepImport } from "../../../memory/wasm-format.js"
import { buildProgram, type Mutant, type Program, type StandIn } from "../simulator.ts"
import type * as runtimePage from "./runtime-page.ts"

const PACKAGE = join(import.meta.dir, "..", "..", "..")
const inPackage = (path: string) => join(PACKAGE, path)
const here = (name: string) => join(import.meta.dir, name)

/** The Workers that the runtime starts, by the names it gives them. */
export const WorkerName = {
  KERNEL: "waffle-fs",
  OWNER: "waffle-process-owner",
  PROGRAM: "waffle-preview1",
  NOTIFIER: "waffle-notify",
} as const
type WorkerName = (typeof WorkerName)[keyof typeof WorkerName]

interface WorkerSource {
  readonly id: string
  readonly entry: string
  /** The files that only this Worker loads of all that a mutant may change. */
  readonly files: readonly string[]
  readonly standIns?: readonly StandIn[]
}

const WORKERS: Readonly<Record<WorkerName, WorkerSource>> = {
  [WorkerName.KERNEL]: { id: "kernel", entry: "browser/fs-worker.ts", files: ["vfs/"] },
  [WorkerName.OWNER]: {
    id: "owner",
    entry: "browser/process-owner-worker.ts",
    files: ["browser/process-owner", "proc/owner/", "proc/tty/controller", "proc/tty/waiters"],
  },
  [WorkerName.PROGRAM]: {
    id: "program",
    entry: "browser/preview1-worker.ts",
    files: ["browser/preview1-worker.ts", "browser/worker/"],
    // The real one runs Wasm and blocks in its waits.
    standIns: [{ file: inPackage("browser/worker.ts"), by: here("program-worker.ts") }],
  },
  [WorkerName.NOTIFIER]: {
    id: "notifier",
    entry: "browser/notification-worker.ts",
    files: ["browser/notification-worker.ts"],
  },
}

/** Stands for the page in the search for a mutant's home. */
const PAGE = "page"

export interface WorkerProgram {
  readonly id: string
  readonly program: Program
}

export interface RuntimePrograms {
  readonly page: Program<typeof runtimePage>
  readonly workers: ReadonlyMap<string, WorkerProgram>
  /** The Wasm module of the program that the runtime starts. */
  readonly module: Uint8Array<ArrayBuffer>
  readonly fingerprint: string
}

/** A module with all that lets a program sleep. The model of a Worker runs none of it. */
async function sleeperModule(): Promise<Uint8Array<ArrayBuffer>> {
  const compiler = await wabt()
  const module = compiler.parseWat(
    "reader.wat",
    `(module
      (import "runtime_proc" "${WasmSleepImport.READ}" (func (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESERVE}" (func (param i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESUME}" (func (result i32)))
      (memory (export "memory") 2 4)
      (func (export "${PREPARE_SLEEP_EXPORT}") (param i32 i32 i32) (result i32) i32.const 0)
      (func (export "_start")))`,
  )
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}

function homeOf(mutant: Mutant | undefined): string | undefined {
  if (!mutant) return undefined
  const file = relative(PACKAGE, mutant.file)
  const isHome = ({ files }: WorkerSource) => files.some((part) => file.startsWith(part))
  return Object.entries(WORKERS).find(([, source]) => isHome(source))?.[0] ?? PAGE
}

/** The code of a whole runtime, with `mutant` in the one program it is meant for. */
export async function buildRuntime(mutant?: Mutant): Promise<RuntimePrograms> {
  const home = homeOf(mutant)
  const page = buildProgram<typeof runtimePage>(
    here("runtime-page.ts"),
    home === PAGE ? mutant : undefined,
    [{ file: inPackage("interrupt/wafflify.ts"), by: here("no-companion.ts") }],
  )
  const workers = Object.entries(WORKERS).map(async ([name, source]) => {
    const { id, entry, standIns } = source
    const own = home === name ? mutant : undefined
    const program = await buildProgram(inPackage(entry), own, standIns)
    return [name, { id, program }] as const
  })
  const built = await Promise.all(workers)
  const programs = [(await page).fingerprint].concat(
    built.map(([, { program }]) => program.fingerprint),
  )
  return {
    page: await page,
    workers: new Map(built),
    module: await sleeperModule(),
    fingerprint: programs.join("+"),
  }
}
