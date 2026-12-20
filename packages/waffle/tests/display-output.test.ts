import { expect, test } from "bun:test"
import { RevisionLatchController } from "../browser/display/revision-latch.js"
import {
  OutputOp,
  OutputResult,
  type OutputRequest,
  type ShmTarget,
} from "../browser/display/shm-output.js"
import { sceneDamage } from "../browser/display/shm-damage.js"
import { DisplayPixelFormat } from "../browser/display/protocol.js"

function endpoint() {
  const revisions = new RevisionLatchController()
  const sent: OutputRequest[] = []
  let used = 0
  const opening = revisions.outputs.open(
    {
      serviceDrained: () => Promise.resolve(),
      claim: () => ++used,
      release: () => {
        used--
      },
      post: (r) => {
        sent.push(r)
      },
    },
    1,
    1,
    1,
  )
  const done = (ticket: number) =>
    revisions.outputs.receive({ root: 1, ticket, result: { status: OutputResult.done } })
  const ready = (ticket: number, root = 1) => {
    let closes = 0
    const image = {
      width: 1,
      height: 1,
      close() {
        closes++
      },
    } as ImageBitmap
    revisions.outputs.receive({ root, ticket, result: { status: OutputResult.ready, image } })
    return () => closes
  }
  done(1)
  return { opening, sent, done, ready, revisions, used: () => used }
}
function destination() {
  const lifetime = new AbortController()
  const frames = new Map<number, () => void>()
  let frame = 0
  let consumed = 0
  let installed = 0
  const view = {
    requestAnimationFrame(run: () => void) {
      frames.set(++frame, run)
      return frame
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id)
    },
  }
  const doc = {
    defaultView: view,
    createElement: () => ({
      remove() {},
      getContext: () => ({
        transferFromImageBitmap: () => {
          consumed++
        },
      }),
    }),
  }
  Object.assign(view, { document: doc })
  const host = { isConnected: true, ownerDocument: doc, append() {} }
  const target: ShmTarget = {
    host: host as unknown as HTMLElement,
    signal: lifetime.signal,
    current: () => true,
    installed: () => {
      installed++
    },
  }
  return { target, lifetime, frames, result: () => [consumed, installed] }
}
test("only the selected ticket installs and holds admission through its final receipt", async () => {
  const e = endpoint()
  const o = await e.opening
  const d = destination()
  const published = o.attach(d.target)
  expect(e.ready(1)()).toBe(1)
  expect(e.ready(2, 99)()).toBe(1)
  e.done(2)
  const original = e.ready(2)
  expect(e.ready(2)()).toBe(1)
  expect(d.frames.size).toBe(1)
  d.frames.get(1)!()
  expect(d.result()).toEqual([1, 1])
  expect(original()).toBe(0)
  expect(e.sent.at(-1)?.command).toEqual({ op: OutputOp.decide, installed: true })
  e.done(1)
  await expect(o.createImage()).rejects.toThrow("awaiting settlement")
  e.done(2)
  await published
  const released = o.dispose()
  e.done(3)
  await released
  expect(e.used()).toBe(0)
  expect(e.ready(2)()).toBe(1)
})
test("abort closes an unconsumed output once and suppresses the old callback", async () => {
  const e = endpoint()
  const o = await e.opening
  const d = destination()
  const p = o.attach(d.target)
  const count = e.ready(2)
  d.lifetime.abort()
  expect(count()).toBe(1)
  expect(d.frames.size).toBe(0)
  expect(e.sent.at(-1)?.command).toEqual({ op: OutputOp.decide, installed: false })
  e.done(2)
  await expect(p).rejects.toThrow("cancelled")
  expect(d.result()).toEqual([0, 0])
  const retire = o.dispose()
  e.done(3)
  await retire
})
test("retirement rejects an outstanding proposal and late bitmaps cannot revive its owner", async () => {
  const e = endpoint()
  const o = await e.opening
  const d = destination()
  const p = o.attach(d.target)
  const count = e.ready(2)
  e.revisions.failAll("lost worker")
  await expect(p).rejects.toThrow("retired")
  expect(count()).toBe(1)
  expect(e.ready(2)()).toBe(1)
  expect(d.frames.size).toBe(0)
  expect(e.used()).toBe(0)
})
test("a stale reservation cannot transfer bytes or complete another upload", async () => {
  const e = endpoint()
  const o = await e.opening
  const frame = {
    format: DisplayPixelFormat.Xrgb8888,
    width: 1,
    height: 1,
    pixels: new ArrayBuffer(4),
  }
  const p = o.stage([{ image: o.root, sequence: 1, frame }])
  const reserve = (ticket: number) =>
    e.revisions.outputs.receive({ root: 1, ticket, result: { status: OutputResult.reserved } })
  reserve(1)
  e.done(2)
  expect(e.sent.at(-1)?.command.op).toBe(OutputOp.reserve)
  reserve(2)
  reserve(2)
  expect(e.sent.map((s) => s.command.op)).toEqual([OutputOp.open, OutputOp.reserve, OutputOp.stage])
  e.done(2)
  await p
  const retire = o.dispose()
  e.done(3)
  await retire
})
test("fragment overflow includes a late patch after subtraction splits", () => {
  const root = { id: 1, x: 0, y: 0, width: 100, height: 12 }
  const positions = Array.from({ length: 20 }, (_, i) => ({ x: i * 3, y: 0, width: 1, height: 6 }))
  const changes = positions.concat([
    { x: 0, y: 2, width: 65, height: 1 },
    { x: 99, y: 10, width: 1, height: 2 },
  ])
  expect(sceneDamage(root, [root], [root], new Map([[1, changes]]))).toEqual([
    { x: 0, y: 0, width: 100, height: 12 },
  ])
})
test("retirement holds quota until a queued frame is closed and the worker drains", async () => {
  const e = endpoint()
  const o = await e.opening
  const d = destination()
  const waiting = o.attach(d.target)
  const drained = o.dispose()
  await expect(waiting).rejects.toThrow("retired")
  expect(e.used()).toBe(1)
  expect(e.ready(2)()).toBe(1)
  expect(e.sent.at(-1)?.command).toEqual({ op: OutputOp.decide, installed: false })
  e.done(2)
  expect(e.sent.at(-1)?.command.op).toBe(OutputOp.close)
  expect(e.used()).toBe(1)
  e.done(3)
  await drained
  expect(e.used()).toBe(0)
  expect(d.result()).toEqual([0, 0])
})
test("a lost service after bitmap consumption revokes the installed claim before any receipt", async () => {
  const e = endpoint()
  const o = await e.opening
  const d = destination()
  const work = o.attach(d.target)
  const closed = e.ready(2)
  d.frames.get(1)!()
  expect(d.result()).toEqual([1, 1])
  e.revisions.failAll("lost")
  await expect(work).rejects.toThrow("retired")
  e.done(2)
  await expect(o.createImage()).rejects.toThrow("unavailable")
  expect(closed()).toBe(0)
  expect(e.used()).toBe(0)
})
test("a target moved to another document during preparation cannot consume the proposal", async () => {
  const e = endpoint()
  const o = await e.opening
  const d = destination()
  const p = o.attach(d.target)
  const replacement = destination()
  Object.assign(d.target.host, { ownerDocument: replacement.target.host.ownerDocument })
  expect(e.ready(2)()).toBe(1)
  expect(e.sent.at(-1)?.command).toEqual({ op: OutputOp.decide, installed: false })
  e.done(2)
  await expect(p).rejects.toThrow("destination")
  expect(replacement.frames.size).toBe(0)
  e.revisions.failAll("stop")
})
test("retiring during validation refuses the image and also drains the quota", async () => {
  const e = endpoint()
  const o = await e.opening
  const d = destination()
  const p = o.attach({
    ...d.target,
    current() {
      void o.dispose()
      return true
    },
  })
  const closed = e.ready(2)
  d.frames.get(1)!()
  await expect(p).rejects.toThrow("retired")
  expect(closed()).toBe(1)
  expect(d.result()).toEqual([0, 0])
  expect(e.sent.at(-1)?.command).toEqual({ op: OutputOp.decide, installed: false })
  e.done(2)
  expect(e.used()).toBe(1)
  e.done(3)
  await o.dispose()
  expect(e.used()).toBe(0)
})
test("exactly 32 disjoint regions preserve their individual bounds", () => {
  const root = { id: 1, x: 0, y: 0, width: 128, height: 80 }
  const areas = Array.from({ length: 32 }, (_, i) => ({ x: 3 * i, y: 2, width: 1, height: 1 }))
  expect(sceneDamage(root, [root], [root], new Map([[1, areas]]))).toEqual(areas)
})

