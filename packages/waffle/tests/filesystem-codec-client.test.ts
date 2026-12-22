import { expect, test } from "bun:test"
import { DescriptorTable } from "../core/descriptors.js"
import { RIGHTS_ALL } from "../core/rights.js"
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js"

test("an inherited connection does not make a page identity a guest client", () => {
  const table = new DescriptorTable()
  const fd = table.open({ kind: "file", handle: 1, append: false }, RIGHTS_ALL, 0n)
  const descriptor = table.get(fd)
  if (!descriptor) throw new Error("expected the file's descriptor")
  const codec = createFilesystemDescriptorCodec(Object.create({ connection: {} }))
  expect(() => codec.export(descriptor, fd)).toThrow("filesystem export requires a client")
})
