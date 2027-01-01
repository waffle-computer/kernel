import { expect, setSystemTime, spyOn, test } from "bun:test"
import {
  type Directory,
  HandleLost,
  SiteCleared,
  VolumeFile,
  folderLook,
  isVolumeThere,
  openUnlessCleared,
} from "../../../store/disk/disk-file.ts"
import { type SignBook, SiteSign } from "../../../store/disk/site-sign.ts"
import { FakeStorage } from "../fake-storage.ts"
import { MemoryFile } from "../memory-file.ts"
import { PlayedDatabases } from "./played-databases.ts"

const open = async (storage: FakeStorage): Promise<VolumeFile> =>
  VolumeFile.open("main", await VolumeFile.root(storage), storage)

test("a volume is found again under the name it was given", async () => {
  const storage = new FakeStorage()
  storage.files.set("mainly", new MemoryFile())
  const file = await open(storage)
  file.write(new Uint8Array([1, 2, 3]), { at: 0 })
  expect((await open(storage)).getSize()).toBe(3)
  expect(storage.files.size).toBe(2)
})

test("whoever asks whether a volume is there makes none", async () => {
  const storage = new FakeStorage()
  storage.files.set("mainly", new MemoryFile())
  expect(await isVolumeThere("main", storage)).toBe(false)
  expect(storage.files.size).toBe(1)
  await open(storage)
  expect(await isVolumeThere("main", storage)).toBe(true)
})
test("a file is gone only when the browser has listed the site's folder without it", async () => {
  const storage = new FakeStorage()
  storage.files.set("main.1", new MemoryFile())
  storage.files.set("main.2", new MemoryFile())
  const look = { root: VolumeFile.root(storage), sign: Promise.resolve(undefined) }
  const isThere = (path: string) => folderLook("main", look, storage).has(path)
  await look.root
  expect(await isThere("main.1")).toBe(true)
  storage.files.delete("main.1")
  expect(await isThere("main.1")).toBe(false)
  // No answer is none, and neither is one that comes late.
  storage.failing = 1
  expect(await isThere("main.1")).toBe(true)
  storage.answersAfter = new Promise(() => {})
  expect(await isThere("main.1")).toBe(true)
  storage.answersAfter = undefined
  expect(await isThere("main.1")).toBe(false)
  storage.calls.length = 0
  storage.site++
  await expect(isThere("main.1")).rejects.toThrow(SiteCleared)
  expect(storage.calls).toEqual([])
})
test("whoever waits for a volume sees any file of it, also an empty one, and none of another volume", async () => {
  const storage = new FakeStorage()
  storage.files.set("mainly", new MemoryFile())
  storage.files.set("other.main.1", new MemoryFile())
  const look = { root: VolumeFile.root(storage), sign: Promise.resolve(undefined) }
  const { hasAny } = folderLook("main", look, storage)
  expect(await hasAny()).toBe(false)
  storage.files.set("main.1", new MemoryFile())
  expect(await hasAny()).toBe(true)
  storage.files.delete("main.1")
  storage.failing = 1
  expect(await hasAny()).toBe(true)
  expect(await hasAny()).toBe(false)
})
test("whoever waits for a volume asks the site's sign first, and after a clear not for the folder", async () => {
  const storage = new FakeStorage()
  const root = VolumeFile.root(storage)
  await root
  const sign = { isFound: true, isKept: () => Promise.resolve(false) } as SiteSign
  const asks = spyOn(storage, "getDirectory")
  const { hasAny, has } = folderLook("main", { root, sign: Promise.resolve(sign) }, storage)
  await expect(hasAny()).rejects.toThrow(SiteCleared)
  await expect(has("main.1")).rejects.toThrow(SiteCleared)
  expect(asks).not.toHaveBeenCalled()
})
test("a clear that the handle does not notice is noticed, without a step that could hurt the next tab's files", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  expect(await file.isCurrent()).toBe(true)
  storage.site++
  storage.files = new Map([["next", new MemoryFile()]])
  storage.calls.length = 0
  expect(await file.isCurrent()).toBe(false)
  expect(file.isLost).toBe(false)
  expect(storage.calls).toEqual([])
})

