/** A start asks a volume only for the names that it can't do without, and an erase asks for the same ones. */
import { afterAll, expect, test } from "bun:test"
import { Making } from "../../../../kernel/core/making.ts"
import type { Programs } from "../../../store/programs.ts"
import { newStat, StoreErrno, USER } from "../../core.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import {
  blocksInUse,
  contentsOf,
  CORRUPT,
  damagedAt,
  DONE,
  imageOf,
  namesIn,
  programsOn,
  put,
  read,
  said,
  Site,
  start,
  startUnchecked,
  usedVolume,
} from "./used-volume.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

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
async function volumeOf({ folder, programs: paths = SHELLS, link }: Volume) {
  const image = imageOf(paths)
  const whole = await usedVolume(image, (programs) => {
    for (const path of MINE) put(programs, path)
    for (let i = 0; i < NAMES; i++) put(programs, `${folder}/name-that-takes-room-${i}`, NOTHING)
    if (link) replace(programs, ...link)
  })
  return { image, whole }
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

/** Damages every block in turn. Answers what became of the volume where that hit the folder. */
async function damageEach(volume: Volume): Promise<string[]> {
  const { image, whole } = await volumeOf(volume)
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
    else if (namesIn(unchecked, volume.folder) === -StoreErrno.IO)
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
  "a folder of programs behind a link that isn't in the top directory": {
    folder: "/srv/programs",
    link: ["/usr/bin", "/srv/programs"],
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
 * others. A volume that can't be opened at all says nothing about that.
 */
function losesTemporary(file: MemoryFile): boolean {
  try {
    const programs = programsOn(file)
    return (
      typeof namesIn(programs, "/") !== "number" && namesIn(programs, "/tmp") === -StoreErrno.IO
    )
  } catch {
    return false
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
