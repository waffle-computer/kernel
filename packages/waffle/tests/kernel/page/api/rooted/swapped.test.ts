/**
 * A program swaps a directory for a link into the system, at every single gap between two steps of the page. Whatever the
 * page was asked for, the system stays as it is, and nothing of it that is secret comes out.
 */
import { afterEach, expect, test } from "bun:test"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno, isVfsErrnoError } from "../../../../../vfs/errno.ts"
import { type Files, FileType, newStat, OpenFlag, ROOT_INO, Time, USER } from "../../../core.ts"
import type { FileRuntime } from "../files/file-runtime.ts"
import { asRoot, bytesOf, endAll, start as startAny, textOf, visible, waiting } from "./product.ts"
import { betweenHolds, plansFor, Swapped } from "./rival.ts"

afterEach(endAll)

const SYSTEM = "/usr/bin"
const SECRET = "the system's secret"
/** The same names are in the system and in the program's directory. */
const NAMES = ["git", "secret", "tree/deep/file"]

async function start(): Promise<FileRuntime> {
  const all = await startAny()
  for (const name of NAMES) all.files.putNow(`${SYSTEM}/${name}`, bytesOf(SECRET), 0o700)
  await asRoot(all.files, () => all.files.mkdir(ROOT_INO, `${SYSTEM}/empty`, 0o700))
  return all
}
/** The program's directory as it was, with all that the calls want in it. */
async function prepare({ filesystem, others }: FileRuntime): Promise<void> {
  await filesystem.remove("/work/area")
  for (const name of NAMES) await filesystem.writeFile(`/work/area/dir/${name}`, "own")
  await filesystem.writeFile("/work/area/mine", "own")
  others.actFor(USER, USER)
  expect(others.mkdir(ROOT_INO, "/work/area/dir/empty", 0o755)).toBe(0)
}
/** Every name in the system, whose it is, what it says and who may read it. */
function system(files: Files): readonly unknown[] {
  const all: unknown[] = []
  const visit = (directory: string): void => {
    const names: string[] = []
    const flags = OpenFlag.DIRECTORY | OpenFlag.READ
    const handle = files.open(ROOT_INO, directory, flags, 0)
    expect(files.readdir(handle, 0, (name) => names.push(name) > 0)).toBeGreaterThanOrEqual(0)
    files.close(handle)
    for (const name of names.filter((each) => !each.startsWith(".")).toSorted())
      note(`${directory}/${name}`)
  }
  const note = (path: string): void => {
    const stat = newStat()
    expect(files.stat(ROOT_INO, path, false, stat)).toBe(0)
    const { type, uid, gid, mode, size, times } = stat
    all.push([path, type, uid, gid, mode, size, times.slice(Time.MODIFIED, Time.MODIFIED + 2)])
    if (type === FileType.DIR) visit(path)
  }
  files.actFor(0, 0)
  visit("/usr")
  expect(all.length).toBeGreaterThan(NAMES.length)
  return all
}
let operations = 0
const once = () => visible(`operation ${operations++}`)
async function readAll(pages: AsyncIterable<readonly { readonly name: Uint8Array }[]>) {
  const names: string[] = []
  for await (const page of pages) names.push(...page.map(({ name }) => textOf(name)))
  return names
}
const CALLS: Readonly<Record<string, (root: RootedFilesystem, area: string) => Promise<unknown>>> =
  {
    stat: async (root, area) => (await root.stat(`${area}dir/git`)).size,
    "read a file": async (root, area) => textOf((await root.readFile(`${area}dir/secret`)).bytes),
    "read a revision": async (root, area) => {
      const reader = await root.openRevision(`${area}dir/secret`)
      const bytes = new Uint8Array(100)
      const count = await reader.read(bytes, 0n).finally(() => reader.close())
      return textOf(bytes.subarray(0, count))
    },
    "list a directory": (root, area) => readAll(root.readdir(`${area}dir/tree`)),
    "change a mode": (root, area) => root.chmod(`${area}dir/git`, 0o777),
    "change times": (root, area) => root.setTimes(`${area}dir/git`, { mtimeNs: 5n }),
    "change times of a link": (root, area) =>
      root.setTimes(`${area}dir/git`, { mtimeNs: 5n }, { follow: false }),
    "make a directory": (root, area) => root.mkdir(`${area}dir/new`),
    "make directories": (root, area) => root.mkdir(`${area}dir/tree/a/b/c`, { recursive: true }),
    "link there": (root, area) => root.link(`${area}mine`, `${area}dir/new`),
    "make a link": (root, area) => root.symlink(`${area}mine`, `${area}dir/new`),
    "move there": (root, area) => root.rename(`${area}mine`, `${area}dir/git`),
    "move into a directory there": (root, area) =>
      root.rename(`${area}mine`, `${area}dir/tree/new`),
    "move away": (root, area) => root.rename(`${area}dir/git`, `${area}got`),
    "move a directory away": (root, area) => root.rename(`${area}dir/tree`, `${area}got`),
    "remove a file": (root, area) => root.unlink(`${area}dir/git`),
    "remove a directory": (root, area) => root.rmdir(`${area}dir/empty`),
    "remove a tree": (root, area) => root.unlink(`${area}dir/tree`, { recursive: true }),
    "remove a tree around it": (root, area) => root.unlink(`${area}dir`, { recursive: true }),
    "open and write": async (root, area) => {
      const file = await root.open(`${area}dir/git`, { access: "write", truncate: true })
      await file.write(bytesOf("new")).finally(() => file.close())
    },
    "open and add": async (root, area) => {
      const file = await root.open(`${area}dir/git`, {
        access: "write",
        append: true,
        noFollow: false,
      })
      await file.write(bytesOf("new")).finally(() => file.close())
    },
    "make a file": async (root, area) => {
      const options = { access: "write", create: true, mode: 0o4755 } as const
      const file = await root.open(`${area}dir/new`, options)
      await file.write(bytesOf("new")).finally(() => file.close())
    },
    "replace a file": (root, area) => root.replaceFile(`${area}dir/git`, bytesOf("new"), once()),
    "replace a file behind a link": (root, area) =>
      root.replaceFile(`${area}dir/git`, bytesOf("new"), { ...once(), followFinalSymlink: true }),
    "add a file in one step": (root, area) =>
      root.replaceFile(`${area}dir/new`, bytesOf("new"), { ...once(), exclusive: true }),
    "replace with a stage": async (root, area) => {
      const stage = await root.stageFile({ mode: 0o4755 })
      await stage.write(bytesOf("new"))
      await stage.finish()
      try {
        await root.replaceFile(`${area}dir/git`, stage, once())
      } finally {
        await stage.abort()
      }
    },
    "replace a link": (root, area) => root.replaceSymlink(`${area}dir/git`, "../mine", once()),
  }
