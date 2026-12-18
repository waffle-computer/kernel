import { afterEach, expect, test } from "bun:test"
import { EFAULT, EFBIG, EINVAL, EIO, ENOSPC, ENOTCAPABLE, SUCCESS } from "../core/control/errno.js"
import { describeResource } from "../core/descriptors.js"
import { FDFLAG_APPEND } from "../core/fd-flags.js"
import { reopenDescriptor } from "../core/fd-reopen.js"
import { NodeKinds } from "../core/node-kinds.js"
import {
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHTS_ALL,
} from "../core/rights.js"
import { VirtualWhence } from "../core/virtual-cursor.js"
import { FT_CHAR, FT_FILE, O_CREAT } from "../core/wasi/preview1-flags.js"
import { allocateTtyTable } from "../proc/tty/table.js"
import { Errno } from "../vfs/errno.js"
import { VfsGuestClient, type GuestClientOptions } from "../vfs/transport/guest-client.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import { atomicHost } from "./fixtures/wasi-atomic-host.js"
import { TestVfs } from "./vfs-test-fs.js"

const OUT = 64
const INVALID_WHENCE = VirtualWhence.END + 1
const UNWRITTEN = 0xffffffff
const NULL_DEVICE = "dev/null"
const FULL = "dev/full"
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const release of cleanup.splice(0).toReversed()) release()
})

function fixture(guestClient = VfsGuestClient) {
  const fs = new TestVfs({ ttyTable: allocateTtyTable(), guestClient })
  cleanup.push(() => fs.close())
  const host = atomicHost(fs)
  cleanup.push(() => host.wasi.descriptors.dispose())
  function openFd(path: string, flags = 0, fdflags = 0) {
    const { fd, error } = host.open(path, flags, fdflags)
    expect(error).toBe(SUCCESS)
    return fd
  }
  return { ...host, fs, openFd }
}

function filetype(host: ReturnType<typeof atomicHost>, fd: number) {
  expect(host.calls.fd_fdstat_get!(fd, OUT)).toBe(SUCCESS)
  return host.view().getUint8(OUT)
}

function recordingFixture() {
  const requests: number[] = []
  class Client extends VfsGuestClient {
    constructor(options: GuestClientOptions) {
      super({ ...options, onRequest: requests.push.bind(requests) })
    }
  }
  return { ...fixture(Client), requests }
}

test("fdstat uses the open descriptor without a kernel request", () => {
  const h = recordingFixture()
  const { requests } = h
  const fds = [h.openFd(FULL), h.openFd("ordinary", O_CREAT)]
  expect(requests.length).toBeGreaterThan(0)
  requests.length = 0
  for (const fd of fds) filetype(h, fd)
  expect(requests).toEqual([])
})

test("an inherited device installed before attach is described when installed", () => {
  let pending = false
  const requests: number[] = []
  class AttachingClient extends VfsGuestClient {
    constructor(options: GuestClientOptions) {
      super({ ...options, onRequest: requests.push.bind(requests) })
    }
    override readSlotStatus(fd: number) {
      return pending ? undefined : super.readSlotStatus(fd)
    }
  }
  const h = fixture(AttachingClient)
  const fd = h.openFd(FULL)
  const image = atomicHost(h.fs, {})
  cleanup.push(() => image.wasi.descriptors.dispose())
  pending = true
  const handle = h.fs.adoptKernelFd(fd, NodeKinds.FILE)
  const resource = { kind: NodeKinds.FILE, handle, append: false }
  image.wasi.descriptors.inherit(fd, {
    resource,
    description: describeResource(resource, () => h.fs.release(handle)),
    rightsBase: RIGHTS_ALL,
    rightsInheriting: RIGHTS_ALL,
  })
  // The table asks the kernel about a slot it cannot read yet, so validation needs no request.
  expect(requests).toContain(VfsOpcode.DESCRIBE_SLOT)
  pending = false
  requests.length = 0
  expect(filetype(image, fd)).toBe(FT_CHAR)
  expect(filetype(image, fd)).toBe(FT_CHAR)
  expect(requests).toEqual([])
})

test("fdstat follows a reopened device through rights changes and slot replacement", () => {
  const h = fixture()
  const device = h.openFd(FULL)
  const alias = reopenDescriptor(h.wasi.descriptors, h.fs, device, 0, 0, RIGHTS_ALL)
  expect(alias).toBeGreaterThanOrEqual(0)
  const file = h.openFd("ordinary", O_CREAT)
  const sibling = atomicHost(h.fs, {})
  cleanup.push(() => sibling.wasi.descriptors.dispose())
  expect(sibling.wasi.descriptors.peek(alias)).toBeUndefined()
  const types = [filetype(h, alias), filetype(sibling, alias)]
  expect(h.calls.fd_fdstat_set_rights!(alias, RIGHT_FD_READ, 0n)).toBe(SUCCESS)
  types.push(filetype(h, alias), filetype(sibling, alias))
  expect(h.wasi.descriptors.dupTo(file, alias, false)).toBe(alias)
  types.push(filetype(sibling, alias))
  expect(h.wasi.descriptors.dupTo(device, alias, false)).toBe(alias)
  types.push(filetype(sibling, alias))
  expect(types).toEqual([FT_CHAR, FT_CHAR, FT_CHAR, FT_CHAR, FT_FILE, FT_CHAR])
})

