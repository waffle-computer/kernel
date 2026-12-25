/** A runtime with a folder of the computer at `/host`, for cases in which real programs use it. */
import type { MountInfo, MountSpec } from "../../../../../../kernel/page/types/mounts.ts"
import { ENV, type PageCase, type Place, textOf } from "../../case.ts"
import { inTree, openIn, type Tree } from "./tree.ts"

export const HOST = "/host"
export type FolderOptions = Omit<Partial<Extract<MountSpec, { readonly type: "host" }>>, "type">
export const folder = (tree: Tree, options: FolderOptions = {}): MountSpec => ({
  at: HOST,
  type: "host",
  hostPath: tree.top,
  readOnly: true,
  createMountPoint: true,
  ...options,
})

/** What a case does while its program waits. */
type Step = () => void | Promise<void>
export class Mounted {
  constructor(
    readonly tree: Tree,
    readonly place: Place,
  ) {}
  /** What `asks` prints for these calls, line by line. They are words with a space between them, and `.` stands for no flags. */
  readonly asks = async (
    calls: string,
    steps: readonly Step[] = [],
  ): Promise<readonly string[]> => {
    const { exit, stdout, stderr } = await this.talk("/usr/bin/asks", calls.split(/\s+/), steps)
    const lines = (stdout + stderr).trimEnd().split("\n")
    return exit === 0 ? lines.filter((line) => line !== READY) : lines.concat(`ended with ${exit}`)
  }
  /** What a script prints, with its errors behind that. */
  readonly sh = async (script: string): Promise<string> => {
    const { out, err } = await this.place.sh(script)
    return out + err
  }
  /** Each time the program says that it is ready, the next step is done and the program goes on. */
  private async talk(
    path: string,
    args: readonly string[],
    steps: readonly Step[],
  ): Promise<{ exit: number | undefined; stdout: string; stderr: string }> {
    const line = new Uint8Array([10])
    const left = Array.from(steps)
    let seen = ""
    let input!: ReadableStreamDefaultController<Uint8Array>
    const stdin = new ReadableStream<Uint8Array>({ start: (own) => void (input = own) })
    const onChunk = (bytes: Uint8Array): undefined => {
      seen += textOf(bytes)
      const parts = seen.split(`${READY}\n`)
      seen = parts.pop()!
      for (const step of left.splice(0, parts.length))
        void (async () => step())().then(
          () => input.enqueue(line),
          (error) => input.error(error),
        )
    }
    const { exit, stdout, stderr } = await this.place.runtime.run(path, args, {
      env: ENV,
      stdin,
      stdout: { onChunk },
    })
    return { exit: exit?.status, stdout: textOf(stdout.bytes), stderr: textOf(stderr.bytes) }
  }
}
const READY = "ready"

export interface FolderCase {
  readonly name: string
  readonly right: unknown
  readonly options?: FolderOptions
  readonly prepare?: (tree: Tree) => void
  got(mounted: Mounted): Promise<unknown>
}
export const hostMounts = ({ runtime: { mounts } }: Place): readonly MountInfo[] =>
  mounts.list().filter(({ type }) => type === "host")
/** The folder has to be free again after each of them, and nothing of it may stay open. */
export const asCase = ({ name, right, options, prepare, got }: FolderCase): PageCase => ({
  name,
  right,
  got: (place) =>
    inTree(async (tree) => {
      prepare?.(tree)
      const { mounts } = place.runtime
      await mounts.mount(folder(tree, options))
      const answer = await got(new Mounted(tree, place))
      for (const { id } of hostMounts(place)) await mounts.unmount(id)
      return openIn(tree).length > 0 ? `open after unmount(): ${openIn(tree)}` : answer
    }),
})
