/** Files whose bytes are elsewhere: still to come, in the system image, or only on the disk. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Whence } from "../../../../../../kernel/abi/wire.ts"
import { Making } from "../../../../../../kernel/core/making.ts"
import type { Bring } from "../../../../../../kernel/page/own/supplies.ts"
import { SOURCE_WORDS } from "../../../../../../kernel/tables/files.ts"
import { F, FileKind } from "../../../../../../kernel/tables/layout.ts"
import { isInRust } from "../../../../core/files.ts"
import { chooseForFile } from "../../../../scene.ts"
import { SAVED, TOOL } from "../../../api/pixels/source-page.ts"
import { patiently } from "../../../beside.ts"
import {
  codeOf,
  encoder,
  endAfter,
  FOLDER,
  isWaiting,
  numberOf,
  patternOf,
  type TransferScene,
  world,
} from "./world.ts"

await chooseForFile(afterAll)
endAfter(afterEach)

const testInRust = test.skipIf(!isInRust())
const NAME = "theme"
const PATH = `${FOLDER}/${NAME}`
const SOURCE = new Int32Array(SOURCE_WORDS).fill(9)
const OLD_SOURCE = new Int32Array(SOURCE_WORDS).fill(8)
/** A few pages and a part of one. */
const CONTENTS = patternOf(3 * 4096 + 5)
const ALL = CONTENTS.length + 1
const PLACE = 100
const PART = 20

/** The file has its size and what stands for its contents. `isOfImage` is for a program, which can be replaced while it is open. */
const promise = ({ root }: TransferScene, source = SOURCE, isOfImage = false): void => {
  const { length: size } = CONTENTS
  root.make({ kind: Making.LATER, path: PATH, mode: 0o644, size, source, isOfImage })
}
/** A supplier that answers when the test says so. */
function download() {
  const { promise: bytes, resolve, reject } = Promise.withResolvers<Uint8Array>()
  const asked = Promise.withResolvers<AbortSignal>()
  let times = 0
  const bring: Bring = (_source, signal) => {
    times++
    asked.resolve(signal)
    return bytes
  }
  const arrive = (): void => resolve(CONTENTS.slice())
  return { arrive, asked: asked.promise, bring, reject, times: () => times }
}
/** A program that a message has brought. It is updated since then, and its new bytes are still to come. */
async function arrivedLate(scene: TransferScene): Promise<number> {
  const { arrived, listener, place, supplies } = scene
  promise(scene, OLD_SOURCE, true)
  const remove = supplies.add(OLD_SOURCE, () => Promise.resolve(new Uint8Array(CONTENTS.length)))
  const first = listener()
  await first.openFile(place(NAME))
  const fd = arrived.open(PATH)
  await first.end()
  remove()
  promise(scene, SOURCE, true)
  return fd
}
const kindOf = ({ kernel, slot }: TransferScene, fd: number): number =>
  kernel.fileWord(kernel.file(slot, fd), F.Kind)
/** The page closes its own hold on the file a moment after a download has ended. */
async function untilCounts(
  { counts }: TransferScene,
  wanted: ReturnType<TransferScene["counts"]>,
): Promise<void> {
  for (let tries = 0; tries < 1000 && !Bun.deepEquals(counts(), wanted); tries++) await Bun.sleep(1)
  expect(counts()).toEqual(wanted)
}

testInRust("a file has its contents before there is an ID for it", async () => {
  const scene = await world()
  const { counts, listener, peer, place, supplies } = scene
  promise(scene)
  const before = counts()
  const { arrive, asked, bring, times } = download()
  supplies.add(SOURCE, bring)
  const transfers = listener()
  const opening = transfers.openFile(place(NAME))
  await asked
  expect(await isWaiting(opening)).toBe(true)
  arrive()
  const id = await opening
  const fd = numberOf(transfers, id)
  // It never opens the path, so nobody would bring them for it.
  const { program, end } = peer()
  const into = new Uint8Array(PART)
  expect(program.readFrom(fd, into)).toBe(PART)
  expect(into).toEqual(CONTENTS.slice(0, PART))
  expect(await transfers.readAt(id, 0n, ALL)).toEqual(CONTENTS)
  await transfers.release(await transfers.openFile(place(NAME)))
  expect(times()).toBe(1)
  end()
  await transfers.end()
  expect(counts()).toEqual(before)
})

