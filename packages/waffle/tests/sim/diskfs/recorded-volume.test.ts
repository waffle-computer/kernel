import { describe, expect, test } from "bun:test"
import type { DiskfsDriver } from "../../../vfs/diskfs/index.js"
import { Errno, VfsErrnoError } from "../../../vfs/errno.js"
import { Durability } from "../../../vfs/public/types.js"
import type { PublicationTurn } from "../../../vfs/shared/publication.js"
import { TmpfsDriver } from "../../../vfs/tmpfs.js"
import { MutationKind, ROOT_CALLER, type CommitReceipt } from "../../../vfs/types.js"
import { checkLiveVolume } from "./oracle/checker.js"
import { DiskFaultKind, DiskStepKind } from "./oracle/disk-steps.js"
import { nameOf, TestVolume } from "./oracle/harness.js"
import { DiskProperty } from "./oracle/properties.js"
import type { RecordedVolume } from "./oracle/recorded-volume.js"
import { PageLedger, PageProperty } from "./page-ledger.js"
import { PageRequestKind } from "./page-requests.js"

const ROOT = 1n
const BYTES = new Uint8Array(300).fill(1)
const ONCE = { opId: "one", durable: false }

type AskOptions = NonNullable<Parameters<RecordedVolume["commitCompleteFile"]>[3]>

/** Every request that is answered again when it is repeated. */
const REPLACE = {
  file: (volume: RecordedVolume, options?: AskOptions) =>
    volume.commitCompleteFile(BYTES, ROOT, nameOf("a"), { ...ONCE, ...options }),
  content: (volume: RecordedVolume, options?: AskOptions) =>
    volume.replaceContentComplete(BYTES, ROOT, nameOf("a"), { ...ONCE, ...options }),
  symlink: (volume: RecordedVolume, options?: AskOptions) =>
    volume.replaceSymlinkWithReceipt(ROOT, nameOf("a"), nameOf("b"), { ...ONCE, ...options }),
}
type Replacement = keyof typeof REPLACE
const REPLACEMENTS: readonly Replacement[] = ["file", "content", "symlink"]

/** Publish one file as the kernel host does, inside a turn that waits for the disk afterwards. */
async function publishInTurn() {
  const volume = await TestVolume.format()
  const turn: PublicationTurn = { mayYield: false }
  const result = await volume.volume.commitCompleteFile(BYTES, ROOT, nameOf("a"), { turn })
  const promised = () => volume.history.durabilityClaim().throughMutation
  return { volume, turn, mutationSeq: result.mutationSeq, promised }
}

test("a direct publication is promised when it returns", async () => {
  const volume = await TestVolume.format()
  const { mutationSeq } = await volume.volume.commitCompleteFile(BYTES, ROOT, nameOf("a"))
  expect(volume.history.durabilityClaim().throughMutation).toBe(mutationSeq)
})

test("a publication inside a turn is promised when the turn has waited for it", async () => {
  const { turn, mutationSeq, promised } = await publishInTurn()
  expect(promised()).toBe(0n)
  expect(await turn.complete!()).toMatchObject({ throughMutation: mutationSeq })
  expect(promised()).toBe(mutationSeq)
})

test("a publication whose turn never waits is not promised", async () => {
  const { volume, promised } = await publishInTurn()
  await volume.driver.sync(0n)
  expect(promised()).toBe(0n)
})

test("a replacement that is repeated gets its first answer, and another one with its ID none", async () => {
  const others: Record<Replacement, readonly AskOptions[]> = {
    file: [{ sealed: true }, { fingerprint: BYTES }, { ifSize: 300n }, { linkChainTag: "@1" }],
    content: [{ linkChainTag: "@1" }],
    symlink: [{ exclusive: true }, { linkChainTag: "@1" }],
  }
  for (const kind of REPLACEMENTS) {
    const tested = await TestVolume.format()
    const { volume, history } = tested
    await tested.create("a")
    const first = await REPLACE[kind](volume)
    const again = await REPLACE[kind](volume)
    expect(again).toMatchObject({ mutationSeq: first.mutationSeq, replayed: true })
    for (const other of others[kind]) {
      await expect(REPLACE[kind](volume, other)).rejects.toMatchObject({ errno: Errno.EINVAL })
    }
    expect([kind, ...history.violations]).toEqual([kind])
  }
})

test("a file asked for without `ifSingleLink` is not the one asked for with `false`", async () => {
  const { volume, history } = await TestVolume.format()
  await REPLACE.file(volume)
  const others = { ifSingleLink: false }
  await expect(REPLACE.file(volume, others)).rejects.toMatchObject({ errno: Errno.EINVAL })
  expect(await REPLACE.file(volume)).toMatchObject({ replayed: true })
  expect(history.violations).toEqual([])
})

