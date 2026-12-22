/**
 * The numbers of the shared tables, for Rust. The TypeScript layout files are the source, and this writes them out as
 * constants. Usage: bun offsets.ts > offsets.rs, or bun offsets.ts FILE to check that FILE is up to date.
 */
import { readFile } from "node:fs/promises"
import * as store from "../../files/src/shared/layout.ts"
import { Errno as StoreErrno, FileType, OpenFlag, ROOT_INO } from "../../files/src/store.ts"
import * as abi from "../../abi/wire.ts"
import { Device } from "../calls.ts"
import * as kernel from "../kernel/layout.ts"
import { STORE_BASE, storeLayout } from "../kernel/memory.ts"
import { MaskChange } from "../kernel/kernel.ts"

type Numbers = Readonly<Record<string, number | string>>
/** `NextPid` and `NEXT_PID` both become `NEXT_PID`. */
const constant = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()
/** An enum's own names. TypeScript adds the way back, from number to name. */
const entries = (numbers: Numbers): [string, number][] => Object.entries(numbers).filter((entry): entry is [string, number] => typeof entry[1] === "number")

/** Offsets of words within one record, or numbers of tables: `usize`. */
const OFFSETS: Readonly<Record<string, Numbers>> = {
  g: kernel.G, p: kernel.P, f: kernel.F, w: kernel.W,
  head: store.Head, inode: store.InodeField, dentry: store.DentryField, overflow: store.OverflowField, handle: store.HandleField, page: store.PageField,
}
/** What words hold: `i32`. */
const VALUES: Readonly<Record<string, Numbers>> = {
  proc_state: kernel.ProcState, file_kind: kernel.FileKind, access: kernel.Access, signal: kernel.Signal, mask_change: MaskChange,
  errno: { ...kernel.Errno, ...StoreErrno }, file_type: FileType, open_flag: OpenFlag, open: abi.Open, fd_flag: abi.FdFlag, device: Device,
  dentry_flag: store.DentryFlag, page_state: store.PageState, disk_state: store.DiskState,
}
/** Where the tables begin, in words of the whole memory. The same for any number of cached pages, except for the pages themselves: `head::PAGE_AT`. */
const at = storeLayout()
const PLACES: Numbers = {
  PROC_BASE: kernel.PROC_BASE, FILE_BASE: kernel.FILE_BASE, WORKER_BASE: kernel.WORKER_BASE, STORE_BASE,
  UNDO_LOG: STORE_BASE + at.undo, BUCKETS: STORE_BASE + at.buckets, INODES: STORE_BASE + at.inode, DENTRIES: STORE_BASE + at.dentry,
  HANDLES: STORE_BASE + at.handle, PAGE_TABLE: STORE_BASE + at.pageTable,
  MAX_PROCS: kernel.MAX_PROCS, MAX_FDS: kernel.MAX_FDS, MAX_FILES: kernel.MAX_FILES,
  MAX_INODES: at.inodes, MAX_DENTRIES: at.dentries, MAX_HANDLES: at.handles,
  UNDO_PAIRS: store.UNDO_PAIRS, PAGE_WORDS: store.PAGE_WORDS, INLINE_NAME_WORDS: store.INLINE_NAME_WORDS, OVERFLOW_WORDS: store.OVERFLOW_WORDS,
}
const LIMITS: Numbers = {
  BUCKET_MASK: at.bucketMask, ROOT_INO, END: store.END, NAME_LENGTH: store.NAME_LENGTH, LOCK_WAITERS: store.LOCK_WAITERS, LOCK_OWNER: store.LOCK_OWNER,
  FD_FILE: kernel.FD_FILE, FD_CLOEXEC: kernel.FD_CLOEXEC, FD_PREOPEN: kernel.FD_PREOPEN,
  FILE_ACCESS: kernel.FILE_ACCESS, FILE_FLAGS: kernel.FILE_FLAGS, FILE_PATH_ONLY: kernel.FILE_PATH_ONLY,
}

const lines = (numbers: Numbers, type: string, indent = ""): string => entries(numbers).map(([name, value]) => `${indent}pub const ${constant(name)}: ${type} = ${value};\n`).join("")
const modules = (tables: Readonly<Record<string, Numbers>>, type: string): string =>
  Object.entries(tables).map(([name, numbers]) => `pub mod ${name} {\n${lines(numbers, type, "    ")}}\n`).join("")

export function rust(): string {
  return `// Made by \`bun lab/combined/core/offsets.ts\` from the TypeScript layout files. Do not edit.\n#![allow(dead_code)]\n${lines(PLACES, "usize")}${lines(LIMITS, "i32")}${modules(OFFSETS, "usize")}${modules(VALUES, "i32")}`
}

if (import.meta.main) {
  const [file] = process.argv.slice(2)
  if (file === undefined) process.stdout.write(rust())
  else if ((await readFile(file, "utf8")) !== rust()) {
    console.error(`${file} does not match the layout files`)
    process.exit(1)
  }
}
