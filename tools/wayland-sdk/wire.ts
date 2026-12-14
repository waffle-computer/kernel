import assert from "node:assert/strict"
import type {
  LocalSocketEvent,
  LocalSocketRequest,
  RuntimeLocalListener,
} from "../../packages/waffle/browser/net/local-listener.ts"
import { EBADF } from "../../packages/waffle/core/control/errno.ts"

const HEADER = 8
const WORD = 4
const OP = { accept: "accepted", reply: "reply", send: "send", receive: "receive" } as const

function encode(arg: number | string) {
  if (typeof arg === "number") {
    const value = Buffer.alloc(WORD)
    value.writeUInt32LE(arg)
    return value
  }
  const size = Buffer.byteLength(arg) + 1
  const value = Buffer.alloc(WORD + Math.ceil(size / WORD) * WORD)
  value.writeUInt32LE(size)
  value.write(arg, WORD)
  return value
}

export function message(object: number, opcode: number, ...args: (number | string)[]) {
  const data = Buffer.concat([Buffer.alloc(HEADER)].concat(args.map(encode)))
  data.writeUInt32LE(object)
  data.writeUInt16LE(opcode, WORD)
  data.writeUInt16LE(data.length, WORD + 2)
  return data
}

function words(bytes: Buffer) {
  return Array.from({ length: bytes.length / WORD }, (_, i) => bytes.readUInt32LE(i * WORD))
}

export function checkBind(args: readonly number[], index: number, name: string, version: number) {
  const id = args.at(-1)
  assert.ok(id)
  assert.deepEqual(args, [index].concat(words(encode(name)), version, id))
  return id
}

// The socket is a stream. Rights may arrive with bytes preceding create_pool.
export async function accept(listener: RuntimeLocalListener) {
  const reader = new ReadableStream<LocalSocketEvent>({
    start(controller) {
      listener.port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) =>
        controller.enqueue(data)
    },
  }).getReader()
  const { value } = await reader.read()
  assert.ok(value?.op === OP.accept)
  assert.ok(value.credentials.pid > 0)
  assert.equal(value.credentials.uid, 1000)
  assert.equal(value.credentials.gid, 1000)
  const client = value.client
  const handles: string[] = []
  let id = 0
  async function request(req: LocalSocketRequest) {
    listener.port.postMessage(req)
    const { value: reply } = await reader.read()
    assert.ok(reply?.op === OP.reply)
    assert.equal(reply.id, req.id)
    assert.equal(reply.errno, 0)
    return reply
  }
  async function send(...events: Buffer[]) {
    let data = Buffer.concat(events)
    while (data.length) {
      const { count } = await request({ op: OP.send, client, id: ++id, data })
      assert.ok(count)
      data = data.subarray(count)
    }
  }
  function collectHandles(reply: Awaited<ReturnType<typeof request>>) {
    for (const handle of reply.handles ?? []) {
      assert.ok(handle.readable && !handle.pipe)
      handles.push(handle.id)
    }
  }
  async function read(size: number) {
    const bytes = Buffer.alloc(size)
    let position = 0
    while (position < size) {
      const reply = await request({
        op: OP.receive,
        client,
        id: ++id,
        length: size - position,
        capacity: 1,
      })
      assert.ok(reply.data?.length, "unexpected Wayland EOF")
      assert.ok(!reply.truncated)
      collectHandles(reply)
      bytes.set(reply.data, position)
      position += reply.data.length
    }
    return bytes
  }
  async function expect(object: number, opcode: number) {
    const header = await read(HEADER)
    assert.equal(header.readUInt32LE(), object, "unexpected request object")
    assert.equal(header.readUInt16LE(WORD), opcode, "unexpected request opcode on " + object)
    const size = header.readUInt16LE(WORD + 2)
    assert.ok(size >= HEADER && size % WORD === 0)
    return words(await read(size - HEADER))
  }
  async function retainPool() {
    const handle = handles.shift()
    assert.ok(handle, "missing SCM_RIGHTS for wl_shm.create_pool")
    try {
      return await listener.retainReadFileHandle(handle)
    } finally {
      await listener.release(handle)
      await assert.rejects(listener.retainReadFileHandle(handle), { errno: EBADF })
    }
  }
  return { send, expect, retainPool, handles }
}

export type Peer = Awaited<ReturnType<typeof accept>>
