// Parsed but never executed: code that the authority guard must reject, and code that it must accept.
import type { AudioPcmRing } from "../../browser/audio/ring.ts"
import {
  Int32ArrayConstructor,
  Int32ArrayConstructor as SafeView,
  atomicsLoad,
  typedArrayBuffer,
  mapGet,
  MapConstructor,
} from "../../proc/intrinsics.ts"

type PrivateAlias = SharedArrayBuffer
type NestedAlias = Map<number, AudioPcmRing>

/** @compileFixture Parsed by the authority guard, never called. */
export function liveAtomics(buffer: PrivateAlias): number {
  const inferred = new Int32ArrayConstructor(buffer)
  return Atomics.load(inferred, 0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveConstructor(buffer: PrivateAlias): Int32Array {
  return new Int32Array(buffer)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveGetter(buffer: PrivateAlias): ArrayBufferLike {
  const inferred = new Int32ArrayConstructor(buffer)
  return inferred.buffer
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveSubview(view: Int32Array): Int32Array {
  return view.subarray(1)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function privateMap(entries: NestedAlias): AudioPcmRing | undefined {
  return entries.get(1)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function inferredMap(ring: AudioPcmRing): boolean {
  const entries = new MapConstructor<number, AudioPcmRing>()
  entries.set(1, ring)
  return entries.has(1)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveIteration(entries: Map<number, AudioPcmRing>): void {
  for (const entry of entries) void entry
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveSpread(entries: readonly AudioPcmRing[]): AudioPcmRing[] {
  return [...entries]
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveArrayMethod(entries: AudioPcmRing[]): AudioPcmRing[] {
  return entries.filter(() => true)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveArrayFrom(entries: AudioPcmRing[]): AudioPcmRing[] {
  return Array.from(entries)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveReflection(ring: AudioPcmRing): object {
  return Object.getPrototypeOf(ring)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveApply(ring: AudioPcmRing): unknown {
  return Reflect.apply(ring.availableFrames, ring, [])
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveCall(ring: AudioPcmRing): number {
  return ring.availableFrames.call(ring)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveBind(ring: AudioPcmRing): unknown {
  return ring.availableFrames.bind(ring)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveProxy(ring: AudioPcmRing): AudioPcmRing {
  return new Proxy(ring, {})
}
/** @compileFixture Parsed by the authority guard, never called. */
export function species(view: Int32Array): unknown {
  return view.constructor
}
/** @compileFixture Parsed by the authority guard, never called. */
export function iterator(entries: AudioPcmRing[]): unknown {
  return entries[Symbol.iterator]
}
/** @compileFixture Parsed by the authority guard, never called. */
export function captured(buffer: PrivateAlias): ArrayBufferLike {
  const entries = new MapConstructor<number, AudioPcmRing>()
  void mapGet(entries, 1)
  const view = new Int32ArrayConstructor(buffer)
  atomicsLoad(view, 0)
  return typedArrayBuffer(view)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function indexed(entries: readonly AudioPcmRing[]): void {
  for (let i = 0; i < entries.length; i++) void entries[i]
}
/** @compileFixture Parsed by the authority guard, never called. */
export function ordinaryPayload(values: string[]): string[] {
  return values.map((value) => value.toUpperCase())
}
/** @compileFixture Parsed by the authority guard, never called. */
export function runtimeMethod(ring: AudioPcmRing): number {
  return ring.availableFrames()
}
/** @compileFixture Parsed by the authority guard, never called. */
export function plainObjectSpread(ring: AudioPcmRing): object {
  return { ring }
}
/** @compileFixture Parsed by the authority guard, never called. */
export function harmlessText(): string {
  return "Atomics.load(privateState); new Proxy(privateState, {})"
}
/** @compileFixture Parsed by the authority guard, never called. */
export function aliasedBuiltin(ring: AudioPcmRing): object {
  const inspect = Object.getPrototypeOf
  return inspect(ring)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function aliasedConstructor(buffer: PrivateAlias): Int32Array {
  const View = Int32Array
  return new View(buffer)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function privateFunctionReceiver(ring: AudioPcmRing): unknown {
  return ring.availableFrames.bind(null)
}
class RuntimeCaller {
  call(_ring: AudioPcmRing): void {}
}
/** @compileFixture Parsed by the authority guard, never called. */
export function ordinaryNamedCall(ring: AudioPcmRing): void {
  new RuntimeCaller().call(ring)
}

/** @compileFixture Parsed by the authority guard, never called. */
export function renamedCaptureGetter(buffer: PrivateAlias): ArrayBufferLike {
  return new SafeView(buffer).buffer
}
/** @compileFixture Parsed by the authority guard, never called. */
export function renamedCaptured(buffer: PrivateAlias): ArrayBufferLike {
  return typedArrayBuffer(new SafeView(buffer))
}

/** @compileFixture Parsed by the authority guard, never called. */
export function livePrototypeCall(view: Int32Array): void {
  Int32Array.prototype.set.call(view, [1])
}

const nativeDefine = Object.defineProperty
/** @compileFixture Parsed by the authority guard, never called. */
export function inheritedDescriptor(ring: AudioPcmRing): void {
  nativeDefine({}, "entry", { value: ring })
}
/** @compileFixture Parsed by the authority guard, never called. */
export function inheritedOptions(): SharedArrayBuffer {
  return new SharedArrayBuffer(4, { maxByteLength: 8 })
}
/** @compileFixture Parsed by the authority guard, never called. */
export function inheritedPropertyMap(): object {
  return Object.create(null, {
    __proto__: null,
    entry: { value: 1 },
  } as unknown as PropertyDescriptorMap)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function inheritedProxyHandler(ring: AudioPcmRing): AudioPcmRing {
  return new Proxy(ring, {
    get() {
      return undefined
    },
  })
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveIdentity(): string {
  return crypto.randomUUID()
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveGlobalMessage(): void {
  globalThis.postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveSelfMessage(): void {
  self.postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveTypedPortMessage(port: MessagePort): void {
  port.postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveWorkerConstructor(): Worker {
  return new Worker("./worker.js")
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveQualifiedWorkerConstructor(): Worker {
  return new self["Worker"]("./worker.js")
}
/** @compileFixture Parsed by the authority guard, never called. */
export function aliasedWorkerGlobal(): void {
  const scope = self
  scope.postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function destructuredWorkerGlobal(): void {
  const { postMessage: send } = self
  send.call(self, 0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function livePortCall(port: MessagePort): void {
  port.postMessage.call(port, 0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function livePortApply(port: MessagePort): void {
  port.postMessage.apply(port, [0])
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveReflectWorker(): Worker {
  return Reflect.construct(Worker, ["./worker.js"])
}
/** @compileFixture Parsed by the authority guard, never called. */
export function typeAliasDoesNotShadow(): void {
  type postMessage = typeof globalThis.postMessage
  const captured: postMessage = globalThis.postMessage
  void captured
  postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function destructuredOwnedTransport(port: { postMessage(value: number): void }): void {
  const { postMessage } = port
  postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterCatch(): void {
  try {
    throw new Error("fixture")
  } catch (postMessage) {
    if (typeof postMessage === "function") postMessage(1)
  }
  postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function reassignedTransportAlias(sender: { postMessage(value: number): void }): void {
  let scope: { postMessage(value: number): void } = self
  void scope
  scope = sender
  scope.postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function reassignedPortAlias(
  port: MessagePort | { postMessage(value: number): void },
  sender: { postMessage(value: number): void },
): void {
  let target = port
  void target
  target = sender
  target.postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveReflectApply(): void {
  Reflect.apply(postMessage, self, [0])
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveQualifiedSelfMessage(): void {
  globalThis.self.postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveAnnotatedPortAlias(port: MessagePort): void {
  let target = port
  target = port
  const selected: MessagePort = target
  selected.postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveAssertedPortAlias(port: MessagePort): void {
  let target = port
  target = port
  ;(target as MessagePort).postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveRepeatedGlobalQualifier(): void {
  globalThis.globalThis.self.postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveQualifiedReflectApply(): void {
  globalThis.Reflect.apply(self.postMessage, self, [0])
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterFor(send: (value: number) => void): void {
  for (let postMessage: typeof send | undefined = send; postMessage; postMessage = undefined)
    postMessage(1)
  postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterForIn(keys: object): void {
  for (const postMessage in keys) void postMessage
  postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterForOf(callbacks: readonly ((value: number) => void)[]): void {
  for (const postMessage of callbacks) postMessage(1)
  postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterSwitch(key: number, send: (value: number) => void): void {
  switch (key) {
    case 0:
      const postMessage = send
      postMessage(1)
      break
    case 1:
      return void (() => postMessage(2))
  }
  postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterLabel(send: (value: number) => void): void {
  block: {
    const postMessage = send
    postMessage(1)
    break block
  }
  postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageOutsideParameter(send: (value: number) => void): void {
  function forward(postMessage: (value: number) => void) {
    postMessage(1)
  }
  forward(send)
  postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveAfterNamedFunction(): void {
  const local = function postMessage(value: number): void {
    if (value > 0) postMessage(value - 1)
  }
  local(2)
  postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveAfterNamedClass(): Worker {
  const Local = class Worker {
    make() {
      return new Worker()
    }
  }
  void Local
  return new Worker("./worker.js")
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageInsideClass(): object {
  return new (class {
    postMessage(): void {
      postMessage(0)
    }
  })()
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveCapturedFunctionBind(ring: AudioPcmRing): unknown {
  const callback = () => ring.availableFrames
  return callback.bind(null)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function localFunctionParameterBind(): unknown {
  const callback = (ring: AudioPcmRing) => ring.availableFrames
  return callback.bind(null)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function ownedTransportMessage(port: { postMessage(value: number): void }): void {
  port.postMessage(0)
}
/** @compileFixture Parsed by the authority guard, never called. */
export function privateArrayBinding(entries: readonly AudioPcmRing[]): void {
  const [entry] = entries
  void entry
}
/** @compileFixture Parsed by the authority guard, never called. */
export function privateParameterBinding([entry]: readonly AudioPcmRing[]): void {
  void entry
}
/** @compileFixture Parsed by the authority guard, never called. */
export function ordinaryArrayBinding(entries: readonly string[]): void {
  const [entry] = entries
  void entry
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveEntrySort(entries: { index: number; ring: AudioPcmRing }[]): void {
  entries.sort((left, right) => left.index - right.index)
}
