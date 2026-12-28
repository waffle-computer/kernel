/** The final name in a rooted change is a sequence of bytes, including when it came from a link. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../vfs/errno.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { errnoOf } from "./api/files/file-runtime.ts"
import { bytesOf, endAll, start, textOf, visible } from "./api/rooted/product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const BINDINGS = ["entry", "inode"] as const
const NAMES = {
  "invalid UTF-8": Uint8Array.of(0xff, 0xfe, 0x80, 0x61),
  "multibyte characters": bytesOf("äöü€"),
  "255 bytes": bytesOf("x".repeat(255)),
  "255 high bytes": new Uint8Array(255).fill(0xe9),
  "one byte": bytesOf("q"),
}

for (const binding of BINDINGS)
  for (const [what, name] of Object.entries(NAMES))
    test(`rooted changes preserve the name and version for ${what}, ${binding}`, async () => {
      const { filesystem } = await start()
      const root = await filesystem.root("/tmp", { binding })
      const { version } = await root.replaceFile(name, bytesOf("one"), visible("1"))
      expect((await root.stat(name)).version).toEqual(version)
      await root.replaceFile(name, bytesOf("two"), { ...visible("2"), ifVersion: version })
      expect(textOf((await root.readFile(name)).bytes)).toBe("two")
      await root.symlink(name, "to")
      const last = await root.replaceFile("to", bytesOf("three"), {
        ...visible("3"),
        followFinalSymlink: true,
      })
      expect((await root.stat(name)).version).toEqual(last.version)
      await root.chmod(name, 0o600)
      await root.setTimes("to", { mtimeNs: 5n })
      await root.link(name, "second")
      await root.rename(name, "moved")
      await root.rename("moved", name)
      const file = await root.open(name, { access: "readwrite" })
      await file.close()
      expect(await root.unlink(name)).toBe(true)
      await root.mkdir(name)
      expect((await root.stat(name)).kind).toBe("directory")
      expect(await root.unlink(name, { recursive: true })).toBe(true)
      expect(await root.unlink(name)).toBe(false)
    })

const testInRust = test.skipIf(!isInRust())
testInRust("a name over 255 bytes is refused without changing its neighbors", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/tmp", { binding: "inode" })
  const longest = "y".repeat(255)
  await root.mkdir(longest)
  const before = await root.stat(longest)
  for (const size of [256, 300, 1000, 4000])
    expect(await errnoOf(root.mkdir("y".repeat(size)))).toBe(Errno.ENAMETOOLONG)
  expect(await root.stat(longest)).toEqual(before)
  await root.mkdir("fine")
  expect((await root.stat("fine")).kind).toBe("directory")
})

for (const binding of BINDINGS)
  testInRust(`repeated directory replacement eventually reports EAGAIN, ${binding}`, async () => {
    const { beside, files, filesystem } = await start()
    const { user } = beside
    const tmp = await filesystem.root("/tmp", { binding })
    expect(user.mkdir("/tmp/d")).toBe(0)
    const rust = files.inRust!
    const look = rust.look.bind(rust)
    const swap = (): void => {
      expect(user.mkdir("/tmp/e")).toBe(0)
      expect(user.rename("/tmp/e", "/tmp/d")).toBe(0)
    }
    rust.look = (...given) => {
      const facts = look(...given)
      if (typeof facts === "object" && /(^|\/)d$/.test(given[0])) swap()
      return facts
    }
    expect(await errnoOf(tmp.chmod("d", 0o700))).toBe(Errno.EAGAIN)
    expect(await errnoOf(tmp.unlink("d", { recursive: true }))).toBe(Errno.EAGAIN)
    expect(await errnoOf(filesystem.root("/tmp/d"))).toBe(Errno.EAGAIN)
    expect(typeof user.stat("/tmp/d")).toBe("object")
  })
