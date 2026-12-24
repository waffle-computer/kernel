/** Behind a link that only root can have made, the page stays root. A program's link gives it no more than the program has. */
import { afterEach, expect, test } from "bun:test"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { type Files, ROOT_INO, StoreErrno, USER } from "../../../core.ts"
import { errnoOf } from "../files/file-runtime.ts"
import { asRoot, bytesOf, endAll, names, read, start, visible, write } from "./product.ts"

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
async function system(): Promise<{ root: RootedFilesystem; files: Files; others: Files }> {
  const { filesystem, files, others } = await start()
  const root = await filesystem.root("/")
  await root.unlink("/bin", { recursive: true })
  await root.mkdir("/usr/bin", { recursive: true })
  await root.symlink("usr/bin", "/bin")
  await root.replaceFile("/bin/git", bytesOf("the real git"), { ...visible("git"), mode: 0o755 })
  await filesystem.writeFile("/work/file", "a program's")
  others.actFor(USER, USER)
  return { root, files, others }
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
  const { root, others } = await system()
  expect(others.symlink("/usr/bin", ROOT_INO, "/work/link")).toBe(0)
  await expectHarmless(root, "/work/link")
  // Nor by way of one of the system's.
  expect(others.symlink("/bin", ROOT_INO, "/work/further")).toBe(0)
  await expectHarmless(root, "/work/further")
  // What everybody may read, the page still reads.
  expect(await read(root, "/work/link/git")).toBe("the real git")
})
test("one of root's own links means nothing in a directory that programs can change", async () => {
  const { root, files, others } = await system()
  // Programs can't make one that is root's, but they can give it another name or move the directory that has it.
  await root.symlink("/usr/bin", "/usr/sbin")
  others.actFor(USER, USER)
  const errno = others.link(ROOT_INO, "/usr/sbin", ROOT_INO, "/work/bin")
  expect([0, -StoreErrno.PERM]).toContain(errno)
  if (errno !== 0) await asRoot(files, () => files.symlink("/usr/bin", ROOT_INO, "/work/bin"))
  expect((await root.stat("/work/bin", { follow: false })).uid).toBe(0)
  await expectHarmless(root, "/work/bin")

  await asRoot(files, () => files.mkdir(ROOT_INO, "/work/ours", 0o755))
  await asRoot(files, () => files.symlink("/usr/bin", ROOT_INO, "/work/ours/link"))
  await expectHarmless(root, "/work/ours/link")
  // The same in a directory of root's where everybody can give names, as in `/tmp`.
  await asRoot(files, () => files.mkdir(ROOT_INO, "/usr/open", 0o755))
  await asRoot(files, () => files.symlink("/usr/bin", ROOT_INO, "/usr/open/link"))
  for (const mode of [0o777, 0o1777]) {
    await asRoot(files, () => files.chmod(ROOT_INO, "/usr/open", mode))
    await expectHarmless(root, "/usr/open/link")
  }
})
test("what the page makes behind a program's link is the program's", async () => {
  const { root, others } = await system()
  expect(others.mkdir(ROOT_INO, "/work/real", 0o755)).toBe(0)
  expect(others.symlink("/work/real", ROOT_INO, "/work/link")).toBe(0)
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
  const { root, files, others } = await system()
  // As in `/tmp`, where everybody can make names.
  await asRoot(files, () => files.mkdir(ROOT_INO, "/usr/open", 0o755))
  await asRoot(files, () => files.chmod(ROOT_INO, "/usr/open", 0o1777))
  others.actFor(USER, USER)
  expect(others.symlink("/usr/bin", ROOT_INO, "/usr/open/link")).toBe(0)
  await expectHarmless(root, "/usr/open/link")
  // The link stays when nobody can make any more.
  await asRoot(files, () => files.chmod(ROOT_INO, "/usr/open", 0o755))
  await expectHarmless(root, "/usr/open/link")
})
