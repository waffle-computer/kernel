import {
  createDisplayOwner,
  type DisplayGraphicsGrant,
  type DisplaySinkRebindResult,
  type DisplaySurface,
} from "../browser/display/owner.js"
import {
  DisplayPixelFormat,
  GraphicsMessage,
  OpenControl,
  OpenStatus,
  type GraphicsOpen,
} from "../browser/display/protocol.js"
import { readSurfaceInfo } from "../browser/display/surface-info.js"
import { gpuPayloadLayout } from "../browser/display/generated/graphics-layout.js"
import { RecordRing } from "../browser/gpu/ring.js"
import { WireReader } from "../browser/gpu/codec.js"
import { enrollGraphics } from "./fixtures/gpu/service-access.js"
import type { DisplayGpuBinding } from "../browser/display/gpu-bindings.js"

const CANVAS_SIZE = 64
const RESIZED_WIDTH = 128
const RESIZED_HEIGHT = 96
const RING_CAPACITY = 65536
const RING_HEADER_BYTES = 64
const ROOT_HANDLE = { id: 1, generation: 1 } as const
const ADAPTER_HANDLE = { id: 2, generation: 1 } as const
const DEVICE_HANDLE = { id: 3, generation: 1 } as const
const QUEUE_HANDLE = { id: 4, generation: 1 } as const
const SURFACE_SOURCE_WAFFLE_STYPE = 4096
const TEXTURE_USAGE_RENDER_ATTACHMENT = 16n
const DEPTH_SLICE_UNDEFINED = 0xffffffff
const ENCODER_BLOB_OPCODE = 0x1001
const SURFACE_STATUS_SUCCESS_OPTIMAL = 1
const SURFACE_STATUS_LOST = 5
const ADAPTER_STATUS_SUCCESS = 1
const DEVICE_STATUS_SUCCESS = 1
const WAIT_DEADLINE_MS = 20_000

const COLOR_RGBA = {
  green: [0, 255, 0, 255] as const,
  blue: [0, 0, 255, 255] as const,
  red: [255, 0, 0, 255] as const,
  cyan: [0, 255, 255, 255] as const,
  magenta: [255, 0, 255, 255] as const,
  yellow: [255, 255, 0, 255] as const,
  white: [255, 255, 255, 255] as const,
}

type Rgba = readonly [number, number, number, number]

function bgraFromRgba(rgba: Rgba): readonly [number, number, number, number] {
  return [rgba[2], rgba[1], rgba[0], rgba[3]]
}

function fillBgra(width: number, height: number, rgba: Rgba): ArrayBuffer {
  const [b, g, r, a] = bgraFromRgba(rgba)
  const bytes = new Uint8Array(width * height * 4)
  for (let offset = 0; offset < bytes.length; offset += 4) {
    bytes[offset] = b
    bytes[offset + 1] = g
    bytes[offset + 2] = r
    bytes[offset + 3] = a
  }
  return bytes.buffer
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

function createMountedCanvas(doc: Document, width: number, height: number): HTMLCanvasElement {
  const stage = doc.getElementById("stage") ?? doc.body
  const canvas = doc.createElement("canvas")
  canvas.width = width
  canvas.height = height
  canvas.style.display = "block"
  canvas.style.width = `${width}px`
  canvas.style.height = `${height}px`
  stage.appendChild(canvas)
  return canvas
}

function readCanvasPixel(canvas: HTMLCanvasElement, x: number, y: number): number[] {
  const probe = document.createElement("canvas")
  probe.width = Math.max(1, canvas.width)
  probe.height = Math.max(1, canvas.height)
  const ctx = probe.getContext("2d", { willReadFrequently: true })
  if (!ctx) throw new Error("2D readback context unavailable")
  ctx.clearRect(0, 0, probe.width, probe.height)
  ctx.drawImage(canvas, 0, 0)
  return Array.from(ctx.getImageData(x, y, 1, 1).data)
}

function readInfoCells(info: SharedArrayBuffer) {
  const output = new ArrayBuffer(16)
  const view = new DataView(output)
  if (readSurfaceInfo(new Int32Array(info), view) !== 0) throw new Error("SurfaceInfo read failed")
  return {
    width: view.getUint32(0, true),
    height: view.getUint32(4, true),
    scale: view.getUint32(8, true),
    flags: view.getUint32(12, true),
  }
}

function assertRebindResult(
  result: DisplaySinkRebindResult,
  expected: DisplaySinkRebindResult,
  label: string,
): void {
  if (
    result.republished === expected.republished &&
    result.retainedLost === expected.retainedLost
  ) {
    return
  }
  throw new Error(`${label}: got ${JSON.stringify(result)}, expected ${JSON.stringify(expected)}`)
}

function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const output = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.byteLength
  }
  return output
}

