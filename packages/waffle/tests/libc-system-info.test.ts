import {
  MAX_ONLINE_CPUS,
  MAX_PROCESS_THREADS,
  onlineCpuCount,
} from "../core/control/thread-limits.js"
import { expect, test } from "bun:test"
import { EFAULT, ERANGE } from "../core/control/errno.js"
import { installLibcProfile } from "../core/wasi/libc-profile.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js"
import { TestVfs } from "./vfs-test-fs.js"

const profile = guestModule("runtime_fs", [
  { name: "nprocessors", parameters: ["i32"] },
  { name: "uname_release", parameters: ["i32", "i32"] },
])

test("libc reads the kernel CPU count and a terminated release without a preopen", () => {
  const fs = new TestVfs()
  const { wasi, memory } = createPathOpenHost(fs, {})
  try {
    installLibcProfile(wasi)
    const guest = new WebAssembly.Instance(profile, wasi.imports(profile))
    const count = guestFunction(guest, "nprocessors")
    const release = guestFunction(guest, "uname_release")
    const bytes = new Uint8Array(memory.buffer)
    const end = bytes.length
    const expected = new TextEncoder().encode("6.12.0\0")
    const start = end - expected.length
    bytes.fill(0xff, start)
    expect(count(end - 3)).toBe(EFAULT)
    expect(release(start, expected.length + 1)).toBe(EFAULT)
    expect(release(start, expected.length - 1)).toBe(ERANGE)
    expect(bytes.slice(start)).toEqual(new Uint8Array(expected.length).fill(0xff))
    expect(count(end - 4)).toBe(0)
    expect(new DataView(memory.buffer).getUint32(end - 4, true)).toBe(onlineCpuCount())
    expect(release(start, expected.length)).toBe(0)
    expect(bytes.slice(start)).toEqual(expected)
  } finally {
    wasi.descriptors.dispose()
    fs.close()
  }
})

test("online CPUs stop at half the per-process thread limit", () => {
  expect(MAX_ONLINE_CPUS * 2).toBe(MAX_PROCESS_THREADS)
  expect(onlineCpuCount(28)).toBe(MAX_ONLINE_CPUS)
  expect(onlineCpuCount(MAX_ONLINE_CPUS + 1)).toBe(MAX_ONLINE_CPUS)
  expect(onlineCpuCount(MAX_ONLINE_CPUS)).toBe(MAX_ONLINE_CPUS)
  expect(onlineCpuCount(8)).toBe(8)
  expect(onlineCpuCount(4)).toBe(4)
  expect(onlineCpuCount(2)).toBe(2)
  expect(onlineCpuCount(2.9)).toBe(2)
  for (const invalid of [0, -1, NaN, Infinity, -Infinity]) expect(onlineCpuCount(invalid)).toBe(1)
})
