/** `/etc/machine-id` and the time zones, as programs find them. */
import { expect, test } from "bun:test"
import { readZoneTzif } from "../../../../../core/tz/loader.ts"
import type { ZoneEntry } from "../../../../../core/tz/lookup.ts"
import { BLOCK } from "../../../../../kernel/abi/calls.ts"
import { AsRoot } from "../../../../../kernel/page/own/as-root.ts"
import { LastCalls } from "../../../../../kernel/page/own/last-calls.ts"
import { MACHINE_ID, nameMachine } from "../../../../../kernel/page/own/machine-id.ts"
import { addNameFiles } from "../../../../../kernel/page/own/name-files.ts"
import { Supplies } from "../../../../../kernel/page/own/supplies.ts"
import { LOCALTIME, ZONES, Zones } from "../../../../../kernel/page/own/zones.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { type Files, newStat, ROOT_INO, StoreErrno as Errno, Volumes } from "../../../core.ts"
import { machineOf } from "./machine.ts"

const ID = "0123456789abcdef0123456789abcdef"
const OTHER_ID = "fedcba9876543210fedcba9876543210"
const TOKYO = "Asia/Tokyo"
/** More than any zone has. */
const MOST_BYTES = 10_000
/** Longer than a step that need not wait. */
const WAITS_MS = 20
const TOO_LATE_MS = 5000
const HERE: readonly string[] = [".", ".."]
const NO_HANDLE = 0
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

async function zonesIn(files: PageFiles, zone = TOKYO) {
  const read: string[] = []
  const supplies = new Supplies()
  const zones = new Zones(zone, supplies, async (entry: ZoneEntry) => {
    read.push(entry.id)
    return (await readZoneTzif(entry.id))!
  })
  await zones.open(new AsRoot(files))
  return { zones, supplies, read }
}
function namesIn(files: Files, path: string): string[] {
  const names = files.namesIn(path)
  if (typeof names === "number") throw new Error(`${path}: ${names}`)
  return names.filter((name) => !HERE.includes(name))
}
/** All of it, if it is no longer than any that these tests make. */
const contentsOf = (files: Files, path: string): Promise<Uint8Array> => files.get(path, MOST_BYTES)
const linkOf = (files: Files): string | number => files.readlink(ROOT_INO, LOCALTIME)
function statOf(files: Files, path: string) {
  const stat = newStat()
  return { errno: files.stat(ROOT_INO, path, true, stat), stat }
}

test("the machine's name is written once, and again only when it is another one", async () => {
  const { files } = machineOf()
  const root = new AsRoot(files)
  await nameMachine(root, ID)
  expect(textOf(await contentsOf(files, MACHINE_ID))).toBe(`${ID}\n`)
  const { stat } = statOf(files, MACHINE_ID)
  const changed = stat.times.slice()
  await nameMachine(root, ID)
  expect(statOf(files, MACHINE_ID).stat.times).toEqual(changed)
  await nameMachine(root, OTHER_ID)
  expect(textOf(await contentsOf(files, MACHINE_ID))).toBe(`${OTHER_ID}\n`)
})
test("a machine's name that is a directory is an error, not a second name", async () => {
  const { files } = machineOf()
  files.makeDirs(MACHINE_ID)
  const failing = nameMachine(new AsRoot(files), ID).then(
    () => "named",
    () => "refused",
  )
  expect(await failing).toBe("refused")
})
test("what the page writes for itself waits no longer than its runtime's end allows", async () => {
  const end = new AbortController()
  const { files } = machineOf(undefined, new LastCalls(0, end.signal))
  // As when the disk has to bring the directory, and never does.
  files.open = () => BLOCK
  const naming = nameMachine(new AsRoot(files), ID).catch(String)
  await Bun.sleep(WAITS_MS)
  end.abort()
  const late = Bun.sleep(TOO_LATE_MS).then(() => "still waits")
  expect(await Promise.race([naming, late])).toContain("Runtime is disposed")
})

test("the files for names are there, and what somebody else has put in their place stays", async () => {
  const { files } = machineOf()
  const nowhere = "/nowhere"
  files.putNow("/etc/hosts", bytesOf("mine"))
  files.symlink(nowhere, ROOT_INO, "/etc/resolv.conf")
  await addNameFiles(new AsRoot(files))
  expect(textOf(await contentsOf(files, "/etc/hosts"))).toBe("mine")
  expect(files.readlink(ROOT_INO, "/etc/resolv.conf")).toBe(nowhere)
  expect(textOf(await contentsOf(files, "/etc/services"))).toContain("https\t443/tcp\n")
  expect(statOf(files, "/etc/services").stat).toMatchObject({ uid: 0, gid: 0, mode: 0o644 })
  expect(namesIn(files, "/etc").toSorted()).toEqual(["hosts", "resolv.conf", "services"])
})
test("a start that was cut short leaves no half of a file for names", async () => {
  const { files } = machineOf()
  const { write } = files
  files.write = () => -Errno.NOSPC
  await expect(addNameFiles(new AsRoot(files))).rejects.toThrow()
  expect(statOf(files, "/etc/hosts").errno).toBe(-Errno.NOENT)
  files.write = write
  await addNameFiles(new AsRoot(files))
  expect(textOf(await contentsOf(files, "/etc/hosts"))).toStartWith("127.0.0.1\tlocalhost\n")
})

test("the page's zone is a link, and nothing is loaded before somebody reads a zone", async () => {
  const { files } = machineOf()
  const { zones, supplies, read } = await zonesIn(files)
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
  const bytes = await supplies.bringOf(source)!(source, new AbortController().signal)
  expect(files.fillContents(stat.row, source, bytes)).toBe(0)
  expect(await contentsOf(files, LOCALTIME)).toEqual(new Uint8Array(wanted))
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
test("contents that nobody has named are refused", async () => {
  const { supplies } = await zonesIn(machineOf().files)
  const failing = supplies
    .contents(new Int32Array(8), new AbortController().signal, NO_HANDLE)
    .then(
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
  expect(textOf(await contentsOf(files, LOCALTIME))).toBe("mine")
})
test("a page in another zone changes the link that a page has made", async () => {
  const { files } = machineOf()
  await zonesIn(files)
  // The next page has the same volume, but nothing of what was mounted in it.
  expect(new Volumes(files).unmount(ZONES)).toBe(0)
  await zonesIn(files, "Europe/Paris")
  expect(linkOf(files)).toBe(`${ZONES}/Europe/Paris`)
})
