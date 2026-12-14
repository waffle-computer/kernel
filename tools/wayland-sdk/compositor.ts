import assert from "node:assert/strict"
import type { VfsReadRectsClient } from "../../packages/waffle/vfs/worker/read-rects-port.ts"
import { checkBind, message, type Peer } from "./wire.ts"

const display = 1
const version = 1
const serial = 17
const side = 256
const padding = 20
const center = side / 2
const colorStep = 0x0080401
const opaque = 0xff000000
const rgbMask = 0xffffff
const pixelBytes = 4
const stride = side * pixelBytes
const format = { argb: 0, xrgb: 1 } as const
const request = {
  sync: 0,
  getRegistry: 1,
  bind: 0,
  createSurface: 0,
  getXdgSurface: 2,
  getToplevel: 1,
  title: 2,
  appId: 3,
  ack: 4,
  createPool: 0,
  createBuffer: 0,
  destroyPool: 1,
  attach: 1,
  damage: 2,
  frame: 3,
  commit: 6,
} as const
const event = {
  global: 0,
  done: 0,
  deleteId: 1,
  format: 0,
  configure: 0,
  release: 0,
  close: 1,
} as const
const globals = { compositor: "wl_compositor", shell: "xdg_wm_base", shm: "wl_shm" } as const

export async function roundtrip(peer: Peer) {
  const [callback] = await peer.expect(display, request.sync)
  await peer.send(
    message(callback, event.done, serial),
    message(display, event.deleteId, callback),
  )
}

export async function registry(peer: Peer, cursor: boolean) {
  const [registry] = await peer.expect(display, request.getRegistry)
  const names = cursor ? [globals.shm] : Object.values(globals)
  await peer.send(
    ...names.map((name, i) => message(registry, event.global, i + 1, name, version)),
  )
  await roundtrip(peer)
  const ids = new Map<string, number>()
  for (const [index, name] of names.entries()) {
    const args = await peer.expect(registry, request.bind)
    const id = checkBind(args, index + 1, name, version)
    ids.set(name, id)
  }
  const shm = ids.get(globals.shm)!
  await peer.send(
    message(shm, event.format, format.argb),
    message(shm, event.format, format.xrgb),
  )
  return { shm, compositor: ids.get(globals.compositor), shell: ids.get(globals.shell) }
}

export async function configure(peer: Peer, compositor: number, shell: number) {
  await roundtrip(peer)
  const [surface] = await peer.expect(compositor, request.createSurface)
  const [xdg, target] = await peer.expect(shell, request.getXdgSurface)
  assert.equal(target, surface)
  const [toplevel] = await peer.expect(xdg, request.getToplevel)
  await peer.expect(toplevel, request.title)
  await peer.expect(toplevel, request.appId)
  await peer.expect(surface, request.commit)
  assert.deepEqual(await peer.expect(surface, request.damage), [0, 0, side, side])
  await peer.send(
    message(toplevel, event.configure, side, side, 0),
    message(xdg, event.configure, serial),
  )
  assert.deepEqual(await peer.expect(xdg, request.ack), [serial])
  return { surface, toplevel }
}

export async function createPool(peer: Peer, shm: number) {
  const [pool, size] = await peer.expect(shm, request.createPool)
  const handle = await peer.retainPool()
  return { pool, size, handle }
}
type Pool = Awaited<ReturnType<typeof createPool>>

export async function checkCursor(peer: Peer, pool: Pool, port: VfsReadRectsClient) {
  const [, offset, width, height, row, code] = await peer.expect(pool.pool, request.createBuffer)
  assert.equal(code, format.argb)
  assert.ok(offset + row * height <= pool.size)
  const image = await port.readRects({
    handle: pool.handle,
    offset,
    width,
    height,
    stride: row,
    bytesPerPixel: pixelBytes,
    rects: [{ x: 0, y: 0, width, height }],
  })
  assert.ok(new Uint8Array(image).some(Boolean))
  await roundtrip(peer)
}

async function frame(peer: Peer, surface: number, buffer: number) {
  assert.deepEqual(await peer.expect(surface, request.attach), [buffer, 0, 0])
  assert.deepEqual(await peer.expect(surface, request.damage), [
    padding,
    padding,
    side - 2 * padding,
    side - 2 * padding,
  ])
  const [callback] = await peer.expect(surface, request.frame)
  await peer.expect(surface, request.commit)
  return callback
}

export async function checkFrames(
  peer: Peer,
  pool: Pool,
  port: VfsReadRectsClient,
  window: Awaited<ReturnType<typeof configure>>,
) {
  assert.equal(pool.size, stride * side)
  const [buffer, ...layout] = await peer.expect(pool.pool, request.createBuffer)
  assert.deepEqual(layout, [0, side, side, stride, format.xrgb])
  await peer.expect(pool.pool, request.destroyPool)
  const pixels = async () =>
    new Uint32Array(
      await port.readRects({
        handle: pool.handle,
        offset: 0,
        width: side,
        height: side,
        stride,
        bytesPerPixel: pixelBytes,
        rects: [{ x: 0, y: center, width: side, height: 1 }],
      }),
    )
  const callback = await frame(peer, window.surface, buffer)
  const first = await pixels()
  // Weston's white border, outer ring, inner disc and transparent diagonal.
  assert.equal(first[0], 0xffffffff)
  assert.equal(first[32], opaque + ((center * colorStep) & rgbMask))
  assert.equal(first[112], opaque + 8 * colorStep)
  assert.equal(first[center], 0)
  const time = 64
  await peer.send(
    message(buffer, event.release),
    message(callback, event.done, time),
    message(display, event.deleteId, callback),
  )
  await frame(peer, window.surface, buffer)
  const second = await pixels()
  assert.notDeepEqual(second, first)
  assert.equal(second[center], colorStep)
  await peer.send(message(buffer, event.release), message(window.toplevel, event.close))
}