test("a refused frame stays usable and explicit retirement is synchronous before drain", async () => {
  const e = endpoint()
  const output = await e.opening
  const d = destination()
  const refused = output.attach({ ...d.target, current: () => false })
  e.ready(2)
  d.frames.get(1)!()
  e.done(2)
  await expect(refused).rejects.toThrow("Stale")
  expect(output.retired.aborted).toBe(false)
  const accepted = output.attach(d.target)
  e.ready(3)
  d.frames.get(2)!()
  e.done(3)
  await accepted
  expect(d.result()).toEqual([1, 1])
  let count = 0
  output.retired.addEventListener("abort", () => {
    count++
    void output.dispose()
  })
  const drain = output.dispose()
  expect(output.retired.aborted).toBe(true)
  expect(count).toBe(1)
  expect(e.used()).toBe(1)
  expect(output.dispose()).toBe(drain)
  expect(e.sent.filter((r) => r.command.op === OutputOp.close)).toHaveLength(1)
  e.done(4)
  await drain
  expect(count).toBe(1)
  expect(e.used()).toBe(0)
})

test("service loss revokes the idle and decided outputs once before their service drains", async () => {
  const revisions = new RevisionLatchController()
  const service = Promise.withResolvers<void>()
  let claims = 0
  const port = {
    claim: () => ++claims,
    release: () => {
      claims--
    },
    post: () => {},
    serviceDrained: () => service.promise,
  }
  const open = async () => {
    const promise = revisions.outputs.open(port, 1, 1, 1)
    revisions.outputs.receive({ root: claims, ticket: 1, result: { status: OutputResult.done } })
    return promise
  }
  const idle = await open()
  const active = await open()
  const d = destination()
  const install = active.attach(d.target)
  const image = { width: 1, height: 1, close() {} } as ImageBitmap
  revisions.outputs.receive({ root: 2, ticket: 2, result: { status: OutputResult.ready, image } })
  d.frames.get(1)!()
  expect(d.result()).toEqual([1, 1])
  const retired: number[] = []
  let drained = 0
  const onDrained = () => {
    drained++
  }
  for (const output of [idle, active]) {
    output.retired.addEventListener("abort", () => {
      retired.push(output.root.id)
      void output.dispose().then(onDrained)
    })
  }
  revisions.failAll("service lost")
  expect(retired).toEqual([1, 2])
  revisions.failAll("repeat")
  revisions.outputs.receive({ root: 2, ticket: 2, result: { status: OutputResult.done } })
  await expect(install).rejects.toThrow("retired")
  expect(drained).toBe(0)
  expect(retired).toEqual([1, 2])
  service.resolve()
  await Promise.all([idle.dispose(), active.dispose()])
  expect(drained).toBe(2)
  expect(claims).toBe(0)
})

