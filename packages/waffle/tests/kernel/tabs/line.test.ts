import { expect, test } from "bun:test"
import { SiteCleared } from "../../../store/disk/disk-file.ts"
import type { SiteSign } from "../../../store/disk/site-sign.ts"
import { DiskRefusal } from "../../../kernel/page/disk-trouble.ts"
import { Line, type LineBrowser } from "../../../kernel/tabs/line.ts"
import type { RecordBook, VolumeRecord } from "../../../kernel/tabs/record.ts"

const AT = { volume: "v", file: "volume-1", madeAt: 0, life: "a" }
const gone = (): Error => new DOMException("the storage is gone", "UnknownError")

class PlayedLine implements LineBrowser<string> {
  /** So many times each of them fails. */
  failures = { records: 0, find: 0, file: 0 }
  fileError: () => Error = gone
  record: VolumeRecord | undefined = AT
  /** What the file was opened with. */
  sign: SiteSign | undefined
  opens = 0
  /** How often somebody has asked for the file. */
  tries = 0
  /** Ends each connection to the records that is open now. */
  ends = (): void => {}
  readonly events: string[] = []
  private fails(what: keyof PlayedLine["failures"]): boolean {
    return this.failures[what]-- > 0
  }
  async openRecords(): Promise<RecordBook> {
    this.opens++
    if (this.fails("records")) throw gone()
    let isEnded = false
    const endOthers = this.ends
    this.ends = () => {
      endOthers()
      isEnded = true
    }
    return {
      find: async () => {
        if (isEnded || this.fails("find")) throw gone()
        return this.record
      },
      findOrMake: async () => AT,
      forget: async () => {},
      close: () => {},
    }
  }
  async hasRecords(): Promise<boolean> {
    return this.record !== undefined
  }
  async holdVolume(_: string, signal?: AbortSignal): Promise<() => Promise<void>> {
    signal?.throwIfAborted()
    this.events.push("lock")
    return async () => void this.events.push("given back")
  }
  async openFile(name: string, sign: SiteSign): Promise<string> {
    this.sign = sign
    this.tries++
    if (this.fails("file")) throw this.fileError()
    return name
  }
}

test("a tab that takes its file back asks for the record again when the storage is gone for a moment", async () => {
  const browser = new PlayedLine()
  const line = Line.with(AT, browser)
  browser.failures = { records: 2, find: 1, file: 0 }
  await line.takeTurn()
  expect(browser.events).toEqual(["lock"])
})

test("a tab that is hidden again does not wait for its volume any more", async () => {
  const browser = new PlayedLine()
  const turn = Line.with(AT, browser).takeTurn(undefined, AbortSignal.abort("hidden"))
  expect(await turn.catch((error: unknown) => error)).toBe("hidden")
  expect(browser.events).toEqual([])
})

test("a file that the browser never opens is an error after a while", async () => {
  const browser = new PlayedLine()
  browser.failures.file = Infinity
  browser.fileError = () => new DOMException("it had changed", "InvalidStateError")
  const opened = Line.with(AT, browser, 50).open(() => {})
  const refused = await opened.catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(DiskRefusal)
  expect((refused as DiskRefusal).trouble).toMatchObject({
    code: "STORAGE_RESTART_REQUIRED",
    detail: { name: "InvalidStateError", file: AT.file },
  })
})

test("a file that another tab still has is opened as soon as that is over", async () => {
  const browser = new PlayedLine()
  browser.failures.file = 3
  browser.fileError = () => new DOMException("taken", "NoModificationAllowedError")
  let hasLock = false
  const { file } = await Line.with(AT, browser).open(() => (hasLock = true))
  expect(file).toBe(AT.file)
  expect(hasLock).toBe(true)
})

test("the volume's record is the sign that its file is still the site's", async () => {
  const browser = new PlayedLine()
  await Line.with(AT, browser).open(() => {})
  const sign = browser.sign!
  expect([await sign.isUnbroken(), browser.opens]).toEqual([true, 1])
  browser.ends()
  expect([await sign.isUnbroken(), await sign.isKept(), browser.opens]).toEqual([false, true, 2])
  browser.ends()
  browser.record = { ...AT, file: "volume-2" }
  expect(await sign.isKept()).toBe(false)
})

test("a disk Worker that lost its records in a clear makes no new ones", async () => {
  const browser = new PlayedLine()
  await Line.with(AT, browser).open(() => {})
  browser.ends()
  browser.record = undefined
  expect([await browser.sign!.isKept(), browser.opens]).toEqual([false, 1])
  const next = Line.with(AT, browser)
  await expect(next.takeTurn()).rejects.toBeInstanceOf(SiteCleared)
  expect(browser.opens).toBe(1)
})

test("a record that was made just now is not enough as a sign yet", async () => {
  for (const [madeAt, isOld] of [
    [Date.now(), false],
    [0, true],
  ] as const) {
    const browser = new PlayedLine()
    await Line.with({ ...AT, madeAt }, browser).open(() => {})
    expect(browser.sign!.isOld).toBe(isOld)
  }
})

test("after a clear the lock is given back at once, and nobody looks for the file again", async () => {
  const browser = new PlayedLine()
  browser.record = undefined
  const cleared = await Line.with(AT, browser)
    .takeTurn()
    .catch((error: unknown) => error)
  expect(cleared).toBeInstanceOf(SiteCleared)
  expect(browser.events).toEqual(["lock", "given back"])
})

test("a waiting tab learns that the site was cleared before the look for its record, not that something is broken", async () => {
  const browser = new PlayedLine()
  browser.record = undefined
  await expect(Line.with(AT, browser).open(() => {})).rejects.toBeInstanceOf(SiteCleared)
})
test("the same between that and the opening of its file, which nobody tries again then", async () => {
  const browser = new PlayedLine()
  browser.failures.file = 1
  browser.fileError = () => {
    browser.ends()
    browser.record = undefined
    return new DOMException("no such file", "NotFoundError")
  }
  await expect(Line.with(AT, browser).open(() => {})).rejects.toBeInstanceOf(SiteCleared)
})
test("the same when it comes between two tries: nobody asks for the file once more", async () => {
  const browser = new PlayedLine()
  browser.failures.file = Infinity
  browser.fileError = () => {
    // Later than the answer about this try, and sooner than the next one.
    setTimeout(() => {
      browser.ends()
      browser.record = undefined
    }, 1)
    return gone()
  }
  await expect(Line.with(AT, browser).open(() => {})).rejects.toBeInstanceOf(SiteCleared)
  expect(browser.tries).toBe(1)
})
