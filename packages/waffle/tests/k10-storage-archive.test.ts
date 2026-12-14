import { describe, expect, test } from "bun:test"
import {
  ARCHIVE_FORMAT_V1,
  ARCHIVE_MAGIC,
  ArchiveError,
  ArchiveFrameKind,
  bytesToHexLower,
  encodeBase64Url,
  encodeDirectoryFrame,
  encodeEndFrame,
  encodeFileEndFrame,
  encodeFileFrame,
  encodeFrame,
  encodeManifestFrame,
  type ArchiveErrorCode,
  type ArchiveMetadata,
} from "../vfs/archive/format.js"
import { Sha256Hasher } from "../vfs/diskfs/crc32.js"
import { CorruptDiskError, MAX_EXTENT_ID } from "../vfs/diskfs/format.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  isDiskfsOpfsExtentName,
  opfsExtentFileName,
} from "../vfs/diskfs/opfs-layout.js"
import {
  hasDiskfsOpfsVolume,
  type ProbeDirectory,
  type ProbeEntry,
} from "../vfs/diskfs/opfs-probe.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { formatErrorResponse } from "../vfs/worker/page-replies.js"
import { memoryWorkspaces } from "./fixtures/workspace-memory.js"

const encoder = new TextEncoder()

async function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => {
      throw new Error("Expected rejection")
    },
    (error: unknown) => error,
  )
}

test("worker replies distinguish unsupported disk formats from corrupt disks", () => {
  const unsupported = new CorruptDiskError("UNSUPPORTED_FORMAT", "Unsupported diskfs version")
  expect(formatErrorResponse(1, unsupported)).toEqual({
    id: 1,
    ok: false,
    code: "UNSUPPORTED_FORMAT",
    message: unsupported.message,
  })

  const corrupt = new CorruptDiskError("CORRUPT_DISK", "Invalid superblock")
  expect(formatErrorResponse(2, corrupt)).toEqual({
    id: 2,
    ok: false,
    errno: Errno.EIO,
    message: corrupt.message,
  })
})

class FakeDirectory implements ProbeDirectory {
  readonly children = new Map<string, FakeDirectory | Uint8Array>()

  directory(name: string): FakeDirectory {
    const existing = this.children.get(name)
    if (existing instanceof FakeDirectory) return existing
    const created = new FakeDirectory()
    this.children.set(name, created)
    return created
  }

  file(name: string, bytes: string): void {
    this.children.set(name, encoder.encode(bytes))
  }

  async getDirectoryHandle(name: string): Promise<FakeDirectory> {
    const child = this.children.get(name)
    if (child instanceof FakeDirectory) return child
    throw new DOMException(name, child ? "TypeMismatchError" : "NotFoundError")
  }

  async getFileHandle(name: string): Promise<Uint8Array> {
    const child = this.children.get(name)
    if (child instanceof Uint8Array) return child
    throw new DOMException(name, child ? "TypeMismatchError" : "NotFoundError")
  }

  async *entries(): AsyncIterable<readonly [string, ProbeEntry]> {
    for (const [name, child] of this.children) {
      yield [name, { kind: child instanceof FakeDirectory ? "directory" : "file" }]
    }
  }
}

