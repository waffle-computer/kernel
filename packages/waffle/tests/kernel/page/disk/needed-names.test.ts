/** A start asks a volume only for the names that it can't do without, and an erase asks for the same ones. */
import { expect, test } from "bun:test"
import { ROOT_INO, StoreErrno, type Files } from "../../core.ts"
import {
  blocksInUse,
  contentsOf,
  CORRUPT,
  damagedAt,
  DONE,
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
  "a folder on the way to /tmp": { folder: "/srv", link: ["/tmp", "/srv/tmp"] },
  "a folder on the way to /work": { folder: "/srv", link: ["/work", "/srv/work"] },
}
test.each(Object.entries(NEEDED))(
  "a volume with damage in %s is damaged for a start, and can be erased",
  async (_, volume) => {
    expect(await damageEach(volume)).toEqual(["fails"])
  },
)
