/** What programs hear of a store whose disk has failed in a flush. */
import { afterAll, expect, test } from "bun:test"
import { Head, OpenFlag, StoreErrno } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { FailingFile, Unflushed } from "../failing-file.ts"
import { mounted } from "../mounted.ts"

await chooseForFile(afterAll)

test("a program that adds a file hears at once that it can't, and asks for no save, because a hidden page answers none", () => {
  const file = new FailingFile()
  const { store } = mounted(file, { inodes: 64, pages: 64 })
  const add = (path: string): number => store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  store.close(add("/first"))
  expect(store.sync()).toBe(0)
  store.close(add("/last"))
  file.failSoon(Unflushed.GONE)
  expect(store.sync()).toBe(-StoreErrno.IO)
  const asked = store.w[Head.SYNC_WANT]
  expect(add("/late")).toBe(-StoreErrno.IO)
  expect(store.w[Head.SYNC_WANT]).toBe(asked)
})
