/** Files of every kind that can move to a workspace of another version, and what somebody can tell of them there. */
import type { RootedFilesystem } from "../../../index.ts"

const SECOND = 1_000_000_000n
const timesAt = (seconds: bigint, more = 0n) => ({
  atimeNs: (seconds + 5n) * SECOND,
  mtimeNs: seconds * SECOND + more,
})

/** A name keeps it, also at its start. */
const BYTE_ORDER_MARK = "\uFEFF"
/** More than one `readFile` reads when nobody says a number, and more than the example reads at once. */
const LARGE_BYTES = 5_000_000
const MOST_BYTES = 64 * 1024 * 1024
const large = (): Uint8Array<ArrayBuffer> =>
  Uint8Array.from({ length: LARGE_BYTES }, (_, i) => i ^ (i >> 8) ^ (i >> 16))

export async function layTree(root: RootedFilesystem): Promise<void> {
  const put = (path: string, text: string): Promise<unknown> =>
    putBytes(path, new TextEncoder().encode(text))
  const putBytes = (path: string, bytes: Uint8Array): Promise<unknown> =>
    root.replaceFile(path, bytes, {
      operation: crypto.randomUUID(),
      durability: "visible",
    })
  for (const path of ["folder", "folder/deep", "empty", "private"]) await root.mkdir(path)
  await put("folder/deep/two names", "one file")
  await put("run.sh", "#!/bin/sh\n")
  await put("héllo", "")
  await put(`${BYTE_ORDER_MARK}.`, "a name that begins with a byte order mark")
  await putBytes("folder/large", large())
  await root.chmod("run.sh", 0o755)
  await root.chmod("private", 0o700)
  await root.setTimes("run.sh", timesAt(1_400_000_000n, 123_456_789n))
  await root.link("folder/deep/two names", "again")
  await root.symlink("folder/deep/two names", "relative")
  await root.symlink("/work/run.sh", "absolute")
  await root.symlink("nowhere", "dangling")
  await root.setTimes("dangling", timesAt(1_200_000_000n), { follow: false })
  await root.link("dangling", "dangling too")
  await root.symlink(`${BYTE_ORDER_MARK}x`, "marked")
  await root.setTimes("folder", timesAt(1_300_000_000n))
  await root.sync()
}

/** A line for each entry, without its owner and the time of its last change, which stay behind. Reading changes the access times. */
export async function describeTree(root: RootedFilesystem): Promise<readonly string[]> {
  const lines: string[] = []
  const firstPaths = new Map<bigint, string>()
  const names = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  const textOf = (bytes: Uint8Array): string => names.decode(bytes)
  const digestOf = async (path: string): Promise<string> => {
    const { bytes } = await root.readFile(path, { maxBytes: MOST_BYTES })
    const digest = await crypto.subtle.digest("SHA-256", bytes.slice())
    return `${bytes.length} bytes, ${new Uint8Array(digest).join(".")}`
  }
  const contentOf = async (path: string, kind: string): Promise<string> => {
    if (kind === "symlink") return textOf(await root.readlink(path))
    return kind === "file" ? digestOf(path) : ""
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
    for await (const page of root.readdir(path)) names.push(...page.map(({ name }) => textOf(name)))
    const inside = names.filter((name) => name !== "." && name !== "..").toSorted()
    for (const name of inside) await visit(path === "." ? name : `${path}/${name}`)
  }
  await visit(".")
  return lines
}