/** A volume whose disk loses every root from the moment `lose` is called. */
async function losingRoots() {
  let isFaulty = false
  const volume = await TestVolume.format({
    before: async ({ kind }) =>
      isFaulty && kind === DiskStepKind.PUBLISH ? DiskFaultKind.META_FLUSH : undefined,
    reply: async () => {},
  })
  return { volume, lose: () => (isFaulty = true) }
}

test("a publication whose root fails to land is not promised", async () => {
  const { volume, lose } = await losingRoots()
  lose()
  const turn: PublicationTurn = { mayYield: false }
  await volume.volume.commitCompleteFile(BYTES, ROOT, nameOf("a"), { turn })
  await expect(turn.complete!()).rejects.toThrow("Injected")
  expect(volume.history.durabilityClaim().throughMutation).toBe(0n)
})

describe("a driver that breaks its word", () => {
  const brokenBy = ({ history }: TestVolume) => history.violations.map(({ property }) => property)

  test("it changes a name in place, and so what it is compared with", async () => {
    const volume = await TestVolume.format()
    const { driver } = volume
    const apply = driver.apply.bind(driver)
    driver.apply = (caller, tx) => {
      if ("name" in tx) tx.name[0]! += 1
      return apply(caller, tx)
    }
    await volume.create("a")
    const found = await checkLiveVolume(driver, volume.history)
    expect(found.map(({ property }) => property)).toContain(DiskProperty.REPLIES)
  })

  test("it writes to a request and then refuses it", async () => {
    const volume = await TestVolume.format()
    const { driver } = volume
    driver.apply = async (_, tx) => {
      Object.assign(tx, { mode: 0o777 })
      throw new VfsErrnoError(Errno.EEXIST, "taken")
    }
    await expect(volume.create("a")).rejects.toThrow("taken")
    expect(brokenBy(volume)).toContain(DiskProperty.REPLIES)
  })

  test("it refuses a sync that no fault stands in the way of", async () => {
    const volume = await TestVolume.format()
    volume.driver.sync = () => Promise.reject(new VfsErrnoError(Errno.EINVAL, "refused"))
    await expect(volume.volume.sync()).rejects.toThrow("refused")
    expect(brokenBy(volume)).toEqual([DiskProperty.REFUSALS])
  })

  test("it says another thing of the inode than the change left", async () => {
    const missing = undefined as unknown as bigint
    const wrong = [{ ino: 9n }, { size: 7n }, { nlink: 2n }, { mode: 0o600 }, { mtimeNs: missing }]
    for (const fields of wrong) {
      const volume = await TestVolume.format()
      const { driver } = volume
      const apply = driver.apply.bind(driver)
      driver.apply = async (caller, tx) => {
        const applied = await apply(caller, tx)
        return { ...applied, inode: { ...applied.inode!, ...fields } }
      }
      await volume.create("a")
      const found = await checkLiveVolume(driver, volume.history)
      expect(found).not.toEqual([])
    }
  })

  test("it says another time or version than it saves", async () => {
    const wrong = [{ ctimeNs: 0n }, { contentVersion: "v:c:99" }, { blocks: 9n }]
    for (const fields of wrong) {
      const volume = await TestVolume.format()
      const { driver } = volume
      const apply = driver.apply.bind(driver)
      driver.apply = async (caller, tx) => {
        const applied = await apply(caller, tx)
        return { ...applied, inode: { ...applied.inode!, ...fields } }
      }
      await volume.create("a")
      await volume.volume.sync()
      expect(await volume.brokenByCrash()).toEqual([DiskProperty.METADATA])
    }
  })

  test("it gives a name another version than it saves", async () => {
    const volume = await TestVolume.format()
    const { driver } = volume
    const apply = driver.apply.bind(driver)
    driver.apply = async (caller, tx) => ({
      ...(await apply(caller, tx)),
      entryVersion: "v:e:1:99",
    })
    await volume.create("a")
    await volume.volume.sync()
    expect(await volume.brokenByCrash()).toEqual([DiskProperty.METADATA])
  })

  test("it removes a file and does not say which", async () => {
    const volume = await TestVolume.format()
    await volume.create("a")
    const { driver } = volume
    const apply = driver.apply.bind(driver)
    driver.apply = async (caller, tx) => ({ ...(await apply(caller, tx)), inode: undefined })
    await volume.unlink("a")
    expect(brokenBy(volume)).toContain(DiskProperty.REPLIES)
  })

  test("it writes without naming the commit that will save it", async () => {
    const volume = await TestVolume.format()
    const file = await volume.create("a")
    const { driver } = volume
    const apply = driver.apply.bind(driver)
    driver.apply = async (caller, tx) => ({
      ...(await apply(caller, tx)),
      writeWatermark: undefined,
    })
    await volume.write(file, BYTES)
    expect(brokenBy(volume)).toEqual([DiskProperty.SYNC_COVERAGE])
  })

  test("it changes the options of a publication", async () => {
    const volume = await TestVolume.format()
    const { driver, volume: recorded } = volume
    const commit = driver.commitCompleteFile.bind(driver)
    driver.commitCompleteFile = async (bytes, parent, name, options) => {
      const result = await commit(bytes, parent, name, options)
      Object.assign(options!, { opId: "another" })
      return result
    }
    await recorded.commitCompleteFile(BYTES, ROOT, nameOf("a"), { opId: "one" })
    expect(brokenBy(volume)).toEqual([DiskProperty.REPLIES])
  })

  /** Every publication is answered with a receipt for one change more. */
  function givingWrongReceipts({ driver }: TestVolume): void {
    const commit = driver.commitCompleteFile.bind(driver)
    driver.commitCompleteFile = async (...asked) => {
      const { receipt, ...result } = await commit(...asked)
      const throughMutation = receipt.throughMutation + 1n
      return { ...result, receipt: { ...receipt, throughMutation } }
    }
  }

  test("it gives a publication that nobody waits for the receipt of another", async () => {
    const volume = await TestVolume.format()
    givingWrongReceipts(volume)
    await volume.volume.commitCompleteFile(BYTES, ROOT, nameOf("a"), { durable: false })
    expect(brokenBy(volume)).toEqual([DiskProperty.SYNC_COVERAGE])
  })

  test("it gives a publication another receipt than the one that lands", async () => {
    const volume = await TestVolume.format()
    givingWrongReceipts(volume)
    const turn: PublicationTurn = { mayYield: false }
    await volume.volume.commitCompleteFile(BYTES, ROOT, nameOf("a"), { turn })
    expect(brokenBy(volume)).toEqual([])
    await turn.complete!()
    expect(brokenBy(volume)).toEqual([DiskProperty.SYNC_COVERAGE])
  })

  test("it gives a publication an incomplete or wrong receipt, and corrects it later", async () => {
    const firsts: ((receipt: { commit?: bigint }) => void)[] = [
      (receipt) => delete receipt.commit,
      (receipt) => (receipt.commit = 0n),
    ]
    for (const spoil of firsts) {
      const volume = await TestVolume.format()
      const { driver, volume: recorded } = volume
      const turn: PublicationTurn = { mayYield: false }
      const commit = driver.commitCompleteFile.bind(driver)
      driver.commitCompleteFile = async (...asked) => {
        const result = await commit(...asked)
        const receipt: CommitReceipt = { ...result.receipt }
        const land = turn.complete!
        // It writes the right commit into what it gave before, as late as it can.
        turn.complete = async () => Object.assign(receipt, await land())
        spoil(receipt as { commit?: bigint })
        return { ...result, receipt }
      }
      await recorded.commitCompleteFile(BYTES, ROOT, nameOf("a"), { turn })
      await turn.complete!()
      expect(brokenBy(volume)).toEqual([DiskProperty.SYNC_COVERAGE])
    }
  })

  test("it throws at once instead of failing later", async () => {
    const refuse = () => {
      throw new VfsErrnoError(Errno.EINVAL, "refused")
    }
    const turn: PublicationTurn = { mayYield: false }
    const calls: Record<string, (volume: TestVolume) => Promise<unknown>> = {
      sync: ({ driver, volume }) => {
        driver.sync = refuse
        return volume.sync()
      },
      collection: ({ driver, volume }) => {
        driver.collectGarbage = refuse
        return volume.collectGarbage()
      },
      "new stage": ({ driver, volume }) => {
        driver.openFileStage = refuse
        return volume.openFileStage()
      },
      append: async ({ driver, volume }) => {
        const stage = await volume.openFileStage()
        driver.appendFileStage = refuse
        await volume.appendFileStage(stage, BYTES)
      },
      abort: async ({ driver, volume }) => {
        const stage = await volume.openFileStage()
        driver.abortFileStage = refuse
        await volume.abortFileStage(stage)
      },
      landing: async ({ driver, volume }) => {
        const commit = driver.commitCompleteFile.bind(driver)
        driver.commitCompleteFile = async (...asked) => {
          const result = await commit(...asked)
          turn.complete = refuse
          return result
        }
        await volume.commitCompleteFile(BYTES, ROOT, nameOf("a"), { turn })
        await turn.complete!()
      },
    }
    for (const [name, call] of Object.entries(calls)) {
      const volume = await TestVolume.format()
      await expect(call(volume)).rejects.toThrow("refused")
      expect([name, ...brokenBy(volume)]).toEqual([name, DiskProperty.REFUSALS])
    }
  })

  test("it refuses a request that it has answered before", async () => {
    const refuse = () => Promise.reject(new VfsErrnoError(Errno.EINVAL, "refused"))
    const refusals: Record<Replacement, (driver: DiskfsDriver) => void> = {
      file: (driver) => (driver.commitCompleteFile = refuse),
      content: (driver) => (driver.replaceContentComplete = refuse),
      symlink: (driver) => (driver.replaceSymlinkWithReceipt = refuse),
    }
    const refusalAfter = async (kind: Replacement, isSaved: boolean) => {
      const volume = await TestVolume.format()
      await volume.create("a")
      await REPLACE[kind](volume.volume)
      if (isSaved) await volume.volume.sync()
      refusals[kind](volume.driver)
      await expect(REPLACE[kind](volume.volume)).rejects.toThrow("refused")
      return brokenBy(volume)
    }
    for (const kind of REPLACEMENTS) {
      expect([kind, await refusalAfter(kind, false)]).toEqual([kind, [DiskProperty.REFUSALS]])
      expect([kind, await refusalAfter(kind, true)]).toEqual([kind, [DiskProperty.REFUSALS]])
    }
  })

  test("it refuses a file that is asked for with `false` both times", async () => {
    const volume = await TestVolume.format()
    const { driver, volume: recorded } = volume
    const asked = { ifSingleLink: false }
    await REPLACE.file(recorded, asked)
    expect(await REPLACE.file(recorded, asked)).toMatchObject({ replayed: true })
    expect(brokenBy(volume)).toEqual([])
    driver.commitCompleteFile = () => Promise.reject(new VfsErrnoError(Errno.EINVAL, "refused"))
    await expect(REPLACE.file(recorded, asked)).rejects.toThrow("refused")
    expect(brokenBy(volume)).toEqual([DiskProperty.REFUSALS])
  })

  test("it says that an answer given again was never saved", async () => {
    const volume = await TestVolume.format()
    const { driver, volume: recorded } = volume
    const options = { opId: "one" }
    await recorded.commitCompleteFile(BYTES, ROOT, nameOf("a"), options)
    const commit = driver.commitCompleteFile.bind(driver)
    driver.commitCompleteFile = async (...asked) => ({
      ...(await commit(...asked)),
      replayedDurable: false,
    })
    await recorded.commitCompleteFile(BYTES, ROOT, nameOf("a"), options)
    expect(brokenBy(volume)).toEqual([DiskProperty.REPLIES])
  })

  test("it reads another inode than it has", async () => {
    const volume = await TestVolume.format()
    const { driver, volume: recorded } = volume
    const file = await volume.create("a")
    const getattr = driver.getattr.bind(driver)
    driver.getattr = async (...asked) => ({ ...(await getattr(...asked)), mode: 0o600 })
    await recorded.getattr(file)
    expect(brokenBy(volume)).toEqual([DiskProperty.REPLIES])
  })

  test("it finds something else than has the name", async () => {
    const volume = await TestVolume.format()
    const { driver, volume: recorded } = volume
    await volume.create("a")
    const lookup = driver.lookup.bind(driver)
    await recorded.lookup(ROOT, nameOf("a"))
    expect(brokenBy(volume)).toEqual([])
    driver.lookup = async (...asked) => {
      const { inode } = (await lookup(...asked))!
      return { inode, entryVersion: "v:e:1:99" }
    }
    await recorded.lookup(ROOT, nameOf("a"))
    driver.lookup = async () => undefined
    await recorded.lookup(ROOT, nameOf("a"))
    expect(brokenBy(volume)).toEqual([DiskProperty.REPLIES, DiskProperty.REPLIES])
  })

  test("it leaves a name out of a directory", async () => {
    const volume = await TestVolume.format()
    const { driver, volume: recorded } = volume
    await volume.create("a")
    const read = driver.readDirectory.bind(driver)
    driver.readDirectory = async (...asked) => ({ ...(await read(...asked)), entries: [] })
    await recorded.list(ROOT)
    expect(brokenBy(volume)).toEqual([DiskProperty.REPLIES])
  })

  /** Every directory with two names lists the first of them twice, and not the second. */
  function listingOneNameTwice({ driver }: TestVolume): void {
    const read = driver.readDirectory.bind(driver)
    driver.readDirectory = async (...asked) => {
      const page = await read(...asked)
      const [first] = page.entries
      return page.entries.length === 2 ? { ...page, entries: [first!, first!] } : page
    }
  }

  test("it lists one name of a directory twice, and not the other", async () => {
    const volume = await TestVolume.format()
    await volume.create("a")
    await volume.create("b")
    listingOneNameTwice(volume)
    await volume.volume.list(ROOT)
    expect(brokenBy(volume)).toEqual([DiskProperty.REPLIES])
  })

  test("it lists one name of a published tree twice, and not the other", async () => {
    const volume = await TestVolume.format()
    const source = new TmpfsDriver()
    for (const name of ["bin", "lib"]) {
      await source.apply(ROOT_CALLER, {
        kind: MutationKind.CREATE,
        parent: source.rootInode,
        name: nameOf(name),
        nodeKind: "directory",
        mode: 0o755,
        uid: 0,
        gid: 0,
        exclusive: true,
      })
    }
    listingOneNameTwice(volume)
    const options = { exclusive: true, opId: "in" }
    await volume.volume.publishSealedTree(ROOT, nameOf("t"), source, options)
    expect(brokenBy(volume)).toEqual([DiskProperty.REPLIES])
  })

  test("it loses a file that a program still has open", async () => {
    for (const isOpen of [true, false]) {
      const volume = await TestVolume.format()
      const { driver, volume: recorded } = volume
      const file = await volume.create("a")
      if (isOpen) recorded.retainOpen(file)
      await volume.unlink("a")
      driver.apply = () => Promise.reject(new VfsErrnoError(Errno.ENOENT, "gone"))
      await expect(volume.write(file, BYTES)).rejects.toThrow("gone")
      expect(brokenBy(volume)).toEqual(isOpen ? [DiskProperty.REFUSALS] : [])
    }
  })

  test("it calls a tree outdated that has not changed", async () => {
    const volume = await TestVolume.format()
    const { driver, volume: recorded } = volume
    const name = nameOf("t")
    const options = { exclusive: true, opId: "in" }
    const tree = await recorded.publishSealedTree(ROOT, name, new TmpfsDriver(), options)
    driver.unpublishSealedTree = () => Promise.reject(new VfsErrnoError(Errno.ESTALE, "outdated"))
    const expectEntry = tree.entryVersion
    const unpublishing = recorded.unpublishSealedTree(ROOT, name, { expectEntry, opId: "out" })
    await expect(unpublishing).rejects.toThrow("outdated")
    expect(brokenBy(volume)).toEqual([DiskProperty.REFUSALS])
  })

  test("it changes the options of a new stage", async () => {
    const volume = await TestVolume.format()
    const { driver, volume: recorded } = volume
    const open = driver.openFileStage.bind(driver)
    driver.openFileStage = (options) => open(Object.assign(options!, { mode: 0o777 }))
    await recorded.openFileStage({ mode: 0o640 })
    expect(brokenBy(volume)).toEqual([DiskProperty.REPLIES])
  })
})

