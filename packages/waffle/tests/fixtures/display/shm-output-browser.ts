import { createDisplayOwner, type RuntimeDisplay } from "../../../browser/display/owner.js"
import {
  DisplayPixelFormat,
  DisplayShmError,
  DisplayShmErrorCode,
} from "../../../browser/display/protocol.js"
import type { ShmImage, ShmTarget, ShmOutput } from "../../../browser/display/shm-output.js"

function change(image: ShmImage, sequence: number, size: number, red: number) {
  const pixels = new Uint8Array(size * size * 4)
  for (let i = 2; i < pixels.length; i += 4) pixels[i] = red
  return {
    image,
    sequence,
    frame: {
      format: DisplayPixelFormat.Xrgb8888,
      width: size,
      height: size,
      pixels: pixels.buffer,
    },
  }
}
function patch(image: ShmImage, sequence: number, red: number) {
  const item = change(image, sequence, 1, red)
  return {
    ...item,
    frame: {
      ...item.frame,
      width: 8,
      height: 8,
      packedRects: [{ x: 0, y: 0, width: 1, height: 1, stride: 4, byteOffset: 0 }],
    },
  }
}
function target(host: HTMLElement): ShmTarget {
  return {
    host,
    signal: new AbortController().signal,
    current: () => true,
    installed: (element) => {
      if (element.parentElement !== host) throw new Error("Missing installed canvas")
    },
  }
}
function check(host: HTMLElement, expected: readonly number[]) {
  const canvas = host.querySelector("canvas")
  if (!canvas || canvas.ownerDocument !== host.ownerDocument || host.childElementCount !== 1)
    throw new Error("Wrong local output")
  const ctx = document.createElement("canvas").getContext("2d")!
  ctx.drawImage(canvas, 0, 0)
  const pixels = ctx.getImageData(0, 0, 8, 8).data
  const points = [0, 1, 3, 5, 7]
  for (const [i, x] of points.entries()) {
    if (pixels[x * 4] !== expected[i] || pixels[x * 4 + 3] !== 255)
      throw new Error("Wrong output at " + x + ": " + pixels[x * 4])
  }
  return canvas
}
function vacant(host: HTMLElement) {
  if (host.childElementCount) throw new Error("Old output still attached")
}
async function rejected(p: Promise<unknown>, code?: DisplayShmErrorCode) {
  try {
    await p
  } catch (error) {
    if (code && (!(error instanceof DisplayShmError) || error.code !== code)) throw error
    return
  }
  throw new Error("Unexpected publication")
}
async function crossing(out: ShmOutput, a: HTMLElement, b: HTMLElement) {
  const { root } = out
  const child = await out.createImage()
  const sibling = await out.createImage()
  const layers = [
    { image: root, x: 0, y: 0 },
    { image: child, x: 1, y: 0 },
    { image: sibling, x: 5, y: 0 },
  ]
  const left = target(a)
  const right = target(b)
  const first = change(root, 1, 8, 10)
  const cold = await out.stage([first])
  if (first.frame.pixels.byteLength) throw new Error("Input bytes retained")
  await out.present(left, layers.slice(0, 1), cold)
  const original = check(a, [10, 10, 10, 10, 10])
  await out.present(
    left,
    layers,
    await out.stage([change(child, 1, 2, 20), change(sibling, 1, 2, 30)]),
  )
  if (original !== check(a, [10, 20, 10, 30, 10])) throw new Error("Canvas replaced on update")
  const held = await out.stage([patch(root, 2, 40), change(child, 2, 2, 50)])
  await rejected(out.stage([patch(root, 3, 90)]))
  await out.present(left, layers, await out.stage([change(sibling, 2, 2, 60)]))
  const prior = [10, 20, 10, 60, 10]
  check(a, prior)
  await rejected(out.attach({ ...right, current: () => false }))
  if (original !== check(a, prior)) throw new Error("Rejected move lost source")
  vacant(b)
  await out.attach(right)
  vacant(a)
  if (original === check(b, prior) || original.width !== 0) throw new Error("Old canvas reused")
  await out.present(right, layers, held)
  const current = [40, 50, 10, 60, 10]
  check(b, current)
  await rejected(out.present(right, layers, held))
  const shifted = layers.slice(0, 1).concat([{ image: child, x: 3, y: 0 }, layers[2]!])
  const changes = await out.stage([patch(root, 3, 80), change(child, 3, 2, 90)])
  await rejected(out.present({ ...right, current: () => false }, shifted, changes))
  check(b, current)
  await out.attach(left)
  vacant(b)
  check(a, current)
  const cancelled = new AbortController()
  const interrupted = await out.stage([patch(root, 3, 99)])
  const work = out.present({ ...left, signal: cancelled.signal }, layers, interrupted)
  cancelled.abort()
  await rejected(work)
  await out.attach(right)
  check(b, current)
  await out.present(right, shifted)
  check(b, [40, 10, 50, 60, 10])
  const hidden = [layers[0]!, layers[2]!, { image: child, x: 10, y: 0 }]
  await out.present(right, hidden)
  await out.present(right, hidden, await out.stage([change(child, 3, 2, 75)]))
  await out.attach(left)
  check(a, [40, 10, 10, 60, 10])
  await out.present(left, layers)
  check(a, [40, 75, 10, 60, 10])
  await rejected(out.retire(child))
  await out.present(left, [layers[0]!, layers[2]!])
  await out.retire(child)
  await rejected(out.present(left, layers))
  check(a, [40, 10, 10, 60, 10])
}
async function pressure(url: string, host: HTMLElement) {
  const owner = createDisplayOwner(() => {}, { worker: url + "?limit=1800" })
  try {
    const out = await owner.display.createShmOutput(97, 8, 8)
    await rejected(owner.display.createShmOutput(97, 64, 64), DisplayShmErrorCode.pixelMemoryLimit)
    const excessive = change(out.root, 1, 64, 40)
    await rejected(out.stage([excessive]), DisplayShmErrorCode.pixelMemoryLimit)
    if (excessive.frame.pixels.byteLength !== 64 * 64 * 4)
      throw new Error("Rejected credit moved pixels")
    const layers = [{ image: out.root, x: 0, y: 0 }]
    const first = await out.stage([change(out.root, 1, 8, 41)])
    await out.present(target(host), layers, first)
    const second = await out.stage([change(out.root, 2, 8, 42)])
    await rejected(out.present(target(host), layers, second), DisplayShmErrorCode.pixelMemoryLimit)
    check(host, [41, 41, 41, 41, 41])
    await out.present(target(host), layers, await out.stage([patch(out.root, 2, 99)]))
    check(host, [99, 41, 41, 41, 41])
    await out.dispose()
    const next = await owner.display.createShmOutput(97, 8, 8)
    await next.present(
      target(host),
      [{ image: next.root, x: 0, y: 0 }],
      await next.stage([change(next.root, 1, 8, 3)]),
    )
    check(host, [3, 3, 3, 3, 3])
  } finally {
    await owner.dispose()
  }
  vacant(host)
}
export async function verifyOutputs(display: RuntimeDisplay, url: string) {
  const a = document.createElement("div")
  const frame = document.createElement("iframe")
  document.body.append(a, frame)
  try {
    const b = frame.contentDocument!.body
    const out = await display.createShmOutput(93, 8, 8)
    await crossing(out, a, b)
    await out.dispose()
    vacant(a)
    vacant(b)
    await pressure(url, a)
    await admission(display, a)
    await overflow(display, a, b)
    await sequences(display, a)
    await unplaced(display, a)
    await quotaAndSpans(display, a)
    await invalidRoot(display, a)
  } finally {
    frame.remove()
    a.remove()
  }
}

