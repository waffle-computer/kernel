/** Files and memfds that a listener's service sends and gets: who may open them, and how long they stay. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Open } from "../../../../../../kernel/abi/wire.ts"
import { Access } from "../../../../../../kernel/tables/layout.ts"
import { isInRust } from "../../../../core/files.ts"
import { chooseForFile } from "../../../../scene.ts"
import {
  codeOf,
  encoder,
  endAfter,
  FOLDER,
  keptOf,
  numberOf,
  patternOf,
  textOf,
  world,
} from "./world.ts"

await chooseForFile(afterAll)
endAfter(afterEach)

const testInRust = test.skipIf(!isInRust())
const PATH = `${FOLDER}/keymap`
const NO_NAME = new Uint8Array(0)
const signal = new AbortController().signal
const USER = 1000
/** Many pages and a part of one. All files in memory together have half of the 2 MiB here. */
const MANY_BYTES = 512 * 1024 + 7
const TOO_MANY_BYTES = 4 * 1024 * 1024

testInRust(
  "a file that is sent stays readable without its name, its ID and the listener",
  async () => {
    const { counts, listener, peer, place, system } = await world()
    system.write(PATH, encoder.encode("keys"))
    const before = counts()
    const transfers = listener()
    const id = await transfers.openFile(place("keymap"))
    const pinned = transfers.pin(id)
    const { program, end } = peer()
    pinned.unpin()
    expect(system.unlink(PATH)).toBe(0)
    await transfers.release(id)
    await transfers.end()
    const into = new Uint8Array(8)
    expect(program.readFrom(pinned.descriptor, into)).toBe(4)
    expect(textOf(into.subarray(0, 4))).toBe("keys")
    expect(program.writeTo(pinned.descriptor, encoder.encode("x"))).toBeLessThan(0)
    end()
    expect(counts()).toEqual(before)
  },
)

testInRust("a memfd has all of its bytes, and nobody who gets it can change them", async () => {
  const { counts, listener, peer } = await world()
  const before = counts()
  const transfers = listener()
  const bytes = patternOf(MANY_BYTES)
  const id = await transfers.createMemfd(bytes, encoder.encode("host"))
  expect(Buffer.compare(await transfers.readAt(id, 0n, MANY_BYTES + 1), bytes)).toBe(0)
  expect(await transfers.readAt(id, BigInt(MANY_BYTES), 1)).toHaveLength(0)
  const fd = numberOf(transfers, id)
  const { program, end } = peer()
  expect(program.writeTo(fd, encoder.encode("x"))).toBeLessThan(0)
  const first = new Uint8Array(16)
  // The page has read at places of its own, so the next byte is still the first one.
  expect(program.readFrom(fd, first)).toBe(first.length)
  expect(first).toEqual(bytes.slice(0, first.length))
  end()
  await transfers.end()
  expect(counts()).toEqual(before)
})

testInRust("a memfd can be empty, and a name that is too long is refused", async () => {
  const { counts, listener } = await world()
  const before = counts()
  const transfers = listener()
  const id = await transfers.createMemfd(new Uint8Array(0), NO_NAME)
  expect(await transfers.readAt(id, 0n, 1)).toHaveLength(0)
  await transfers.release(id)
  expect(await codeOf(() => transfers.createMemfd(NO_NAME, new Uint8Array(250).fill(97)))).toBe(
    "EINVAL",
  )
  expect(counts()).toEqual(before)
})

testInRust("a memfd that finds no room leaves nothing open", async () => {
  const { counts, listener } = await world()
  const before = counts()
  const transfers = listener()
  const make = (size: number) =>
    codeOf(() => transfers.createMemfd(new Uint8Array(size).fill(1), NO_NAME))
  expect(await make(TOO_MANY_BYTES)).toBe("ENOSPC")
  expect(counts()).toEqual(before)
  expect(await make(MANY_BYTES)).toBe("ok")
})

testInRust("a file that has arrived can be read and kept after its ID is released", async () => {
  const { arrived, counts, listener, slot, system } = await world()
  system.write(PATH, encoder.encode("pixels"))
  const before = counts()
  const transfers = listener()
  const { handles, isTruncated } = transfers.adopt([arrived.open(PATH)])
  expect(isTruncated).toBe(false)
  expect(handles).toMatchObject([{ readable: true, pipe: false }])
  const { id } = handles[0]!
  const pinned = transfers.pin(id)
  const kept = await pinned.duplicate(signal)
  pinned.unpin()
  pinned.unpin()
  await transfers.release(id)
  expect(system.rename(PATH, `${PATH}-old`)).toBe(0)
  expect(system.unlink(`${PATH}-old`)).toBe(0)
  await transfers.end()
  expect(kept.slot).toBe(slot)
  const into = new Uint8Array(6)
  expect(arrived.readFrom(kept.fd, into)).toBe(6)
  expect(textOf(into)).toBe("pixels")
  await Promise.all([kept.close(), kept.close()])
  await kept.close()
  expect(counts()).toEqual(before)
})

