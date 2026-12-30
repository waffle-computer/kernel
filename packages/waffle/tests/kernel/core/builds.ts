/**
 * The versions of the core that a test can choose, and where `scripts/build-kernel.ts` puts those in Rust. Nothing here reads a
 * variable or a file, because pages load it too.
 */
import type { CoreModules, BytesOf } from "../core.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { CORE_FILE, LANES_FILE, wordsOf } from "../../../kernel/core/source.ts"
import { loadModules, modulesFrom } from "../../../kernel/core/load.ts"
import type { Areas, Tables } from "../../../kernel/core/tables.ts"

/**
 * For the libraries a compiled module has no members, so the bytes of a file could stand in its place. This is in every engine, and
 * bytes have another text there. Only types: nothing of it runs, and an app that uses the package doesn't get it.
 */
declare global {
  namespace WebAssembly {
    interface Module {
      readonly [Symbol.toStringTag]: "WebAssembly.Module"
    }
  }
}
export const Core = {
  TYPESCRIPT: "typescript",
  RUST: "rust",
  /** The same module with a call to JavaScript before every store and atomic access, see `checked.ts`. */
  CHECKED: "rust-checked",
  /** And before every plain load too. */
  LOADS: "rust-loads",
} as const
export type Core = (typeof Core)[keyof typeof Core]
/** Without a name it is the core that everybody gets. */
export function coreNamed(name: string = Core.RUST): Core {
  const core = Object.values(Core).find((core) => core === name)
  if (!core) throw new Error(`no core is called ${name}`)
  return core
}
export type InRust = Exclude<Core, typeof Core.TYPESCRIPT>
/** The same for a file that only builds in Rust can run. */
export function rustNamed(name?: string): InRust {
  const core = coreNamed(name)
  if (core === Core.TYPESCRIPT) throw new Error("missing test core")
  return core
}
const FOLDERS: Readonly<Record<InRust, string>> = {
  [Core.RUST]: "plain",
  [Core.CHECKED]: "checked",
  [Core.LOADS]: "loads",
}
/** Gets the files of one build, where `bytesOf` gets those of all. */
export const buildOf =
  (core: InRust, bytesOf: BytesOf): BytesOf =>
  (file) =>
    bytesOf(`${FOLDERS[core]}/${file}`)
/** What a page loads, below the folder with all builds. */
export const FOLDER_FOR_PAGES = FOLDERS[Core.RUST]
export const FILES: readonly string[] = Object.values(FOLDERS).flatMap((folder) =>
  [CORE_FILE, LANES_FILE].map((file) => `${folder}/${file}`),
)
/** No test has a Worker for programs with a higher number than 7. */
export const AREAS: Areas = { workers: 8, hasDisk: true }
/** The disk can start on the new tables before the first program or test scene. */
export const memories = new WeakMap<SharedArrayBuffer, Tables>()
/** Undefined for TypeScript, which needs nothing. */
export async function modulesFor(
  core: Core,
  bytesOf: BytesOf,
  at: KernelLayout,
): Promise<CoreModules | undefined> {
  if (core === Core.TYPESCRIPT) return undefined
  const modules = await loadModules(modulesFrom(buildOf(core, bytesOf)), at, AREAS)
  memories.set(wordsOf(modules), modules)
  return modules
}