function encodeCommandBlob(encoderId: number, records: readonly Uint8Array[]): Uint8Array {
  const body = joinBytes(records)
  const headerBytes = 20
  const alignedBytes = Math.ceil((headerBytes + body.byteLength) / 8) * 8
  const output = new Uint8Array(alignedBytes)
  const view = new DataView(output.buffer)
  view.setUint16(0, ENCODER_BLOB_OPCODE, true)
  view.setUint16(2, 0, true)
  view.setUint32(4, output.byteLength, true)
  view.setUint32(8, encoderId, true)
  view.setUint32(12, 1, true)
  view.setUint32(16, body.byteLength, true)
  output.set(body, headerBytes)
  return output
}

interface ShmSessionState {
  readonly owner: ReturnType<typeof createDisplayOwner>
  readonly surface: DisplaySurface
  readonly grant: DisplayGraphicsGrant
  readonly info: SharedArrayBuffer
  canvas: HTMLCanvasElement
  popup: Window | null
}

let shmState: ShmSessionState | undefined

/** @browserEntry */
export function openPopupWindow(url: string): boolean {
  const popup = window.open(url, "_blank", "width=320,height=240")
  if (!popup) return false
  ;(window as unknown as { __lastPopup?: Window | null }).__lastPopup = popup
  return true
}

function requirePopup(): Window {
  const popup = (window as unknown as { __lastPopup?: Window | null }).__lastPopup
  if (!popup || popup.closed) throw new Error("Expected an open popup window")
  return popup
}

async function waitForPopupReady(popup: Window): Promise<void> {
  const deadline = performance.now() + WAIT_DEADLINE_MS
  while (performance.now() < deadline) {
    if (popup.closed) throw new Error("Popup closed before ready")
    if (popup.document.readyState === "complete" && popup.document.getElementById("stage")) return
    await sleep(10)
  }
  throw new Error("Timed out waiting for popup stage")
}

async function waitForPopupClosed(popup: Window): Promise<void> {
  const deadline = performance.now() + WAIT_DEADLINE_MS
  while (!popup.closed) {
    if (performance.now() > deadline) throw new Error("Timed out waiting for popup to close")
    await sleep(10)
  }
}

/** @browserEntry */
export async function shmStart(workerUrl: string): Promise<void> {
  if (shmState) await shmState.owner.dispose()
  const owner = createDisplayOwner(() => {}, {
    worker: workerUrl,
    commandBytes: RING_CAPACITY,
    completionBytes: RING_CAPACITY,
  })
  const canvas = createMountedCanvas(document, CANVAS_SIZE, CANVAS_SIZE)
  const surface = owner.display.createSurface(canvas)
  const grant = owner.display.grant({ surfaces: [surface], gpu: false })
  const info = grant.connection.surfaces[0]!.info
  await surface.presentShm({
    width: CANVAS_SIZE,
    height: CANVAS_SIZE,
    format: DisplayPixelFormat.Xrgb8888,
    pixels: fillBgra(CANVAS_SIZE, CANVAS_SIZE, COLOR_RGBA.green),
  })
  await nextFrame()
  shmState = { owner, surface, grant, info, canvas, popup: null }
}

/** @browserEntry */
export async function shmRebindToPopupZeroCommit(): Promise<{
  readonly result: DisplaySinkRebindResult
  readonly info: ReturnType<typeof readInfoCells>
}> {
  if (!shmState) throw new Error("SHM session not started")
  const popup = requirePopup()
  await waitForPopupReady(popup)
  shmState.popup = popup
  const freshB = createMountedCanvas(popup.document, CANVAS_SIZE, CANVAS_SIZE)
  const result = await shmState.surface.rebindSink(freshB)
  assertRebindResult(result, { republished: true, retainedLost: false }, "shm-A-to-B")
  shmState.canvas.remove()
  shmState.canvas = freshB
  await nextFrame()
  return { result, info: readInfoCells(shmState.info) }
}

