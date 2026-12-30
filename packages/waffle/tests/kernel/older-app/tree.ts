/** Files of every kind that can move to a workspace of another version, and what somebody can tell of them there. */
import type { RootedFilesystem } from "../../../index.ts"

const SECOND = 1_000_000_000n
const timesAt = (seconds: bigint, more = 0n) => ({
  atimeNs: (seconds + 5n) * SECOND,
  mtimeNs: seconds * SECOND + more,
})

export async function layTree(root: RootedFilesystem): Promise<void> {
  const put = (path: string, text: string): Promise<unknown> =>
    root.replaceFile(path, new TextEncoder().encode(text), {
      operation: crypto.randomUUID(),
      durability: "visible",
    })
  for (const path of ["folder", "folder/deep", "empty", "private"]) await root.mkdir(path)
  await put("folder/deep/two names", "one file")
  await put("run.sh", "#!/bin/sh\n")
  await put("héllo", "")
  await root.chmod("run.sh", 0o755)
  await root.chmod("private", 0o700)
  await root.setTimes("run.sh", timesAt(1_400_000_000n, 123_456_789n))
  await root.link("folder/deep/two names", "again")
  await root.symlink("folder/deep/two names", "relative")
  await root.symlink("/work/run.sh", "absolute")
  await root.symlink("nowhere", "dangling")
  await root.setTimes("dangling", timesAt(1_200_000_000n), { follow: false })
  await root.setTimes("folder", timesAt(1_300_000_000n))
  await root.sync()
}

/** A line for each entry, without its owner and the time of its last change, which stay behind. Reading changes the access times. */
export async function describeTree(root: RootedFilesystem): Promise<readonly string[]> {
  const lines: string[] = []
  const firstPaths = new Map<bigint, string>()
  const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)
  const contentOf = async (path: string, kind: string): Promise<string> => {
    if (kind === "symlink") return textOf(await root.readlink(path))
    return kind === "file" ? textOf((await root.readFile(path)).bytes) : ""
  }
  const visit = async (path: string): Promise<void> => {
    const { kind, mode, mtimeNs, nlink, ino } = await root.stat(path, { follow: false })
    const first = firstPaths.get(ino) ?? path
    firstPaths.set(ino, first)
    const links = kind === "directory" ? "" : `${nlink} names, first ${first}`
    const what = [path, kind, mode.toString(8), mtimeNs, links, await contentOf(path, kind)]
    lines.push(what.join(" | "))
    if (kind !== "directory") return
    const names: string[] = []
    for await (const page of root.readdir(path))
      names.push(...page.map(({ name }) => textOf(name)))
    const inside = names.filter((name) => name !== "." && name !== "..").toSorted()
    for (const name of inside) await visit(path === "." ? name : `${path}/${name}`)
  }
  await visit(".")
  return lines
}
