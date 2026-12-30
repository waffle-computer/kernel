/** What a caller gives to a call is what it was at that moment, and is refused when it makes no sense. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type {
  EntryVersion,
  FileStage,
  RootedFilesystem,
} from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { errnoOf } from "../files/file-runtime.ts"
import { bytesOf, endAll, names, read, stageOf, start, textOf, visible } from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

async function top(): Promise<RootedFilesystem> {
  return (await start()).filesystem.root("/")
}
/** An object that has these values the first time, and others whenever somebody looks again. */
function once<T extends object>(values: T, later: unknown): { given: T; looks: () => number[] } {
  const looks = new Map<PropertyKey, number>(Object.keys(values).map((key) => [key, 0]))
  const given = new Proxy(values, {
    get(target, key) {
      const count = (looks.get(key) ?? 0) + 1
      looks.set(key, count)
      return count === 1 ? target[key as keyof T] : later
    },
  })
  return { given, looks: () => Array.from(looks.values()) }
}

test.each([
  ["a Uint8Array", (size: number) => new Uint8Array(size)],
  // Its `slice` makes no copy.
  ["a Buffer", (size: number) => Buffer.alloc(size)],
])(
  "bytes in %s can be used for something else as soon as the call is made, and so can paths",
  async (_, make) => {
    const root = await top()
    const all = make(300_000).fill(0xee)
    const part = all.subarray(12_345, 12_350)
    part.set(bytesOf("hello"))
    // No text has this name.
    const name = Uint8Array.of(0x72, 0x61, 0x77, 0xff, 0xfe)
    const path = name.slice()
    const link = bytesOf("target")
    const replaced = root.replaceFile(path, part, { ...visible("file"), mode: 0o4755 })
    const linked = root.replaceSymlink("link", link, visible("link"))
    const stage = await root.stageFile()
    const written = stage.write(part)
    const file = await root.open("open", { access: "write", create: true })
    const writes = [file.write(part), file.write(part, { offset: 5n })]
    path.fill(0x41)
    part.fill(0)
    link.fill(0x41)
    await Promise.all([replaced, linked, written, ...writes])
    await file.close()
    expect(await read(root, "open")).toBe("hellohello")
    expect(all).toHaveLength(300_000)
    expect(textOf((await root.readFile(name)).bytes)).toBe("hello")
    expect(await root.stat(name)).toMatchObject({ mode: 0o4755, uid: 0, gid: 0 })
    expect(textOf(await root.readlink("link"))).toBe("target")
    await stage.finish()
    await root.replaceFile("staged", stage, visible("stage"))
    expect(await read(root, "staged")).toBe("hello")
  },
)
test("each option is looked at once", async () => {
  const root = await top()
  const { version } = await root.replaceFile("a", bytesOf("0"), visible("first"))
  const inVersion = once<EntryVersion>(version, "other")
  const options = once({ ...visible("once"), mode: 0o600, ifVersion: inVersion.given }, "other")
  await root.replaceFile("a", bytesOf("1"), options.given)
  expect(options.looks()).toEqual([1, 1, 1, 1])
  expect(inVersion.looks()).toEqual([1, 1, 1, 1])
  expect((await root.stat("a")).mode).toBe(0o600)
  const error = new Error("from the caller")
  const failing = {
    ...visible("failing"),
    get mode(): number {
      throw error
    },
  }
  expect(await errnoOf(root.replaceFile("a", bytesOf("2"), failing))).toBe(error)
})
test("what makes no sense is refused before anything changes", async () => {
  const other = await stageOf(await top(), "x")
  await endAll()
  const root = await top()
  const shared = new Uint8Array(new SharedArrayBuffer(4))
  const ok = bytesOf("x")
  const mode = (bits: unknown) => ({ ...visible(`mode ${String(bits)}`), mode: bits as number })
  const stage = await stageOf(root, "x")
  const before = await names(root, ".")
  const { version } = await root.stat(".")
  // Some of them only a page without types can ask for.
  const wrong = [
    root.replaceFile("new", shared, visible("shared bytes")),
    root.replaceFile(shared, ok, visible("shared path")),
    root.replaceFile("new", other, visible("another runtime's stage")),
    root.replaceFile("new", stage, { ...visible("stage"), mode: 0o600 } as never),
    root.replaceFile("new/", ok, visible("slash")),
    ...[null, undefined, 42, "text", {}].map((content) =>
      root.replaceFile("new", content as FileStage, visible("no content")),
    ),
    ...[-1, 0.5, Number.NaN, 0o10000, "0644"].map((bits) =>
      root.replaceFile("new", ok, mode(bits)),
    ),
    ...["", "\uD800", "\uDC00\uD800", "x".repeat(257), 1].map((operation) =>
      root.replaceFile("new", ok, visible(operation as string)),
    ),
    root.replaceFile("new", ok, { operation: "1", durability: "later" as "visible" }),
    root.replaceFile("new", ok, { ...visible("1"), exclusive: false, ifVersion: version } as never),
    root.replaceFile("new", ok, { ...visible("1"), ifVersion: null as never }),
    root.replaceFile("new", ok, {
      ...visible("1"),
      ifVersion: { ...version, content: 1 } as never,
    }),
    root.replaceFile("new", ok, { ...visible("1"), ifSize: -1n }),
    root.replaceFile("new", ok, { ...visible("1"), ifSize: 2n ** 64n }),
    root.replaceFile("new", ok, { ...visible("1"), ifSingleLink: "yes" as never }),
    root.reconcile("\uD800"),
  ]
  expect(await Promise.all(wrong.map(errnoOf))).toEqual(wrong.map(() => Errno.EINVAL))
  expect(await names(root, ".")).toEqual(before)
  await root.replaceFile("new", stage, visible("op-\u{1F600}"))
  expect(await read(root, "new")).toBe("x")
})