test("a device that fails is not taken for a handle that has ended, though browsers name both errors alike", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  for (const kept of storage.files.values())
    kept.flush = () => {
      throw new DOMException("flush failed", "InvalidStateError")
    }
  expect(() => file.flush()).toThrow("flush failed")
  expect(file.isLost).toBe(false)
})

test("a read that fails without an error, as in Firefox, is not taken for a file that ends there", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  file.write(new Uint8Array(5000).fill(1), { at: 0 })
  expect(file.read(new Uint8Array(4096), { at: 4096 })).toBe(904)
  expect(file.read(new Uint8Array(4096), { at: 8192 })).toBe(0)
  for (const kept of storage.files.values()) kept.read = () => 32631
  expect(() => file.read(new Uint8Array(4096), { at: 0 })).toThrow("the device cannot read")
  expect(file.isLost).toBe(false)
})

test("a restart of the browser's storage is no clear", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  file.write(new Uint8Array([1, 2, 3]), { at: 0 })
  storage.run++
  storage.site++
  expect(() => file.flush()).toThrow(HandleLost)
  expect(file.isLost).toBe(true)
  storage.calls.length = 0
  expect(await file.reopen()).toBe(true)
  expect(storage.calls).toEqual(["look"])
  expect(file.isLost).toBe(false)
  expect(file.getSize()).toBe(3)
  expect(await file.isCurrent()).toBe(true)
})

test("a restart that only the comparison shows is found by asking the handle", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  storage.run++
  expect(await file.isCurrent()).toBe(false)
  expect(file.isLost).toBe(true)
  expect(await file.reopen()).toBe(true)
  expect(await file.isCurrent()).toBe(true)
})

const LATE_ANSWERS: Record<string, (storage: FakeStorage) => void> = {
  "fails, because the browser's storage has restarted,": (storage) => void storage.run++,
  "says that the site has another root": (storage) => void (storage.wrong = 2),
}
for (const [says, happens] of Object.entries(LATE_ANSWERS))
  test(`an answer that ${says} is not about a file that was opened again before it came`, async () => {
    const storage = new FakeStorage()
    const file = await open(storage)
    const answers = Promise.withResolvers<void>()
    storage.answersAfter = answers.promise
    const answer = file.isCurrent()
    storage.answersAfter = undefined
    file.close()
    happens(storage)
    expect(await file.reopen()).toBe(true)
    answers.resolve()
    expect(await answer).toBe(true)
    expect(file.isLost).toBe(false)
    expect(file.getSize()).toBe(0)
  })

test("a file that is gone after the handle has ended is not made again", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  storage.run++
  storage.site++
  storage.files.clear()
  expect(await file.isCurrent()).toBe(false)
  expect(await file.reopen()).toBe(false)
  expect(storage.files.size).toBe(0)
})

test("a clear is noticed when Firefox answers only after it, and says that the root is the same", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  const answers = Promise.withResolvers<void>()
  storage.answersAfter = answers.promise
  const answer = file.isCurrent()
  storage.clearAsFirefox()
  answers.resolve()
  expect(await answer).toBe(false)
  expect(file.isLost).toBe(true)
  expect(await file.reopen()).toBe(false)
  expect(storage.files.size).toBe(0)
})

test("one wrong comparison and lookups that fail for a while are no clear", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  storage.wrong = 1
  expect(await file.isCurrent()).toBe(true)
  storage.failing = 3
  expect(await file.isCurrent()).toBe(false)
  expect(file.isLost).toBe(true)
  storage.failing = 3
  storage.run++
  expect(await file.reopen()).toBe(true)
})

