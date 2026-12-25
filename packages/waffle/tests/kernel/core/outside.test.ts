/** A directory whose files are not in the tables: what the walk says of it, and what all calls do that nobody has told of it. */
import { beforeEach, expect, test } from "bun:test"
import { EBADF, EINVAL, ESPIPE } from "../../../core/control/errno.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { pipe } from "../compare/case.ts"
import { Program } from "../compare/program.ts"
import {
  Access,
  FROM_ELSEWHERE,
  Kind,
  OUTSIDE,
  P,
  ROOT_INO,
  StoreErrno,
  type Task,
  Volumes,
} from "../core.ts"
import { AT_CWD, copyOf, differences, makeWorld, tablesOf, type World } from "../world.ts"
import {
  addKind,
  FOLDER,
  LINKS,
  mountOutside,
  openInFolder,
  PARENTS,
  type PathCase,
  PATHS,
  Start,
} from "./outside.ts"

const FD = 3
let world: World
let folder: number
let places: Readonly<Record<NonNullable<PathCase["from"]>, number>>

beforeEach(() => {
  world = makeWorld()
  const { files, kernel, seat } = world
  addKind(kernel)
  for (const [path, target] of Object.entries(LINKS)) files.symlink(target, ROOT_INO, path)
  expect(files.makeDirs("/proc")).toBe(0)
  expect(new Volumes(files).mount("/proc", { computed: true })).toBeGreaterThan(0)
  folder = mountOutside(files)
  places = { start: 77, cwd: openInFolder(world, folder), fd: openInFolder(world, folder, FD) }
  files.actFor(0, 0, seat.proc.slot)
})

type Look = "find" | "parentOf"
/** What the walk answers, and what is left of the path. */
function walked(look: Look, { path, start = Start.ROOT }: PathCase): string {
  const { files } = world
  const { outside } = files.paths
  Object.assign(outside, { directory: 0, from: FROM_ELSEWHERE, rest: "nobody has said" })
  let dir = ROOT_INO
  if (start === Start.OPEN) dir = files.find(ROOT_INO, Start.OPEN, true)
  // `base` in `fast.ts` does this for a call.
  if (start === Start.IN_FOLDER) {
    dir = folder
    outside.from = places.start
  }
  const result = look === "find" ? files.find(dir, path, true) : files.parentOf(dir, path)
  expect([path, result, outside.directory]).toEqual([path, OUTSIDE, folder])
  const from = Object.entries(places).find(([, row]) => row === outside.from)?.[0]
  return `${from ?? outside.from} ${outside.rest}`
}
const wanted = ({ from, rest }: PathCase): string => `${from ?? FROM_ELSEWHERE} ${rest}`

test("the walk says where a path leaves the tables, and what is left of it", () => {
  expect(PATHS.map((one) => walked("find", one))).toEqual(PATHS.map(wanted))
})
test("so it does for a call that is about the last name", () => {
  expect(PARENTS.map((one) => walked("parentOf", one))).toEqual(PARENTS.map(wanted))
})
test("nothing else is outside, and a link to it is still a link", () => {
  const { files } = world
  const inode = (path: string, follow = true): number => files.find(ROOT_INO, path, follow)
  expect(inode("/to", false)).toBeGreaterThan(0)
  expect(files.parentOf(ROOT_INO, FOLDER)).toBe(inode("/open"))
  expect(inode("/open/e")).toBeGreaterThan(0)
  expect(inode("/open/a/x")).toBe(-StoreErrno.NOTDIR)
  // Nobody remembers this path for the next time.
  expect(inode(`${FOLDER}/a`)).toBe(OUTSIDE)
  files.paths.outside.directory = 0
  expect(inode(`${FOLDER}/a`)).toBe(OUTSIDE)
  expect(files.paths.outside.directory).toBe(folder)
})
test("whoever looks for a directory with another user's rights gets there too", () => {
  const { files } = world
  files.actFor(1002, 200)
  expect(files.find(ROOT_INO, `${FOLDER}/a`, true)).toBe(OUTSIDE)
})

