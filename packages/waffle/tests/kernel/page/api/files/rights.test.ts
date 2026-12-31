/** A program plants links where the page works, or changes the way while the page is at it. What belongs to the system stays as it is. */
import { inTypeScript } from "../../../../../kernel/page/own/files-in-typescript.ts"
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { Steps } from "../../../../../kernel/page/own/files/steps.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { ActsAs } from "../../../core.ts"
import { LockTaken } from "../../../../../kernel/tables/lock.ts"
import { OpenFlag, ROOT_INO, Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import type { Someone } from "../../beside.ts"
import { around, onceAfter } from "./around.ts"
import { errnoOf, fileRuntime, type FileRuntime } from "./file-runtime.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

type Filesystem = FileRuntime["filesystem"]
const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)
const GIT = "/usr/bin/git"
const SYSTEM = ["/usr", "/usr/bin", GIT, "/usr/tree", "/usr/tree/deep", "/usr/tree/deep/file"]

let made: FileRuntime | undefined
afterEach(async () => {
  const last = made
  made = undefined
  await last?.runtime.dispose()
  expect(last?.open() ?? 0).toBe(0)
})
async function start(): Promise<FileRuntime> {
  made = await fileRuntime()
  const { filesystem, beside } = made
  await filesystem.ready()
  beside.root.mkdir("/usr/bin")
  beside.root.mkdir("/usr/tree/deep")
  beside.root.put(GIT, bytesOf("the real git"), 0o755)
  beside.root.put("/usr/tree/deep/file", bytesOf("the real file"), 0o600)
  await filesystem.writeFile("/work/mine", "the page's")
  return made
}
/** By root, for a program may not. */
function plantSecondName({ beside }: FileRuntime): void {
  expect(beside.root.link(GIT, SECOND)).toBe(0)
}
/** All that the system has in `/usr`: names, owners, modes and contents. */
async function system({ filesystem, beside }: FileRuntime): Promise<unknown> {
  const rows = SYSTEM.map((path) => {
    const { uid, mode, size } = beside.root.look(path, false)
    return [path, uid, mode, size]
  })
  const contents = [await filesystem.readText(GIT), await filesystem.readText(SYSTEM.at(-1)!)]
  const directories = await Promise.all(["/usr", "/usr/bin"].map((path) => filesystem.lookup(path)))
  const names = directories.map((each) => each?.kind === "dir" && Array.from(each.children.keys()))
  return { rows, contents, names, files: await filesystem.listFiles("/usr") }
}
/** The names of the links, and what they say. */
const PLANTED = {
  "/work/notes": GIT,
  "/work/out": "/usr/bin",
  "/work/tree": "/usr/tree",
  "/work/new": "/usr/bin/new",
} as const
/** A name for the file itself. */
const SECOND = "/work/second"
const git = { ifContent: bytesOf("the real git") }