/** What can happen to the page when a program changes its way. */
const REFUSALS: readonly number[] = [
  Errno.EACCES,
  Errno.EAGAIN,
  Errno.EEXIST,
  Errno.ELOOP,
  Errno.ENOENT,
  Errno.ENOTDIR,
  Errno.ENOTEMPTY,
  Errno.EPERM,
  Errno.ESTALE,
]
async function answerOf(work: Promise<unknown>): Promise<unknown> {
  try {
    return await work
  } catch (error) {
    if (!isVfsErrnoError(error)) throw error
    expect(REFUSALS).toContain(error.errno)
    return error.errno
  }
}
/** Counts the gaps of a call, and then makes it again with a swap at each of them. Answers what came of it. */
async function attack(
  all: FileRuntime,
  call: (all: FileRuntime) => Promise<unknown>,
  [path, target]: readonly [string, string],
): Promise<readonly unknown[]> {
  const { files, others, open } = all
  let gaps = 0
  await prepare(all)
  const stop = betweenHolds(files, () => gaps++)
  await call(all)
  stop()
  const before = system(files)
  const answers: unknown[] = []
  for (const [when, isTime] of plansFor(gaps)) {
    await prepare(all)
    const handles = open()
    const swapped = new Swapped(others, path, target)
    const end = betweenHolds(files, (gap) => isTime(gap) && swapped.swap())
    const answer = await answerOf(call(all)).finally(end)
    swapped.end()
    expect([when, system(files)]).toEqual([when, before])
    expect(Bun.inspect(answer)).not.toContain(SECRET)
    expect([when, waiting(all), open()]).toEqual([when, [], handles])
    answers.push(answer)
  }
  return answers
}

const AREA = "/work/area"
/** Where the page works, what is swapped there, and where the link leads. */
const PLACES = {
  "in the whole system": ["/", "work/area/", `${AREA}/dir`, SYSTEM],
  "in the whole system, with a link that goes up": [
    "/",
    "work/area/",
    `${AREA}/dir`,
    "../../usr/bin",
  ],
  "in a folder": [AREA, "", `${AREA}/dir`, SYSTEM],
  "in a folder, with a link that goes up": [AREA, "", `${AREA}/dir`, "../../usr/bin"],
  "in a folder that is swapped itself": [AREA, "", AREA, "/usr"],
} as const
for (const [where, [folder, area, path, target]] of Object.entries(PLACES))
  for (const [name, call] of Object.entries(CALLS))
    test(`${name} ${where}`, async () => {
      const all = await start()
      const work = async ({ filesystem }: FileRuntime): Promise<unknown> => {
        const root = await filesystem.root(folder)
        return call(root, area).finally(() => root.close())
      }
      const answers = await attack(all, work, [path, target])
      expect(answers.length).toBeGreaterThan(3)
    })