testInRust("an installed program can be sent before anybody has read it", async () => {
  const scene = await world({ tool: CONTENTS })
  const { counts, directories, listener, peer, place } = scene
  const directory = await directories.hold("/bin")
  const before = counts()
  const transfers = listener()
  const id = await transfers.openFile({ ...place("tool"), directory })
  const { program, end } = peer()
  const into = new Uint8Array(PART)
  expect(program.readFrom(numberOf(transfers, id), into)).toBe(PART)
  expect(into).toEqual(CONTENTS.slice(0, PART))
  expect(await transfers.readAt(id, 0n, ALL)).toEqual(CONTENTS)
  end()
  await transfers.end()
  expect(counts()).toEqual(before)
})

testInRust("without its contents a file gets no ID, and nothing stays open", async () => {
  const scene = await world()
  const { counts, listener, place, supplies } = scene
  promise(scene)
  const before = counts()
  const transfers = listener()
  const open = () => codeOf(() => transfers.openFile(place(NAME)))
  expect(await open()).toBe("EIO")
  expect(counts()).toEqual(before)
  const remove = supplies.add(SOURCE, () => Promise.reject(new Error("offline")))
  expect(await open()).toBe("EIO")
  expect(counts()).toEqual(before)
  remove()
  supplies.add(SOURCE, () => Promise.resolve(CONTENTS.slice()))
  expect(await open()).toBe("ok")
  await transfers.end()
  expect(counts()).toEqual(before)
})

testInRust("a user who may not read a file doesn't have it downloaded", async () => {
  const scene = await world()
  const { listener, place, root, supplies } = scene
  promise(scene)
  root.chmod(PATH, 0o600)
  const { bring, times } = download()
  supplies.add(SOURCE, bring)
  expect(await codeOf(() => listener().openFile(place(NAME, 1000, 1000)))).toBe("EACCES")
  expect(times()).toBe(0)
})

testInRust("the end of the listener ends a download that a file waits for", async () => {
  const scene = await world()
  const { counts, listener, place, supplies } = scene
  promise(scene)
  const before = counts()
  const { arrive, asked, bring } = download()
  supplies.add(SOURCE, bring)
  const transfers = listener()
  const opening = codeOf(() => transfers.openFile(place(NAME)))
  const signal = await asked
  await transfers.end()
  expect(await opening).toBe("ECANCELED")
  expect(signal.aborted).toBe(true)
  await untilCounts(scene, before)
  // Too late for this one. The next listener asks again.
  arrive()
  const next = listener()
  expect(await next.readAt(await next.openFile(place(NAME)), 0n, ALL)).toEqual(CONTENTS)
  await next.end()
  expect(counts()).toEqual(before)
})

testInRust("a file that has arrived without its contents gets them for a read", async () => {
  const scene = await world()
  const { counts, listener, peer, supplies, system } = scene
  const before = counts()
  const transfers = listener()
  const fd = await arrivedLate(scene)
  const { id } = transfers.adopt([fd]).handles[0]!
  // Another file has the name by now, and it has other bytes.
  expect(system.rename(PATH, `${PATH}-old`)).toBe(0)
  system.write(PATH, encoder.encode("another"))
  expect(await codeOf(() => transfers.readAt(id, 0n, 1))).toBe("EIO")
  const { arrive, asked, bring } = download()
  supplies.add(SOURCE, bring)
  const reading = transfers.readAt(id, BigInt(PLACE), ALL)
  await asked
  // The read still has the file after that.
  await transfers.release(id)
  expect(counts().files).toBeGreaterThan(before.files)
  const { program, end } = peer()
  arrive()
  expect(await reading).toEqual(CONTENTS.slice(PLACE))
  const into = new Uint8Array(PART)
  expect(program.readFrom(fd, into)).toBe(PART)
  expect(into).toEqual(CONTENTS.slice(0, PART))
  end()
  await transfers.end()
  expect(counts()).toEqual(before)
})

