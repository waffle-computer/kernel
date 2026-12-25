import { expect, test } from "bun:test"
import { SiteCleared } from "../../../store/disk/disk-file.ts"
import { DiskRefusal } from "../../../kernel/page/disk-trouble.ts"
import { Line, type LineBrowser } from "../../../kernel/tabs/line.ts"
import type { RecordBook, VolumeRecord } from "../../../kernel/tabs/record.ts"

const AT = { volume: "v", file: "volume-1", life: "a" }
const gone = (): Error => new DOMException("the storage is gone", "UnknownError")

class PlayedLine implements LineBrowser<string> {
  /** So many times each of them fails. */
  failures = { records: 0, find: 0, file: 0 }
  fileError: () => Error = gone
  record: VolumeRecord | undefined = { file: AT.file }
  readonly events: string[] = []
  private fails(what: keyof PlayedLine["failures"]): boolean {
    return this.failures[what]-- > 0
  }
  async openRecords(): Promise<RecordBook> {
    if (this.fails("records")) throw gone()
    return {
      find: async () => {
        if (this.fails("find")) throw gone()
        return this.record
      },
      findOrMake: async () => ({ file: AT.file }),
      forget: async () => {},
      close: () => {},
    }
  }
  async holdVolume(_: string, signal?: AbortSignal): Promise<() => Promise<void>> {
    signal?.throwIfAborted()
    this.events.push("lock")
    return async () => void this.events.push("given back")
  }
  async openFile(name: string): Promise<string> {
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

test("after a clear the lock is given back at once, and nobody looks for the file again", async () => {
  const browser = new PlayedLine()
  browser.record = undefined
  const cleared = await Line.with(AT, browser)
    .takeTurn()
    .catch((error: unknown) => error)
  expect(cleared).toBeInstanceOf(SiteCleared)
  expect(browser.events).toEqual(["lock", "given back"])
})

test.each([
  { when: "before the look for its record", record: undefined, failures: 0 },
  { when: "between that and the opening of its file", record: { file: AT.file }, failures: 1 },
])(
  "a waiting tab learns that the site was cleared $when, not that something is broken",
  async ({ record, failures }) => {
    const browser = new PlayedLine()
    browser.record = record
    browser.failures.file = failures
    browser.fileError = () => new SiteCleared()
    const opened = await Line.with(AT, browser)
      .open(() => {})
      .catch((error: unknown) => error)
    expect(opened).toBeInstanceOf(SiteCleared)
  },
)