/** The site's sign, and what can happen to it. */
function playedSign(madeAt = 0) {
  let text = "first"
  let isEnded = false
  const book = (): SignBook => ({
    read: async () => {
      if (isEnded) throw new Error("ended")
      return { text, madeAt }
    },
    close: () => {},
  })
  const openBook = async (): Promise<SignBook> => {
    isEnded = false
    return book()
  }
  return {
    sign: new SiteSign(openBook, { book: book(), sign: { text, madeAt } }),
    restarts: () => void (isEnded = true),
    clears: () => {
      isEnded = true
      text = "second"
    },
  }
}
/** A volume with a sign, and how often the browser was asked for the site's folder since it was opened. */
async function openWithSign(storage: FakeStorage, madeAt = 0) {
  const played = playedSign(madeAt)
  const root = await VolumeFile.root(storage)
  const file = await VolumeFile.open("main", root, storage, played.sign)
  const folders = spyOn(storage, "getDirectory")
  return { ...played, file, asked: () => folders.mock.calls.length }
}
const HAPPENS = [
  { what: "a clear", isCleared: true, says: "loaded again" },
  { what: "a restart of the browser's storage", isCleared: false, says: "no such file" },
]
test.each(HAPPENS)(
  "when $what comes while the volume is being opened, the error says so",
  async ({ isCleared, says }) => {
    const { sign, clears, restarts } = playedSign()
    const storage = new FakeStorage()
    const root = await VolumeFile.root(storage)
    spyOn(root, "getFileHandle").mockImplementation(async () => {
      if (isCleared) clears()
      else restarts()
      throw new DOMException("no such file", "NotFoundError")
    })
    const opening = openUnlessCleared(
      () => VolumeFile.open("main", root, storage, sign),
      {
        sign: Promise.resolve(sign),
      },
      storage,
    )
    await expect(opening).rejects.toThrow(says)
  },
)
const cleared = new SiteCleared().message
const TOLD = [
  { of: "a young sign and another folder", madeAt: "now", isMoved: true, says: cleared },
  { of: "a young sign and the same folder", madeAt: "now", isMoved: false, says: "no such file" },
  { of: "an old sign", madeAt: "before", isMoved: true, says: "no such file" },
  { of: "another folder, without a sign", isMoved: true, says: cleared },
  { of: "nothing, because the first look had failed", isLost: true, says: "no such file" },
]
test.each(TOLD)(
  "what an opening that fails says because of $of",
  async ({ madeAt, isMoved, isLost, says }) => {
    const storage = new FakeStorage()
    const root = isLost ? Promise.reject(new Error("no folder")) : VolumeFile.root(storage)
    const { sign } = madeAt === undefined ? {} : playedSign(madeAt === "now" ? Date.now() : 0)
    const opening = openUnlessCleared(
      async () => {
        await root.catch(() => {})
        if (isMoved) storage.site++
        throw new DOMException("no such file", "NotFoundError")
      },
      { root, sign: Promise.resolve(sign) },
      storage,
    )
    await expect(opening).rejects.toThrow(says)
  },
)
test("while the site's sign is there, nobody asks for its folder", async () => {
  const { file, asked } = await openWithSign(new FakeStorage())
  expect([await file.isSiteKept(), await file.isCurrent(), asked()]).toEqual([true, true, 0])
})
test("a file that never opens again after a clear is not tried for long", async () => {
  const storage = new FakeStorage()
  const { file, sign, clears } = await openWithSign(storage)
  spyOn(storage, "handle").mockImplementation(() => {
    clears()
    throw new DOMException("WebKit says no more than this", "UnknownError")
  })
  expect(await file.reopen()).toBe(false)
  const root = await VolumeFile.root(storage)
  await expect(VolumeFile.open("main", root, storage, sign)).rejects.toThrow(SiteCleared)
})
test("nobody asks for a file that is held once more when the site is cleared between two tries", async () => {
  const storage = new FakeStorage()
  const { file, clears } = await openWithSign(storage)
  let tries = 0
  spyOn(storage, "handle").mockImplementation(() => {
    tries++
    // Later than the answer about this try, and sooner than the next one.
    setTimeout(clears, 1)
    throw new DOMException("somebody has it open", "NoModificationAllowedError")
  })
  expect([await file.reopen(), tries]).toEqual([false, 1])
})
test("a sign that was made just now is not enough: the site's folder has to say too that nothing was cleared", async () => {
  const { file, asked } = await openWithSign(new FakeStorage(), Date.now())
  for (const count of [1, 2]) expect([await file.isCurrent(), asked()]).toEqual([true, count])
  setSystemTime(Date.now() + 60_000)
  for (const count of [3, 3]) expect([await file.isCurrent(), asked()]).toEqual([true, count])
  setSystemTime()
})
test("a folder that was compared before the sign was old is compared once more", async () => {
  const storage = new FakeStorage()
  const { file } = await openWithSign(storage, Date.now())
  const root = await storage.getDirectory()
  // The clear deletes the file after this comparison, and then the sign gets old.
  spyOn(storage, "getDirectory").mockImplementationOnce(async () => {
    storage.site++
    setSystemTime(Date.now() + 60_000)
    return root
  })
  expect([await file.isCurrent(), await file.isCurrent()]).toEqual([true, false])
  setSystemTime()
})
test("a clear that had left only the file when the sign was made is noticed", async () => {
  const storage = new FakeStorage()
  await open(storage)
  const { file } = await openWithSign(storage, Date.now())
  storage.site++
  storage.files.clear()
  setSystemTime(Date.now() + 60_000)
  expect([await file.isCurrent(), await file.isCurrent()]).toEqual([false, false])
  expect(file.isLost).toBe(false)
  setSystemTime()
})
test("a clear that takes only the files is noticed, although the sign and the folder stay as they were", async () => {
  const storage = new FakeStorage()
  const { file, sign } = await openWithSign(storage, Date.now())
  expect(await file.isCurrent()).toBe(true)
  storage.files = new Map([["main.next", new MemoryFile()]])
  storage.calls.length = 0
  expect([await file.isCurrent(), await sign.isKept()]).toEqual([false, true])
  expect(storage.calls).toEqual(["look"])
  expect([file.isLost, storage.files.size]).toEqual([false, 1])
})
test("a look for the file that fails is no clear: the file is opened again, with what is in it", async () => {
  const storage = new FakeStorage()
  const { file } = await openWithSign(storage, Date.now())
  file.write(new Uint8Array([1, 2, 3]), { at: 0 })
  const root = await storage.getDirectory()
  const look = spyOn(root, "getFileHandle").mockRejectedValueOnce(
    new DOMException("the process is gone", "UnknownError"),
  )
  spyOn(storage, "getDirectory").mockResolvedValueOnce(root)
  expect([await file.isCurrent(), file.isLost, look.mock.calls.length]).toEqual([false, true, 1])
  expect([await file.reopen(), file.getSize(), await file.isCurrent()]).toEqual([true, 3, true])
})
test("a clear right after the folder was compared keeps this one from looking for its file", async () => {
  const storage = new FakeStorage()
  const { file, clears } = await openWithSign(storage, Date.now())
  const root = await storage.getDirectory()
  spyOn(storage, "getDirectory").mockImplementationOnce(async () => {
    clears()
    return root
  })
  storage.calls.length = 0
  expect([await file.isCurrent(), storage.calls]).toEqual([false, []])
})
/** The databases answer only once the volume is open. */
async function openBeforeSign(storage: FakeStorage) {
  const databases = new PlayedDatabases()
  const { promise, resolve } = Promise.withResolvers<void>()
  databases.ready = promise
  const root = await VolumeFile.root(storage)
  const file = await VolumeFile.open("main", root, storage, await SiteSign.find(databases))
  const folders = spyOn(storage, "getDirectory")
  const answers = async (madeAt: number): Promise<void> => {
    databases.sign = { text: "first", madeAt }
    const { looking } = file
    expect(looking).toBeDefined()
    resolve()
    await looking
  }
  return { file, databases, answers, asked: () => folders.mock.calls.length }
}
test("a sign that comes once the file is open is enough when it was old by then", async () => {
  const { file, databases, answers, asked } = await openBeforeSign(new FakeStorage())
  await answers(Date.now() - 60_000)
  expect([await file.isCurrent(), file.looking, asked()]).toEqual([true, undefined, 0])
  databases.clears()
  expect([await file.isCurrent(), await file.isSiteKept(), asked()]).toEqual([false, false, 0])
})
test.each([
  { when: "before the file was opened, but not long", madeAt: -10_000 },
  { when: "after the file was opened", madeAt: 1000 },
])(
  "a sign that comes late and was made $when doesn't tell of an earlier clear, so the site's folder has to",
  async ({ madeAt }) => {
    const storage = new FakeStorage()
    const { file, answers, asked } = await openBeforeSign(storage)
    await answers(Date.now() + madeAt)
    setSystemTime(Date.now() + 60_000)
    storage.site++
    expect(await file.isCurrent()).toBe(false)
    expect(asked()).toBeGreaterThan(0)
    setSystemTime()
  },
)
test("until the sign comes, the site's folder tells of a clear", async () => {
  const storage = new FakeStorage()
  const { file, asked } = await openBeforeSign(storage)
  expect([await file.isCurrent(), asked()]).toEqual([true, 1])
  storage.site++
  expect(await file.isCurrent()).toBe(false)
})
test("after a clear nobody asks for the site's folder any more, not even to open the file again", async () => {
  const storage = new FakeStorage()
  const { file, asked, clears } = await openWithSign(storage)
  clears()
  storage.calls.length = 0
  expect(await file.isCurrent()).toBe(false)
  expect(file.isLost).toBe(false)
  file.close()
  expect([await file.isSiteKept(), await file.reopen()]).toEqual([false, false])
  expect([asked(), storage.calls]).toEqual([0, []])
})
test("after a restart of the browser's storage the sign is not enough: the handle may have ended", async () => {
  const storage = new FakeStorage()
  const { file, asked, restarts } = await openWithSign(storage)
  storage.run++
  restarts()
  expect(await file.isCurrent()).toBe(false)
  expect(file.isLost).toBe(true)
  expect(asked()).toBeGreaterThan(0)
  expect(await file.reopen()).toBe(true)
  expect(await file.isCurrent()).toBe(true)
})

