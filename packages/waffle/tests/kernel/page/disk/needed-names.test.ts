/** A start asks a volume only for the names that it can't do without, and an erase asks for the same ones. */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { Making } from "../../../../kernel/core/making.ts"
import { EMPTIED, needsOf } from "../../../../kernel/page/disk-mount.ts"
import { readVolume } from "../../../../store/disk/volume.ts"
import type { Programs } from "../../../store/programs.ts"
import { FileType, newStat, Errno as StoreErrno } from "../../../../kernel/tables/files.ts"
import { USER } from "../../../../kernel/tables/layout.ts"
import { badAt } from "../../../store/bad-file.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import {
  blocksInUse,
  chosen,
  contentsOf,
  CORRUPT,
  damagedAt,
  DONE,
  imageOf,
  namesIn,
  PAGE,
  programsOf,
  programsOn,
  put,
  read,
  said,
  Site,
  start,
  startUnchecked,
  usedAgain,
  usedVolume,
} from "./used-volume.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

/** The old /tmp cases restart the volume several times per block after three mounts. */
const HANG_MS = 60_000
setDefaultTimeout(HANG_MS)

/** Over three pages of names leave whole blocks that belong only to this folder. */
const LONG_NAME = "name-that-takes-room-".repeat(10)
const NAMES = 60
/** More than one page per folder when all of them are filled. */
const NAMES_IN_EACH = 24
/** Keep enough inodes on either side of the old /tmp to separate it from the last changes. */
const INODES_ON_EACH_SIDE = 100
const MINE = Array.from({ length: 5 }, (_, i) => `/home/user/mine${i}`)
const SHELLS = ["/usr/bin/sh", "/bin/sh"]
const NOTHING = new Uint8Array()

interface Volume {
  /** The folder with many names. Without one, all of them have some. */
  readonly folder?: string
  readonly programs?: readonly string[]
  /** Path and target. */
  readonly link?: readonly [string, string]
}
interface Used {
  readonly image: ReturnType<typeof imageOf>
  readonly whole: MemoryFile
}
async function volumeOf({ folder, programs: paths = SHELLS, link }: Volume): Promise<Used> {
  const image = imageOf(paths)
  const whole = await usedVolume(image, (programs) => {
    for (const path of MINE) put(programs, path)
    if (folder) crowd(programs, folder, NAMES)
    else for (const one of foldersBelow(programs, "")) crowd(programs, one, NAMES_IN_EACH)
    if (link) replace(programs, ...link)
  })
  return { image, whole }
}
function crowd(programs: Programs, folder: string, names: number, prefix = LONG_NAME): void {
  for (let i = 0; i < names; i++) put(programs, `${folder}/${prefix}${i}`, NOTHING)
}
/** All folders of the volume, and the top one as an empty path. What `/dev` and `/proc` have is in no volume. */
function foldersBelow(programs: Programs, folder: string): string[] {
  const stat = newStat()
  const isFolder = (path: string): boolean =>
    programs.stat(path, false, stat) === 0 && stat.type === FileType.DIR
  const paths = (namesIn(programs, folder || "/") as string[])
    .filter((name) => ![".", "..", "dev", "proc"].includes(name))
    .map((name) => `${folder}/${name}`)
  return [folder].concat(paths.filter(isFolder).flatMap((path) => foldersBelow(programs, path)))
}
const makeDirectory = (programs: Programs, path: string): void =>
  expect(programs.make({ kind: Making.DIRECTORY, path })).toBe(0)
function replace(programs: Programs, path: string, target: string): void {
  makeDirectory(programs, target)
  const inside = namesIn(programs, path)
  if (typeof inside === "number") programs.unlink(path)
  else for (const name of inside) programs.unlink(`${path}/${name}`)
  programs.rmdir(path)
  expect(programs.symlink(target, path)).toBe(0)
}
const hasMine = (programs: Programs): boolean =>
  MINE.every((path) => {
    const seen = read(programs, path)
    return typeof seen !== "number" && Buffer.compare(seen, contentsOf(path)) === 0
  })

/**
 * Damages every block in turn, or lets the device not give it. Answers what became of the volume where that hit the folder. The start that
 * nobody has checked is what a system really needs. The choice of a tree has to ask for the same, because nobody can go back to the other
 * tree after it, and a volume that opens without a name must not be closed because of that name.
 */
