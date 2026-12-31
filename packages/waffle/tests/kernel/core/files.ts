/** The package owns the plain core. Instrumented test builds also include their store maps. */
import { join } from "node:path"
import { CORE_FILE, LANES_FILE } from "../../../kernel/core/source.ts"
import { CORE_MODULES } from "../places.ts"
import type { Imports } from "../../../kernel/core/core.ts"
import { compileCore, modulesFrom } from "../../../kernel/core/load.ts"
import { buildOf, Core, coreNamed, FILES, FOLDER_FOR_PAGES } from "./builds.ts"

const packaged = new Map(
  [CORE_FILE, LANES_FILE].map((file) => [
    `${FOLDER_FOR_PAGES}/${file}`,
    join(import.meta.dir, "../../../kernel/core", file),
  ]),
)
function modulePath(path: string): string {
  const file = packaged.get(path)
  if (file) return file
  if (!CORE_MODULES) throw new Error(`Set LAB_CORE_MODULES for ${path}`)
  return join(CORE_MODULES, path)
}
export const coreFile = async (path: string): Promise<Uint8Array<ArrayBuffer>> =>
  Bun.file(modulePath(path)).bytes()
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
/** The comparison site can select the build for each world. */
export async function copyCore(out: string): Promise<void> {
  await Promise.all(FILES.map((path) => Bun.write(join(out, path), Bun.file(modulePath(path)))))
}
/** Whether the selected test Worker uses the Rust core. */
export const isInRust = (): boolean => coreNamed(process.env.LAB_CORE) !== Core.TYPESCRIPT
