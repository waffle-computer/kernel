import { expect, test } from "bun:test"
import { OpenAccess } from "../core/open-access.js"
import { DevfsDriver } from "../vfs/devfs.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import type { CallerContext, InodeId } from "../vfs/types.js"
import { mountDefaultEphemeral } from "./fixtures/ephemeral-mounts.js"

test("kernel-backed null always resets the shared cursor", async () => {
  const vfs = new VfsEngine()
  await mountDefaultEphemeral(vfs)
  await vfs.mount({ at: "/devices", driver: new DevfsDriver(), createMountPoint: true })
  const file = await vfs.openPath("/devices/null", { access: OpenAccess.READWRITE })
  try {
    expect(await file.seek(100n, "start")).toBe(0n)
    expect(await file.seek(-1n, "end")).toBe(0n)
    expect(await file.seek(0n, "current")).toBe(0n)
  } finally {
    await file.close()
  }
})

class RecordingDevfs extends DevfsDriver {
  readonly writes: number[] = []
  override writeDevice(caller: CallerContext, inode: InodeId, bytes: Uint8Array) {
    this.writes.push(bytes.length)
    return super.writeDevice(caller, inode, bytes)
  }
}

test("a declared empty frame reaches full once, absent and internal append frames do not", async () => {
  const vfs = new VfsEngine()
  const devfs = new RecordingDevfs()
  await mountDefaultEphemeral(vfs, { devfs })
  const full = await vfs.openPath("/dev/full", { access: OpenAccess.WRITE })
  const empty = new Uint8Array()
  try {
    expect(await full.writeFramed(async () => undefined)).toBe(0)
    expect(await full.writeFramed(async () => undefined, { offset: 7n })).toBe(0)
    expect(await full.writeFramed(async () => empty, { append: true })).toBe(0)
    expect(devfs.writes).toEqual([])
    await expect(full.writeFramed(async () => empty)).rejects.toMatchObject({ errno: Errno.ENOSPC })
    expect(devfs.writes).toEqual([0])
    await expect(full.writeFramed(async () => empty, { offset: 7n })).rejects.toMatchObject({
      errno: Errno.ENOSPC,
    })
    expect(devfs.writes).toEqual([0, 0])
  } finally {
    await full.close()
  }
})

test("an empty continuation ends a device write without calling the driver again", async () => {
  const vfs = new VfsEngine()
  const devfs = new RecordingDevfs()
  await mountDefaultEphemeral(vfs, { devfs })
  const zero = await vfs.openPath("/dev/zero", { access: OpenAccess.WRITE })
  try {
    const frames = [Uint8Array.of(1), new Uint8Array(), Uint8Array.of(2)]
    expect(await zero.writeFramed(async () => frames.shift())).toBe(1)
    expect(devfs.writes).toEqual([1])
    expect(frames).toHaveLength(1)
  } finally {
    await zero.close()
  }
})