testInRust("the end of the listener ends a read that waits for a download", async () => {
  const scene = await world()
  const { counts, listener, supplies } = scene
  const before = counts()
  const transfers = listener()
  const { id } = transfers.adopt([await arrivedLate(scene)]).handles[0]!
  const { asked, bring } = download()
  supplies.add(SOURCE, bring)
  const reading = codeOf(() => transfers.readAt(id, 0n, ALL))
  const signal = await asked
  await transfers.end()
  expect(await reading).toBe("ECANCELED")
  expect(signal.aborted).toBe(true)
  await untilCounts(scene, before)
})

for (const isStored of [false, true])
  testInRust(
    `an installed file that arrives ${isStored ? "with" : "before"} its contents is read before its sender reads it`,
    async () => {
      const scene = await world({ tool: CONTENTS })
      const { arrived, beside, counts, directories, listener, own, peer, place, system } = scene
      const directory = await directories.hold("/bin")
      const { by } = beside.world
      const before = counts()
      const transfers = listener()
      const fd = arrived.open(TOOL)
      expect(kindOf(scene, fd)).toBe(FileKind.Image)
      // The page puts its bytes into the store for this one.
      if (isStored) await transfers.openFile({ ...place("tool"), directory })
      expect(by.seek(own, fd, PLACE, Whence.SET)).toBe(PLACE)
      const { program: sender, end } = peer()
      const { handles } = transfers.adopt([fd])
      expect(handles).toMatchObject([{ readable: true, pipe: false }])
      const { id } = handles[0]!
      expect(system.rename(TOOL, `${TOOL}-old`)).toBe(0)
      system.write(TOOL, encoder.encode("another"))
      expect(await transfers.readAt(id, 1n, ALL)).toEqual(CONTENTS.slice(1))
      expect(await transfers.readAt(id, BigInt(CONTENTS.length), 1)).toHaveLength(0)
      // The page's reads change neither what the sender has open nor where it is.
      expect(kindOf(scene, fd)).toBe(FileKind.Image)
      const into = new Uint8Array(PART)
      expect(sender.readFrom(fd, into)).toBe(PART)
      expect(into).toEqual(CONTENTS.slice(PLACE, PLACE + PART))
      expect(kindOf(scene, fd)).toBe(FileKind.Regular)
      expect(await transfers.readAt(id, 0n, PART)).toEqual(CONTENTS.slice(0, PART))
      end()
      await transfers.end()
      expect(counts()).toEqual(before)
    },
  )

/** A saved file that a listener has open, and of which nothing is in memory. */
async function cold() {
  const scene = await world({ hasDisk: true })
  const { beside, directories, listener, place, source } = scene
  await patiently(() => beside.root.put(`${SAVED}/${NAME}`, CONTENTS, 0o644))
  const directory = await directories.hold(SAVED)
  source.forget()
  const before = scene.counts()
  const transfers = listener()
  const id = await transfers.openFile({ ...place(NAME), directory })
  source.forget()
  return { ...scene, before, id, transfers }
}

testInRust("pages that are only on the disk come for the page and for a program", async () => {
  const { before, counts, id, peer, source, transfers } = await cold()
  expect(await transfers.readAt(id, BigInt(PLACE), ALL)).toEqual(CONTENTS.slice(PLACE))
  const { program, end } = peer()
  source.forget()
  const into = new Uint8Array(PART)
  const fd = numberOf(transfers, id)
  expect(await patiently(() => program.readFrom(fd, into))).toBe(PART)
  expect(into).toEqual(CONTENTS.slice(0, PART))
  end()
  await transfers.end()
  expect(counts()).toEqual(before)
})

testInRust("the end of the listener ends a read that waits for the disk", async () => {
  const { before, counts, id, source, transfers } = await cold()
  source.stopDisk()
  const reading = codeOf(() => transfers.readAt(id, 0n, ALL))
  expect(await isWaiting(reading)).toBe(true)
  await transfers.end()
  expect(await reading).toBe("ECANCELED")
  expect(counts()).toEqual(before)
})