/** @browserEntry */
export async function shmCommitActiveAndDamageOnPopup(): Promise<void> {
  if (!shmState) throw new Error("SHM session not started")
  await shmState.surface.presentShm({
    width: CANVAS_SIZE,
    height: CANVAS_SIZE,
    format: DisplayPixelFormat.Xrgb8888,
    pixels: fillBgra(CANVAS_SIZE, CANVAS_SIZE, COLOR_RGBA.blue),
  })
  await shmState.surface.presentShm({
    width: CANVAS_SIZE,
    height: CANVAS_SIZE,
    format: DisplayPixelFormat.Xrgb8888,
    pixels: fillBgra(CANVAS_SIZE, CANVAS_SIZE, COLOR_RGBA.red),
    damage: [{ x: 8, y: 8, width: 24, height: 24 }],
  })
  await nextFrame()
}

/** @browserEntry */
export async function shmHandbackToMainZeroCommit(): Promise<DisplaySinkRebindResult> {
  if (!shmState) throw new Error("SHM session not started")
  const freshA = createMountedCanvas(document, CANVAS_SIZE, CANVAS_SIZE)
  const result = await shmState.surface.rebindSink(freshA)
  assertRebindResult(result, { republished: true, retainedLost: false }, "shm-B-to-A")
  shmState.canvas.remove()
  shmState.canvas = freshA
  await nextFrame()
  return result
}

/** @browserEntry */
export async function shmCommitCyanAndMoveToPopup(): Promise<DisplaySinkRebindResult> {
  if (!shmState) throw new Error("SHM session not started")
  await shmState.surface.presentShm({
    width: CANVAS_SIZE,
    height: CANVAS_SIZE,
    format: DisplayPixelFormat.Xrgb8888,
    pixels: fillBgra(CANVAS_SIZE, CANVAS_SIZE, COLOR_RGBA.cyan),
  })
  const popup = requirePopup()
  await waitForPopupReady(popup)
  shmState.popup = popup
  const freshB = createMountedCanvas(popup.document, CANVAS_SIZE, CANVAS_SIZE)
  const result = await shmState.surface.rebindSink(freshB)
  assertRebindResult(result, { republished: true, retainedLost: false }, "shm-A-to-B-cyan")
  shmState.canvas.remove()
  shmState.canvas = freshB
  await nextFrame()
  return result
}