async function damageEach({ image, whole }: Used, folder = "/"): Promise<string[]> {
  // Check the tree choice before mounting it. Both starts below already build the kernel tables.
  const needs = needsOf(programsOf(image))
  const choose = async (file: MemoryFile) => readVolume(file, EMPTIED, needs)
  const outcomes = new Set<string>()
  for (const at of blocksInUse(whole)) {
    const damaged = damagedAt(whole, at)
    const unchecked = await startUnchecked(damaged, image).catch(() => undefined)
    const site = new Site(damagedAt(whole, at))
    const choice = await said(choose(damagedAt(whole, at)))
    const started = await said(start(damagedAt(whole, at), image))
    const right = unchecked
      ? { at, choice: DONE, started: DONE, erased: "EINVAL" }
      : { at, choice: CORRUPT, started: CORRUPT, erased: DONE }
    expect({ at, choice, started, erased: await site.erase(image) }).toEqual(right)
    expect(site.files.size).toBe(unchecked ? 1 : 0)
    const unread = (): MemoryFile => badAt(whole, at / PAGE)
    const now = await said(startUnchecked(unread(), image))
    expect({ at, now: await said(choose(unread())) }).toEqual({ at, now })
    // Whoever waits for a block looks three times.
    if (now === DONE) expect({ at, now: await said(start(unread(), image)) }).toEqual({ at, now })
    if (!unchecked) outcomes.add("fails")
    else if (namesIn(unchecked, folder) === -StoreErrno.IO)
      outcomes.add(`starts, own files right: ${hasMine(await start(damaged, image))}`)
  }
  return Array.from(outcomes).toSorted()
}

const SPARED: Readonly<Record<string, Volume>> = {
  "/etc": { folder: "/etc" },
  "/usr/share/zoneinfo": { folder: "/usr/share/zoneinfo" },
  "a folder into which /bin/sh leads": {
    folder: "/home/user/tools",
    link: ["/bin/sh", "/home/user/tools/sh"],
  },
  "/bin, where the page puts nothing": { folder: "/bin", programs: ["/usr/bin/sh"] },
  "a folder into which /tmp leads": { folder: "/srv", link: ["/tmp", "/srv/tmp"] },
  "/usr/bin, for a page without programs": { folder: "/usr/bin", programs: [] },
}
test.each(Object.entries(SPARED))(
  "a volume with damage in %s starts, has its files, and is not erased",
  async (_, volume) => {
    const used = await volumeOf(volume)
    const outcomes = await damageEach(used, volume.folder)
    expect(outcomes).toEqual(["fails", "starts, own files right: true"])
  },
)

const NEEDED: Readonly<Record<string, Volume>> = {
  "a folder of programs": { folder: "/usr/bin" },
  "a second folder of programs": { folder: "/bin" },
  "a folder of programs behind a link": {
    folder: "/home/user/tools",
    link: ["/bin", "/home/user/tools"],
  },
  "a folder of programs behind a link that isn't in the top directory": {
    folder: "/srv/programs",
    link: ["/usr/bin", "/srv/programs"],
  },
  "/home": { folder: "/home" },
  "a folder on the way to /work": { folder: "/srv", link: ["/work", "/srv/work"] },
  "a folder to which /work leads by way of /tmp": {
    folder: "/srv",
    link: ["/work", "/tmp/../srv/work"],
  },
  "a folder of programs behind a link that leads up first": {
    folder: "/home/user/tools",
    link: ["/usr/bin", "../home/user/tools"],
  },
  "a folder of programs behind a link that is beside it": {
    folder: "/usr/tools",
    link: ["/usr/bin", "tools"],
  },
  "each folder there is": {},
}
test.each(Object.entries(NEEDED))(
  "a volume with damage in %s is damaged for a start, and can be erased",
  async (_, volume) => {
    expect(await damageEach(await volumeOf(volume), volume.folder)).toEqual(["fails"])
  },
)

test("a volume with damage in /tmp starts, with nothing in it, and has its files", async () => {
  const { image, whole } = await volumeOf({ folder: "/tmp" })
  let hits = 0
  for (const at of blocksInUse(whole)) {
    const damaged = damagedAt(whole, at)
    if (!losesTemporary(damaged)) continue
    hits++
    const programs = await start(damaged, image)
    expect(namesIn(programs, "/tmp")).toEqual([".", ".."])
    expect(hasMine(programs)).toBe(true)
  }
  expect(hits).toBeGreaterThan(0)
})
/**
 * Whether the names in the old `/tmp` can't be read, and those beside it can. A block may have some of both, and no start goes without the
 * others.
 */
const losesTemporary = (file: MemoryFile): boolean =>
  typeof inspect(file, "/") === "object" && inspect(file, "/tmp") === -StoreErrno.IO
test("a volume with damage in the folder of the old /tmp into which /work leads starts", async () => {
  const volume: Volume = { folder: "/tmp/deep", link: ["/work", "/tmp/deep/work"] }
  const used = await volumeOf(volume)
  await damageEach(used, volume.folder)
  const { whole } = used
  const hits = blocksInUse(whole).filter(
    (at) => inspect(damagedAt(whole, at), "/tmp/deep") === -StoreErrno.IO,
  )
  expect(hits.length).toBeGreaterThan(0)
})
/**
 * `/tmp` has its first number as long as nothing was in it when a start came. After that its inode is among those of a user's files, which
 * no start needs. Giving it away is all that a start does to a tree between choosing it and the first name that the kernel looks for. What
 * the old folder had goes later, in steps, when the volume can take changes.
 */