async function overflow(display: RuntimeDisplay, a: HTMLElement, b: HTMLElement) {
  const out = await display.createShmOutput(94, 80, 80)
  try {
    const root = { image: out.root, x: 0, y: 0 }
    const line = []
    const updates = [change(out.root, 1, 80, 10)]
    for (let i = 0; i < 17; i++) {
      const image = await out.createImage()
      line.push({ image, x: i * 3, y: 1 })
      updates.push(change(image, 1, 2, 20 + i))
    }
    const initial = [root].concat(line)
    const moved = [root].concat(line.map((l) => ({ ...l, y: 5 })))
    moved[moved.length - 1] = { ...moved[moved.length - 1]!, x: 70, y: 70 }
    await out.present(target(a), initial, await out.stage(updates))
    const expect = (host: HTMLElement, old: number, late: number) => {
      const canvas = host.querySelector("canvas")!
      const ctx = document.createElement("canvas").getContext("2d")!
      ctx.drawImage(canvas, 0, 0)
      if (
        ctx.getImageData(48, 1, 1, 1).data[0] !== old ||
        ctx.getImageData(70, 70, 1, 1).data[0] !== late
      )
        throw new Error("Missing late rectangle")
    }
    expect(a, 36, 10)
    await rejected(out.present({ ...target(a), current: () => false }, moved))
    await out.attach(target(b))
    expect(b, 36, 10)
    await out.present(target(b), moved)
    expect(b, 10, 36)
    await out.attach(target(a))
    expect(a, 10, 36)
  } finally {
    await out.dispose()
  }
}

