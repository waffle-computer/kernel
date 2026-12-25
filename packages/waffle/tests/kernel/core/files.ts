/** The built modules on this machine, which `LAB_CORE_MODULES` names. Those for other tables don't start, see `RustCore`. */
import { join } from "node:path"
import { CORE_MODULES } from "../places.ts"
import type { Imports } from "../../../kernel/core/core.ts"
import { compileCore, modulesFrom } from "../../../kernel/core/load.ts"
import { buildOf, Core, coreNamed, FILES } from "./builds.ts"

/** A file by its path below the build. */
export const coreFile = async (path: string): Promise<Uint8Array<ArrayBuffer>> =>
  Bun.file(`${CORE_MODULES}/${path}`).bytes()
/** The parts beside programs, for tests that play the kernel or the host themselves. */
export const bridgesAlone = (): ReturnType<typeof compileCore> =>
  compileCore(modulesFrom(buildOf(Core.RUST, coreFile)))
/** What a test offers to `module`. Everything else that it wants does nothing. */
export function withTheRest(module: WebAssembly.Module, offered: Imports): Imports {
  const all: Imports = {}
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    const found = offered[from]?.[name]
    if (!found && kind !== "function") throw new Error(`${from}.${name} is a ${kind}`)
    all[from] = { ...all[from], [name]: found ?? ((() => 0) as unknown as WebAssembly.ImportValue) }
  }
  return all
}
/** All builds, so that a page can choose one. `from` is a folder that `scripts/build-kernel.ts` has made. */
export async function copyCore(out: string, from = CORE_MODULES): Promise<void> {
  await Promise.all(FILES.map((path) => Bun.write(join(out, path), Bun.file(join(from, path)))))
}
/** Whether the new kernel runs the calls of programs in Rust here. */
export const isInRust = (): boolean => coreNamed(process.env.LAB_CORE) !== Core.TYPESCRIPT
/** The folder for pages that get the core in Rust, which `LAB_CORE=rust` asks for. A page can't have the other builds. */
export function modulesForPages(): string | undefined {
  const core = coreNamed(process.env.LAB_CORE)
  if (core === Core.TYPESCRIPT) return undefined
  if (core !== Core.RUST) throw new Error(`No page can have the core ${core}`)
  if (!CORE_MODULES) throw new Error("LAB_CORE_MODULES has to name the folder with the built core")
  return CORE_MODULES
}
