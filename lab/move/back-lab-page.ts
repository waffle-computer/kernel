/** The new kernel for `back.ts`. */
import "../terminals/install.ts"
import "../combined/page.ts"
import { current } from "../combined/page.ts"
import { type ImageEntry, installImage, SystemImage } from "../combined/system-image.ts"
import { FileType, newStat, OpenFlag, ROOT_INO } from "../files/src/store.ts"
import type { Result } from "../combined/driver.ts"
import { ROOT_UID, USER } from "../combined/kernel/layout.ts"
import type { Supplier } from "../late/pending.ts"
import { hexOf } from "../late/source.ts"
import { PERMISSIONS } from "../files/src/shared/layout.ts"
import { BACK_VOLUME, markerOf, Placement } from "./back-names.ts"
import { bytesFor, exposeBack } from "./back-page.ts"

declare const lab: <T>(op: string, ...args: unknown[]) => Promise<T>
const PAGES = 16_384
const supplier: Supplier = { contents: (source) => bytesFor(hexOf(source)) }

/** The first bytes of a file as text, or "" without one. */
async function textAt(path: string, bytes: number): Promise<string> {
  const { files } = current()
  const handle = await files.patient(() => files.open(ROOT_INO, path, OpenFlag.READ, 0))
  if (handle < 0) return ""
  const into = new Uint8Array(bytes)
  const length = await files.patient(() => files.read(handle, into, 0))
  await files.patient(() => files.close(handle))
  return new TextDecoder().decode(into.subarray(0, Math.max(0, length)))
}
/** What `bash-web` and `bun-wasm` have to do when they change to the new kernel: their old texts make room for the programs. */
async function replaceMarkers({ paths }: ImageEntry): Promise<void> {
  const { files } = current()
  const marker = markerOf(paths[0]!)
  for (const path of paths) if ((await textAt(path, marker.length + 1)) === marker) await files.patient(() => files.unlink(ROOT_INO, path))
}

exposeBack({
  async boot(placement) {
    await lab("boot", { volume: BACK_VOLUME, guests: [], pages: PAGES, supplier })
    if (placement !== Placement.MARKED) return
    const { files, image } = current()
    for (const entry of image.entries) await replaceMarkers(entry)
    await installImage(files, new SystemImage(image))
  },
  run: (shell, script, env, limitMs) => {
    const late = new Promise<Result>((resolve) => setTimeout(async () => resolve({ out: "", err: `HANG ${await lab("whereabouts")}`, status: -1, ms: limitMs }), limitMs))
    return Promise.race([lab<Result>("sh", script, { argv: [`/usr/bin/${shell}`, "-c", script], cwd: "/work", env }), late])
  },
  async put(path, bytes, mode) {
    const { files } = current()
    // What is there may be root's. `put` makes a new file for the owner of the directory.
    await files.patient(() => {
      files.actFor(ROOT_UID, ROOT_UID)
      return files.unlink(ROOT_INO, path)
    })
    await files.put(path, bytes, mode)
  },
  async late(path, { sha256, size, mode }) {
    const errno = await lab<number>("pend", path, new Int32Array(Uint8Array.fromHex(sha256).buffer), size, mode)
    if (errno < 0) throw new Error(`${path}: ${errno}`)
  },
  async fifo(path) {
    const { files } = current()
    const made = await files.patient(() => {
      files.actFor(USER, USER)
      return files.node(ROOT_INO, path, FileType.FIFO, 0o666, () => 0)
    })
    if (made < 0) throw new Error(`${path}: ${made}`)
  },
  async modes(paths) {
    const { files } = current()
    const stat = newStat()
    const modes: number[] = []
    for (const path of paths) {
      const errno = await files.patient(() => files.stat(ROOT_INO, path, false, stat))
      if (errno < 0) throw new Error(`${path}: ${errno}`)
      modes.push(stat.mode & PERMISSIONS)
    }
    return modes
  },
  async save() {
    const wrong = await lab<string[]>("pageAudit")
    if (wrong.length > 0) throw new Error(`the tables: ${JSON.stringify(wrong)}`)
    return current().stop()
  },
})