test("a file that is given up while the browser's storage fails is not looked for any more", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  file.close()
  storage.failing = Infinity
  const over = new AbortController()
  const opening = file.reopen(over.signal)
  over.abort("given up")
  await expect(opening).rejects.toBe("given up")
  storage.failing = 0
  storage.calls.length = 0
  await Bun.sleep(20)
  expect(storage.calls).toEqual([])
  expect(await file.reopen()).toBe(true)
})

test("whoever waited for the volume through a clear does not open it", async () => {
  const storage = new FakeStorage()
  const root = await VolumeFile.root(storage)
  storage.site++
  await expect(VolumeFile.open("main", root, storage)).rejects.toThrow(SiteCleared)
  expect(storage.calls).toEqual([])
})

/** What tells a start of the clear. */
const TELLERS = [
  { by: "its old sign", madeAt: () => 0, isMoved: false },
  { by: "the folder, beside a young sign", madeAt: () => Date.now(), isMoved: true },
  { by: "the folder alone", madeAt: undefined, isMoved: true },
]
/** The next call of `root` for a file goes to the browser after a clear, and after a new tab has saved something. */
function clearBeforeFile(storage: FakeStorage, root: Directory, clear: () => void): void {
  const { getFileHandle } = root
  spyOn(root, "getFileHandle").mockImplementationOnce(async (name, options) => {
    clear()
    storage.files.clear()
    const next = await open(storage)
    next.write(new Uint8Array([1, 2, 3]), { at: 0 })
    next.close()
    return getFileHandle.call(root, name, options)
  })
}
/** What was there before the clear. Browsers make a known file under its old name then. */
const BEFORE: readonly { readonly of: string; readonly old: Sizes }[] = [
  { of: "a new volume", old: {} },
  { of: "a volume that was there", old: { "main.1": 5 } },
]
const LATE_STARTS = TELLERS.flatMap((teller) => BEFORE.map((before) => ({ ...before, ...teller })))
test.each(LATE_STARTS)(
  "a start of $of that makes its file after a clear hears of it by $by, and the new tab's file is the volume",
  async ({ old, madeAt, isMoved }) => {
    const storage = storageWith(old)
    const root = await VolumeFile.root(storage)
    const played = madeAt && playedSign(madeAt())
    clearBeforeFile(storage, root, () => (isMoved ? void storage.site++ : played!.clears()))
    await expect(VolumeFile.open("main", root, storage, played?.sign)).rejects.toThrow(SiteCleared)
    // The old one's is still there, and empty.
    expect(Array.from(storage.files.values(), (file) => file.getSize())).toEqual([3, 0])
    // The Worker takes the handle with it. Closing it here can hang in Chromium.
    expect(storage.opened).toBe(1)
    for (const again of [await open(storage), (await find(storage))!])
      expect(again.getSize()).toBe(3)
  },
)
test("an unreadable size fails the open and releases the handle for another try", async () => {
  const storage = storageWith({ "main.1": 5 })
  const failure = new DOMException("size unavailable", "NotReadableError")
  spyOn(storage.files.get("main.1")!, "getSize").mockImplementationOnce(() => {
    throw failure
  })
  await expect(open(storage)).rejects.toBe(failure)
  expect(storage.opened).toBe(0)
  expect((await open(storage)).getSize()).toBe(5)
})
test("a start that opens a file with something in it doesn't look once more for a clear", async () => {
  const storage = storageWith({ "main.1": 5 })
  const root = await VolumeFile.root(storage)
  const { sign } = playedSign()
  const looks = spyOn(sign, "isKept")
  await VolumeFile.open("main", root, storage, sign)
  const usual = looks.mock.calls.length
  storage.files.get("main.1")!.truncate(0)
  await VolumeFile.open("main", root, storage, sign)
  expect(looks.mock.calls.length - usual).toBe(usual + 1)
})
/** The bytes in each of a volume's files, by their names and in the order of the folder. */
type Sizes = Readonly<Record<string, number>>
function storageWith(sizes: Sizes): FakeStorage {
  const storage = new FakeStorage()
  for (const [name, size] of Object.entries(sizes)) {
    const file = new MemoryFile()
    file.write(new Uint8Array(size).fill(1), { at: 0 })
    storage.files.set(name, file)
  }
  return storage
}
test("an empty file of a volume counts only when there is no other", async () => {
  const mixed: readonly Sizes[] = [
    { "main.1": 0, "main.2": 3, "main.3": 0 },
    { "main.1": 3, "main.2": 0 },
  ]
  for (const sizes of mixed) {
    const storage = storageWith(sizes)
    expect((await open(storage)).getSize()).toBe(3)
    expect((await find(storage))!.getSize()).toBe(3)
    expect(storage.files.size).toBe(Object.keys(sizes).length)
  }
  const empty = storageWith({ "main.1": 0, "main.2": 0 })
  expect((await open(empty)).getSize()).toBe(0)
  expect(empty.files.size).toBe(2)
})
test("of two files with something in them a start chooses none, and both stay", async () => {
  const storage = storageWith({ "main.1": 3, "main.2": 4, "mainly.1": 5 })
  for (const opening of [open, find])
    await expect(opening(storage)).rejects.toThrow("more than one file with data: main.1, main.2")
  expect(await isVolumeThere("main", storage)).toBe(true)
  expect(storage.files.size).toBe(3)
})

