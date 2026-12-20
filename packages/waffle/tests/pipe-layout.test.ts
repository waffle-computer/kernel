import { expect, test } from "bun:test"
import { PipeRealm } from "./fixtures/pipe-interleave.ts"

test("attaching a pipe buffer from another layout version names both versions", () => {
  const { pipes } = new PipeRealm()
  const pipe = new pipes.PipeController()
  const handle = pipe.retain(1, "read").handle()
  const word = new Int32Array(handle.buffer, 44, 1)
  const stamped = Atomics.load(word, 0)
  expect(stamped >>> 16).toBe(0x5750)
  const bytes = handle.buffer.byteLength
  const remedy = "Use the same @waffle-os/runtime version for the host and every bundled worker."
  const expectedVersion = stamped & 0xffff
  expect(expectedVersion).toBe(10)
  const oldVersion = expectedVersion - 1
  Atomics.store(word, 0, (stamped & ~0xffff) | oldVersion)
  const mismatch = `pipe buffer has layout version ${oldVersion} and ${bytes} bytes, but this @waffle-os/runtime expects pipe layout version ${expectedVersion} and ${bytes} bytes. ${remedy}`
  expect(() => pipes.attachPipeEndpoint(handle)).toThrow(mismatch)
  expect(() => new pipes.PipeController({}, handle)).toThrow(mismatch)
  // The unversioned 40-byte header kept ring 0's first words here.
  Atomics.store(word, 0, 0)
  expect(() => pipes.attachPipeEndpoint(handle)).toThrow(
    `pipe buffer has no layout version and ${bytes} bytes`,
  )
})

test("attaching a pipe buffer smaller than its layout names both sizes", () => {
  const { pipes } = new PipeRealm()
  const pipe = new pipes.PipeController()
  const handle = pipe.retain(1, "read").handle()
  const bytes = handle.buffer.byteLength
  const word = Atomics.load(new Int32Array(handle.buffer, 44, 1), 0)
  const short = new SharedArrayBuffer(bytes - 8)
  const remedy = "Use the same @waffle-os/runtime version for the host and every bundled worker."
  const unversioned = { ...handle, buffer: short }
  expect(() => pipes.attachPipeEndpoint(unversioned)).toThrow(
    `pipe buffer has no layout version and ${bytes - 8} bytes, but this @waffle-os/runtime expects pipe layout version ${word & 0xffff} and ${bytes} bytes. ${remedy}`,
  )
  Atomics.store(new Int32Array(short, 44, 1), 0, word)
  expect(() => new pipes.PipeController({}, unversioned)).toThrow(
    `pipe buffer has layout version ${word & 0xffff} and ${bytes - 8} bytes`,
  )
  expect(() => pipes.attachPipeEndpoint({ ...handle, buffer: new SharedArrayBuffer(8) })).toThrow(
    "pipe buffer has no layout version and 8 bytes",
  )
})
