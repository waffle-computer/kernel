/** The built modules on this machine. `LAB_CORE_MODULES` names another build. One for other tables doesn't start, see `RustCore`. */
import { buildOf, Core, MODULES } from "../../kernel/core/core.ts"
import { CORE_MODULES } from "./places.ts"

/** The bytes of a module by its path below the build. */
export const coreFile = async (path: string): Promise<Uint8Array<ArrayBuffer>> =>
  Bun.file(`${CORE_MODULES}/${path}`).bytes()
/** Both builds, so that a page can choose one when it starts. */
export const CORE_FILES: readonly string[] = Object.values(Core).flatMap((core) =>
  MODULES.map((name) => `${buildOf(core)}/${name}.wasm`),
)
/** Without a build a page has only TypeScript. */
export async function copyCore(out: string): Promise<void> {
  if (!(await Bun.file(`${CORE_MODULES}/${CORE_FILES[0]}`).exists())) return
  await Promise.all(
    CORE_FILES.map(async (path) => Bun.write(`${out}/${path}`, await coreFile(path))),
  )
}