const CASES: Readonly<Record<string, readonly [number, (files: Filesystem) => Promise<unknown>]>> =
  {
    "a file is written": [Errno.EACCES, (files) => files.writeFile("/work/notes", "x")],
    "a file in a directory is written": [
      Errno.EACCES,
      (files) => files.writeFile("/work/out/git", "x"),
    ],
    "a file with a second name is written": [Errno.EACCES, (files) => files.writeFile(SECOND, "x")],
    "a file with a second name is written if it is as expected": [
      Errno.EACCES,
      (files) => files.writeFile(SECOND, "x", git),
    ],
    "a file is written if it is as expected": [
      Errno.EACCES,
      (files) => files.writeFile("/work/out/git", "x", git),
    ],
    "a file is made": [Errno.EACCES, (files) => files.writeFile("/work/out/new", "x")],
    "a file is made where nothing may be": [
      Errno.EACCES,
      (files) => files.writeFile("/work/out/new", "x", { exclusive: true }),
    ],
    "a file is made where the link leads": [
      Errno.EACCES,
      (files) => files.writeFile("/work/new", "x"),
    ],
    "a file is made above it": [Errno.EACCES, (files) => files.writeFile("/work/out/../new", "x")],
    "a file is made with its directories": [
      Errno.EACCES,
      (files) => files.writeFile("/work/out/a/b", "x"),
    ],
    "directories are made": [Errno.EACCES, (files) => files.mkdirp("/work/out/a/b")],
    "the mode of a file is changed": [Errno.EPERM, (files) => files.chmod("/work/notes", 0o777)],
    "the mode of a file in a directory is changed": [
      Errno.EPERM,
      (files) => files.chmod("/work/out/git", 0o777),
    ],
    "the mode of a directory is changed": [Errno.EPERM, (files) => files.chmod("/work/out", 0o777)],
    "the mode of a directory is changed from inside": [
      Errno.EPERM,
      (files) => files.chmod("/work/out/.", 0o777),
    ],
    "the mode of a file with a second name is changed": [
      Errno.EPERM,
      (files) => files.chmod(SECOND, 0o777),
    ],
    "something is moved there": [
      Errno.EACCES,
      (files) => files.move("/work/mine", "/work/out/git"),
    ],
    "something is moved into a new directory there": [
      Errno.EACCES,
      (files) => files.move("/work/mine", "/work/out/a/b"),
    ],
    "something is moved away": [Errno.EACCES, (files) => files.move("/work/out/git", "/work/got")],
    "a file is removed": [Errno.EACCES, (files) => files.remove("/work/out/git")],
    "a file is removed if it is as expected": [
      Errno.EACCES,
      (files) => files.remove("/work/out/git", git),
    ],
    // The answer would tell what is in a file that no program may read.
    "a secret file is compared": [
      Errno.EACCES,
      (files) => files.remove("/work/tree/deep/file", { ifContent: bytesOf("a guess") }),
    ],
    "a directory with all that is in it is removed": [
      Errno.EACCES,
      (files) => files.remove("/work/tree/deep"),
    ],
  }
for (const [what, [errno, call]] of Object.entries(CASES))
  test(`${what}, and a program's link leads into the system`, async () => {
    const all = await start()
    const { filesystem, beside } = all
    for (const [name, target] of Object.entries(PLANTED))
      expect(beside.user.symlink(target, name)).toBe(0)
    plantSecondName(all)
    const before = await system(all)
    expect(await errnoOf(call(filesystem))).toBe(errno)
    expect(await system(all)).toEqual(before)
    expect(await filesystem.readText("/work/mine")).toBe("the page's")
  })

test("behind a link the page may do what a program may", async () => {
  const { filesystem, beside } = await start()
  await filesystem.mkdirp("/work/real/sub")
  expect(beside.user.symlink("real", "/work/link")).toBe(0)
  await filesystem.writeFile("/work/link/new/file", "x")
  await filesystem.chmod("/work/link/new/file", 0o600)
  await filesystem.move("/work/mine", "/work/link/mine")
  expect(await filesystem.remove("/work/link/sub")).toBe(true)
  expect(await filesystem.remove("/work/link/mine", { ifContent: bytesOf("the page's") })).toBe(
    true,
  )
  expect(await filesystem.listFiles("/work/real")).toEqual(["/work/real/new/file"])
  // The link itself is only a name.
  await filesystem.move("/work/link", "/work/other")
  expect(await filesystem.remove("/work/other")).toBe(true)
  expect(await filesystem.readText("/work/real/new/file")).toBe("x")
})
test("what is in a directory behind a link goes only if a program may remove it", async () => {
  const all = await start()
  const { filesystem, beside } = all
  expect(beside.user.mkdir("/work/real")).toBe(0)
  // A program may take the directory itself away, but nothing out of it.
  beside.root.mkdir("/work/real/rooted", 0o755, { uid: 0, gid: 0 })
  beside.root.put("/work/real/rooted/file", bytesOf("the system's"), 0o644)
  expect(beside.user.symlink("/work/real", "/work/link")).toBe(0)
  expect(await errnoOf(filesystem.remove("/work/link/rooted"))).toBe(Errno.EACCES)
  const folder = await filesystem.root("/work/link")
  expect(await errnoOf(folder.unlink("rooted", { recursive: true }))).toBe(Errno.EACCES)
  await folder.close()
  expect(await filesystem.readText("/work/real/rooted/file")).toBe("the system's")
})
test("where a path says it word for word, the page changes the system", async () => {
  const all = await start()
  const { filesystem, beside } = all
  plantSecondName(all)
  await filesystem.writeFile("//usr/./bin/../bin//git", "the page's git")
  expect(await filesystem.readText(GIT)).toBe("the page's git")
  await filesystem.chmod(GIT, 0o700)
  await filesystem.writeFile("/usr/bin/../lib/new", "x")
  await filesystem.move("/usr/lib/new", "/usr/bin/new")
  expect(await filesystem.remove("/usr/tree/")).toBe(true)
  expect(await filesystem.remove("/usr/lib")).toBe(true)
  expect(await filesystem.listFiles("/usr")).toEqual([GIT, "/usr/bin/new"])
  expect(beside.root.look(GIT, false)).toMatchObject({ uid: 0, mode: 0o700 })
})

