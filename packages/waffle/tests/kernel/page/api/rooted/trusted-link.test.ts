/** Behind a link that only root can have made, the page stays root. A program's link gives it no more than the program has. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { USER } from "../../../../../kernel/tables/layout.ts"
import type { Beside } from "../../beside.ts"
import { errnoOf } from "../files/file-runtime.ts"
import { bytesOf, endAll, names, read, start, visible, write } from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const REFUSED: readonly unknown[] = [Errno.EACCES, Errno.EPERM]
/** Everything that a system's own program could suffer behind a link to its directory. */
const HARM: readonly ((root: RootedFilesystem, directory: string) => Promise<unknown>)[] = [
  (root, dir) => root.replaceFile(`${dir}/git`, bytesOf("x"), visible("replace")),
  (root, dir) => root.replaceSymlink(`${dir}/git`, "x", visible("link")),
  (root, dir) => root.open(`${dir}/git`, { access: "write" }),
  (root, dir) => root.open(`${dir}/new`, { access: "write", create: true }),
  (root, dir) => root.chmod(`${dir}/git`, 0o777),
  (root, dir) => root.setTimes(`${dir}/git`, { mtimeNs: 1n }),
  (root, dir) => root.rename(`${dir}/git`, "/work/mine"),
  (root, dir) => root.rename("/work/file", `${dir}/git`),
  (root, dir) => root.unlink(`${dir}/git`),
  (root, dir) => root.mkdir(`${dir}/new`),
]
/** A system whose `/bin` is a link, as in most of them today. */
async function system(): Promise<{ root: RootedFilesystem; beside: Beside }> {
  const { filesystem, beside } = await start()
  const root = await filesystem.root("/")
  await root.unlink("/bin", { recursive: true })
  await root.mkdir("/usr/bin", { recursive: true })
  await root.symlink("usr/bin", "/bin")
  await root.replaceFile("/bin/git", bytesOf("the real git"), { ...visible("git"), mode: 0o755 })
  await filesystem.writeFile("/work/file", "a program's")
  return { root, beside }
}
async function expectHarmless(root: RootedFilesystem, directory: string): Promise<void> {
  const before = await root.stat("/usr/bin/git")
  for (const [i, harm] of HARM.entries())
    expect([i, REFUSED.includes(await errnoOf(harm(root, directory)))]).toEqual([i, true])
  expect(await root.stat("/usr/bin/git")).toEqual(before)
  expect(await names(root, "/usr/bin")).toEqual(["git"])
}

test("the page installs programs through the system's own links", async () => {
  const { root } = await system()
  expect(await root.stat("/usr/bin/git")).toMatchObject({ uid: 0, mode: 0o755 })
  await root.symlink("/bin", "/usr/sbin")
  await root.replaceFile("/usr/sbin/tool", bytesOf("a tool"), visible("tool"))
  await root.chmod("/bin/tool", 0o700)
  expect(await root.stat("/usr/bin/tool")).toMatchObject({ uid: 0, mode: 0o700 })
  await root.unlink("/usr/sbin/tool")
  expect(await names(root, "/bin")).toEqual(["git"])
})
test("a program's link leads the page to nothing that the program can't change", async () => {
  const { root, beside } = await system()
  expect(beside.user.symlink("/usr/bin", "/work/link")).toBe(0)
  await expectHarmless(root, "/work/link")
  // Nor by way of one of the system's.
  expect(beside.user.symlink("/bin", "/work/further")).toBe(0)
  await expectHarmless(root, "/work/further")
  // What everybody may read, the page still reads.
  expect(await read(root, "/work/link/git")).toBe("the real git")
})
test("one of root's own links means nothing in a directory that programs can change", async () => {
  const { root, beside } = await system()
  // Programs can neither make one that is root's nor give it another name, but they can move the directory that has it.
  await root.symlink("/usr/bin", "/usr/sbin")
  expect(beside.user.link("/usr/sbin", "/work/bin")).toBe(-StoreErrno.PERM)
  expect(beside.system.symlink("/usr/bin", "/work/bin")).toBe(0)
  expect((await root.stat("/work/bin", { follow: false })).uid).toBe(0)
  await expectHarmless(root, "/work/bin")

  expect(beside.system.mkdir("/work/ours")).toBe(0)
  expect(beside.system.symlink("/usr/bin", "/work/ours/link")).toBe(0)
  await expectHarmless(root, "/work/ours/link")
  // The same in a directory of root's where everybody can give names, as in `/tmp`.
  expect(beside.system.mkdir("/usr/open")).toBe(0)
  expect(beside.system.symlink("/usr/bin", "/usr/open/link")).toBe(0)
  for (const mode of [0o777, 0o1777]) {
    expect(beside.root.chmod("/usr/open", mode)).toBe(0)
    await expectHarmless(root, "/usr/open/link")
  }
})
test("what the page makes behind a program's link is the program's", async () => {
  const { root, beside } = await system()
  expect(beside.user.mkdir("/work/real")).toBe(0)
  expect(beside.user.symlink("/work/real", "/work/link")).toBe(0)
  await root.replaceFile("/work/link/replaced", bytesOf("x"), visible("behind"))
  await root.mkdir("/work/link/dir")
  await write(root, "/work/link/opened", "x")
  await root.replaceFile("/work/real/ours", bytesOf("x"), visible("beside"))
  const owners = ["replaced", "dir", "opened", "ours"].map(
    async (name) => (await root.stat(`/work/real/${name}`)).uid,
  )
  expect(await Promise.all(owners)).toEqual([USER, USER, USER, 0])
})
test("a program's link in one of the system's directories is still the program's", async () => {
  const { root, beside } = await system()
  // As in `/tmp`, where everybody can make names.
  expect(beside.system.mkdir("/usr/open")).toBe(0)
  expect(beside.root.chmod("/usr/open", 0o1777)).toBe(0)
  expect(beside.user.symlink("/usr/bin", "/usr/open/link")).toBe(0)
  await expectHarmless(root, "/usr/open/link")
  // The link stays when nobody can make any more.
  expect(beside.root.chmod("/usr/open", 0o755)).toBe(0)
  await expectHarmless(root, "/usr/open/link")
})