function waitForPopupPageHide(popup: Window): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for popup pagehide"))
    }, WAIT_DEADLINE_MS)
    popup.addEventListener(
      "pagehide",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

/** @browserEntry */
export async function shmRecoverAfterAbruptPopupClose(): Promise<{
  readonly result: DisplaySinkRebindResult
  readonly infoAfterClose: ReturnType<typeof readInfoCells>
}> {
  if (!shmState || !shmState.popup) throw new Error("SHM popup session missing")
  const popup = shmState.popup
  const pageHidden = waitForPopupPageHide(popup)
  popup.close()
  await Promise.all([waitForPopupClosed(popup), pageHidden])
  const infoAfterClose = readInfoCells(shmState.info)
  const freshA = createMountedCanvas(document, CANVAS_SIZE, CANVAS_SIZE)
  const result = await shmState.surface.rebindSink(freshA)
  assertRebindResult(result, { republished: true, retainedLost: false }, "shm-after-B-close")
  shmState.canvas = freshA
  shmState.popup = null
  await nextFrame()
  return { result, infoAfterClose }
}

/** @browserEntry */
export async function shmCommitMagentaAfterClose(): Promise<void> {
  if (!shmState) throw new Error("SHM session not started")
  await shmState.surface.presentShm({
    width: CANVAS_SIZE,
    height: CANVAS_SIZE,
    format: DisplayPixelFormat.Xrgb8888,
    pixels: fillBgra(CANVAS_SIZE, CANVAS_SIZE, COLOR_RGBA.magenta),
  })
  await nextFrame()
}

/** @browserEntry */
export async function shmVerifyShutdownClearAndCleanup(workerUrl: string): Promise<{
  readonly clearedPixel: number[]
  readonly detachedClearMs: number
}> {
  if (!shmState) throw new Error("SHM session not started")
  const mountedCanvas = shmState.canvas
  shmState.grant.dispose()
  await shmState.owner.dispose()
  const clearedPixel = readCanvasPixel(mountedCanvas, 32, 32)
  mountedCanvas.remove()
  shmState = undefined

  // Also test PR #1958 visible-clear with detached previousElement and closing popup mid-dispose.
  const popup = requirePopup()
  await waitForPopupReady(popup)
  const owner2 = createDisplayOwner(() => {}, { worker: workerUrl })
  const cA = createMountedCanvas(document, CANVAS_SIZE, CANVAS_SIZE)
  const s2 = owner2.display.createSurface(cA)
  const g2 = owner2.display.grant({ surfaces: [s2], gpu: false })
  await s2.presentShm({
    width: CANVAS_SIZE,
    height: CANVAS_SIZE,
    format: DisplayPixelFormat.Xrgb8888,
    pixels: fillBgra(CANVAS_SIZE, CANVAS_SIZE, COLOR_RGBA.green),
  })
  const cB = createMountedCanvas(popup.document, CANVAS_SIZE, CANVAS_SIZE)
  await s2.rebindSink(cB)
  cA.remove()
  await nextFrame()

  const start = performance.now()
  const disposePromise = owner2.dispose()
  popup.close()
  await waitForPopupClosed(popup)
  await disposePromise
  const detachedClearMs = Math.round(performance.now() - start)
  g2.dispose()
  return { clearedPixel, detachedClearMs }
}

interface GpuWireClient {
  readonly commands: RecordRing
  readonly replies: RecordRing
  readonly encode: (name: string, value: Record<string, unknown>) => Uint8Array
  readonly stream: typeof import("../browser/gpu/generated/tables.js").gpuStream
  readonly completions: { readonly name: string; readonly fields: Record<string, unknown> }[]
  nextHandle: number
  nextToken: number
}

interface GpuSessionState {
  readonly owner: ReturnType<typeof createDisplayOwner>
  readonly surface: DisplaySurface
  readonly grant: DisplayGraphicsGrant
  readonly client: GpuWireClient
  readonly format: number
  readonly adapterInfo: Record<string, unknown>
  binding: DisplayGpuBinding
  surfaceHandle: { readonly id: number; readonly generation: number }
  canvas: HTMLCanvasElement
  popup: Window | null
}

let gpuState: GpuSessionState | undefined

function allocHandle(client: GpuWireClient) {
  return { id: client.nextHandle++, generation: 1 }
}

function sendRecord(client: GpuWireClient, record: Uint8Array): void {
  const lease = client.commands.tryAcquireWriter()
  if (lease.kind !== "acquired") throw new Error(`GPU command ring acquire failed: ${lease.kind}`)
  try {
    const result = lease.writer.tryWrite(record)
    if (result.kind !== "written") throw new Error(`GPU command ring write failed: ${result.kind}`)
  } finally {
    lease.writer.release()
  }
}

function drainCompletions(client: GpuWireClient): void {
  const scratch = new Uint8Array(client.replies.capacity)
  for (;;) {
    const result = client.replies.readInto(scratch)
    if (result.kind === "empty" || result.kind === "terminal") return
    if (result.kind !== "record") throw new Error(`Unexpected reply ring state: ${result.kind}`)
    const bytes = scratch.slice(0, result.bytes)
    const layout = client.stream.completions.find((item) => item.kind === bytes[0])
    if (!layout) throw new Error(`Unknown GPU completion kind ${bytes[0]}`)
    const fields = new WireReader(bytes, 16).fields(layout.fields)
    client.completions.push({ name: layout.name, fields })
  }
}

async function waitForCompletion(
  client: GpuWireClient,
  name: string,
  match?: (fields: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const deadline = performance.now() + WAIT_DEADLINE_MS
  while (performance.now() < deadline) {
    drainCompletions(client)
    const index = client.completions.findIndex(
      (item) => item.name === name && (!match || match(item.fields)),
    )
    if (index !== -1) return client.completions.splice(index, 1)[0]!.fields
    const err = client.completions.find((item) => item.name === "call-exception")
    if (err) throw new Error(`GPU call-exception: ${JSON.stringify(err.fields)}`)
    await sleep(5)
  }
  throw new Error(
    `Timed out waiting for GPU completion ${name}; seen=${JSON.stringify(client.completions)}`,
  )
}

async function openGpuWireSession(grant: DisplayGraphicsGrant): Promise<{
  readonly client: GpuWireClient
  readonly hasAdapter: boolean
  readonly adapterInfo: Record<string, unknown>
}> {
  const [{ gpuStream }, { encodeGpuCommand }] = await Promise.all([
    import("../browser/gpu/generated/tables.js"),
    import("../tooling/gpu-stream-layout.js"),
  ])
  const control = new SharedArrayBuffer(RING_HEADER_BYTES)
  const commandsBuffer = new SharedArrayBuffer(RING_HEADER_BYTES + grant.connection.commandBytes)
  const repliesBuffer = new SharedArrayBuffer(RING_HEADER_BYTES + grant.connection.completionBytes)
  const arena = new SharedArrayBuffer(gpuPayloadLayout.byteLength)
  const open: GraphicsOpen = {
    type: GraphicsMessage.OPEN,
    id: 1,
    control,
    commands: commandsBuffer,
    replies: repliesBuffer,
    arena,
  }
  grant.connection.port.postMessage(open)
  const controlCells = new Int32Array(control)
  const deadline = performance.now() + WAIT_DEADLINE_MS
  while (Atomics.load(controlCells, OpenControl.status) === OpenStatus.pending) {
    if (performance.now() > deadline) throw new Error("Timed out waiting for GPU open")
    await sleep(5)
  }
  const openStatus = Atomics.load(controlCells, OpenControl.status)
  const client: GpuWireClient = {
    commands: new RecordRing(commandsBuffer, 8),
    replies: new RecordRing(repliesBuffer, 16),
    encode: (name, value) => encodeGpuCommand(gpuStream, name, value),
    stream: gpuStream,
    completions: [],
    nextHandle: 10,
    nextToken: 1,
  }
  if (openStatus !== OpenStatus.open) {
    return {
      client,
      hasAdapter: false,
      adapterInfo: {
        openStatus,
        openReason: Atomics.load(controlCells, OpenControl.reason),
      },
    }
  }
  sendRecord(
    client,
    client.encode("instance.request_adapter", {
      result: ADAPTER_HANDLE,
      token: client.nextToken++,
      receiver: ROOT_HANDLE,
      options: null,
    }),
  )
  const adapterReply = await waitForCompletion(client, "adapter")
  if (Number(adapterReply.status) !== ADAPTER_STATUS_SUCCESS) {
    return {
      client,
      hasAdapter: false,
      adapterInfo: { status: adapterReply.status, message: adapterReply.message },
    }
  }
  sendRecord(
    client,
    client.encode("adapter.request_device", {
      result: DEVICE_HANDLE,
      token: client.nextToken++,
      receiver: ADAPTER_HANDLE,
      descriptor: null,
    }),
  )
  const deviceReply = await waitForCompletion(client, "device")
  if (Number(deviceReply.status) !== DEVICE_STATUS_SUCCESS) {
    throw new Error(`request_device failed: ${JSON.stringify(deviceReply)}`)
  }
  sendRecord(
    client,
    client.encode("device.get_queue", {
      result: QUEUE_HANDLE,
      receiver: DEVICE_HANDLE,
    }),
  )
  const pageGpu = (
    navigator as Navigator & {
      gpu?: {
        getPreferredCanvasFormat?: () => string
        requestAdapter?: () => Promise<{
          info?: {
            vendor?: string
            architecture?: string
            description?: string
            isFallbackAdapter?: boolean
          }
        } | null>
      }
    }
  ).gpu
  const pageAdapter = pageGpu?.requestAdapter ? await pageGpu.requestAdapter() : null
  const adapterInfo = {
    vendor: pageAdapter?.info?.vendor ?? "unknown",
    architecture: pageAdapter?.info?.architecture ?? "unknown",
    description: pageAdapter?.info?.description ?? "",
    isFallbackAdapter: pageAdapter?.info?.isFallbackAdapter ?? false,
    preferredFormat: pageGpu?.getPreferredCanvasFormat?.() ?? "bgra8unorm",
  }
  return { client, hasAdapter: true, adapterInfo }
}

function configureGpuSurface(
  client: GpuWireClient,
  surfaceHandle: { readonly id: number; readonly generation: number },
  bindingId: number,
  width: number,
  height: number,
  format: number,
): void {
  sendRecord(
    client,
    client.encode("instance.create_surface", {
      result: surfaceHandle,
      receiver: ROOT_HANDLE,
      descriptor: {
        next_in_chain: [{ sType: SURFACE_SOURCE_WAFFLE_STYPE, value: { surface_id: bindingId } }],
        label: "",
      },
    }),
  )
  sendRecord(
    client,
    client.encode("surface.configure", {
      receiver: surfaceHandle,
      config: {
        next_in_chain: [],
        device: DEVICE_HANDLE,
        format,
        usage: TEXTURE_USAGE_RENDER_ATTACHMENT,
        width,
        height,
        view_formats: [],
        alpha_mode: client.stream.enums["enum.composite_alpha_mode"]!.opaque,
        present_mode: client.stream.enums["enum.present_mode"]!.fifo,
      },
    }),
  )
}

async function stageGpuSolidFrame(
  client: GpuWireClient,
  surfaceHandle: { readonly id: number; readonly generation: number },
  rgba: Rgba,
): Promise<number> {
  const texture = allocHandle(client)
  const view = allocHandle(client)
  const encoder = allocHandle(client)
  const pass = allocHandle(client)
  const commandBuffer = allocHandle(client)

  sendRecord(
    client,
    client.encode("surface.get_current_texture", {
      result: texture,
      token: client.nextToken++,
      receiver: surfaceHandle,
    }),
  )
  const acquired = await waitForCompletion(client, "surface-texture")
  if (Number(acquired.status) !== SURFACE_STATUS_SUCCESS_OPTIMAL) {
    throw new Error(`surface.get_current_texture failed: ${JSON.stringify(acquired)}`)
  }
  sendRecord(
    client,
    client.encode("texture.create_view", {
      result: view,
      receiver: texture,
      descriptor: null,
    }),
  )
  sendRecord(
    client,
    client.encode("device.create_command_encoder", {
      result: encoder,
      receiver: DEVICE_HANDLE,
      descriptor: null,
    }),
  )
  const blob = encodeCommandBlob(encoder.id, [
    client.encode("command_encoder.begin_render_pass", {
      result: pass,
      descriptor: {
        next_in_chain: [],
        label: "",
        color_attachments: [
          {
            next_in_chain: [],
            view,
            depth_slice: DEPTH_SLICE_UNDEFINED,
            resolve_target: null,
            load_op: client.stream.enums["enum.load_op"]!.clear,
            store_op: client.stream.enums["enum.store_op"]!.store,
            clear_value: {
              r: rgba[0] / 255,
              g: rgba[1] / 255,
              b: rgba[2] / 255,
              a: rgba[3] / 255,
            },
          },
        ],
        depth_stencil_attachment: null,
        occlusion_query_set: null,
        timestamp_writes: null,
      },
    }),
    client.encode("render_pass_encoder.end", {}),
    client.encode("command_encoder.finish", {
      result: commandBuffer,
      descriptor: null,
    }),
  ])
  sendRecord(client, blob)
  sendRecord(
    client,
    client.encode("queue.submit", {
      receiver: QUEUE_HANDLE,
      commands: [commandBuffer],
    }),
  )
  sendRecord(
    client,
    client.encode("surface.present", {
      token: client.nextToken++,
      receiver: surfaceHandle,
    }),
  )
  const presented = await waitForCompletion(client, "present")
  return Number(presented.ticket)
}

/** @browserEntry */
export async function gpuStart(workerUrl: string): Promise<{
  readonly hasAdapter: boolean
  readonly adapterInfo: Record<string, unknown>
}> {
  if (gpuState) {
    gpuState.grant.dispose()
    await gpuState.owner.dispose()
    gpuState = undefined
  }
  const owner = createDisplayOwner(() => {}, {
    worker: workerUrl,
    commandBytes: RING_CAPACITY,
    completionBytes: RING_CAPACITY,
  })
  const canvas = createMountedCanvas(document, CANVAS_SIZE, CANVAS_SIZE)
  const surface = owner.display.createSurface(canvas)
  const grant = owner.display.grant({ surfaces: [], gpu: true })
  enrollGraphics(grant)
  const { client, hasAdapter, adapterInfo } = await openGpuWireSession(grant)
  if (!hasAdapter) {
    grant.dispose()
    await owner.dispose()
    canvas.remove()
    return { hasAdapter: false, adapterInfo }
  }
  const preferred = String(adapterInfo.preferredFormat)
  const format =
    preferred === "rgba8unorm"
      ? client.stream.enums["enum.texture_format"]!.RGBA8_unorm!
      : client.stream.enums["enum.texture_format"]!.BGRA8_unorm!
  const binding = await grant.bind(1, surface, 1)
  const surfaceHandle = allocHandle(client)
  configureGpuSurface(client, surfaceHandle, binding.id, CANVAS_SIZE, CANVAS_SIZE, format)
  const ticket1 = await stageGpuSolidFrame(client, surfaceHandle, COLOR_RGBA.green)
  await binding.commit(ticket1)
  await waitForCompletion(client, "frame-credit")
  await nextFrame()
  gpuState = {
    owner,
    surface,
    grant,
    client,
    format,
    adapterInfo,
    binding,
    surfaceHandle,
    canvas,
    popup: null,
  }
  return { hasAdapter: true, adapterInfo }
}

/** @browserEntry */
export async function gpuRebindToPopupZeroCommit(): Promise<DisplaySinkRebindResult> {
  if (!gpuState) throw new Error("GPU session not started")
  const popup = requirePopup()
  await waitForPopupReady(popup)
  gpuState.popup = popup
  const freshB = createMountedCanvas(popup.document, CANVAS_SIZE, CANVAS_SIZE)
  const result = await gpuState.surface.rebindSink(freshB)
  assertRebindResult(result, { republished: true, retainedLost: false }, "gpu-A-to-B")
  gpuState.canvas.remove()
  gpuState.canvas = freshB
  await nextFrame()
  return result
}

/** @browserEntry */
export async function gpuCommitBlueOnPopup(): Promise<void> {
  if (!gpuState) throw new Error("GPU session not started")
  const ticket = await stageGpuSolidFrame(gpuState.client, gpuState.surfaceHandle, COLOR_RGBA.blue)
  await gpuState.binding.commit(ticket)
  await waitForCompletion(gpuState.client, "frame-credit")
  await nextFrame()
}

/** @browserEntry */
export async function gpuHandbackToMainZeroCommit(): Promise<DisplaySinkRebindResult> {
  if (!gpuState) throw new Error("GPU session not started")
  const freshA = createMountedCanvas(document, CANVAS_SIZE, CANVAS_SIZE)
  const result = await gpuState.surface.rebindSink(freshA)
  assertRebindResult(result, { republished: true, retainedLost: false }, "gpu-B-to-A")
  gpuState.canvas.remove()
  gpuState.canvas = freshA
  await nextFrame()
  return result
}

/** @browserEntry */
export async function gpuStagePendingThenMoveToPopupAndCommit(): Promise<DisplaySinkRebindResult> {
  if (!gpuState) throw new Error("GPU session not started")
  // Stage Yellow BEFORE moving to Popup B; do not commit yet.
  const pendingTicket = await stageGpuSolidFrame(
    gpuState.client,
    gpuState.surfaceHandle,
    COLOR_RGBA.yellow,
  )
  const popup = requirePopup()
  await waitForPopupReady(popup)
  gpuState.popup = popup
  const freshB = createMountedCanvas(popup.document, CANVAS_SIZE, CANVAS_SIZE)
  const result = await gpuState.surface.rebindSink(freshB)
  assertRebindResult(result, { republished: true, retainedLost: false }, "gpu-pending-A-to-B")
  gpuState.canvas.remove()
  gpuState.canvas = freshB
  await gpuState.binding.commit(pendingTicket)
  await waitForCompletion(gpuState.client, "frame-credit")
  await nextFrame()
  return result
}

/** @browserEntry */
export async function gpuResizeAndRebindGenOnPopup(): Promise<{
  readonly width: number
  readonly height: number
  readonly staleRejected: boolean
}> {
  if (!gpuState) throw new Error("GPU session not started")
  const oldBinding = gpuState.binding
  sendRecord(
    gpuState.client,
    gpuState.client.encode("surface.unconfigure", { receiver: gpuState.surfaceHandle }),
  )
  await oldBinding.dispose()

  // Stale commit on old binding must fail.
  let staleRejected = false
  try {
    await oldBinding.commit(999)
  } catch {
    staleRejected = true
  }
  if (!staleRejected) throw new Error("Stale binding commit unexpectedly succeeded")

  // Rebind on generation 2 using the SAME GPUDevice and surface.id, resized to 128x96.
  const nextBinding = await gpuState.grant.bind(1, gpuState.surface, 2)
  const nextHandle = allocHandle(gpuState.client)
  configureGpuSurface(
    gpuState.client,
    nextHandle,
    nextBinding.id,
    RESIZED_WIDTH,
    RESIZED_HEIGHT,
    gpuState.format,
  )
  gpuState.binding = nextBinding
  gpuState.surfaceHandle = nextHandle
  gpuState.canvas.style.width = `${RESIZED_WIDTH}px`
  gpuState.canvas.style.height = `${RESIZED_HEIGHT}px`
  const ticket = await stageGpuSolidFrame(gpuState.client, nextHandle, COLOR_RGBA.magenta)
  await nextBinding.commit(ticket)
  await waitForCompletion(gpuState.client, "frame-credit")
  const deadline = performance.now() + WAIT_DEADLINE_MS
  while (
    (gpuState.canvas.width !== RESIZED_WIDTH || gpuState.canvas.height !== RESIZED_HEIGHT) &&
    performance.now() < deadline
  ) {
    await nextFrame()
  }
  return {
    width: gpuState.canvas.width,
    height: gpuState.canvas.height,
    staleRejected,
  }
}

/** @browserEntry */
export async function gpuAbruptCloseMidPublication(): Promise<DisplaySinkRebindResult> {
  if (!gpuState || !gpuState.popup) throw new Error("GPU popup session missing")
  const popup = gpuState.popup
  const ticket = await stageGpuSolidFrame(gpuState.client, gpuState.surfaceHandle, COLOR_RGBA.white)
  const commitPromise = gpuState.binding.commit(ticket)
  popup.close()
  await waitForPopupClosed(popup)
  const freshA = createMountedCanvas(document, RESIZED_WIDTH, RESIZED_HEIGHT)
  const result = await gpuState.surface.rebindSink(freshA)
  assertRebindResult(result, { republished: true, retainedLost: false }, "gpu-mid-pub-close")
  await commitPromise
  await waitForCompletion(gpuState.client, "frame-credit")
  gpuState.canvas = freshA
  gpuState.popup = null
  await nextFrame()
  return result
}

/** @browserEntry */
export async function gpuMoveToPopupThenStationaryAbruptClose(): Promise<{
  readonly moveToB: DisplaySinkRebindResult
  readonly afterCloseA: DisplaySinkRebindResult
}> {
  if (!gpuState) throw new Error("GPU session not started")
  const popup = requirePopup()
  await waitForPopupReady(popup)
  const freshB = createMountedCanvas(popup.document, RESIZED_WIDTH, RESIZED_HEIGHT)
  const moveToB = await gpuState.surface.rebindSink(freshB)
  assertRebindResult(moveToB, { republished: true, retainedLost: false }, "gpu-stationary-to-B")
  gpuState.canvas.remove()
  gpuState.canvas = freshB
  await nextFrame()
  // Close Popup B abruptly with ZERO new GPU commits, then rebind back to Page A.
  popup.close()
  await waitForPopupClosed(popup)
  const freshA = createMountedCanvas(document, RESIZED_WIDTH, RESIZED_HEIGHT)
  const afterCloseA = await gpuState.surface.rebindSink(freshA)
  assertRebindResult(
    afterCloseA,
    { republished: true, retainedLost: false },
    "gpu-stationary-after-B-close",
  )
  gpuState.canvas = freshA
  await nextFrame()
  return { moveToB, afterCloseA }
}

/** @browserEntry */
export async function gpuVerifyDeviceDestroyAndShutdownClear(): Promise<{
  readonly surfaceLostReceived: boolean
  readonly acquireAfterDestroyStatus: number
  readonly clearedPixel: number[]
}> {
  if (!gpuState) throw new Error("GPU session not started")
  const targetSurface = gpuState.surfaceHandle
  sendRecord(gpuState.client, gpuState.client.encode("device.destroy", { receiver: DEVICE_HANDLE }))
  await waitForCompletion(gpuState.client, "surface-lost", (fields) => {
    const surface = fields.surface as
      | { readonly id?: number; readonly generation?: number }
      | undefined
    return surface?.id === targetSurface.id && surface?.generation === targetSurface.generation
  })
  const surfaceLostReceived = true

  const probeTexture = allocHandle(gpuState.client)
  sendRecord(
    gpuState.client,
    gpuState.client.encode("surface.get_current_texture", {
      result: probeTexture,
      token: gpuState.client.nextToken++,
      receiver: gpuState.surfaceHandle,
    }),
  )
  const acquired = await waitForCompletion(gpuState.client, "surface-texture")
  const acquireAfterDestroyStatus = Number(acquired.status)
  if (acquireAfterDestroyStatus !== SURFACE_STATUS_LOST) {
    throw new Error(
      `Expected SURFACE_STATUS_LOST (${SURFACE_STATUS_LOST}), got ${acquireAfterDestroyStatus}`,
    )
  }

  const mountedCanvas = gpuState.canvas
  gpuState.grant.dispose()
  await gpuState.owner.dispose()
  const clearedPixel = readCanvasPixel(mountedCanvas, 32, 32)
  mountedCanvas.remove()
  gpuState = undefined
  return { surfaceLostReceived, acquireAfterDestroyStatus, clearedPixel }
}
