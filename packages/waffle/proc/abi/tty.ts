import { EIO, ENOSYS, SUCCESS } from "../../core/control/errno.js"
import { isStream } from "../../core/descriptor-binding.js"
import { describeResource, type Descriptor, type DescriptorTable } from "../../core/descriptors.js"
import { openedDescriptor, withDescriptor } from "../../core/wasi/descriptor-call.js"
import { orReplaced } from "../../core/wasi/stream-hold.js"
import {
  dataViewGetUint32,
  dataViewSetUint32,
  isInstance,
  typedArrayByteLength,
  typedArraySet,
  typedArraySubarray,
  Uint8ArrayConstructor,
} from "../intrinsics.ts"
import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FILESTAT_SET_MODE,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
  RIGHTS_PIPE_UNREAD,
} from "../../core/rights.js"
import { decodeTtyEndpointReply, TtyEndpoint } from "../tty/endpoint.js"
import {
  isTtyIntArgIoctl,
  TTY_OPEN_FLAGS_MASK,
  TtyIoctl,
  ttyIoctlInputLength,
  ttyIoctlOutputLength,
  TtyOpenFlag,
} from "../tty/table.js"
import { ProcessErrno, ProcessError } from "../types.js"

const PTY_RIGHTS =
  RIGHT_FD_READ |
  RIGHT_FD_WRITE |
  RIGHT_FD_FILESTAT_GET |
  RIGHT_POLL_FD_READWRITE |
  RIGHT_FD_FDSTAT_SET_FLAGS |
  RIGHT_FD_FILESTAT_SET_MODE

export interface TtyAbiHost {
  readonly pid: number
  readonly descriptors: DescriptorTable
  readonly openpt?: (flags: number) => TtyEndpoint | undefined
  readonly openPeer?: (master: TtyEndpoint, flags: number) => TtyEndpoint | undefined
  readonly span: (ptr: number, length: number) => Uint8Array
  readonly view: (ptr: number, length: number) => DataView
}

function installTtyDescriptor(
  descriptors: DescriptorTable,
  endpoint: TtyEndpoint,
  flags: number,
): number {
  let rightsBase = PTY_RIGHTS
  const rdonly = (flags & TtyOpenFlag.RDONLY) !== 0
  const wronly = (flags & TtyOpenFlag.WRONLY) !== 0
  if (rdonly && !wronly) rightsBase &= ~RIGHT_FD_WRITE
  else if (wronly && !rdonly) rightsBase &= ~RIGHT_FD_READ
  try {
    return descriptors.add(describeResource(endpoint), {
      rightsBase,
      rightsInheriting: 0n,
      cloexec: (flags & TtyOpenFlag.CLOEXEC) !== 0,
    })
  } catch (error) {
    endpoint.close()
    throw error
  }
}

/** A path-only descriptor is `EBADF` here, never `ENOTTY`, as Linux's `fdget` hides it. */
function ttyEndpoint(descriptors: DescriptorTable, fd: number): TtyEndpoint {
  const entry = openedDescriptor(descriptors, fd >>> 0)
  if (!entry) throw new ProcessError(ProcessErrno.BADF, `missing descriptor ${fd}`)
  if (!isInstance(entry.resource, TtyEndpoint)) {
    throw new ProcessError(ProcessErrno.NOTTY, `descriptor ${fd} is not a tty`)
  }
  return entry.resource
}

function unreadBytes({ resource }: Descriptor): number | undefined {
  return isStream(resource) ? resource.unreadBytes?.() : undefined
}

function isPipeEnd(descriptors: DescriptorTable, fd: number): boolean {
  const resource = openedDescriptor(descriptors, fd)?.resource
  return resource !== undefined && isStream(resource) && resource.unreadBytes !== undefined
}

/**
 * `FIONREAD` on a pipe or FIFO end: the count or a negative errno, or `undefined` for any other
 * descriptor. When another thread replaces the descriptor during the count, the answer is the
 * replacement's, which need not be a pipe.
 */
function pipeUnreadBytes(descriptors: DescriptorTable, fd: number): number | undefined {
  if (!isPipeEnd(descriptors, fd)) return undefined
  let unread: number | undefined
  const error = withDescriptor(
    descriptors,
    fd,
    RIGHTS_PIPE_UNREAD,
    (entry) => {
      const counted = unreadBytes(entry)
      unread = counted === undefined ? undefined : orReplaced(entry, counted)
      return SUCCESS
    },
    true,
  )
  const result = error === SUCCESS ? unread : -error
  // Only a pipe needs those rights, so a refusal says nothing about a replacement of another kind.
  if (result !== undefined && result < 0 && !isPipeEnd(descriptors, fd)) return undefined
  return result
}

