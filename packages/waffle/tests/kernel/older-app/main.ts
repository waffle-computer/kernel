/** An app that has version 0.0.212 of the package, and saves files. Its types are today's, so it uses only what both versions have. */
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { backUp } from "../../../examples/move-workspace.ts"
import { describeTree, layTree } from "./tree.ts"

const FOLDER = "/work"
/** More than one block, and no two blocks alike. */
const LARGE_BYTES = 300_000
let runtime: Runtime | undefined
const large = (): Uint8Array => Uint8Array.from({ length: LARGE_BYTES }, (_, i) => i ^ (i >> 8))
const root = () => runtime!.filesystem.root(FOLDER)
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

const ops = {
  async start(name: string): Promise<void> {
    runtime = createRuntime({ filesystem: { storage: "opfs", name } })
    await runtime.filesystem.ready()
  },
  async write(): Promise<void> {
    await runtime!.filesystem.mkdirp(`${FOLDER}/folder`)
    await runtime!.filesystem.writeFile(`${FOLDER}/note`, "a person's note")
    await runtime!.filesystem.writeFile(`${FOLDER}/folder/large`, large())
    const files = await root()
    await files.symlink("folder/large", "link")
    await files.sync()
  },
  /** Everything that `write` has made. */
  async read(): Promise<readonly unknown[]> {
    const files = await root()
    const { bytes } = await files.readFile("folder/large")
    const wanted = large()
    const isRight = bytes.length === wanted.length && bytes.every((byte, i) => byte === wanted[i])
    const note = textOf((await files.readFile("note")).bytes)
    return [note, isRight, textOf(await files.readlink("link"))]
  },
  async lay(): Promise<readonly string[]> {
    // This version makes no folder there by itself.
    await runtime!.filesystem.mkdirp(FOLDER)
    const files = await root()
    await layTree(files)
    return describeTree(files)
  },
  /** The backup as an address with everything in it, for another page. */
  async backUp(): Promise<string> {
    const backup = await backUp(await root())
    const reader = new FileReader()
    const read = new Promise((resolve) => reader.addEventListener("load", resolve, { once: true }))
    reader.readAsDataURL(backup)
    await read
    // `readAsDataURL` gives text.
    return reader.result as string
  },
  stop: (): Promise<void> => runtime!.dispose(),
}
export type OlderApp = typeof ops
Object.assign(globalThis, { app: ops })
