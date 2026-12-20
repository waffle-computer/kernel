import { afterEach, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { PipeController, PipeErrno, PipePublicationRegistry } from "../proc/pipes.js"
import { auditPipePages, PipeRealm } from "./fixtures/pipe-interleave.ts"

const { READ, WRITE } = PipeDirection
const controllers: PipeController[] = []
afterEach(() => {
  for (const pipe of controllers.splice(0)) pipe.dispose()
})

function fixture() {
  const registry = new PipePublicationRegistry()
  for (const pid of [1, 2, 3]) registry.registerProcess(pid)
  const pipe = new PipeController({ registry, maxReaders: 2 })
  controllers.push(pipe)
  const reader = pipe.retain(1, READ)
  const writer = pipe.retain(2, WRITE)
  return { pipe, registry, reader, writer }
}

for (const point of ["read.loaded", "read.copied", "read.committed"] as const) {
  test(`unrelated exit at ${point} preserves a single reader's prefix and suffix`, () => {
    const { registry, reader, writer } = fixture()
    const worker = new PipeRealm()
    const end = worker.adopt(reader)
    const first = new Uint8Array(2)
    const last = new Uint8Array(3)
    expect(writer.tryWrite([Uint8Array.of(1, 2, 3, 4, 5)])).toBe(5)
    writer.close()
    worker.pause(point, () => {
      registry.revoke(3)
      registry.collectProcess(3)
    })
    expect(end.tryRead([first])).toBe(2)
    expect(worker.settled).toBe(true)
    expect(first).toEqual(Uint8Array.of(1, 2))
    expect(end.readiness().nbytes).toBe(3)
    expect(end.tryRead([last])).toBe(3)
    expect(last).toEqual(Uint8Array.of(3, 4, 5))
    expect(end.tryRead([last])).toBe(0)
    end.close()
    expect(registry.cellsInUse).toBe(0)
  })

  test(`a second reader gets exactly the uncommitted bytes after revocation at ${point}`, () => {
    const { registry, reader, writer } = fixture()
    const worker = new PipeRealm()
    const child = worker.adopt(reader.forProcess(3))
    const input = Uint8Array.of(1, 2, 3, 4, 5)
    expect(writer.tryWrite([input])).toBe(input.length)
    writer.close()
    worker.pause(point, () => {
      registry.revoke(3)
      registry.revoke(3)
      registry.collectProcess(3)
    })
    const prefix = new Uint8Array(2)
    const count = child.tryRead([prefix])
    expect(worker.settled).toBe(true)
    const committed = point === "read.committed"
    if (committed) expect(count).toBe(prefix.length)
    else expect(count).toBeLessThan(0)
    expect(prefix).toEqual(committed ? input.slice(0, 2) : new Uint8Array(2))
    expect(child.tryRead([prefix])).toBe(-PipeErrno.BADF)
    const rest = committed ? input.slice(2) : input
    const output = new Uint8Array(rest.length)
    expect(reader.readiness().nbytes).toBe(rest.length)
    expect(reader.tryRead([output])).toBe(rest.length)
    expect(output).toEqual(rest)
    expect(reader.tryRead([output])).toBe(0)
    expect(auditPipePages(reader.handle())).toEqual([])
    reader.close()
    expect(registry.cellsInUse).toBe(0)
  })
}

test("successive inherited readers share one queued stream across slot reuse", () => {
  const { registry, reader, writer } = fixture()
  const stream = Uint8Array.from({ length: 18 }, (_, index) => index + 1)
  expect(writer.tryWrite([stream])).toBe(stream.length)
  writer.close()
  const byte = new Uint8Array(1)
  for (let i = 0; i < stream.length - 1; i++) {
    const pid = 3 + i
    if (i > 0) registry.registerProcess(pid)
    const child = reader.forProcess(pid)
    expect(child.readiness().nbytes).toBe(stream.length - i)
    expect(child.tryRead([byte])).toBe(1)
    expect(byte[0]).toBe(stream[i])
    if (i % 2) child.close()
    else registry.revoke(pid)
    registry.collectProcess(pid)
    expect(child.tryRead([byte])).toBe(-PipeErrno.BADF)
  }
  expect(reader.tryRead([byte])).toBe(1)
  expect(byte[0]).toBe(stream.at(-1))
  expect(reader.tryRead([byte])).toBe(0)
  reader.close()
  expect(registry.cellsInUse).toBe(0)
})
