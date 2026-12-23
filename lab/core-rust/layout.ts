/**
 * The offsets of the shared tables for Rust, made from the TypeScript that owns them. `build.ts` writes them before every
 * build, so the two cannot differ. Fields come out as byte offsets, everything else as it is. Where the store's tables are
 * depends on the sizes that a page chooses, so the module gets that when it starts, see `at.rs`.
 */
import * as store from "../files/src/shared/layout.ts"
import { FileType, OpenFlag, ROOT_INO, Errno as StoreErrno } from "../files/src/store.ts"
import { Device, FileSystem } from "../combined/devices.ts"
import { Over } from "../combined/kernel/first.ts"
import { WaitEvent, WaitFor } from "../combined/kernel/kernel.ts"
import * as kernel from "../combined/kernel/layout.ts"
import { FIRST_PROCESS_LOAD } from "../combined/kernel/memory.ts"
import { Change } from "../files/src/shared/witness.ts"
import { C } from "../late/commands.ts"
import { Y } from "../terminals/kernel/tty.ts"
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
  return [
    "// Made by layout.ts. Do not edit.",
    fields("global", kernel.G as unknown as Numbers),
    fields("proc", kernel.P as unknown as Numbers),
    fields("file", kernel.F as unknown as Numbers),
    fields("pipe", kernel.I as unknown as Numbers),
    fields("worker", kernel.W as unknown as Numbers),
    fields("memory", kernel.M as unknown as Numbers),
    fields("terminal", { ...(kernel.T as unknown as Numbers), WRITER: Y.Writer }),
    fields("command", C as unknown as Numbers),
    values("job", kernel.Job as unknown as Numbers),
    values("state", kernel.ProcState as unknown as Numbers),
    values("futex", kernel.Futex as unknown as Numbers),
    values("news", kernel.ChildNews as unknown as Numbers),
    values("memory_state", kernel.MemoryState as unknown as Numbers),
    values("wait_for", WaitFor as unknown as Numbers),
    values("wait_event", WaitEvent as unknown as Numbers),
    values("over", Over as unknown as Numbers),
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
    fields("load", store.LoadField as unknown as Numbers),
    values("load_state", store.LoadState as unknown as Numbers),
    values("told", Change as unknown as Numbers),
    values("dentry_flag", store.DentryFlag),
    values("disk_state", store.DiskState),
    values("file_type", FileType as unknown as Numbers),
    values("open_flag", OpenFlag as unknown as Numbers),
    values("store_errno", StoreErrno as unknown as Numbers),
    values("mode_flag", store.ModeFlag as unknown as Numbers),
    values("device", Device as unknown as Numbers),
    values("file_system", FileSystem as unknown as Numbers),
    values("kept_rows", kernel.Kept as unknown as Numbers),
    module("area", "u32", AREA),
    module("kept", "u32", KEPT, WORD_BYTES),
    values("store", {
      LOCK_OWNER: store.LOCK_OWNER, LOCK_WAITERS: store.LOCK_WAITERS, COMPUTED: store.COMPUTED, ON_DISK: store.ON_DISK, LAST_FILE: store.LAST_FILE, LAST_COOKIE: store.LAST_COOKIE,
      BUCKET_NAMES: store.BUCKET_NAMES, UNDO_PAIRS: store.UNDO_PAIRS, PERMISSIONS: store.PERMISSIONS, FIRST_VOLUME: store.FIRST_VOLUME, ROOT_INO,
      DIRECT_PAGES: store.DIRECT_PAGES, PAGE_BYTES: store.PAGE, FIRST_PROCESS_LOAD,
    }),
  ].join("\n") + "\n"
}
if (import.meta.main) console.log(layoutSource())
