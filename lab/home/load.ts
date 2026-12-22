/** Put the released programs into a kernel's file tree, under their usual paths. */
import { Kind } from "./tree.ts"
import type { Kernel } from "./kernel.ts"

export interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
}
export const ENV = { PATH: "/usr/bin:/bin", HOME: "/home/user", TERM: "xterm-256color", TMPDIR: "/tmp", LC_ALL: "C" }

export async function loadPrograms(kernel: Kernel, rows: readonly ProgramRow[], bytesOf: (id: string) => Promise<Uint8Array>): Promise<void> {
  const { tree } = kernel
  for (const dir of ["/bin", "/usr/bin", "/tmp", "/home/user", "/work"]) tree.makeDirs(dir)
  tree.device("/dev/null", Kind.NULL)
  tree.device("/dev/zero", Kind.ZERO)
  tree.device("/dev/full", Kind.FULL)
  tree.device("/dev/random", Kind.RANDOM)
  tree.device("/dev/urandom", Kind.RANDOM)
  tree.device("/dev/tty", Kind.TTY)
  await Promise.all(rows.map(async ({ id, path, aliases }) => {
    const bytes = await bytesOf(id)
    const paths = [path].concat(aliases, id === "dash" ? "/bin/sh" : [])
    for (const each of paths) tree.install(each, bytes, 0o755)
  }))
}
