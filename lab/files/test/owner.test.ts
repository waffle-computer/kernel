import { expect, test } from "bun:test"
import { check } from "../src/shared/check.ts"
import { LAB_SIZES, layoutOf } from "../src/shared/layout.ts"
import { Bell, LANE_BYTES, OwnerStore } from "../src/shared/owner-store.ts"
import { SharedStore } from "../src/shared/shared-store.ts"
import { buildTree, checkCopy, seedTree } from "../src/tree-input.ts"

test("a program that posts its changes to an owner Worker sees them all", async () => {
  const at = layoutOf(LAB_SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  const lane = new SharedArrayBuffer(LANE_BYTES)
  const bell = new SharedArrayBuffer(Bell.WORDS * 4)
  const keeper = new Worker(new URL("../src/bench/lab-owner-worker.ts", import.meta.url))
  const ready = new Promise((resolve) => (keeper.onmessage = resolve))
  keeper.postMessage({ memory, at, lanes: [{ lane, owner: 2 }], bell, spinMs: 0 })
  await ready
  try {
    const store = new OwnerStore(memory, at, 2, lane, bell)
    const { files } = buildTree()
    seedTree(store, files)
    checkCopy(store, "tree", files)
    expect(check(new SharedStore(memory, at, 3))).toEqual([])
  } finally {
    keeper.terminate()
  }
})