function connectedDestination() {
  const lifetime = new AbortController()
  const frames = new Map<number, () => void>()
  let frame = 0
  let consumed = 0
  let installed = 0
  const canvases: {
    width: number
    height: number
    ownerDocument: unknown
    parentElement: unknown
    removed: boolean
    remove(): void
    getContext(): { transferFromImageBitmap(): void }
  }[] = []
  const view = {
    requestAnimationFrame(run: () => void) {
      frames.set(++frame, run)
      return frame
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id)
    },
  }
  const doc = {
    defaultView: view,
    createElement: () => {
      const canvas = {
        width: 0,
        height: 0,
        ownerDocument: doc,
        parentElement: null as unknown,
        removed: false,
        remove() {
          canvas.parentElement = null
          canvas.removed = true
        },
        getContext: () => ({
          transferFromImageBitmap: () => {
            consumed++
          },
        }),
      }
      canvases.push(canvas)
      return canvas
    },
  }
  Object.assign(view, { document: doc })
  const makeHost = () => {
    const host = {
      isConnected: true,
      ownerDocument: doc,
      append(child: { parentElement: unknown; removed: boolean }) {
        child.parentElement = host
        child.removed = false
      },
    }
    return host
  }
  const host = makeHost()
  const targetFor = (targetHost = host): ShmTarget => ({
    host: targetHost as unknown as HTMLElement,
    signal: lifetime.signal,
    current: () => true,
    installed: () => {
      installed++
    },
  })
  return {
    doc,
    host,
    makeHost,
    target: targetFor(host),
    targetFor,
    lifetime,
    frames,
    canvases,
    result: () => [consumed, installed],
  }
}

