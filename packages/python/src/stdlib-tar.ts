export const PYTHON_ARGV0 = "/cross-build/wasm32-wasip1/python.wasm"
export const CPYTHON = "5e58eaad7c58df58dfa8ea549c87996e01dd1077"
export const BUILD_DIRECTORY = "build/lib.wasi-wasm32-3.15"
export const BUILD_PREFIX = "cross-build/wasm32-wasip1"
const MARKER = `${BUILD_PREFIX}/pybuilddir.txt`
const GENERATED = `${BUILD_PREFIX}/${BUILD_DIRECTORY}/`
const BLOCK = 512
const END_BLOCKS = 2
const END = BLOCK * END_BLOCKS
const PAX_LIMIT = 4096
const TYPE = { FILE: "0", PAX: "x" } as const
const HEADER = {
  nameEnd: 100,
  size: 124,
  sizeEnd: 136,
  checksum: 148,
  type: 156,
  magic: 257,
  version: 263,
  versionEnd: 265,
  prefix: 345,
  prefixEnd: 500,
} as const
const SPACE = 0x20
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export interface PythonInventory {
  readonly tarBytes: number
  readonly payloadFiles: number
  readonly payloadBytes: number
}

export interface PythonStdlib extends PythonInventory {
  readonly cpython: string
  readonly argv0: string
  readonly sha256: string
  readonly compressedBytes: number
}

export function checkDescriptor(descriptor: PythonStdlib) {
  const { tarBytes, payloadFiles, payloadBytes, compressedBytes, cpython, argv0, sha256 } =
    descriptor
  if (cpython !== CPYTHON || argv0 !== PYTHON_ARGV0 || !/^[a-f0-9]{64}$/.test(sha256))
    throw new Error("Invalid Python stdlib identity")
  for (const count of [tarBytes, payloadFiles, payloadBytes, compressedBytes])
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid Python stdlib length")
}

function safePath(path: string) {
  if (/[\\\0]/.test(path) || path.split("/").some((part) => !part || part === "." || part === ".."))
    throw new Error(`Unsafe Python tar path: ${path}`)
  return path
}

function field(bytes: Uint8Array) {
  const end = bytes.indexOf(0)
  if (end < 0) return decoder.decode(bytes)
  if (bytes.subarray(end).some(Boolean)) throw new Error("Nonzero tar name padding")
  return decoder.decode(bytes.subarray(0, end))
}

function headerName(header: Uint8Array) {
  const name = safePath(field(header.subarray(0, HEADER.nameEnd)))
  const prefix = field(header.subarray(HEADER.prefix, HEADER.prefixEnd))
  return prefix ? safePath(`${prefix}/${name}`) : name
}

function headerSize(header: Uint8Array) {
  if (
    decoder.decode(header.subarray(HEADER.magic, HEADER.version)) !== "ustar\0" ||
    decoder.decode(header.subarray(HEADER.version, HEADER.versionEnd)) !== "00"
  )
    throw new Error("Invalid ustar magic or version")
  if (
    header.subarray(HEADER.type + 1, HEADER.magic).some(Boolean) ||
    header.subarray(HEADER.versionEnd, HEADER.prefix).some(Boolean) ||
    header.subarray(HEADER.prefixEnd).some(Boolean)
  )
    throw new Error("Unexpected tar link or metadata")
  const sum = decoder.decode(header.subarray(HEADER.checksum, HEADER.type))
  header.fill(SPACE, HEADER.checksum, HEADER.type)
  if (!/^[0-7]{6}\0 $/.test(sum) || parseInt(sum, 8) !== header.reduce((a, b) => a + b, 0))
    throw new Error("Invalid tar checksum")
  const size = decoder.decode(header.subarray(HEADER.size, HEADER.sizeEnd))
  if (!/^[0-7]{11}\0$/.test(size)) throw new Error("Invalid tar size")
  return parseInt(size, 8)
}

function paxPath(bytes: Uint8Array) {
  const record = decoder.decode(bytes)
  const prefix = `${bytes.length} path=`
  if (
    !record.startsWith(prefix) ||
    !record.endsWith("\n") ||
    record.indexOf("\n") !== record.length - 1
  )
    throw new Error("Invalid local PAX path record")
  return safePath(record.slice(prefix.length, -1))
}