test("a clear that waits for the file to be closed gets it closed, and then the volume is gone", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  storage.isClearing = true
  expect(await file.isCurrent()).toBe(false)
  expect(storage.opened).toBe(0)
  expect(file.isLost).toBe(true)
  expect(await file.reopen()).toBe(false)
})

test("a lookup that fails around a clear does not make it look for the file by its name", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  storage.site++
  storage.failing = 3
  storage.calls.length = 0
  expect(await file.isCurrent()).toBe(false)
  expect(file.isLost).toBe(false)
  expect(storage.calls).toEqual([])
})

test("a browser that does not say how much room there is leaves that open", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  expect(await file.bytesLeft()).toBeUndefined()
  storage.estimated = new TypeError("not here")
  expect(await file.bytesLeft()).toBeUndefined()
  storage.estimated = { quota: 1000, usage: 400 }
  expect(await file.bytesLeft()).toBe(600)
  storage.estimated = { quota: 1000, usage: 1400 }
  expect(await file.bytesLeft()).toBe(0)
})

const find = async (storage: FakeStorage): Promise<VolumeFile | undefined> =>
  VolumeFile.find("main", await VolumeFile.root(storage), storage)

test("whoever looks for a volume makes none, and finds one that is there", async () => {
  const storage = new FakeStorage()
  storage.files.set("mainly", new MemoryFile())
  expect(await find(storage)).toBeUndefined()
  expect(storage.files.size).toBe(1)
  const file = await open(storage)
  file.write(new Uint8Array([1, 2, 3]), { at: 0 })
  expect((await find(storage))!.getSize()).toBe(3)
  const root = await VolumeFile.root(storage)
  storage.site++
  await expect(VolumeFile.find("main", root, storage)).rejects.toThrow(SiteCleared)
})

