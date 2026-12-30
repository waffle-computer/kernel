/** `/etc/machine-id` and the time zones, as programs find them. */
import { requiredVolumes } from "../../../core/volume-calls.ts"
import { afterAll, expect, test } from "bun:test"
import { readZoneTzif } from "../../../../../core/tz/loader.ts"
import type { ZoneEntry } from "../../../../../core/tz/lookup.ts"
import { BLOCK } from "../../../../../kernel/abi/calls.ts"
import { KernelError } from "../../../../../kernel/page/own/kernel-error.ts"
import { fillOnPage } from "../../../../../kernel/page/own/fill-on-page.ts"
import { AsRoot } from "../../../../../kernel/page/own/as-root.ts"
import { LastCalls } from "../../../../../kernel/page/own/last-calls.ts"
import { MACHINE_ID, nameMachine } from "../../../../../kernel/page/own/machine-id.ts"
import { addNameFiles } from "../../../../../kernel/page/own/name-files.ts"
import { Supplies } from "../../../../../kernel/page/own/supplies.ts"
import { LOCALTIME, ZONES, Zones } from "../../../../../kernel/page/own/zones.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { MountField } from "../../../../../kernel/tables/store.ts"
import { mountRow } from "../../../../../kernel/tables/mounts.ts"
import { Errno } from "../../../../../kernel/tables/files.ts"
import type { Beside } from "../../beside.ts"
import { machineOf } from "./machine.ts"
import { PathRows } from "../../../core/path-rows.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const ID = "0123456789abcdef0123456789abcdef"
const OTHER_ID = "fedcba9876543210fedcba9876543210"
const TOKYO = "Asia/Tokyo"
/** Longer than a step that need not wait. */
const WAITS_MS = 20
const TOO_LATE_MS = 5000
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
const namesIn = ({ root }: Beside, path: string): string[] =>
  root.names(path).map(({ name }) => name)
const readIn = ({ root }: Beside, path: string): string => textOf(root.read(path))

test("the machine's name is written once, and again only when it is another one", async () => {
  const { files, beside } = machineOf()
  const root = new AsRoot(files)
  await nameMachine(root, ID)
  expect(readIn(beside, MACHINE_ID)).toBe(`${ID}\n`)
  const { times } = beside.root.look(MACHINE_ID)
  await nameMachine(root, ID)
  expect(beside.root.look(MACHINE_ID).times).toEqual(times)
  await nameMachine(root, OTHER_ID)
  expect(readIn(beside, MACHINE_ID)).toBe(`${OTHER_ID}\n`)
})
test("a missing machine id is created at the end of a chain of links", async () => {
  const { files, beside } = machineOf()
  const { root } = beside
  root.symlink("second", MACHINE_ID)
  root.symlink("/etc/id", "/etc/second")
  await nameMachine(new AsRoot(files), ID)
  expect(root.readlink(MACHINE_ID)).toBe("second")
  expect(root.readlink("/etc/second")).toBe("/etc/id")
  expect(readIn(beside, "/etc/id")).toBe(`${ID}\n`)
})
test("a machine id never creates a missing parent of its target", async () => {
  const { files, beside } = machineOf()
  beside.root.symlink("via/id", MACHINE_ID)
  beside.root.symlink("missing", "/etc/via")
  await expect(nameMachine(new AsRoot(files), ID)).rejects.toMatchObject({ errno: Errno.NOENT })
  expect(beside.root.isThere("/etc/missing")).toBe(false)
})
test("a machine's name that is a directory is an error, not a second name", async () => {
  const { files, beside } = machineOf()
  beside.root.mkdir(MACHINE_ID)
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
  const patient = files.patient.bind(files)
  files.patient = () => patient(() => BLOCK)
  const naming = nameMachine(new AsRoot(files), ID).catch(String)
  await Bun.sleep(WAITS_MS)
  end.abort()
  const late = Bun.sleep(TOO_LATE_MS).then(() => "still waits")
  expect(await Promise.race([naming, late])).toContain("Runtime is disposed")
})