function checkInventory(files: ReadonlyMap<string, Uint8Array>) {
  if (!files.has("Lib/os.py") || decoder.decode(files.get(MARKER)).trim() !== BUILD_DIRECTORY)
    throw new Error("Missing Python os.py or invalid pybuilddir.txt")
  const generated = Array.from(files.keys())
    .filter((path) => path.startsWith(GENERATED))
    .map((path) => path.slice(GENERATED.length))
  if (!generated.some((name) => /^_sysconfigdata_[^/]*\.py$/.test(name)))
    throw new Error("Missing generated sysconfig module")
  if (!generated.some((name) => /^_sysconfig_vars_[^/]*\.json$/.test(name)))
    throw new Error("Missing generated sysconfig JSON")
  for (const path of files.keys()) {
    let slash = path.indexOf("/")
    while (slash !== -1) {
      if (files.has(path.slice(0, slash)))
        throw new Error(`Python file is also a directory: ${path}`)
      slash = path.indexOf("/", slash + 1)
    }
  }
}

type TarLimits = PythonInventory | { tarBytes: number; payloadFiles?: never; payloadBytes?: never }

/** Only the deterministic writer's regular files and local path extensions. */
export class StdlibTar {
  private readonly header = new Uint8Array(BLOCK)
  private readonly files = new Map<string, Uint8Array<ArrayBuffer>>()
  private readonly limits: TarLimits
  private target = this.header
  private filled = 0
  private offset = 0
  private padding = 0
  private total = 0
  private endBlocks = 0
  private pax: string | undefined
  private readingPax = false

  constructor(limits: TarLimits) {
    this.limits = limits
  }

  push(chunk: Uint8Array) {
    if (chunk.length > this.limits.tarBytes - this.offset)
      throw new Error("Excess Python tar bytes")
    let cursor = 0
    while (cursor < chunk.length) {
      const count = Math.min(
        chunk.length - cursor,
        this.padding || this.target.length - this.filled,
      )
      const part = chunk.subarray(cursor, cursor + count)
      cursor += count
      this.offset += count
      if (this.padding) {
        if (part.some(Boolean)) throw new Error("Nonzero tar padding")
        this.padding -= count
        continue
      }
      this.target.set(part, this.filled)
      this.filled += count
      if (this.filled === this.target.length) this.complete()
    }
  }

  private complete() {
    this.filled = 0
    if (this.target === this.header) return this.nextHeader()
    if (this.readingPax) this.pax = paxPath(this.target)
    this.padding = (BLOCK - (this.target.length % BLOCK)) % BLOCK
    this.target = this.header
  }

  private nextHeader() {
    const remaining = this.limits.tarBytes - this.offset
    if (!this.header.some(Boolean)) {
      this.endBlocks++
      if (this.pax || remaining !== END - BLOCK * this.endBlocks)
        throw new Error("Invalid Python tar end blocks")
      return
    }
    if (this.endBlocks) throw new Error("Trailing Python tar data")
    const size = headerSize(this.header)
    const raw = headerName(this.header)
    const type = String.fromCharCode(this.header[HEADER.type]!)
    if (size > remaining - END) throw new Error("Truncated Python tar member")
    this.readingPax = type === TYPE.PAX
    if (this.readingPax) {
      if (this.pax || !size || size > PAX_LIMIT) throw new Error("Invalid Python PAX header")
      this.target = new Uint8Array(size)
      return
    }
    if (type !== TYPE.FILE) throw new Error("Expected a regular Python tar file")
    this.file(this.pax ?? raw, size)
    this.pax = undefined
  }

  private file(path: string, size: number) {
    const allowed = path.startsWith("Lib/") || path === MARKER || path.startsWith(GENERATED)
    if (!allowed || /\.wasm$/i.test(path) || /-symbols\.[^/]*$/.test(path))
      throw new Error(`Unexpected Python tar path: ${path}`)
    if (this.files.has(path)) throw new Error(`Duplicate Python tar path: ${path}`)
    if (
      this.files.size >= (this.limits.payloadFiles ?? this.limits.tarBytes) ||
      size > (this.limits.payloadBytes ?? this.limits.tarBytes) - this.total
    )
      throw new Error("Excess Python payload")
    this.total += size
    const bytes = new Uint8Array(size)
    this.files.set(path, bytes)
    if (size) this.target = bytes
  }

  finish() {
    if (this.offset !== this.limits.tarBytes || this.endBlocks !== END_BLOCKS)
      throw new Error("Truncated Python tar")
    const { payloadFiles, payloadBytes } = this.limits
    if (
      (payloadBytes !== undefined && this.total !== payloadBytes) ||
      (payloadFiles !== undefined && this.files.size !== payloadFiles)
    )
      throw new Error("Python payload totals differ")
    checkInventory(this.files)
    return this.files
  }
}
