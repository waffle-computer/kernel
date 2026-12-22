import { expect, test } from "bun:test"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI } from "../proc/abi.js"
import { snapshotCommand } from "../proc/command-options.js"
import { decodeThreadedReserve, encodeThreadedReserve } from "../proc/owner/continuation/sources.js"
import { OwnerControlType } from "../proc/owner/message-types.js"
import {
  decodeOwnerRequest,
  decodeOwnerRequestFrame,
  encodeOwnerForkExec,
  encodeOwnerRequest,
  OwnerRequestKind,
} from "../proc/owner/request-codec.js"
import type { OwnerControlMessage } from "../proc/owner/service.js"
import { checkedRequest } from "../proc/owner/spawn-validate.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessErrno } from "../proc/types.js"
import { isolatedProcess } from "./fixtures/isolated-process.js"
import { isolatedRealm, ownedSupervisor } from "./support/owned-supervisor.js"
import { TestVfs } from "./vfs-test-fs.js"

const image = { executable: "/bin/test", argv: [], env: {}, cwd: "/", fds: [] }
const spawn = { ...image, job: 0 }
const body = { ...spawn, bindings: [], resources: [], launchData: false }
const selectors = { hostAudio: 1, hostMedia: 0xffff_ffff }
const policy = { commandAudio: selectors.hostAudio, commandMedia: selectors.hostMedia }
const invalid = expect.objectContaining({ errno: ProcessErrno.INVAL })
const denied = expect.objectContaining({ errno: ProcessErrno.PERM })

test("command snapshot retains session identities without minting grants", () => {
  function unexpected(): never {
    throw new Error("unexpected session operation")
  }
  const audio = { options: {}, mintGrant: unexpected, dispose: unexpected }
  const media = { grant: unexpected, dispose: unexpected }
  const command = snapshotCommand(image.executable, { filesystem: "runtime-root", audio, media })
  expect(command.audio).toBe(audio)
  expect(command.media).toBe(media)
})

test("owner frames preserve absent, independent and combined selectors", () => {
  for (const fields of [
    {},
    { hostAudio: 8 },
    { hostMedia: 9 },
    { ...selectors, hostGraphics: 7, hostPrograms: "guest" as const },
  ]) {
    const request = { ...body, ...fields }
    expect(checkedRequest(decodeOwnerRequest(encodeOwnerRequest(request)))).toStrictEqual(request)
  }
})

for (const field of ["hostAudio", "hostMedia"] as const) {
  test(`${field} must be a positive u32 at both owner boundaries`, () => {
    for (const value of [0, -1, 0.5, 0x1_0000_0000, NaN]) {
      const request = { ...body, [field]: value }
      expect(() => encodeOwnerRequest(request)).toThrow(invalid)
      expect(() => checkedRequest(request)).toThrow(invalid)
    }
    const zero = encodeOwnerRequest({ ...body, [field]: 1 })
    zero.fill(0, -Uint32Array.BYTES_PER_ELEMENT)
    expect(() => decodeOwnerRequest(zero)).toThrow(invalid)
  })

  test(`fork requests cannot introduce ${field}`, () => {
    const request = { ...body, [field]: 7 }
    const signals = { signalMask: 0n, signalPending: 0n, signalIgnore: 0n }
    const exec = encodeOwnerForkExec(1, signals, request)
    const reserve = encodeOwnerRequest(request, OwnerRequestKind.CONTINUATION_RESERVE)
    expect(() => decodeOwnerRequestFrame(exec)).toThrow(denied)
    expect(() => decodeOwnerRequestFrame(reserve)).toThrow(denied)
    expect(() => decodeThreadedReserve(encodeThreadedReserve(request))).toThrow(denied)
  })
}

test("guest spawn and exec JSON reject selectors before projecting the image request", () => {
  const owned = ownedSupervisor({
    registry: new ExecutableRegistry(),
    launch: () => ({ terminate() {} }),
  })
  const fs = new TestVfs()
  try {
    const root = owned.supervisor.table.require(owned.root)
    const memory = new WebAssembly.Memory({ initial: 1 })
    const abi = new ProcessABI({
      processIdentity: root.processIdentity,
      pid: root.pid,
      service: owned.supervisor,
      signals: root,
      descriptors: root.image.descriptors,
      memory,
      fs,
      wake: new Int32Array(new SharedArrayBuffer(4)),
      requestSpawn() {
        throw new Error("forged selector reached spawn")
      },
    })
    const write = (request: object) => {
      const bytes = new TextEncoder().encode(JSON.stringify(request))
      new Uint8Array(memory.buffer).set(bytes)
      return bytes.length
    }
    for (const fields of [{ hostAudio: 3 }, { hostMedia: 4 }, { hostGraphics: 5 }]) {
      expect(abi.imports.spawn!(0, write({ ...spawn, ...fields }))).toBe(-ProcessErrno.PERM)
      expect(abi.imports.exec!(0, write({ ...image, ...fields }))).toBe(-ProcessErrno.PERM)
    }
  } finally {
    owned.dispose()
    fs.close()
  }
})

test("only the host root selects sessions and a descendant keeps them across exec", async () => {
  const isolated = await isolatedProcess()
  const realm = isolatedRealm(isolated)
  // Give the synthetic root the same trusted registration as the page's command image.
  class CommandOwner extends realm.ProcessOwnerService {
    private rootPid?: number
    override handle(message: OwnerControlMessage) {
      if (message.type === OwnerControlType.ROOT) this.rootPid = message.pid
      if (message.type === OwnerControlType.IMAGE && message.pid === this.rootPid)
        return super.handle({ ...message, hostCommand: true })
      super.handle(message)
    }
  }
  const registry = new ExecutableRegistry()
  registry.register(image.executable, {
    adapter: "preview1",
    module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
  })
  const replacement = Promise.withResolvers<number>()
  const owned = ownedSupervisor(
    {
      registry,
      launch(context) {
        if (context.generation > 1) replacement.resolve(context.pid)
        return { terminate() {} }
      },
      replacementFailed: (_, error) => replacement.reject(error),
    },
    16,
    { ...realm, ProcessOwnerService: CommandOwner },
  )
  const { supervisor } = owned
  try {
    const leader = await owned.spawn({ ...spawn, ...selectors })
    const sibling = await owned.spawn(spawn)
    expect(supervisor.get(leader)).toMatchObject(policy)
    expect(supervisor.get(sibling)?.commandAudio).toBeUndefined()
    expect(supervisor.get(sibling)?.commandMedia).toBeUndefined()
    for (const forged of [{ hostAudio: 9 }, { hostMedia: 11 }])
      await expect(owned.publish({ ...spawn, ...forged }, leader)).rejects.toMatchObject({
        errno: ProcessErrno.PERM,
      })
    const child = await owned.spawn(spawn, leader)
    await supervisor.start(child)
    expect(supervisor.get(child)).toMatchObject(policy)
    supervisor.stageReplacement(child, Promise.resolve())
    supervisor.beginReplacement(child, {
      request: image,
      threadCpuMicros: 0,
      descriptors: new DescriptorTable(),
      populate: async () => undefined,
      install() {},
      discard: (table) => table.dispose(),
      complete: (_, error) => replacement.reject(error),
    })
    expect(await replacement.promise).toBe(child)
    expect(supervisor.get(child)).toMatchObject(policy)
    expect(owned.owner.errors).toEqual([])
  } finally {
    owned.dispose()
  }
})
