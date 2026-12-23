/** The built modules on this machine, which `LAB_CORE_MODULES` names. Those for other tables don't start, see `RustCore`. */
import { CORE_MODULES } from "../places.ts"
import { FILES } from "./builds.ts"

/** A file by its path below the build. */
export const coreFile = async (path: string): Promise<Uint8Array<ArrayBuffer>> =>
  Bun.file(`${CORE_MODULES}/${path}`).bytes()
/** All builds, so that a page can choose one. */
export async function copyCore(out: string): Promise<void> {
  await Promise.all(FILES.map(async (path) => Bun.write(`${out}/${path}`, await coreFile(path))))
}
