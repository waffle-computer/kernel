/** The built modules on this machine. `LAB_CORE_MODULES` names another build. */
import { CORE_MODULES } from "../combined/places.ts"
import { buildOf, Core, MODULES } from "../../packages/waffle/kernel/core/core.ts"
import { layoutSource } from "./layout.ts"

/** What `build-kernel.ts --tests` leaves beside the modules: the tables as they were then. */
export const LAYOUT = "layout.rs"
let isSame: Promise<void> | undefined
async function compared(): Promise<void> {
  const built = await Bun.file(`${CORE_MODULES}/${LAYOUT}`).text()
  if (built !== layoutSource()) throw new Error(`the Rust core in ${CORE_MODULES} was built for other tables: run node packages/waffle/scripts/build-kernel.ts --tests`)
}
/** The bytes of a module by its path below the build, unless the tables have changed since. */
export async function coreFile(path: string): Promise<Uint8Array<ArrayBuffer>> {
  await (isSame ??= compared())
  return Bun.file(`${CORE_MODULES}/${path}`).bytes()
}
/** Both builds, so that a page can choose one when it starts. */
export const CORE_FILES: readonly string[] = Object.values(Core).flatMap((core) => MODULES.map((name) => `${buildOf(core)}/${name}.wasm`))
/** Without a build a page has only TypeScript. */
export async function copyCore(out: string): Promise<void> {
  if (!(await Bun.file(`${CORE_MODULES}/${LAYOUT}`).exists())) return
  await Promise.all(CORE_FILES.map(async (path) => Bun.write(`${out}/${path}`, await coreFile(path))))
}