/** What a program does with a directory of its own that the page works in. */
function swap(program: Someone, name: string, target: string): void {
  expect(program.rename(name, "/work/old")).toBe(0)
  expect(program.symlink(target, name)).toBe(0)
}
/** One of the system, in a directory that programs may change. */
function rooted({ beside }: FileRuntime): string {
  beside.root.mkdir("/work/rooted", 0o755, { uid: 0, gid: 0 })
  return "/work/rooted"
}
test("a new file is given away only as long as it has its name", async () => {
  const all = await start()
  const { filesystem, files, beside } = all
  const directory = rooted(all)
  const before = await system(all)
  // The first try is a program's, and is refused.
  onceAfter(files, "open", () =>
    onceAfter(files, "open", () => swap(beside.user, directory, "/usr/bin")),
  )
  // Rust gives it away in the same change that makes it, so there the page goes on with its own file.
  const result = files.inRust ? { answer: undefined } : Errno.ENOENT
  expect(await errnoOf(filesystem.writeFile(`${directory}/git`, "x"))).toEqual(result)
  expect(await system(all)).toEqual(before)
})
test("a new directory is given away only as long as it has its name", async () => {
  const all = await start()
  const { filesystem, files, beside } = all
  const directory = rooted(all)
  const before = await system(all)
  onceAfter(files, "mkdir", () =>
    onceAfter(files, "mkdir", () => swap(beside.user, directory, "/usr")),
  )
  // As with a file, Rust makes it for its owner at once.
  const result = files.inRust ? { answer: undefined } : Errno.EPERM
  expect(await errnoOf(filesystem.mkdirp(`${directory}/bin`))).toEqual(result)
  expect(await system(all)).toEqual(before)
})
test("a directory that becomes a link while the page removes it stays", async () => {
  const all = await start()
  const { filesystem, files, beside } = all
  await filesystem.writeFile("/work/a/tree/file", "x")
  const before = await system(all)
  onceAfter(files, "rmdir", () => swap(beside.user, "/work/a", "/usr"))
  // It is another directory than the one that the page has emptied, so nobody asks for rights any more.
  expect(await errnoOf(filesystem.remove("/work/a/tree"))).toBe(Errno.ESTALE)
  expect(await system(all)).toEqual(before)
})
test("what has the name of a new file by now is not taken back", async () => {
  const { filesystem, files, beside } = await start()
  const end = around(files, "write", () => {
    end()
    expect(beside.user.rename("/work/new", "/work/old")).toBe(0)
    const bytes = bytesOf("the program's")
    expect(beside.user.write("/work/new", bytes)).toBe(bytes.length)
    return -StoreErrno.NOSPC
  })
  expect(await errnoOf(filesystem.writeFile("/work/new", "x"))).toBe(Errno.ENOSPC)
  expect(await filesystem.readText("/work/new")).toBe("the program's")
})