for (const path of [NULL_DEVICE, "dev/zero", FULL]) {
  test(`${path} ignores offsets but rejects an invalid origin`, () => {
    const h = fixture()
    const fd = h.openFd(path)
    h.iovecs([new Uint8Array(4)])
    expect(h.calls.fd_read!(fd, 0, 1, OUT)).toBe(SUCCESS)
    expect(h.tell(fd)).toBe(0)
    expect(h.calls.fd_seek!(fd, 0n, INVALID_WHENCE, OUT)).toBe(EINVAL)
    for (const origin of Object.values(VirtualWhence)) {
      h.view().setBigUint64(OUT, 1n, true)
      expect(h.calls.fd_seek!(fd, -7n, origin, OUT)).toBe(SUCCESS)
      expect(h.view().getBigUint64(OUT, true)).toBe(0n)
      expect(h.tell(fd)).toBe(0)
    }
  })

  test(`${path} enforces seek, tell and write rights independently`, () => {
    const h = fixture()
    const fd = h.openFd(path)
    expect(h.calls.fd_fdstat_set_rights!(fd, RIGHT_FD_TELL, 0n)).toBe(SUCCESS)
    expect(h.calls.fd_write!(fd, 0, 1, OUT)).toBe(ENOTCAPABLE)
    expect(h.calls.fd_seek!(fd, 1n, VirtualWhence.SET, OUT)).toBe(ENOTCAPABLE)
    expect(h.calls.fd_seek!(fd, 0n, VirtualWhence.CUR, OUT)).toBe(SUCCESS)
    expect(h.tell(fd)).toBe(0)
    expect(h.calls.fd_fdstat_set_rights!(fd, 0n, 0n)).toBe(SUCCESS)
    expect(h.calls.fd_tell!(fd, OUT)).toBe(ENOTCAPABLE)
    expect(h.calls.fd_seek!(fd, 0n, VirtualWhence.CUR, OUT)).toBe(ENOTCAPABLE)
  })
}

test("the standard streams still deny seeking and telling", () => {
  const h = fixture()
  for (const fd of [0, 1, 2]) {
    expect(h.calls.fd_seek!(fd, 0n, VirtualWhence.SET, OUT)).toBe(ENOTCAPABLE)
    expect(h.calls.fd_tell!(fd, OUT)).toBe(ENOTCAPABLE)
  }
})

test("other device cursors and regular files still use the requested offset", () => {
  const h = fixture()
  for (const fd of [
    h.openFd("dev/random"),
    h.openFd("dev/urandom"),
    h.openFd("ordinary", O_CREAT),
  ]) {
    expect(h.calls.fd_seek!(fd, 7n, VirtualWhence.SET, OUT)).toBe(SUCCESS)
    expect(h.calls.fd_seek!(fd, -1n, VirtualWhence.SET, OUT)).toBe(EINVAL)
    expect(h.tell(fd)).toBe(7)
  }
})

test("only one empty sequential iovec issues a write to /dev/full, even with O_APPEND", () => {
  const h = fixture()
  const empty = new Uint8Array()
  h.iovecs([empty, empty])
  const fd = h.openFd(FULL, 0, FDFLAG_APPEND)
  for (const count of [0, 2]) {
    h.view().setUint32(OUT, UNWRITTEN, true)
    expect(h.calls.fd_write!(fd, 0, count, OUT)).toBe(SUCCESS)
    expect(h.view().getUint32(OUT, true)).toBe(0)
  }
  h.view().setUint32(OUT, UNWRITTEN, true)
  expect(h.calls.fd_write!(fd, 0, 1, OUT)).toBe(ENOSPC)
  expect(h.view().getUint32(OUT, true)).toBe(UNWRITTEN)
})

test("only one empty device iovec sends PWRITE, even on an append descriptor", () => {
  const h = recordingFixture()
  const fd = h.openFd(FULL, 0, FDFLAG_APPEND)
  const duplicate = h.wasi.descriptors.dup(fd)
  const file = h.openFd("ordinary", O_CREAT)
  const empty = new Uint8Array()
  h.iovecs([empty, empty])
  h.requests.length = 0
  for (const [target, count] of [
    [fd, 0],
    [fd, 2],
    [file, 1],
  ] as const) {
    h.view().setUint32(OUT, UNWRITTEN, true)
    expect(h.calls.fd_pwrite!(target, 0, count, 7n, OUT)).toBe(SUCCESS)
    expect(h.view().getUint32(OUT, true)).toBe(0)
  }
  expect(h.requests).toEqual([])
  h.view().setUint32(OUT, UNWRITTEN, true)
  expect(h.calls.fd_pwrite!(duplicate, 0, 1, 7n, OUT)).toBe(ENOSPC)
  expect(h.view().getUint32(OUT, true)).toBe(UNWRITTEN)
  expect(h.requests).toEqual([VfsOpcode.PWRITE])
  expect(h.tell(fd)).toBe(0)
})

