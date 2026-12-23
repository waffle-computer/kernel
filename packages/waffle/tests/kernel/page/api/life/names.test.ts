/** `/etc/machine-id` and the time zones, as programs find them. */
import { expect, test } from "bun:test"
import { readZoneTzif } from "../../../../../core/tz/loader.ts"
import type { ZoneEntry } from "../../../../../core/tz/lookup.ts"
import { MACHINE_ID, nameMachine } from "../../../../../kernel/page/api/life/machine-id.ts"
import { LOCALTIME, ZONES, Zones } from "../../../../../kernel/page/api/life/zones.ts"
import { PageStore } from "../../../../../kernel/page/own/store.ts"
import { type Files, newStat, ROOT_INO, StoreErrno as Errno, Volumes } from "../../../core.ts"
import { machineOf } from "./machine.ts"

const ID = "0123456789abcdef0123456789abcdef"
const OTHER_ID = "fedcba9876543210fedcba9876543210"
const TOKYO = "Asia/Tokyo"
const HERE: readonly string[] = [".", ".."]
const signal = new AbortController().signal
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

async function zonesIn(files: Files, zone = TOKYO) {
  const read: string[] = []
  const zones = new Zones(zone, async (entry: ZoneEntry) => {
    read.push(entry.id)
    return (await readZoneTzif(entry.id))!
  })
  await zones.open(files)
  return { zones, read }
}
function namesIn(files: Files, path: string): string[] {
  const names = files.namesIn(path)
  if (typeof names === "number") throw new Error(`${path}: ${names}`)
  return names.filter((name) => !HERE.includes(name))
}
const linkOf = (files: Files): string | number => files.readlink(ROOT_INO, LOCALTIME)
function statOf(files: Files, path: string) {
  const stat = newStat()
  return { errno: files.stat(ROOT_INO, path, true, stat), stat }
}

test("the machine's name is written once, and again only when it is another one", async () => {
  const { files } = machineOf()
  const store = new PageStore(files)
  await nameMachine(store, ID)
  expect(textOf(await store.read(MACHINE_ID))).toBe(`${ID}\n`)
  const { stat } = statOf(files, MACHINE_ID)
  const changed = stat.times.slice()
  await nameMachine(store, ID)
  expect(statOf(files, MACHINE_ID).stat.times).toEqual(changed)
  await nameMachine(store, OTHER_ID)
  expect(textOf(await store.read(MACHINE_ID))).toBe(`${OTHER_ID}\n`)
})
test("a machine's name that is a directory is an error, not a second name", async () => {
  const { files } = machineOf()
  files.makeDirs(MACHINE_ID)
  const failing = nameMachine(new PageStore(files), ID).then(
    () => "named",
    () => "refused",
  )
  expect(await failing).toBe("refused")
})

test("the page's zone is a link, and nothing is loaded before somebody reads a zone", async () => {
  const { files } = machineOf()
  const { zones, read } = await zonesIn(files)
  expect(linkOf(files)).toBe(`${ZONES}/${TOKYO}`)
  // What the page does when a program asks for the two names.
  await zones.name(`${ZONES}/Asia`)
  await zones.name(`${ZONES}/${TOKYO}`)
  expect(read).toEqual([])
  const { errno, stat } = statOf(files, LOCALTIME)
  expect(errno).toBe(0)
  const wanted = (await readZoneTzif(TOKYO))!
  expect(stat.size).toBe(wanted.length)
  const source = stat.source.slice()
  const bytes = await zones.contents(source, signal)
  expect(files.fillContents(stat.row, source, bytes)).toBe(0)
  expect(await new PageStore(files).read(LOCALTIME)).toEqual(new Uint8Array(wanted))
  expect(read).toEqual([TOKYO])
})
test("a name that is no zone stays without a file, and so does one elsewhere", async () => {
  const { files } = machineOf()
  const { zones } = await zonesIn(files)
  for (const name of ["Asia/Nowhere", "../x", "asia/tokyo"]) await zones.name(`${ZONES}/${name}`)
  await zones.name("/usr/share/other")
  expect(namesIn(files, ZONES)).toEqual([])
  expect(files.stat(ROOT_INO, "/usr/share/other", false, newStat())).toBe(-Errno.NOENT)
})
test("contents that are no zone's are refused", async () => {
  const { zones } = await zonesIn(machineOf().files)
  const failing = zones.contents(new Int32Array(8), signal).then(
    () => "brought",
    () => "refused",
  )
  expect(await failing).toBe("refused")
})
test("zones and a link that somebody has put into the volume are kept", async () => {
  const { files } = machineOf()
  const own = `${ZONES}/Mine`
  files.makeDirs(ZONES)
  files.putNow(own, bytesOf("mine"))
  files.symlink(own, ROOT_INO, LOCALTIME)
  await zonesIn(files)
  expect(linkOf(files)).toBe(own)
  expect(namesIn(files, ZONES)).toEqual(["Mine"])
  expect(textOf(await new PageStore(files).read(LOCALTIME))).toBe("mine")
})
test("a page in another zone changes the link that a page has made", async () => {
  const { files } = machineOf()
  await zonesIn(files)
  // The next page has the same volume, but nothing of what was mounted in it.
  expect(new Volumes(files).unmount(ZONES)).toBe(0)
  await zonesIn(files, "Europe/Paris")
  expect(linkOf(files)).toBe(`${ZONES}/Europe/Paris`)
})