test("a page cannot read what the volume dropped when a sync failed", async () => {
  const { volume, lose } = await losingRoots()
  const broken: PageProperty[] = []
  const ledger = new PageLedger(volume.history, (property, holds) => {
    if (!holds) broken.push(property)
  })
  const saveAs = async (bytes: Uint8Array, operation: string) => {
    const request = { path: "a", bytes, operation, isDurable: false }
    const asked = ledger.ask({ kind: PageRequestKind.REPLACE_FILE, ...request })
    const options = { durable: false, opId: operation }
    const { mutationSeq, entryVersion } = await volume.volume.commitCompleteFile(
      bytes,
      ROOT,
      nameOf("a"),
      options,
    )
    const answer = { mutation: mutationSeq, durability: Durability.VISIBLE }
    asked.done({ ...answer, version: entryVersion })
    return entryVersion
  }
  const first = await saveAs(BYTES, "first")
  await volume.volume.sync()
  const dropped = new Uint8Array(BYTES.byteLength).fill(2)
  const second = await saveAs(dropped, "second")
  lose()
  await expect(volume.volume.sync()).rejects.toThrow("Injected")
  const read = () => ledger.ask({ kind: PageRequestKind.READ_FILE, path: "a" })
  read().done({ value: BYTES, version: first })
  expect(broken).toEqual([])
  read().done({ value: dropped, version: second })
  read().done({ value: BYTES, version: second })
  expect(broken).toEqual([PageProperty.ANSWERS, PageProperty.ANSWERS])
})
