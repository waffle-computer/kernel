/** What a service asks for over its port about files and pipes, and how it gives up a request. */
import { expect, test } from "bun:test"
import { EAGAIN, EBADF, ECANCELED, EINVAL, ENOTSUP } from "../../../../../core/control/errno.ts"
import {
  type FileRequest,
  FileRequests,
} from "../../../../../kernel/page/own/network/service/requests.ts"
import { LocalOp } from "../../../../../kernel/page/types/network.ts"
import { image, pattern, wanted } from "../../api/pixels/files.ts"
import { codeOf, listener } from "./listener-world.ts"

type WithoutId<Request> = Request extends unknown ? Omit<Request, "id"> : never
function service() {
  const all = listener()
  const requests = new FileRequests(all.files)
  let last = 0
  const ask = (wish: WithoutId<FileRequest>, id = ++last) =>
    requests.answer({ ...wish, id } as FileRequest)
  return { ...all, ask }
}

test("a service makes, uses, retains and releases by number and ID", async () => {
  const { ask, files, own, pixels, end } = service()
  const { pipe } = await ask({ op: LocalOp.CreatePipe })
  const data = Uint8Array.of(1, 2)
  expect(await ask({ op: LocalOp.WritePipe, handle: pipe!.write, data })).toEqual({ count: 2 })
  const some = { op: LocalOp.ReadPipe, handle: pipe!.read, maxBytes: 3 } as const
  expect(await ask(some)).toEqual({ data: pattern().slice(0, 3) })
  const handle = await files.openFile(1, "image")
  const part = { op: LocalOp.Read, handle, offset: 2n, length: 4 } as const
  expect(await ask(part)).toEqual({ data: pattern().slice(2, 6) })
  const { file } = await ask({ op: LocalOp.RetainFile, handle })
  expect(await ask({ op: LocalOp.Release, handle })).toEqual({})
  expect(await codeOf(ask(part))).toBe(EBADF)
  expect(new Uint8Array(await pixels.readRects({ ...image, handle: file! }))).toEqual(wanted)
  expect(await ask({ op: LocalOp.CloseFile, file: file! })).toEqual({})
  expect(own.made[0]!.closes).toBe(1)
  expect(await codeOf(ask({ op: LocalOp.CloseFile, file: file! }))).toBe(EBADF)
  await files.end()
  await end()
})
test("only the request that is meant is given up, and its number is free afterwards", async () => {
  const { ask, files, own } = service()
  const { pipe } = await ask({ op: LocalOp.CreatePipe })
  const waiting = { op: LocalOp.ReadPipe, handle: pipe!.read, maxBytes: 1 } as const
  own.gate = new Promise(() => {})
  const [first, second] = [codeOf(ask(waiting, 20)), codeOf(ask(waiting, 21))]
  expect(await codeOf(ask(waiting, 20))).toBe(EAGAIN)
  expect(await ask({ op: LocalOp.CancelPipe, request: 99 })).toEqual({})
  expect(await ask({ op: LocalOp.CancelPipe, request: 20 })).toEqual({})
  expect(await first).toBe(ECANCELED)
  expect(await Promise.race([second, Bun.sleep(0)])).toBeUndefined()
  own.gate = Promise.resolve()
  expect(await ask(waiting, 20)).toEqual({ data: pattern().slice(0, 1) })
  // It is over, so nothing of it can be given up.
  expect(await ask({ op: LocalOp.CancelPipe, request: 20 })).toEqual({})
  await files.end()
  expect(await second).toBe(ECANCELED)
})
test("a wrong or unknown request has an errno, and the next one works", async () => {
  const { ask, files } = service()
  const { pipe } = await ask({ op: LocalOp.CreatePipe })
  const none = { op: LocalOp.ReadPipe, handle: pipe!.read, maxBytes: 0 } as const
  expect(await codeOf(ask(none))).toBe(EINVAL)
  expect(await codeOf(ask({ op: LocalOp.RetainFile, handle: "nobody's" }))).toBe(EBADF)
  expect(await codeOf(ask({ op: "openSocket" } as never))).toBe(ENOTSUP)
  expect(await ask({ ...none, maxBytes: 1 })).toEqual({ data: pattern().slice(0, 1) })
  await files.end()
})
