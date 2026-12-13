import assert from "node:assert/strict"
import { test } from "node:test"
import { gunzipSync } from "node:zlib"
import { StdlibTar } from "../src/stdlib-tar.ts"
import { sampleArchive } from "./stdlib-fixture.ts"

const block = 512
const { archive, descriptor } = sampleArchive()
const original = gunzipSync(archive)

function read(bytes: Buffer, limits = descriptor) {
  const reader = new StdlibTar({ ...limits, tarBytes: bytes.length })
  for (let offset = 0; offset < bytes.length; offset += 37)
    reader.push(bytes.subarray(offset, offset + 37))
  return reader.finish()
}

function amend(header: Buffer, offset: number, data: string | number) {
  if (typeof data === "string") header.write(data, offset)
  else header[offset] = data
  header.fill(32, 148, 156)
  const sum = header.subarray(0, block).reduce((a, b) => a + b, 0)
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148)
}

test("regular files and long UTF-8 paths survive arbitrary chunk boundaries", () => {
  const path = "Lib/" + "日本語".repeat(20)
  const sample = sampleArchive({ [path]: Uint8Array.of(255, 0, 127) })
  const files = read(gunzipSync(sample.archive), sample.descriptor)
  for (const file of sample.files)
    assert.deepEqual(files.get(file.path), new Uint8Array(file.bytes))
})

test("malformed ustar fields and non-regular types fail even with a valid checksum", () => {
  const changes: [number, string | number][] = [
    [0, 255],
    [0, "Lib/../x"],
    [0, "/root"],
    [0, "Lib\\x"],
    [0, "Lib//x"],
    [0, "Lib/./x"],
    [0, "Lib/os.py\0\0\0\0"],
    [0, "Lib/a.WaSm\0"],
    [0, "bin/guest"],
    [25, 1],
    [345, 255],
    [352, 1],
    [124, "00000000008"],
    [124, 128],
    [124, "77777777777"],
    [257, "ustar "],
    [263, "01"],
  ]
  for (const type of ["1", "2", "3", "4", "5", "6", "g", "L", "\0"]) changes.push([156, type])
  for (const [offset, value] of changes) {
    const bytes = Buffer.from(original)
    amend(bytes, offset, value)
    assert.throws(() => read(bytes), String(value))
  }
  const checksum = Buffer.from(original)
  checksum[0] = 1
  assert.throws(() => read(checksum), /checksum/)
})

test("padding, path conflicts, marker and exact end blocks are checked", () => {
  const padding = Buffer.from(original)
  padding[block * 3 - 1] = 1
  assert.throws(() => read(padding), /padding/)
  const trailing = Buffer.from(original)
  trailing[trailing.length - 1] = 1
  for (const bytes of [
    original.subarray(0, -1),
    original.subarray(0, -block),
    trailing,
    Buffer.concat([original, Buffer.alloc(block)]),
    Buffer.concat([original, Buffer.of(1)]),
  ])
    assert.throws(() => read(bytes))
  const invalid: Record<string, string>[] = [
    { "Lib/os.py/child": "" },
    { "Lib/guest-symbols.json.gz": "" },
    { "cross-build/wasm32-wasip1/pybuilddir.txt": "../elsewhere" },
  ]
  for (const extra of invalid) {
    const sample = sampleArchive(extra)
    assert.throws(() => read(gunzipSync(sample.archive), sample.descriptor))
  }
})

test("PAX carries exactly one canonical local path followed by a file", () => {
  const sample = sampleArchive({ ["Lib/" + "A".repeat(123)]: "" })
  const tar = gunzipSync(sample.archive)
  assert.equal(tar[156], "x".charCodeAt(0))
  const payload = tar.subarray(block, block * 2)
  const length = payload.indexOf(0)
  const checks: [number, string | number][] = [
    [block, "0"],
    [block + 4, "link"],
    [block + 10, 255],
    [block + 10, 0],
    [block + length - 1, 32],
    [block + 14, "\n10 path=X"],
    [block + 9, "../"],
    [block + length, 1],
  ]
  for (const [offset, value] of checks) {
    const bytes = Buffer.from(tar)
    if (typeof value === "string") bytes.write(value, offset)
    else bytes[offset] = value
    assert.throws(() => read(bytes, sample.descriptor))
  }
  for (const size of [0, 4097]) {
    const bytes = Buffer.from(tar)
    amend(bytes, 124, size.toString(8).padStart(11, "0"))
    assert.throws(() => read(bytes, sample.descriptor))
  }
  const badRaw = Buffer.from(tar)
  amend(badRaw.subarray(2 * block), 0, "../")
  assert.throws(() => read(badRaw, sample.descriptor), /Unsafe/)
  const extension = tar.subarray(0, block * 2)
  assert.throws(() => read(Buffer.concat([extension, tar]), sample.descriptor), /PAX/)
  assert.throws(
    () => read(Buffer.concat([extension, Buffer.alloc(block * 2)]), sample.descriptor),
    /end blocks/,
  )
})