test.each([
  ["with something in it again", true],
  ["and is empty", false],
])("a volume whose /tmp was given away once, %s, starts without its inode", async (_, isUsed) => {
  const image = imageOf(SHELLS)
  const first = await usedVolume(image, (programs) => {
    for (const path of MINE) put(programs, path)
  })
  const whole = usedAgain(
    usedAgain(first, (programs) => {
      put(programs, "/tmp/old")
      // The files that change last are in another node then.
      crowd(programs, "/srv/old", INODES_ON_EACH_SIDE, "old")
    }),
    (programs) => {
      crowd(programs, "/srv/more", INODES_ON_EACH_SIDE, "more")
      if (isUsed) put(programs, "/tmp/again")
    },
  )
  await damageEach({ image, whole })
  // With nothing given away the top folder needs the inode, and so nobody gets anything from it.
  const starts = blocksInUse(whole).filter(
    (at) => inspect(damagedAt(whole, at), "/") === -StoreErrno.IO,
  )
  let hits = 0
  for (const at of starts) {
    const programs = await start(damagedAt(whole, at), image).catch(() => undefined)
    if (!programs) continue
    hits++
    expect(namesIn(programs, "/tmp")).toEqual([".", ".."])
    expect(hasMine(programs)).toBe(true)
  }
  // Its inode is in one block, and what it has can begin the next one.
  expect(hits).toBeGreaterThan(0)
})
test("a volume with damage on the way to /tmp is damaged for a tab, which keeps what is there", async () => {
  const { image, whole } = await volumeOf({ folder: "/srv", link: ["/tmp", "/srv/tmp"] })
  const outcomes = new Set<string>()
  for (const at of blocksInUse(whole)) {
    const started = await said(startUnchecked(damagedAt(whole, at), image, null))
    const choice = await said(chosen(damagedAt(whole, at), image, null))
    expect({ at, choice }).toEqual({ at, choice: started === DONE ? DONE : CORRUPT })
    if (inspect(damagedAt(whole, at), "/srv") === -StoreErrno.IO) outcomes.add(choice)
  }
  expect(Array.from(outcomes)).toEqual([CORRUPT])
})
/** What is in a folder of the volume, before a start empties one, or an errno. A volume that can't be opened at all says nothing about it. */
function inspect(file: MemoryFile, path: string): string[] | number | undefined {
  try {
    return namesIn(programsOn(file), path)
  } catch {
    return undefined
  }
}

test("a volume begins with an empty /tmp for everybody, and with what the page has put there since", async () => {
  const image = imageOf(["/tmp/tool"])
  const whole = await usedVolume(image, (programs) => put(programs, "/tmp/old/file"))
  for (let i = 0; i < 2; i++) {
    const programs = await start(whole, image)
    expect(namesIn(programs, "/tmp")).toEqual([".", "..", "tool"])
    const stat = newStat()
    expect(programs.stat("/tmp", false, stat)).toBe(0)
    expect(stat).toMatchObject({ mode: 0o1777, uid: USER, gid: USER })
  }
})

const INTO_TMP: readonly (readonly [string, string])[] = [
  ["/work", "/tmp/deep/work"],
  ["/home/user", "../tmp/home"],
  ["/home/user", "old/home"],
  ["/home", "/tmp/home"],
  ["/usr/bin", "/tmp/programs"],
  ["/bin", "/srv/bin"],
]
test.each(INTO_TMP)(
  "a volume whose %s is a link to %s starts each time, and has its other files",
  async (path, target) => {
    const image = imageOf(SHELLS)
    const kept = "/srv/kept"
    const whole = await usedVolume(image, (programs) => {
      put(programs, kept)
      if (path === "/home") programs.rmdir("/home/user")
      if (target === "old/home") expect(programs.symlink("/tmp", "/home/old")).toBe(0)
      replace(programs, path, target)
      // A second link on the way, which leads into the old folder too.
      makeDirectory(programs, "/tmp/bin")
      if (target === "/srv/bin") replace(programs, target, "/tmp/bin")
    })
    for (let i = 0; i < 2; i++) {
      const programs = await start(whole, image)
      const right = contentsOf(kept)
      expect(read(programs, kept)).toEqual(right)
      expect(programs.readlink(path)).toBe(target)
      put(programs, `${path}/new`, right)
      expect(namesIn(programs, path)).toContain("new")
    }
  },
)
