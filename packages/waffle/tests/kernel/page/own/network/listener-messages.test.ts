/** Files that go with the bytes of a message: how long the sender's stay open, and who gets those that come. */
import { expect, test } from "bun:test"
import { EBADF, ECANCELED, EPIPE } from "../../../../../core/control/errno.ts"
import {
  type Carrier,
  receiveInto,
  sendWith,
} from "../../../../../kernel/page/own/network/service/messages.ts"
import type { Message } from "../../../../../kernel/sockets/messages.ts"
import { SocketError } from "../../../../../kernel/sockets/outside.ts"
import { codeOf, listener } from "./listener-world.ts"

const DATA = Uint8Array.of(1, 2, 3)
const empty: Message = { bytes: new Uint8Array(0), files: [], isTruncated: false }
/** A stream on which a test says when a call is over. */
class Stream implements Carrier {
  readonly sends: (readonly number[])[] = []
  readonly sending = Promise.withResolvers<number>()
  readonly receiving = Promise.withResolvers<Message>()
  send(_: Uint8Array, files: readonly number[]): Promise<number> {
    this.sends.push(files)
    return this.sending.promise
  }
  receive(): Promise<Message> {
    return this.receiving.promise
  }
}
const pinned = ({ own }: ReturnType<typeof listener>): number[] => Array.from(own.pins.values())

test("files of a send stay open until it is over, whatever comes of it", async () => {
  const all = listener()
  const { files, own } = all
  const { read, write } = await files.createPipe()
  for (const isBroken of [false, true]) {
    const stream = new Stream()
    const sending = sendWith(files, stream, DATA, [read, write])
    expect(stream.sends).toEqual([[1, 2]])
    expect(pinned(all)).toEqual([1, 1])
    if (isBroken) stream.sending.reject(new SocketError(EPIPE))
    else stream.sending.resolve(2)
    if (isBroken) await expect(sending).rejects.toMatchObject({ errno: EPIPE })
    else expect(await sending).toBe(2)
    expect(pinned(all)).toEqual([0, 0])
  }
  expect(own.ids.size).toBe(2)
  await files.end()
})
test("a send with an ID that isn't there sends nothing and holds nothing", async () => {
  const all = listener()
  const { read } = await all.files.createPipe()
  const stream = new Stream()
  expect(await codeOf(sendWith(all.files, stream, DATA, [read, "nobody's"]))).toBe(EBADF)
  expect(stream.sends).toEqual([])
  expect(pinned(all)).toEqual([0])
  await all.files.end()
})
test("files that come get IDs in their order, and a message without any says nothing of them", async () => {
  const { files, own } = listener()
  const get = async (message: Message): Promise<unknown> => {
    const stream = new Stream()
    stream.receiving.resolve(message)
    return receiveInto(files, stream, DATA.length, 2)
  }
  const one = { readable: true, pipe: false }
  expect(await get({ bytes: DATA, files: [7, 5], isTruncated: true })).toEqual({
    data: DATA,
    handles: [
      { id: "1", ...one },
      { id: "2", ...one },
    ],
    truncated: true,
  })
  const socketToo = { bytes: DATA, files: [7, -1], isTruncated: false }
  expect(await get(socketToo)).toEqual({
    data: DATA,
    handles: [{ id: "3", ...one }],
    truncated: true,
  })
  // There was room for none of them.
  expect(await get({ ...empty, bytes: DATA, isTruncated: true })).toEqual({
    data: DATA,
    truncated: true,
  })
  expect(await get({ ...empty, bytes: DATA })).toEqual({ data: DATA })
  expect(await get(empty)).toEqual({ data: empty.bytes })
  expect(own.closed).toEqual([])
  await files.end()
})
test("files that come when the listener has ended are closed by their owner", async () => {
  const { files, own } = listener()
  const stream = new Stream()
  const late = codeOf(receiveInto(files, stream, DATA.length, 2))
  await files.end()
  stream.receiving.resolve({ bytes: DATA, files: [7, 5], isTruncated: false })
  expect(await late).toBe(ECANCELED)
  expect(own.closed).toEqual([7, 5])
})