test("stationary same-sink present installs immediately while cold, attach, and host moves wait for rAF", async () => {
  const e = endpoint()
  const o = await e.opening
  const a = connectedDestination()
  const layers = [{ image: o.root, x: 0, y: 0 }]

  // Cold present waits for rAF.
  const cold = o.present(a.target, layers)
  const coldClose = e.ready(2)
  expect(a.frames.size).toBe(1)
  expect(a.result()).toEqual([0, 0])
  a.frames.get(1)!()
  expect(a.result()).toEqual([1, 1])
  expect(coldClose()).toBe(0)
  expect(a.canvases).toHaveLength(1)
  expect(a.canvases[0]!.parentElement).toBe(a.host)
  e.done(2)
  await cold

  // Stationary repaint onto the already-connected same-document sink installs immediately without rAF.
  const repaint = o.present(a.target, layers)
  const repaintClose = e.ready(3)
  expect(a.frames.size).toBe(1)
  expect(a.result()).toEqual([2, 2])
  expect(repaintClose()).toBe(0)
  expect(a.canvases).toHaveLength(1)
  expect(e.sent.at(-1)?.command).toEqual({ op: OutputOp.decide, installed: true })
  await expect(o.createImage()).rejects.toThrow("awaiting settlement")
  e.done(3)
  await repaint

  // Explicit attach onto the same connected host still waits for rAF.
  const reattach = o.attach(a.target)
  e.ready(4)
  expect(a.frames.size).toBe(2)
  expect(a.result()).toEqual([2, 2])
  a.frames.get(2)!()
  expect(a.result()).toEqual([3, 3])
  e.done(4)
  await reattach

  // Present onto a different host in the same document waits for rAF.
  const secondHost = a.makeHost()
  const moveHost = o.present(a.targetFor(secondHost), layers)
  e.ready(5)
  expect(a.frames.size).toBe(3)
  expect(a.result()).toEqual([3, 3])
  a.frames.get(3)!()
  expect(a.result()).toEqual([4, 4])
  expect(a.canvases).toHaveLength(2)
  expect(a.canvases[0]!.removed).toBe(true)
  expect(a.canvases[1]!.parentElement).toBe(secondHost)
  e.done(5)
  await moveHost

  // Present onto another document waits for destination rAF.
  const b = connectedDestination()
  const moveDoc = o.present(b.target, layers)
  e.ready(6)
  expect(b.frames.size).toBe(1)
  expect(b.result()).toEqual([0, 0])
  b.frames.get(1)!()
  expect(b.result()).toEqual([1, 1])
  expect(a.canvases[1]!.removed).toBe(true)
  e.done(6)
  await moveDoc

  const drain = o.dispose()
  e.done(7)
  await drain
  expect(e.used()).toBe(0)
})