/** Each call with a path, in the folder and from an open file in it. */
function callsOn(path: string, dirfd: number): Readonly<Record<string, number>> {
  const { calls, seat } = world
  const p: Task = seat.proc
  const link = calls.readlink(p, dirfd, path)
  return {
    access: calls.access(p, dirfd, path, 0, true),
    chmod: calls.chmod(p, dirfd, path, true, 0o700),
    create: calls.open(p, dirfd, path, true, Open.CREAT, Access.Read | Access.Write, 0, 0o600),
    empty: calls.open(p, dirfd, path, true, Open.TRUNC, Access.Write, 0, 0),
    linkFrom: calls.link(p, dirfd, path, false, AT_CWD, "/open/hard"),
    linkTo: calls.link(p, AT_CWD, "/open/a", false, dirfd, path),
    mkdir: calls.mkdir(p, dirfd, path, 0o700),
    open: calls.open(p, dirfd, path, true, 0, Access.Read, 0, 0),
    readlink: typeof link === "number" ? link : 0,
    renameFrom: calls.rename(p, dirfd, path, AT_CWD, "/open/moved"),
    renameTo: calls.rename(p, AT_CWD, "/open/a", dirfd, path),
    rmdir: calls.rmdir(p, dirfd, path),
    symlink: calls.symlink(p, "a", dirfd, path),
    unlink: calls.unlink(p, dirfd, path),
  }
}
test("a call that nobody has told of the folder refuses, and changes nothing", () => {
  const { files } = world
  const before = copyOf(tablesOf(world))
  for (const [path, dirfd] of [
    [`${FOLDER}/a`, AT_CWD],
    ["a", FD],
    ["a", AT_CWD],
  ] as const) {
    const answers = callsOn(path, dirfd)
    const wrong = Object.entries(answers).filter(([, errno]) => errno !== -StoreErrno.NOTSUP)
    expect([path, wrong]).toEqual([path, []])
  }
  expect(differences(before, tablesOf(world))).toEqual([])
  files.actFor(0, 0)
  expect(files.find(ROOT_INO, "/open/a", true)).toBeGreaterThan(0)
})
test("a read at a place asks the kind of the file, once nothing else is wrong", () => {
  const { calls } = world
  const program = new Program(world, false)
  // The lowest descriptors that are free.
  const [reads, writes, nobodyHas] = [0, 1, 40]
  expect(pipe(program)).toBe(0)
  expect(program.write(writes, 10)).toBe(0)
  const answers = (position: number): unknown =>
    [reads, writes, FD, nobodyHas].map((fd) => program.readAt(fd, position, 4))
  expect(answers(0)).toEqual([ESPIPE, EBADF, ESPIPE, EBADF])
  expect(answers(-1)).toEqual([EINVAL, EINVAL, EINVAL, EINVAL])

  const asked: number[][] = []
  calls.added[Kind.FOLDER] = {
    type: 0,
    read: () => -ESPIPE,
    write: () => -ESPIPE,
    readAt: (_, file, into, position) => {
      asked.push([file, into.length, position])
      return into.fill(position).length
    },
  }
  expect(answers(-1)).toEqual([EINVAL, EINVAL, EINVAL, EINVAL])
  expect(asked).toEqual([])
  expect(answers(5)).toEqual([ESPIPE, EBADF, 0, EBADF])
  expect(asked).toEqual([[places.fd, 4, 5]])
  expect(program.readAt(FD, 9, 2)).toBe(0)
  expect(Array.from(program.moved())).toEqual([9, 9])
})
test("what is open in the folder keeps it, and without that it goes", () => {
  const { files, kernel, seat, calls } = world
  const volumes = new Volumes(files)
  files.actFor(0, 0)
  expect(volumes.mount(FOLDER, { outside: true })).toBe(-StoreErrno.BUSY)
  expect(volumes.mount(`${FOLDER}/a`)).toBe(-StoreErrno.NOTSUP)
  expect(volumes.unmount(`${FOLDER}/a`)).toBe(-StoreErrno.NOTSUP)
  expect(volumes.unmount(FOLDER)).toBe(-StoreErrno.BUSY)
  expect(kernel.close(seat.proc.home, FD)).toBe(0)
  expect(volumes.unmount(FOLDER)).toBe(-StoreErrno.BUSY)
  expect(kernel.proc(seat.proc.home, P.Cwd)).toBe(places.cwd + 1)
  expect(calls.chdir(seat.proc, "/")).toBe(0)
  files.actFor(0, 0)
  expect(volumes.unmount(`${FOLDER}/`)).toBe(0)
  expect(files.find(ROOT_INO, `${FOLDER}/a`, true)).toBe(-StoreErrno.NOENT)
  expect(files.find(ROOT_INO, FOLDER, true)).toBeGreaterThan(0)
})