testInRust(
  "a pin keeps the descriptor of a released ID, and gives nothing out after it ends",
  async () => {
    const { counts, listener, peer } = await world()
    const before = counts()
    const transfers = listener()
    const id = await transfers.createMemfd(encoder.encode("abc"), NO_NAME)
    const [one, other] = [transfers.pin(id), transfers.pin(id)]
    await transfers.release(id)
    expect(await codeOf(() => transfers.pin(id))).toBe("EBADF")
    one.unpin()
    one.unpin()
    const { program, end } = peer()
    expect(program.readFrom(other.descriptor, new Uint8Array(3))).toBe(3)
    end()
    expect(await codeOf(() => one.duplicate(signal))).toBe("EBADF")
    expect(await codeOf(() => other.duplicate(AbortSignal.abort()))).toBe("ECANCELED")
    expect(counts().files).toBe(before.files + 1)
    other.unpin()
    await transfers.end()
    expect(await codeOf(() => other.duplicate(signal))).toBe("ECANCELED")
    expect(counts()).toEqual(before)
  },
)

testInRust("only a regular file that is open for reading can be read or kept", async () => {
  const { arrived, listener, system } = await world()
  system.write(PATH, encoder.encode("secret"))
  const transfers = listener()
  const opened = [arrived.open(PATH, { access: Access.Write }), arrived.open(FOLDER)]
  const { handles } = transfers.adopt(opened)
  expect(handles).toMatchObject([
    { readable: false, pipe: false },
    { readable: false, pipe: false },
  ])
  const codes = ["EBADF", "EINVAL"]
  for (const [index, { id }] of handles.entries()) {
    expect(await codeOf(() => transfers.readAt(id, 0n, 1))).toBe(codes[index]!)
    expect(await codeOf(() => keptOf(transfers, id))).toBe(codes[index]!)
  }
  const { read } = await transfers.createPipe()
  expect(await codeOf(() => transfers.readAt(read, 0n, 1))).toBe("EINVAL")
  const file = await transfers.createMemfd(encoder.encode("abc"), NO_NAME)
  expect(await codeOf(() => transfers.readAt(file, -1n, 1))).toBe("EINVAL")
  expect(await codeOf(() => transfers.readAt(file, 2n ** 53n, 1))).toBe("EINVAL")
})

testInRust("an ID means nothing to another listener", async () => {
  const { listener } = await world()
  const [own, other] = [listener(), listener()]
  const file = await own.createMemfd(encoder.encode("abc"), NO_NAME)
  const { read, write } = await own.createPipe()
  const calls = [
    () => other.pin(file),
    () => other.readAt(file, 0n, 1),
    () => other.release(file),
    () => other.readPipe(read, 1),
    () => other.writePipe(write, Uint8Array.of(1)),
  ]
  for (const call of calls) expect(await codeOf(call)).toBe("EBADF")
  await other.end()
  expect(await own.readAt(file, 0n, 3)).toHaveLength(3)
  expect(await own.writePipe(write, Uint8Array.of(1))).toBe(1)
})

testInRust("a service opens only what its user may read, and follows no link", async () => {
  const { counts, directories, directory, listener, place, root, system } = await world()
  system.write(PATH, encoder.encode("keys"))
  system.symlink(PATH, `${FOLDER}/link`)
  system.mkdir(`${FOLDER}/folder`)
  const before = counts()
  const transfers = listener()
  const open = (name: string, uid = 0) => codeOf(() => transfers.openFile(place(name, uid, uid)))
  expect(await open("nothing")).toBe("ENOENT")
  expect(await open("link")).toBe("ENOTSUP")
  expect(await open("folder")).toBe("ENOTSUP")
  expect(counts()).toEqual(before)
  expect(await open("keymap", USER)).toBe("ok")
  root.chmod(PATH, 0o640)
  expect(await open("keymap", USER)).toBe("EACCES")
  expect(await open("keymap")).toBe("ok")
  root.chmod(PATH, 0o644)
  root.chmod(FOLDER, 0o700)
  expect(await open("keymap", USER)).toBe("EACCES")
  await directories.release(directory)
  expect(await open("keymap")).toBe("EBADF")
})

testInRust(
  "an opened file is the one that has the name, also when it was replaced before",
  async () => {
    const { listener, place, system } = await world()
    const transfers = listener()
    system.write(PATH, encoder.encode("one"))
    const first = await transfers.openFile(place("keymap"))
    system.write(`${PATH}-new`, encoder.encode("two"))
    expect(system.rename(`${PATH}-new`, PATH)).toBe(0)
    const second = await transfers.openFile(place("keymap"))
    expect(textOf(await transfers.readAt(first, 0n, 9))).toBe("one")
    expect(textOf(await transfers.readAt(second, 1n, 9))).toBe("wo")
  },
)

testInRust("a socket that arrives is closed, and the rest of the message stays", async () => {
  const { arrived, counts, listener, socket, system } = await world()
  system.write(PATH, encoder.encode("keys"))
  const before = counts()
  const transfers = listener()
  const opened = [arrived.open(PATH), socket(), arrived.open(PATH, { how: Open.CREAT })]
  const { handles, isTruncated } = transfers.adopt(opened)
  expect(isTruncated).toBe(true)
  expect(handles).toHaveLength(2)
  await transfers.end()
  expect(counts()).toEqual(before)
})