test("empty pwrite checks write and seek rights before the offset and the driver", () => {
  const h = fixture()
  h.iovecs([new Uint8Array()])
  for (const right of [RIGHT_FD_SEEK, RIGHT_FD_WRITE]) {
    const fd = h.openFd(FULL)
    expect(h.calls.fd_pwrite!(fd, 0, 1, -1n, OUT)).toBe(EINVAL)
    expect(h.calls.fd_pwrite!(fd, 0, 1, BigInt(Number.MAX_SAFE_INTEGER) + 1n, OUT)).toBe(EFBIG)
    expect(h.calls.fd_fdstat_set_rights!(fd, right, 0n)).toBe(SUCCESS)
    expect(h.calls.fd_pwrite!(fd, 0, 1, -1n, OUT)).toBe(ENOTCAPABLE)
    expect(h.calls.fd_pwrite!(fd, 0, 1, 0n, OUT)).toBe(ENOTCAPABLE)
  }
})

test("async positional writes preserve a single empty device vector", async () => {
  const h = fixture()
  const fd = h.openFd(FULL)
  const empty = new Uint8Array()
  expect(await h.fs.client.writev(fd, [], 0n)).toBe(0)
  expect(await h.fs.client.writev(fd, [empty, empty], 0n)).toBe(0)
  await expect(h.fs.client.write(fd, empty, 0n)).rejects.toMatchObject({ errno: Errno.ENOSPC })
})

test("positional null writes discard every vector and reads return EOF", () => {
  const h = recordingFixture()
  const fd = h.openFd(NULL_DEVICE, 0, FDFLAG_APPEND)
  const copy = h.wasi.descriptors.dup(fd)
  const largest = BigInt(Number.MAX_SAFE_INTEGER)
  h.iovecs([new Uint8Array(), Uint8Array.of(1, 2), Uint8Array.of(3)])
  const data = new Uint8Array(h.memory.buffer, h.view().getUint32(0, true), 3)
  h.requests.length = 0
  for (const [count, written] of [
    [0, 0],
    [1, 0],
    [3, 3],
  ] as const) {
    h.view().setUint32(OUT, UNWRITTEN, true)
    expect(h.calls.fd_pwrite!(copy, 0, count, largest, OUT)).toBe(SUCCESS)
    expect(h.view().getUint32(OUT, true)).toBe(written)
    h.view().setUint32(OUT, UNWRITTEN, true)
    expect(h.calls.fd_pread!(fd, 0, count, largest, OUT)).toBe(SUCCESS)
    expect(h.view().getUint32(OUT, true)).toBe(0)
  }
  expect(data).toEqual(Uint8Array.of(1, 2, 3))
  expect(h.requests).toEqual([])
  expect([h.tell(fd), h.tell(copy)]).toEqual([0, 0])
})

test("positional null I/O checks rights before offsets and offsets before vectors", () => {
  const h = fixture()
  const fd = h.openFd(NULL_DEVICE)
  const pastEnd = h.memory.buffer.byteLength
  const tooBig = BigInt(Number.MAX_SAFE_INTEGER) + 1n
  h.view().setUint32(OUT, UNWRITTEN, true)
  expect(h.calls.fd_pwrite!(fd, pastEnd, 1, tooBig, OUT)).toBe(EFBIG)
  expect(h.view().getUint32(OUT, true)).toBe(UNWRITTEN)
  expect(h.calls.fd_pread!(fd, pastEnd, 1, tooBig, OUT)).toBe(SUCCESS)
  expect(h.view().getUint32(OUT, true)).toBe(0)
  for (const call of [h.calls.fd_pread!, h.calls.fd_pwrite!]) {
    h.view().setUint32(OUT, UNWRITTEN, true)
    expect(call(fd, pastEnd, 1, -1n, OUT)).toBe(EINVAL)
    for (const rights of [RIGHT_FD_SEEK, RIGHT_FD_READ | RIGHT_FD_WRITE]) {
      const restricted = h.openFd(NULL_DEVICE)
      expect(h.calls.fd_fdstat_set_rights!(restricted, rights, 0n)).toBe(SUCCESS)
      expect(call(restricted, pastEnd, 1, -1n, OUT)).toBe(ENOTCAPABLE)
    }
    expect(h.view().getUint32(OUT, true)).toBe(UNWRITTEN)
  }
})

test("positional null I/O checks vector and result addresses even at EOF", () => {
  const h = fixture()
  const fd = h.openFd(NULL_DEVICE)
  const pastEnd = h.memory.buffer.byteLength
  for (const call of [h.calls.fd_pread!, h.calls.fd_pwrite!]) {
    h.iovecs([Uint8Array.of(1)])
    h.view().setUint32(OUT, UNWRITTEN, true)
    expect(call(fd, 0, 1, 7n, pastEnd)).toBe(EIO)
    expect(call(fd, pastEnd, 1, 7n, OUT)).toBe(EFAULT)
    h.view().setUint32(0, pastEnd, true)
    expect(call(fd, 0, 1, 7n, OUT)).toBe(EIO)
    expect(h.view().getUint32(OUT, true)).toBe(UNWRITTEN)
  }
})
