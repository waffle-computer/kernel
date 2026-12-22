/**
 * The offsets of the shared tables for Rust, made from the TypeScript that owns them. `build.ts` writes them before every
 * build, so the two cannot differ. Fields come out as byte offsets, everything else as it is.
 */
import * as store from "../files/src/shared/layout.ts"
import { FileType, OpenFlag, ROOT_INO, Errno as StoreErrno } from "../files/src/store.ts"
import * as kernel from "../combined/kernel/layout.ts"
import { AREAS_START, storeLayout } from "../combined/kernel/memory.ts"
import { AREA, KEPT } from "./area.ts"

const WORD_BYTES = 4
type Numbers = Readonly<Record<string, number | string>>
/** `BucketNext` and `BUCKET_NEXT` both become `BUCKET_NEXT`. */
const constant = (name: string): string => (/[a-z]/.test(name) ? name.replace(/(?<=[a-z0-9])(?=[A-Z])/g, "_") : name).toUpperCase()
const numbersOf = (values: Numbers): (readonly [string, number])[] =>
  Object.entries(values).filter((entry): entry is [string, number] => typeof entry[1] === "number" && !/^\d/.test(entry[0]))
const line = (name: string, type: string, value: number): string => `    pub const ${constant(name)}: ${type} = ${value};`

function module(name: string, type: string, values: Numbers, scale = 1): string {
  const lines = numbersOf(values).map(([field, value]) => line(field, type, value * scale))
  return [`pub mod ${name} {`, ...lines, "}"].join("\n")
}
const fields = (name: string, values: Numbers): string => module(name, "u32", values, WORD_BYTES)
const values = (name: string, all: Numbers): string => module(name, "i32", all)

export function layoutSource(): string {
  const at = storeLayout()
  const bytes = (words: number): number => (at.base + words) * WORD_BYTES
  return [
    "// Made by layout.ts. Do not edit.",
    fields("global", kernel.G as unknown as Numbers),
    fields("proc", kernel.P as unknown as Numbers),
    fields("file", kernel.F as unknown as Numbers),
    fields("pipe", kernel.I as unknown as Numbers),
    fields("worker", kernel.W as unknown as Numbers),
    values("file_kind", kernel.FileKind as unknown as Numbers),
    values("access", kernel.Access as unknown as Numbers),
    values("kernel_errno", kernel.Errno as unknown as Numbers),
    values("signal", kernel.Signal as unknown as Numbers),
    values("kernel", Object.fromEntries(numbersOf(kernel as unknown as Numbers))),
    fields("head", store.Head),
    fields("inode", store.InodeField),
    fields("dentry", store.DentryField),
    fields("overflow", store.OverflowField),
    fields("handle", store.HandleField),
    fields("page", store.PageField),
    values("dentry_flag", store.DentryFlag),
    values("disk_state", store.DiskState),
    values("file_type", FileType as unknown as Numbers),
    values("open_flag", OpenFlag as unknown as Numbers),
    values("store_errno", StoreErrno as unknown as Numbers),
    module("area", "u32", { START: AREAS_START, ...AREA }),
    module("kept", "u32", KEPT, WORD_BYTES),
    module("store", "u32", {
      START: bytes(0), LOCK_OWNER: store.LOCK_OWNER, LOCK_WAITERS: store.LOCK_WAITERS,
      INODES: bytes(at.inode), DENTRIES: bytes(at.dentry), HANDLES: bytes(at.handle), PAGE_TABLE: bytes(at.pageTable), BUCKETS: bytes(at.buckets), UNDO: bytes(at.undo),
      BUCKET_MASK: at.bucketMask, MAX_INODES: at.inodes, MAX_DENTRIES: at.dentries, MAX_HANDLES: at.handles, ROOT_INO, DIRECT_PAGES: store.DIRECT_PAGES,
    }),
  ].join("\n") + "\n"
}
if (import.meta.main) console.log(layoutSource())
