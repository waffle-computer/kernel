/** A name under which a version from 0.0.169 to 0.0.212 has saved a workspace gets no new volume. */
import { expect, test } from "bun:test"
import { SiteCleared, VolumeFile } from "../../store/disk/disk-file.ts"
import { type SignBook, SiteSign } from "../../store/disk/site-sign.ts"
import { FakeStorage, FILE, type Tree } from "./fake-storage.ts"
import { MemoryFile } from "./memory-file.ts"
import { oldSign } from "./disk/played-databases.ts"

const PLAIN = "waffle-disks"
const RANDOM = "waffle-disks-0b1c"
const MARK = { "waffle-storage-root.mark": FILE } as const
const SAVED = { meta: FILE, e0: FILE } as const
const REFUSED = `The workspace "main" was saved by an older version of Waffle`

/** `volume` is the name as the page gives it to the disk Worker. */
const open = async (storage: FakeStorage, volume = "main", sign?: SiteSign): Promise<VolumeFile> =>
  VolumeFile.open(volume, await VolumeFile.root(storage), storage, sign)
const find = async (storage: FakeStorage): Promise<VolumeFile | undefined> =>
  VolumeFile.find("main", await VolumeFile.root(storage), storage)
function storageWith(folders: Tree): FakeStorage {
  const storage = new FakeStorage()
  storage.folders = folders
  return storage
}

const PLACES: readonly { readonly of: string; readonly folders: Tree }[] = [
  { of: "of the first versions", folders: { [PLAIN]: { main: SAVED } } },
  { of: "with a random end", folders: { [RANDOM]: { ...MARK, main: SAVED } } },
  { of: "of both kinds", folders: { [RANDOM]: MARK, [PLAIN]: { main: SAVED } } },
]
test.each(PLACES)("a workspace in a folder $of is refused, and nothing is made", async (place) => {
  const storage = storageWith(place.folders)
  for (const opening of [open, find, open]) await expect(opening(storage)).rejects.toThrow(REFUSED)
  expect(storage.calls).not.toContain("create")
  expect(storage.files.size).toBe(0)
})

const NOTHING: readonly { readonly what: string; readonly folders: Tree }[] = [
  { what: "another workspace", folders: { [PLAIN]: { mainly: SAVED } } },
  { what: "what is left of a removed one", folders: { [PLAIN]: { main: { e0: FILE } } } },
  { what: "a file instead of the workspace", folders: { [PLAIN]: { main: FILE } } },
  { what: "a file instead of all workspaces", folders: { [PLAIN]: FILE } },
  { what: "a folder that no version counted", folders: { [RANDOM]: { main: SAVED } } },
  { what: "a folder of the app", folders: { "waffle-disks-of.app": { ...MARK, main: SAVED } } },
]
test.each(NOTHING)("beside $what a volume is made as always", async ({ folders }) => {
  const storage = storageWith(folders)
  expect(await find(storage)).toBeUndefined()
  expect((await open(storage)).getSize()).toBe(0)
  expect(storage.files.size).toBe(1)
})

test("a volume that is there opens, and a site without old workspaces is asked for nothing more", async () => {
  const both = storageWith({ [PLAIN]: { main: SAVED } })
  both.files.set("main.1", new MemoryFile())
  await open(both)
  const none = new FakeStorage()
  await open(none)
  expect([both.calls, none.calls]).toEqual([
    ["keys", "create"],
    ["keys", "create"],
  ])
})

test("a name with special characters is looked for as the older version wrote it", async () => {
  const name = "my.app 100% ü"
  const volume = encodeURIComponent(name).replaceAll(".", "%2E")
  const storage = storageWith({ [PLAIN]: { [name]: SAVED } })
  await expect(open(storage, volume)).rejects.toThrow(`The workspace "${name}" was saved`)
  // Browsers fail when they are asked for a folder of this name.
  await open(storage, encodeURIComponent("my/app"))
  expect(Array.from(storage.files.keys())).toEqual([expect.stringMatching(/^my%2Fapp\./)])
})

/** What the browser is asked about the older version's folders, in order. */
const STEPS = [
  `look for /${RANDOM}`,
  `list /${RANDOM}`,
  `look for /${RANDOM}/main`,
  `list /${RANDOM}/main`,
]
const LEFT: Tree = { [RANDOM]: { ...MARK, main: { e0: FILE } } }
test.each(STEPS)("when the browser fails at '%s', the start fails too", async (step) => {
  const storage = storageWith(LEFT)
  const failure = new DOMException("the process is gone", "UnknownError")
  storage.onFolder = (what) => {
    if (what === step) throw failure
  }
  for (const opening of [open, find]) await expect(opening(storage)).rejects.toBe(failure)
  expect(storage.files.size).toBe(0)
})

/** A sign that was made long before. */
function playedSign(): { readonly sign: SiteSign; clear(): void } {
  let sign = oldSign("first")
  const book: SignBook = {
    read: async () => sign,
    close: () => {},
  }
  return {
    sign: new SiteSign(async () => book, { book, sign }),
    clear: () => void (sign = oldSign("second")),
  }
}
const TELLERS = ["its sign", "its folder"] as const
const CLEARS = TELLERS.flatMap((by) => STEPS.map((step) => ({ by, step })))
test.each(CLEARS)(
  "when the site is cleared at '$step', $by says so, and no other step follows",
  async ({ by, step }) => {
    const storage = storageWith(LEFT)
    const played = by === "its sign" ? playedSign() : undefined
    storage.onFolder = (what) => {
      if (what !== step) return
      if (played) played.clear()
      else storage.site++
    }
    await expect(open(storage, "main", played?.sign)).rejects.toThrow(SiteCleared)
    expect(storage.calls).toEqual(["keys"].concat(STEPS.slice(0, STEPS.indexOf(step) + 1)))
  },
)

test("two tabs that start at once hear the same", async () => {
  const storage = storageWith({ [PLAIN]: { main: SAVED } })
  const said = await Promise.allSettled([open(storage), open(storage)])
  expect(said.map(({ status }) => status)).toEqual(["rejected", "rejected"])
  expect(storage.files.size).toBe(0)
})