describe("diskfs OPFS layout naming and direct volume probing", () => {
  test("opfsExtentFileName and isDiskfsOpfsExtentName agree on valid u32 extent IDs", () => {
    for (const id of [0, 1, 42, MAX_EXTENT_ID]) {
      const name = opfsExtentFileName(id)
      expect(name).toBe(`e${id}`)
      expect(isDiskfsOpfsExtentName(name)).toBe(true)
    }
  })

  test("opfsExtentFileName rejects negative, non-integer, and out-of-range extent IDs", () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_EXTENT_ID + 1]) {
      expect(() => opfsExtentFileName(bad)).toThrow(RangeError)
    }
  })

  test("isDiskfsOpfsExtentName rejects malformed and out-of-range extent names", () => {
    for (const bad of ["e", "e00", "e01", "e-1", "e4294967296", "e0.tmp", DISKFS_OPFS_META]) {
      expect(isDiskfsOpfsExtentName(bad)).toBe(false)
    }
  })

  test("hasDiskfsOpfsVolume distinguishes absent, empty, present, damaged, wrong-kind, and aborted probes", async () => {
    const emptyRoot = new FakeDirectory()
    expect(await hasDiskfsOpfsVolume(emptyRoot, "ws")).toBe(false)

    const noVolume = new FakeDirectory()
    noVolume.directory(DISKFS_OPFS_ROOT)
    expect(await hasDiskfsOpfsVolume(noVolume, "ws")).toBe(false)

    const emptyVolume = new FakeDirectory()
    emptyVolume.directory(DISKFS_OPFS_ROOT).directory("ws")
    expect(await hasDiskfsOpfsVolume(emptyVolume, "ws")).toBe(false)

    const present = new FakeDirectory()
    present.directory(DISKFS_OPFS_ROOT).directory("ws").file(DISKFS_OPFS_META, "")
    expect(await hasDiskfsOpfsVolume(present, "ws")).toBe(true)

    const damaged = new FakeDirectory()
    damaged.directory(DISKFS_OPFS_ROOT).directory("ws").file(opfsExtentFileName(0), "blocks")
    const damagedErr = await rejection(hasDiskfsOpfsVolume(damaged, "ws"))
    expect(damagedErr).toBeInstanceOf(VfsErrnoError)
    expect((damagedErr as VfsErrnoError).errno).toBe(Errno.EIO)
    expect((damagedErr as Error).message).toBe(
      `OPFS diskfs volume "ws" has extent files but no "${DISKFS_OPFS_META}" file`,
    )

    const wrongRoot = new FakeDirectory()
    wrongRoot.file(DISKFS_OPFS_ROOT, "")
    const wrongRootErr = await rejection(hasDiskfsOpfsVolume(wrongRoot, "ws"))
    expect(wrongRootErr).toBeInstanceOf(VfsErrnoError)
    expect((wrongRootErr as VfsErrnoError).errno).toBe(Errno.EIO)
    expect((wrongRootErr as Error).message).toBe(
      `OPFS entry "${DISKFS_OPFS_ROOT}" is not a directory`,
    )

    const wrongMeta = new FakeDirectory()
    wrongMeta.directory(DISKFS_OPFS_ROOT).directory("ws").directory(DISKFS_OPFS_META)
    const wrongMetaErr = await rejection(hasDiskfsOpfsVolume(wrongMeta, "ws"))
    expect(wrongMetaErr).toBeInstanceOf(VfsErrnoError)
    expect((wrongMetaErr as VfsErrnoError).errno).toBe(Errno.EIO)
    expect((wrongMetaErr as Error).message).toBe(`OPFS entry "${DISKFS_OPFS_META}" is not a file`)

    const controller = new AbortController()
    const reason = new Error("probe aborted")
    controller.abort(reason)
    expect(await rejection(hasDiskfsOpfsVolume(present, "ws", controller.signal))).toBe(reason)
  })
})

/* ---- WAFDA001 is the only archive format; its byte encodings are canonical. ---- */

const META: ArchiveMetadata = {
  mode: 0o644,
  uid: 0,
  gid: 0,
  atimeNs: 0n,
  mtimeNs: 0n,
  ctimeNs: 0n,
  inodeSeal: false,
  treeSeal: false,
}
const MANIFEST = encodeManifestFrame({
  format: ARCHIVE_FORMAT_V1,
  sourceUuid: "k10",
  features: 0,
  commit: 1n,
})
const ROOT = encodeDirectoryFrame({
  inodeId: 1n,
  parentId: 0n,
  name: new Uint8Array(),
  metadata: { ...META, mode: 0o755 },
})

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

interface Counts {
  readonly entries: bigint
  readonly inodes: bigint
}

function archiveOf(
  frames: readonly Uint8Array[],
  counts: Counts,
  magic = ARCHIVE_MAGIC,
): Uint8Array {
  const hasher = new Sha256Hasher()
  hasher.update(magic)
  for (const frame of frames) hasher.update(frame)
  const end = encodeEndFrame({
    ...counts,
    logicalBytes: 0n,
    storedBytes: 0n,
    sha256: bytesToHexLower(hasher.digest()),
  })
  const parts: Uint8Array[] = [magic]
  return concat(parts.concat(frames, [end]))
}

/** A FILE frame whose base64url name is spelled verbatim, bypassing the canonical encoder. */
function namedFile(name: string): Uint8Array[] {
  const metadata =
    '{"mode":420,"uid":0,"gid":0,"atimeNs":"0","mtimeNs":"0","ctimeNs":"0","inodeSeal":false,"treeSeal":false}'
  return [
    encodeFrame(
      ArchiveFrameKind.FILE,
      encoder.encode(
        `{"inodeId":"2","parentId":"1","name":${JSON.stringify(name)},"metadata":${metadata},"size":"0"}`,
      ),
    ),
    encodeFileEndFrame({ inodeId: 2n, finalOffset: 0n }),
  ]
}

function header(kind: number, flags: number, payloadLength: number): Uint8Array {
  const out = new Uint8Array(8)
  const view = new DataView(out.buffer)
  out[0] = kind
  out[1] = flags
  view.setUint32(4, payloadLength, true)
  return out
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new Blob([Uint8Array.from(bytes)]).stream()
}