test("the files for names are there, and what somebody else has put in their place stays", async () => {
  const { files, beside } = machineOf()
  const nowhere = "/nowhere"
  beside.root.put("/etc/hosts", bytesOf("mine"))
  beside.root.symlink(nowhere, "/etc/resolv.conf")
  await addNameFiles(new AsRoot(files))
  expect(readIn(beside, "/etc/hosts")).toBe("mine")
  expect(beside.root.readlink("/etc/resolv.conf")).toBe(nowhere)
  expect(readIn(beside, "/etc/services")).toContain("https\t443/tcp\n")
  expect(beside.root.look("/etc/services")).toMatchObject({ uid: 0, gid: 0, mode: 0o644 })
  expect(namesIn(beside, "/etc").toSorted()).toEqual(["hosts", "resolv.conf", "services"])
})
test("a start that was cut short leaves no half of a file for names", async () => {
  const { files, beside } = machineOf()
  const volume = requiredVolumes(beside.world).mount("/etc", { pages: 0 })
  expect(volume).toBeGreaterThan(0)
  const adding = addNameFiles(new AsRoot(files))
  await expect(adding).rejects.toBeInstanceOf(KernelError)
  await expect(adding).rejects.toMatchObject({ errno: Errno.NOSPC })
  expect(beside.root.isThere("/etc/hosts")).toBe(false)
  files.w[mountRow(volume) + MountField.LIMIT] = 64
  await addNameFiles(new AsRoot(files))
  expect(readIn(beside, "/etc/hosts")).toStartWith("127.0.0.1\tlocalhost\n")
})

test("the page's zone is a link, and nothing is loaded before somebody reads a zone", async () => {
  const { files, beside } = machineOf()
  const { zones, supplies, read } = await zonesIn(files)
  expect(beside.root.readlink(LOCALTIME)).toBe(`${ZONES}/${TOKYO}`)
  // What the page does when a program asks for the two names.
  await zones.name(`${ZONES}/Asia`)
  await zones.name(`${ZONES}/${TOKYO}`)
  expect(read).toEqual([])
  const wanted = (await readZoneTzif(TOKYO))!
  expect(beside.root.look(LOCALTIME).size).toBe(wanted.length)
  const { row, source } = new PathRows(beside.world).look(LOCALTIME, true)
  const bytes = await supplies.bringOf(source)!(source, new AbortController().signal)
  expect(await fillOnPage(files)(row, source, bytes)).toBe(0)
  expect(beside.root.read(LOCALTIME)).toEqual(new Uint8Array(wanted))
  expect(read).toEqual([TOKYO])
})
test("a name that is no zone stays without a file, and so does one elsewhere", async () => {
  const { files, beside } = machineOf()
  const { zones } = await zonesIn(files)
  for (const name of ["Asia/Nowhere", "../x", "asia/tokyo"]) await zones.name(`${ZONES}/${name}`)
  await zones.name("/usr/share/other")
  expect(namesIn(beside, ZONES)).toEqual([])
  expect(beside.root.isThere("/usr/share/other")).toBe(false)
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
  const { files, beside } = machineOf()
  const own = `${ZONES}/Mine`
  beside.root.mkdir(ZONES)
  beside.root.put(own, bytesOf("mine"))
  beside.root.symlink(own, LOCALTIME)
  await zonesIn(files)
  expect(beside.root.readlink(LOCALTIME)).toBe(own)
  expect(namesIn(beside, ZONES)).toEqual(["Mine"])
  expect(readIn(beside, LOCALTIME)).toBe("mine")
})
test("a page in another zone changes the link that a page has made", async () => {
  const { files, beside } = machineOf()
  await zonesIn(files)
  // The next page has the same volume, but nothing of what was mounted in it.
  expect(requiredVolumes(beside.world).unmount(ZONES)).toBe(0)
  await zonesIn(files, "Europe/Paris")
  expect(beside.root.readlink(LOCALTIME)).toBe(`${ZONES}/Europe/Paris`)
})
