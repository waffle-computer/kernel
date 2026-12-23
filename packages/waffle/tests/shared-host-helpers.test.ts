import { expect, test } from "bun:test"
import {
  allocateSharedControl as allocateFromAllocator,
  installSharedControlAllocator as installFromAllocator,
} from "../memory/allocator.js"
import {
  allocateSharedControl as allocateFromControl,
  installSharedControlAllocator as installFromControl,
} from "../memory/control.js"
import { isSharedArrayBuffer } from "../proc/intrinsics/host.js"
import { replaceNativeProperty } from "./fixtures/native-property.js"

test("memory/control.ts re-exports the single realm allocator from memory/allocator.ts", () => {
  expect(allocateFromControl).toBe(allocateFromAllocator)
  expect(installFromControl).toBe(installFromAllocator)
})

test("memory/allocator.ts standalone fallback uses the captured SharedArrayBuffer constructor", () => {
  const initial = allocateFromAllocator(16)
  expect(isSharedArrayBuffer(initial)).toBe(true)
  expect(initial.byteLength).toBe(16)

  let customCalls = 0
  const restoreGlobal = replaceNativeProperty(globalThis, "SharedArrayBuffer", {
    writable: true,
    value: function ReplacedSharedArrayBuffer() {
      throw new Error("live global SharedArrayBuffer reached")
    },
  })
  try {
    const fallback = allocateFromAllocator(24)
    expect(isSharedArrayBuffer(fallback)).toBe(true)
    expect(fallback.byteLength).toBe(24)

    const restoreAllocator = installFromAllocator((length) => {
      customCalls++
      expect(length).toBe(32)
      return fallback
    })
    try {
      expect(allocateFromControl(32)).toBe(fallback)
      expect(customCalls).toBe(1)
    } finally {
      restoreAllocator()
    }

    const restoredFallback = allocateFromControl(8)
    expect(isSharedArrayBuffer(restoredFallback)).toBe(true)
    expect(restoredFallback.byteLength).toBe(8)
    expect(customCalls).toBe(1)
  } finally {
    restoreGlobal()
  }
})