async function importRefused(bytes: Uint8Array, code: ArchiveErrorCode): Promise<void> {
  const env = memoryWorkspaces()
  const error = await rejection(env.workspaces.import(streamOf(bytes), { name: "refused" }))
  expect(error).toBeInstanceOf(ArchiveError)
  expect((error as ArchiveError).code).toBe(code)
  expect(await env.workspaces.list()).toEqual([])
  expect(env.drafts.size).toBe(0)
  expect(env.leased.size).toBe(0)
}

async function importedNames(bytes: Uint8Array): Promise<string[]> {
  const env = memoryWorkspaces()
  const info = await env.workspaces.import(streamOf(bytes), { name: "accepted" })
  const session = await env.workspaces.open(info.id, { writable: false })
  try {
    const names: string[] = []
    for await (const page of session.filesystem.readdir(".")) {
      for (const entry of page) names.push(bytesToHexLower(entry.name))
    }
    return names
  } finally {
    await session.close()
  }
}

describe("K10 WAFDA001 archive byte encodings and framing", () => {
  test("canonical base64url names round-trip raw bytes; padding, whitespace and trailing bits are refused", async () => {
    const raw = new Uint8Array([0x80, 0x81, 0xef, 0xbf, 0xbd, 0x5c])
    expect(encodeBase64Url(raw)).toBe("gIHvv71c")
    expect(
      await importedNames(
        archiveOf([MANIFEST, ROOT].concat(namedFile("gIHvv71c")), { entries: 2n, inodes: 2n }),
      ),
    ).toEqual([bytesToHexLower(raw)])
    // One byte "a" and two bytes "aa" with zero trailing bits.
    expect(
      await importedNames(
        archiveOf([MANIFEST, ROOT].concat(namedFile("YQ")), { entries: 2n, inodes: 2n }),
      ),
    ).toEqual(["61"])
    expect(
      await importedNames(
        archiveOf([MANIFEST, ROOT].concat(namedFile("YWE")), { entries: 2n, inodes: 2n }),
      ),
    ).toEqual(["6161"])
    for (const spelling of ["YR", "YWF", "YQ==", "YQ=", " YQ", "YQ\n", "Y+Q", "Y/Q", "YQ\u00e9"]) {
      await importRefused(
        archiveOf([MANIFEST, ROOT].concat(namedFile(spelling)), { entries: 2n, inodes: 2n }),
        "INVALID_CONTROL",
      )
    }
  })

  test("pre-Phase-5 workspace archives are refused by magic, not migrated", async () => {
    for (const magic of ["WAFLAR02", "WAFLAR03"]) {
      await importRefused(
        archiveOf([MANIFEST, ROOT], { entries: 1n, inodes: 1n }, encoder.encode(magic)),
        "INVALID_MAGIC",
      )
    }
  })

  test("frame headers are validated before their payload is read", async () => {
    // Each header claims a payload that is never sent: INVALID_FRAME, not TRUNCATED, proves the
    // header was refused before the parser tried to allocate or read it.
    for (const bad of [
      header(ArchiveFrameKind.DIRECTORY, 0, 65_537),
      header(ArchiveFrameKind.DIRECTORY, 1, 16),
      header(0, 0, 16),
      header(ArchiveFrameKind.END + 1, 0, 16),
    ]) {
      await importRefused(concat([ARCHIVE_MAGIC, MANIFEST, ROOT, bad]), "INVALID_FRAME")
    }
    const reserved = header(ArchiveFrameKind.DIRECTORY, 0, 16)
    reserved[2] = 1
    await importRefused(concat([ARCHIVE_MAGIC, MANIFEST, ROOT, reserved]), "INVALID_FRAME")
  })

  test("truncation, forged END counts and trailing bytes never publish a workspace", async () => {
    const file = [
      encodeFileFrame({
        inodeId: 2n,
        parentId: 1n,
        name: encoder.encode("f"),
        metadata: META,
        size: 0n,
      }),
      encodeFileEndFrame({ inodeId: 2n, finalOffset: 0n }),
    ]
    const valid = archiveOf([MANIFEST, ROOT].concat(file), { entries: 2n, inodes: 2n })
    expect(await importedNames(valid)).toEqual(["66"])
    await importRefused(valid.subarray(0, valid.byteLength - 1), "TRUNCATED")
    await importRefused(concat([ARCHIVE_MAGIC, MANIFEST, ROOT].concat(file)), "TRUNCATED")
    // The digest matches the frames, so only the END counts can catch these.
    await importRefused(
      archiveOf([MANIFEST, ROOT].concat(file), { entries: 3n, inodes: 2n }),
      "INVALID_CONTROL",
    )
    await importRefused(
      archiveOf([MANIFEST, ROOT].concat(file), { entries: 2n, inodes: 1n }),
      "INVALID_CONTROL",
    )
    await importRefused(concat([valid, new Uint8Array([0])]), "TRAILING_DATA")
  })
})
