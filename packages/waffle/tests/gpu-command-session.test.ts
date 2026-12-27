import { createDisplayOwner } from "../browser/display/owner.js"
import { graphicsOpen } from "./fixtures/gpu/core-fixture.js"
import { afterEach, expect, test } from "bun:test"
import * as gpu from "../browser/gpu/service.js"
import { type GraphicsOpen } from "../browser/display/protocol.js"
import {
  createInProcessDisplayWorker,
  createVisibleOffscreen,
  mockDomEnvironment,
  mockHtmlCanvas,
} from "./fixtures/display/mock-display.js"
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

test("an explicit grant binds a window only after its connection opens and removes it independently", async () => {
  mockDomEnvironment(cleanups)
  const worker = createInProcessDisplayWorker({ root: {}, gpu })
  const owner = createDisplayOwner(() => {}, {
    worker: () => worker.worker,
  })
  cleanups.push(() => owner.dispose())
  const first = owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(1).canvas))
  const second = owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(2).canvas))
  const grant = owner.grant({ surfaces: [first] })
  await expect(grant.bind(1, second, 1)).rejects.toThrow()
  const request = graphicsOpen()
  grant.open(request)
  expect(await openStatus(request)).toBe(1)
  const binding = await grant.bind(1, second, 1)
  await expect(binding.commit(1)).rejects.toThrow()
  first.dispose()
  expect(worker.service()!.snapshot()).toMatchObject({ connections: 1, gpuBindings: 1 })
  await binding.dispose()
  expect(worker.service()!.snapshot()).toMatchObject({ connections: 1, gpuBindings: 0 })
  grant.dispose()
  await grant.retired()
})

async function openStatus(request: GraphicsOpen) {
  const control = new Int32Array(request.control)
  while (Atomics.load(control, 0) === 0) await Atomics.waitAsync(control, 0, 0, 1000).value
  return Atomics.load(control, 0)
}
