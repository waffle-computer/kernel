/** The package owns the plain core. Instrumented test builds also include their store maps. */
import { join } from "node:path"
import { type BytesOf, CORE_FILE, LANES_FILE } from "../../../kernel/core/source.ts"
import { WIDE } from "../../../kernel/abi/module-shape.ts"
import { CORE_MODULES } from "../places.ts"
import type { Imports } from "../../../kernel/core/core.ts"
import { compileCore, modulesFrom } from "../../../kernel/core/load.ts"
import { buildOf, Core, FILES, FOLDER_FOR_PAGES } from "./builds.ts"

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
const planted = process.env.PLANTED_MODULES
/** The core with a fault when `planted-faults.ts` has built one, and else the same. */
export const coreToTest: BytesOf = planted
  ? async (path) => Bun.file(join(planted, path)).bytes()
  : coreFile
/** The parts beside programs, for tests that play the kernel or the host themselves. */
export const bridgesAlone = (): ReturnType<typeof compileCore> =>
  compileCore(modulesFrom(buildOf(Core.RUST, coreFile)))
/** The name of a function of the kernel as its source has it. For other modules some have `WIDE` in front. */
export const plainName = (name: string): string =>
  name.startsWith(WIDE) ? name.slice(WIDE.length) : name
/**
 * What a test offers to `module`. Everything else that it wants does nothing. A call that the test plays has its plain name in `offered`,
 * also one that answers with an i64. The kernel's own ones have the name that the module asks for.
 */
export function withTheRest(module: WebAssembly.Module, offered: Imports): Imports {
  const all: Imports = {}
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    const found = offered[from]?.[name] ?? offered[from]?.[plainName(name)]
    if (!found && kind !== "function") throw new Error(`${from}.${name} is a ${kind}`)
    all[from] = { ...all[from], [name]: found ?? ((() => 0) as unknown as WebAssembly.ImportValue) }
  }
  return all
}
/** The site can select the build for each world. */
export async function copyCore(out: string): Promise<void> {
  await Promise.all(FILES.map((path) => Bun.write(join(out, path), Bun.file(modulePath(path)))))
}
