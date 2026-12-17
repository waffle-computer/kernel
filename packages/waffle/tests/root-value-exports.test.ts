import { expect, test } from "bun:test"
import { RuntimeStartupStage, VfsErrorCode } from "../index.js"

test("the root exports startup stages and VFS error codes as frozen values", () => {
  expect(RuntimeStartupStage.StorageReady).toBe("storage-ready")
  expect(VfsErrorCode.CorruptDisk).toBe("CORRUPT_DISK")
  expect(Object.isFrozen(RuntimeStartupStage)).toBe(true)
  expect(Object.isFrozen(VfsErrorCode)).toBe(true)
})