async function admission(display: RuntimeDisplay, host: HTMLElement) {
  const out = await display.createShmOutput(95, 8, 8)
  const other = await display.createShmOutput(95, 8, 8)
  try {
    await rejected(out.stage([change(other.root, 1, 8, 30)]))
    await rejected(out.stage([patch(out.root, 1, 10)]), DisplayShmErrorCode.fullRefreshRequired)
    const batch = await out.stage([change(out.root, 1, 8, 40)])
    await rejected(other.present(target(host), [{ image: other.root, x: 0, y: 0 }], batch))
    await batch.discard()
    const layers = [{ image: out.root, x: 0, y: 0 }]
    await rejected(out.present(target(host), layers, batch))
    const proposed = await out.stage([change(out.root, 2, 8, 10)])
    const attempt = out.present(target(host), layers, proposed)
    await rejected(out.attach(target(host)))
    await attempt
    check(host, [10, 10, 10, 10, 10])
    const stale = out.attach(target(host))
    const drained = out.dispose()
    await rejected(stale)
    await drained
    vacant(host)
    await other.present(
      target(host),
      [{ image: other.root, x: 0, y: 0 }],
      await other.stage([change(other.root, 1, 8, 80)]),
    )
    check(host, [80, 80, 80, 80, 80])
  } finally {
    await out.dispose()
    await other.dispose()
  }
}

async function sequences(display: RuntimeDisplay, host: HTMLElement) {
  const out = await display.createShmOutput(99, 8, 8)
  try {
    const root = out.root
    const layers = [{ image: root, x: 0, y: 0 }]
    const view = target(host)
    await out.present(view, layers, await out.stage([change(root, 1, 8, 10)]))
    const bad = await out.stage([patch(root, 2, 17)])
    await rejected(out.present({ ...view, current: () => false }, layers, bad))
    const ahead = patch(root, 3, 25)
    ahead.frame.packedRects[0]!.x = 1
    await rejected(out.stage([ahead]), DisplayShmErrorCode.fullRefreshRequired)
    check(host, [10, 10, 10, 10, 10])
    await out.present(view, layers, await out.stage([change(root, 3, 8, 90)]))
    check(host, [90, 90, 90, 90, 90])
  } finally {
    await out.dispose()
  }
}

async function unplaced(display: RuntimeDisplay, host: HTMLElement) {
  const out = await display.createShmOutput(100, 8, 8)
  try {
    const child = await out.createImage()
    for (const seq of [1, 2]) {
      const batch = await out.stage([change(child, seq, 2, seq * 10)])
      await out.retain(batch)
      vacant(host)
    }
    const layout = [
      { image: out.root, x: 0, y: 0 },
      { image: child, x: 1, y: 0 },
    ]
    await out.present(target(host), layout, await out.stage([change(out.root, 1, 8, 90)]))
    check(host, [90, 20, 90, 90, 90])
  } finally {
    await out.dispose()
  }
}

async function quotaAndSpans(display: RuntimeDisplay, host: HTMLElement) {
  const out = await display.createShmOutput(98, 8, 8)
  const layers = [{ image: out.root, x: 0, y: 0 }]
  await out.present(target(host), layers, await out.stage([change(out.root, 1, 8, 10)]))
  for (const packed of [false, true]) {
    const entry = patch(out.root, 2, 42)
    const spans = Array.from({ length: 17 }, () => entry.frame.packedRects[0]!)
    const base = { ...entry.frame, packedRects: undefined }
    const invalid = packed ? { ...base, packedRects: spans } : { ...base, damage: spans }
    await rejected(out.stage([{ ...entry, frame: invalid }]))
    if (!entry.frame.pixels.byteLength) throw new Error("Rejected spans transferred")
  }
  await out.present(target(host), layers, await out.stage([patch(out.root, 2, 42)]))
  check(host, [42, 10, 10, 10, 10])
  for (let index = 1; index < 32; index++) await out.createImage()
  const next = document.createElement("canvas")
  host.append(next)
  const selected = out.attach(target(host))
  const drain = out.dispose()
  let denied = false
  try {
    display.createSurface(next, { imageId: 98 })
  } catch (error) {
    denied = error instanceof RangeError
  }
  if (!denied) throw new Error("Quota reused during retirement")
  await rejected(selected)
  await drain
  const direct = display.createSurface(next, { imageId: 98 })
  await direct.presentShm(change(out.root, 1, 8, 77).frame)
  direct.dispose()
  next.remove()
}

async function invalidRoot(display: RuntimeDisplay, host: HTMLElement) {
  const out = await display.createShmOutput(101, 8, 8)
  try {
    const child = await out.createImage()
    const invalid = await out.stage([change(child, 1, 2, 62), change(out.root, 1, 2, 10)])
    await rejected(out.retain(invalid), DisplayShmErrorCode.invalidFrame)
    vacant(host)
    const good = await out.stage([change(child, 1, 2, 22), change(out.root, 1, 8, 12)])
    await out.present(
      target(host),
      [
        { image: out.root, x: 0, y: 0 },
        { image: child, x: 1, y: 0 },
      ],
      good,
    )
    check(host, [12, 22, 12, 12, 12])
  } finally {
    await out.dispose()
  }
}