test("stationary present handles abort, refusal, validation-time retirement, and throwing installed", async () => {
  const e = endpoint()
  const o = await e.opening
  const d = connectedDestination()
  const layers = [{ image: o.root, x: 0, y: 0 }]

  const cold = o.present(d.target, layers)
  e.ready(2)
  d.frames.get(1)!()
  e.done(2)
  await cold
  const sink = d.canvases[0]!

  // Abort before ready arrives closes the image and leaves the existing sink intact.
  const aborted = new AbortController()
  const cancelled = o.present({ ...d.target, signal: aborted.signal }, layers)
  aborted.abort()
  const abortClose = e.ready(3)
  expect(abortClose()).toBe(1)
  expect(d.result()).toEqual([1, 1])
  expect(sink.parentElement).toBe(d.host)
  expect(e.sent.at(-1)?.command).toEqual({ op: OutputOp.decide, installed: false })
  e.done(3)
  await expect(cancelled).rejects.toThrow("destination")

  // Refused current() rolls back without touching the existing sink and keeps the output usable.
  const refused = o.present({ ...d.target, current: () => false }, layers)
  const refuseClose = e.ready(4)
  expect(refuseClose()).toBe(1)
  expect(d.result()).toEqual([1, 1])
  expect(sink.parentElement).toBe(d.host)
  expect(e.sent.at(-1)?.command).toEqual({ op: OutputOp.decide, installed: false })
  e.done(4)
  await expect(refused).rejects.toThrow("Stale")
  expect(o.retired.aborted).toBe(false)

  // Valid stationary present succeeds immediately right after the refusal.
  const recovered = o.present(d.target, layers)
  const recoverClose = e.ready(5)
  expect(recoverClose()).toBe(0)
  expect(d.result()).toEqual([2, 2])
  e.done(5)
  await recovered

  // Disposal triggered inside current() rejects the proposal, closes the image, and drains quota.
  const retiring = o.present(
    {
      ...d.target,
      current() {
        void o.dispose()
        return true
      },
    },
    layers,
  )
  const retireClose = e.ready(6)
  expect(retireClose()).toBe(1)
  expect(d.result()).toEqual([2, 2])
  expect(sink.removed).toBe(true)
  expect(e.sent.at(-1)?.command).toEqual({ op: OutputOp.decide, installed: false })
  e.done(6)
  await expect(retiring).rejects.toThrow("retired")
  expect(e.sent.at(-1)?.command.op).toBe(OutputOp.close)
  e.done(7)
  await o.dispose()
  expect(e.used()).toBe(0)

  // Throwing installed() on a stationary repaint retires the output cleanly.
  const e2 = endpoint()
  const o2 = await e2.opening
  const d2 = connectedDestination()
  const l2 = [{ image: o2.root, x: 0, y: 0 }]
  const c2 = o2.present(d2.target, l2)
  e2.ready(2)
  d2.frames.get(1)!()
  e2.done(2)
  await c2
  const broken = o2.present(
    {
      ...d2.target,
      installed() {
        throw new Error("install failure")
      },
    },
    l2,
  )
  e2.ready(3)
  expect(o2.retired.aborted).toBe(true)
  expect(d2.canvases[0]!.removed).toBe(true)
  e2.done(3)
  await expect(broken).rejects.toThrow("retired")
  expect(e2.sent.at(-1)?.command.op).toBe(OutputOp.close)
  e2.done(4)
  await o2.dispose()
  expect(e2.used()).toBe(0)
})

test("stationary present rejects synchronous signal abort inside current without removing sink", async () => {
  const e = endpoint()
  const o = await e.opening
  const d = connectedDestination()
  const layers = [{ image: o.root, x: 0, y: 0 }]

  const cold = o.present(d.target, layers)
  e.ready(2)
  d.frames.get(1)!()
  e.done(2)
  await cold
  const sink = d.canvases[0]!

  const aborting = new AbortController()
  const aborted = o.present(
    {
      ...d.target,
      signal: aborting.signal,
      current() {
        aborting.abort()
        return true
      },
    },
    layers,
  )
  const closeCount = e.ready(3)
  expect(closeCount()).toBe(1)
  expect(d.result()).toEqual([1, 1])
  expect(sink.removed).toBe(false)
  expect(sink.parentElement).toBe(d.host)
  expect(e.sent.at(-1)?.command).toEqual({ op: OutputOp.decide, installed: false })
  e.done(3)
  await expect(aborted).rejects.toThrow("Stale")
  expect(o.retired.aborted).toBe(false)

  const recovered = o.present(d.target, layers)
  const recoverClose = e.ready(4)
  expect(recoverClose()).toBe(0)
  expect(d.result()).toEqual([2, 2])
  expect(d.canvases).toHaveLength(1)
  expect(sink.parentElement).toBe(d.host)
  e.done(4)
  await recovered

  const drain = o.dispose()
  e.done(5)
  await drain
  expect(e.used()).toBe(0)
})
