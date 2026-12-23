import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import { isSharedArrayBuffer } from "../proc/intrinsics.js"

test("the strict shared brand predicate accepts cross-realm buffers", () => {
  const ordinary: unknown = runInNewContext("new ArrayBuffer(8)")
  const shared: unknown = runInNewContext("new SharedArrayBuffer(8)")
  expect(isSharedArrayBuffer(ordinary)).toBe(false)
  expect(isSharedArrayBuffer(shared)).toBe(true)
})