test("a volume is removed, also when somebody else was faster or lookups fail for a while", async () => {
  for (const before of [
    () => {},
    (storage: FakeStorage) => void (storage.failing = 3),
    (storage: FakeStorage) => void (storage.wrong = 1),
    (storage: FakeStorage) => storage.files.clear(),
  ]) {
    const storage = new FakeStorage()
    const file = await open(storage)
    file.close()
    before(storage)
    await file.remove()
    expect(await isVolumeThere("main", storage)).toBe(false)
  }
})

test("after a clear nothing is removed, not even once", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  file.close()
  storage.site++
  storage.calls.length = 0
  await expect(file.remove()).rejects.toThrow(SiteCleared)
  expect(storage.calls).toEqual([])
  expect(storage.files.size).toBe(1)
})

const youngSign = (): SiteSign => playedSign(Date.now()).sign
const WITHOUT_WARNING = [
  { beside: "a sign from the middle of the clear", signOf: youngSign },
  { beside: "no sign", signOf: () => undefined },
]
test.each(WITHOUT_WARNING)(
  "a start beside $beside doesn't list the folder when the files go right after it was compared",
  async ({ signOf }) => {
    const storage = new FakeStorage()
    const root = await VolumeFile.root(storage)
    spyOn(root, "isSameEntry").mockImplementationOnce(async () => {
      storage.site++
      return true
    })
    await expect(VolumeFile.open("main", root, storage, signOf())).rejects.toThrow(SiteCleared)
    expect(storage.calls).toEqual([])
  },
)
test.each(WITHOUT_WARNING)(
  "a start beside $beside makes no file when the files go while it lists the folder",
  async ({ signOf }) => {
    const storage = new FakeStorage()
    const root = await VolumeFile.root(storage)
    spyOn(root, "keys").mockImplementation(async function* () {
      storage.site++
      yield* storage.files.keys()
    })
    await expect(VolumeFile.open("main", root, storage, signOf())).rejects.toThrow(SiteCleared)
    expect(storage.calls).toEqual([])
  },
)
test.each(WITHOUT_WARNING)(
  "whoever finds two files beside $beside doesn't look one up when the site's files go while it lists the folder",
  async ({ signOf }) => {
    for (const start of [VolumeFile.open, VolumeFile.find]) {
      const storage = storageWith({ "main.1": 3, "main.2": 0 })
      const root = await VolumeFile.root(storage)
      spyOn(root, "keys").mockImplementation(async function* () {
        yield* storage.files.keys()
        storage.site++
      })
      await expect(start("main", root, storage, signOf())).rejects.toThrow(SiteCleared)
      expect(storage.calls).toEqual([])
    }
  },
)
/** A start compares the folder once, and then right before each of these. */
const COMPARED_BEFORE = [
  { step: "it lists the folder", comparison: 2, asked: [] },
  { step: "it makes its file", comparison: 3, asked: ["keys"] },
]
/** Starts a volume. The clear comes in that comparison, which still says that the folder is the same. */
async function clearInComparison(comparison: number, sign: SiteSign, clear: () => unknown) {
  const storage = new FakeStorage()
  const root = await VolumeFile.root(storage)
  let compared = 0
  spyOn(root, "isSameEntry").mockImplementation(async () => {
    if (++compared === comparison) await clear()
    return true
  })
  await expect(VolumeFile.open("main", root, storage, sign)).rejects.toThrow(SiteCleared)
  return storage.calls
}
test.each(COMPARED_BEFORE)(
  "a young sign tells of a clear that comes while the folder is compared before $step",
  async ({ comparison, asked }) => {
    const { sign, clears } = playedSign(Date.now())
    expect(await clearInComparison(comparison, sign, clears)).toEqual(asked)
  },
)
test.each(COMPARED_BEFORE)(
  "a sign that comes only while the folder is compared before $step tells of a clear right after that",
  async ({ comparison, asked }) => {
    const databases = new PlayedDatabases()
    const { promise, resolve } = Promise.withResolvers<void>()
    databases.ready = promise
    const sign = (await SiteSign.find(databases))!
    expect(sign.isFound).toBe(false)
    const calls = await clearInComparison(comparison, sign, async () => {
      resolve()
      await sign.found
      databases.clears()
    })
    expect(calls).toEqual(asked)
  },
)
test("a sign that gets old while the folder is listed doesn't stand for the comparison before that", async () => {
  const storage = new FakeStorage()
  const root = await VolumeFile.root(storage)
  spyOn(root, "keys").mockImplementation(async function* () {
    yield* storage.files.keys()
    storage.site++
    setSystemTime(Date.now() + 60_000)
  })
  const opening = VolumeFile.open("main", root, storage, youngSign())
  const error = await opening.catch((error: unknown) => error).finally(() => setSystemTime())
  expect(error).toBeInstanceOf(SiteCleared)
  expect(storage.calls).toEqual([])
})
test("a sign that gets old while a file is made doesn't say that the empty file is the site's", async () => {
  const storage = new FakeStorage()
  const root = await VolumeFile.root(storage)
  clearBeforeFile(storage, root, () => {
    storage.site++
    setSystemTime(Date.now() + 60_000)
  })
  const opening = VolumeFile.open("main", root, storage, youngSign())
  const error = await opening.catch((error: unknown) => error).finally(() => setSystemTime())
  expect(error).toBeInstanceOf(SiteCleared)
})
test("a clear right after the root was compared removes no file of the next tab", async () => {
  const storage = new FakeStorage()
  const { sign, clears } = playedSign()
  const root = await VolumeFile.root(storage)
  const file = await VolumeFile.open("main", root, storage, sign)
  file.close()
  spyOn(root, "isSameEntry").mockImplementationOnce(async () => {
    clears()
    storage.files = new Map(Array.from(storage.files.keys(), (name) => [name, new MemoryFile()]))
    return true
  })
  storage.calls.length = 0
  await expect(file.remove()).rejects.toThrow(SiteCleared)
  expect(storage.calls).toEqual([])
  expect(storage.files.size).toBe(1)
})