/** Whom Rust acts for, and where it begins. */
interface Asked {
  readonly acts: ActsAs
  readonly from: number
}
const ROOTS: Asked = { acts: ActsAs.Itself, from: ROOT_INO }
test("the look at a path and the change that rests on it are one hold of the lock", async () => {
  const { filesystem, files } = await start()
  const loose = new Set<string>()
  const seen = new Set<string>()
  const CHANGES = OpenFlag.WRITE | OpenFlag.CREAT
  const names = ["chmod", "chown", "mkdir", "open", "rename", "rmdir", "unlink"] as const
  for (const name of names)
    around(files, name, (call, { given, isInRust }) => {
      const flags = Number(given[isInRust ? 1 : 2])
      const isRead = name === "open" && (flags & CHANGES) === 0
      const { acts, from } = { ...ROOTS, ...(isInRust && (given.at(-1) as Partial<Asked>)) }
      const directory = isInRust ? from : given[0]
      const isRoot = isInRust ? acts !== ActsAs.User : inTypeScript(files).uid === 0
      if (!isRoot || directory !== ROOT_INO || isRead) return call()
      seen.add(name)
      // Rust looks and changes in one call, unless the page says that it is root in any case.
      const isOneHold = isInRust ? acts !== ActsAs.Itself : files.lock.held()
      if (!isOneHold) loose.add(name)
      return call()
    })
  await filesystem.writeFile("/usr/lib/new", "x")
  await filesystem.writeFile(GIT, "x")
  await filesystem.chmod(GIT, 0o700)
  await filesystem.move("/usr/lib/new", "/usr/bin/new")
  await filesystem.remove("/usr/bin/new")
  await filesystem.remove(GIT, { ifContent: bytesOf("x") })
  await filesystem.remove("/usr/tree")
  // What Rust makes for the programs' user is theirs from the start.
  const wanted = names.filter((name) => name !== "chown" || !files.inRust)
  expect(Array.from(seen).toSorted()).toEqual(wanted)
  expect(Array.from(loose)).toEqual([])
})
for (const [old, next] of [
  ["one", "two and more"],
  ["longer", "short"],
] as const)
  test(`contents are compared and changed in one hold of the lock: ${old}, ${next}`, async () => {
    const { filesystem, files } = await start()
    await filesystem.writeFile("/work/file", old)
    const held: boolean[] = []
    const ends = (["truncate", "write"] as const).map((name) =>
      around(files, name, (call, { given, isInRust }) => {
        // Rust compares in the call itself, with what the page has seen.
        held.push(isInRust ? given.at(-1) !== undefined : files.lock.held())
        return call()
      }),
    )
    await filesystem.writeFile("/work/file", next, { ifContent: bytesOf(old) })
    for (const end of ends) end()
    expect(held[0]).toBe(true)
    expect(await filesystem.readText("/work/file")).toBe(next)
  })
test("a directory is removed also when names change while the page looks for mounts in it", async () => {
  const { filesystem, files, beside } = await start()
  await filesystem.writeFile("/work/tree/file", "x")
  const rival = new LockKeeper(files, 1)
  const patient = files.patient.bind(files)
  let blocked = false
  let retried = false
  // Take the lock inside the first attempt. patient starts that attempt in a later microtask.
  const contend = (work: () => number): number => {
    if (blocked) {
      const answer = work()
      retried = answer === 0
      return answer
    }
    rival.take()
    try {
      return work()
    } catch (error) {
      blocked = error instanceof LockTaken
      throw error
    } finally {
      rival.drop()
      expect(beside.system.mkdir("/work/other")).toBe(0)
    }
  }
  const withRival = (work: () => number) => patient(() => contend(work))
  const { mayEmpty } = Steps.prototype
  const look = spyOn(Steps.prototype, "mayEmpty").mockImplementationOnce(function (
    this: Steps,
    handle,
  ) {
    const attempt = spyOn(files, "patient").mockImplementationOnce(withRival)
    try {
      return mayEmpty.call(this, handle)
    } finally {
      attempt.mockRestore()
    }
  })
  try {
    expect(await filesystem.remove("/work/tree")).toBe(true)
    expect([blocked, retried]).toEqual([true, true])
    expect(beside.root.isThere("/work/other")).toBe(true)
  } finally {
    look.mockRestore()
  }
})
