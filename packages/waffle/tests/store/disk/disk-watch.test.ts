import { expect, test } from "bun:test"
import { Head, layoutOf } from "../../kernel/core.ts"
import { watchSite } from "../../../store/disk/disk-watch.ts"

/** A database that the browser opens when the test says so. */
class LateDatabase {
  isOpen = false
  onsuccess: () => void = () => {}
  readonly result = {
    onclose: () => {},
    close: () => void (this.isOpen = false),
  }
  open(): IDBOpenDBRequest {
    return this as unknown as IDBOpenDBRequest
  }
  comes(): void {
    this.isOpen = true
    this.onsuccess()
  }
}
const tables = (): Int32Array =>
  new Int32Array(
    new SharedArrayBuffer(layoutOf({ inodes: 16, dentries: 32, handles: 4, pages: 4 }).bytes),
  )

test("a page that ends before the browser has opened its database leaves none open", async () => {
  const database = new LateDatabase()
  const page = new AbortController()
  const watching = watchSite(tables(), page.signal, database)
  page.abort()
  database.comes()
  await watching
  expect(database.isOpen).toBe(false)
})

test("the database is open until the page ends, and its end in between is a doubt about the file", async () => {
  const database = new LateDatabase()
  const page = new AbortController()
  const w = tables()
  const watching = watchSite(w, page.signal, database)
  database.comes()
  await watching
  expect([database.isOpen, w[Head.FILE_DOUBTS]]).toEqual([true, 0])
  database.result.onclose()
  expect(w[Head.FILE_DOUBTS]).toBe(1)
  page.abort()
  expect(database.isOpen).toBe(false)
})