export function runTtyOpenpt(host: TtyAbiHost, flags: number, outPtr: number): number {
  if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) return -ProcessErrno.INVAL
  host.span(outPtr, 4)
  const endpoint = host.openpt?.(flags)
  if (!endpoint) return -ENOSYS
  let fd: number | undefined
  try {
    fd = installTtyDescriptor(host.descriptors, endpoint, flags)
    dataViewSetUint32(host.view(outPtr, 4), 0, fd, true)
    return 0
  } catch (error) {
    if (fd !== undefined) host.descriptors.close(fd)
    throw error
  }
}

export function runTtyOpenPeer(
  host: TtyAbiHost,
  masterFd: number,
  flags: number,
  outPtr: number,
): number {
  if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) return -ProcessErrno.INVAL
  host.span(outPtr, 4)
  const master = ttyEndpoint(host.descriptors, masterFd)
  // Defer controlling-terminal acquisition until descriptor installation succeeds.
  const openFlags = flags | TtyOpenFlag.NOCTTY
  const peer = host.openPeer?.(master, openFlags)
  if (!peer) return -ENOSYS
  let fd: number | undefined
  try {
    fd = installTtyDescriptor(host.descriptors, peer, flags)
    dataViewSetUint32(host.view(outPtr, 4), 0, fd, true)
    if ((flags & TtyOpenFlag.NOCTTY) === 0) peer.ioctl(TtyIoctl.TIOCSCTTY, 0)
    return 0
  } catch (error) {
    if (fd !== undefined) host.descriptors.close(fd)
    throw error
  }
}

export function runTtyIoctl(host: TtyAbiHost, fd: number, request: number, argPtr: number): number {
  const req = request >>> 0
  const unread = req === TtyIoctl.FIONREAD ? pipeUnreadBytes(host.descriptors, fd >>> 0) : undefined
  if (unread !== undefined) {
    const out = host.view(argPtr, 4)
    if (unread < 0) return unread
    dataViewSetUint32(out, 0, unread, true)
    return 0
  }
  const endpoint = ttyEndpoint(host.descriptors, fd)
  const outLen = ttyIoctlOutputLength(req)
  if (outLen !== 0) {
    host.span(argPtr, outLen)
    const reply = endpoint.ioctl(req, 0)
    if (reply.result < 0) return reply.result
    if (typedArrayByteLength(reply.payload) < outLen) return -EIO
    typedArraySet(host.span(argPtr, outLen), typedArraySubarray(reply.payload, 0, outLen))
    return 0
  }
  const inLen = ttyIoctlInputLength(req)
  if (inLen !== 0) {
    const payload = new Uint8ArrayConstructor(host.span(argPtr, inLen))
    return endpoint.ioctl(req, 0, payload).result
  }
  if (req === TtyIoctl.TIOCSPGRP || req === TtyIoctl.TIOCSPTLCK) {
    const value = dataViewGetUint32(host.view(argPtr, 4), 0, true) | 0
    return endpoint.ioctl(req, value).result
  }
  if (req === TtyIoctl.TIOCGPTPEER) {
    const flags = argPtr | 0
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) return -ProcessErrno.INVAL
    const cell = endpoint.allocatePeerFdflags(flags)
    // Defer controlling-terminal acquisition until descriptor installation succeeds.
    const reply = endpoint.ioctl(req, flags | TtyOpenFlag.NOCTTY)
    if (reply.result < 0) return reply.result
    const info = decodeTtyEndpointReply(reply.payload)
    let peer: TtyEndpoint
    try {
      peer = endpoint.wrapPeer(info, flags, cell)
    } catch (error) {
      endpoint.closePeer(info.endpointId)
      throw error
    }
    const peerFd = installTtyDescriptor(host.descriptors, peer, flags)
    if ((flags & TtyOpenFlag.NOCTTY) === 0) peer.ioctl(TtyIoctl.TIOCSCTTY, 0)
    return peerFd
  }
  if (isTtyIntArgIoctl(req)) return endpoint.ioctl(req, argPtr | 0).result
  return -ProcessErrno.NOTTY
}
