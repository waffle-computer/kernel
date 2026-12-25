/** A start asks a volume only for the names that it can't do without, and an erase asks for the same ones. */
import { expect, test } from "bun:test"
import { type Files, FileType, newStat, ROOT_INO, StoreErrno, USER } from "../../core.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import {
  blocksInUse,
  contentsOf,
  CORRUPT,
  damagedAt,
  DONE,
  filesIn,
  imageOf,
  said,
  Site,
  start,
  startUnchecked,
  usedVolume,
} from "./used-volume.ts"

/** Their names take several blocks, which have nothing else in them. */
const NAMES = 300
const MINE = Array.from({ length: 5 }, (_, i) => `/home/user/mine${i}`)
const SHELLS = ["/usr/bin/sh", "/bin/sh"]
const NOTHING = new Uint8Array()

interface Volume {
  /** The folder with many names. */
  readonly folder: string
  readonly programs?: readonly string[]
  /** Path and target. */
  readonly link?: readonly [string, string]
}
function volumeOf({ folder, programs = SHELLS, link }: Volume) {
  const image = imageOf(programs)
  const whole = usedVolume(image, (files) => {
    for (const path of MINE) files.putNow(path, contentsOf(path))
    for (let i = 0; i < NAMES; i++) files.putNow(`${folder}/name-that-takes-room-${i}`, NOTHING)
    if (link) replace(files, ...link)
  })
  return { image, whole }
}
function replace(files: Files, path: string, target: string): void {
  files.makeDirs(target)
  const inside = files.namesIn(path)
  if (typeof inside === "number") files.unlink(ROOT_INO, path)
  else for (const name of inside) files.unlink(ROOT_INO, `${path}/${name}`)
  files.rmdir(ROOT_INO, path)
  files.actFor(0, 0)
  expect(files.symlink(target, ROOT_INO, path)).toBe(0)
}
async function hasMine(files: Files): Promise<boolean> {
  for (const path of MINE) {
    const right = contentsOf(path)
    const read = await files.get(path, right.length + 1)
    if (Buffer.compare(read, right) !== 0) return false
  }
  return true
}

/** Damages every block in turn. Answers what became of the volume where that hit the folder. */
async function damageEach(volume: Volume): Promise<string[]> {
  const { image, whole } = volumeOf(volume)
  const outcomes = new Set<string>()
  for (const at of blocksInUse(whole)) {
    const damaged = damagedAt(whole, at)
    const unchecked = await startUnchecked(damaged, image).catch(() => undefined)
    const site = new Site(damagedAt(whole, at))
    const started = await said(start(damagedAt(whole, at), image))
    const right = unchecked
      ? { at, started: DONE, erased: "EINVAL" }
      : { at, started: CORRUPT, erased: DONE }
    expect({ at, started, erased: await site.erase(image) }).toEqual(right)
    expect(site.files.size).toBe(unchecked ? 1 : 0)
    if (!unchecked) outcomes.add("fails")
    else if (unchecked.namesIn(volume.folder) === -StoreErrno.IO)
      outcomes.add(`starts, own files right: ${await hasMine(await start(damaged, image))}`)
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
    expect(await damageEach(volume)).toEqual(["fails", "starts, own files right: true"])
  },
)

const NEEDED: Readonly<Record<string, Volume>> = {
  "a folder of programs": { folder: "/usr/bin" },
  "a second folder of programs": { folder: "/bin" },
  "a folder of programs behind a link": {
    folder: "/home/user/tools",
    link: ["/bin", "/home/user/tools"],
  },
  "/home": { folder: "/home" },
  "a folder on the way to /work": { folder: "/srv", link: ["/work", "/srv/work"] },
}
test.each(Object.entries(NEEDED))(
  "a volume with damage in %s is damaged for a start, and can be erased",
  async (_, volume) => {
    expect(await damageEach(volume)).toEqual(["fails"])
  },
)

test("a volume with damage in /tmp starts, with nothing in it, and has its files", async () => {
  const { image, whole } = volumeOf({ folder: "/tmp" })
  let hits = 0
  for (const at of blocksInUse(whole)) {
    const damaged = damagedAt(whole, at)
    if (inspect(damaged) !== -StoreErrno.IO) continue
    hits++
    const files = await start(damaged, image)
    expect(files.namesIn("/tmp")).toEqual([".", ".."])
    expect(await hasMine(files)).toBe(true)
  }
  expect(hits).toBeGreaterThan(0)
})
/** What is in the old `/tmp`, or an errno. A volume that can't be opened at all says nothing about that. */
function inspect(file: MemoryFile): string[] | number | undefined {
  try {
    return filesIn(file).namesIn("/tmp")
  } catch {
    return undefined
  }
}

test("a volume begins with an empty /tmp for everybody, and with what the page has put there since", async () => {
  const image = imageOf(["/tmp/tool"])
  const whole = usedVolume(image, (files) => files.putNow("/tmp/old/file", contentsOf("old")))
  for (let i = 0; i < 2; i++) {
    const files = await start(whole, image)
    expect(files.namesIn("/tmp")).toEqual([".", "..", "tool"])
    const stat = newStat()
    expect(files.stat(ROOT_INO, "/tmp", false, stat)).toBe(0)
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
    const whole = usedVolume(image, (files) => {
      files.putNow(kept, contentsOf(kept))
      if (path === "/home") files.rmdir(ROOT_INO, "/home/user")
      if (target === "old/home") expect(files.symlink("/tmp", ROOT_INO, "/home/old")).toBe(0)
      replace(files, path, target)
      // A second link on the way, which leads into the old folder too.
      files.makeDirs("/tmp/bin")
      if (target === "/srv/bin") replace(files, target, "/tmp/bin")
    })
    for (let i = 0; i < 2; i++) {
      const files = await start(whole, image)
      const right = contentsOf(kept)
      expect(await files.get(kept, right.length)).toEqual(right)
      const stat = newStat()
      expect(files.stat(ROOT_INO, path, false, stat)).toBe(0)
      expect(stat.type).toBe(FileType.LINK)
      files.putNow(`${path}/new`, right)
      expect(files.namesIn(path)).toContain("new")
    }
  },
)
