import { MS_PER_SECOND } from "../../core/control/clock-ticks.js"
import { SYSINFO_RECORD_BYTES } from "../../core/wasi/system-records.js"
import { LOAD_FRACTION_BITS } from "./proc-load.js"

/**
 * What `sysinfo(2)` reports, read from the sources `/proc/uptime`, `/proc/loadavg` and
 * `/proc/meminfo` read, so a mounted procfs is not needed.
 */
export interface SystemLoad {
  readonly uptimeMs: number
  /** The 1, 5 and 15 minute load averages, fixed point with `LOAD_FRACTION_BITS` fraction bits. */
  readonly loads: readonly number[]
  readonly totalBytes: number
  readonly freeBytes: number
  /** Tasks, as `/proc/loadavg` counts them. */
  readonly tasks: number
}

/** Linux's `SI_LOAD_SHIFT`: `sysinfo` loads carry sixteen fraction bits. */
const SYSINFO_LOAD_FRACTION_BITS = 16
const LOAD_SCALE = 2 ** (SYSINFO_LOAD_FRACTION_BITS - LOAD_FRACTION_BITS)
/** Linux's page: `sysinfo` counts memory in pages unless the totals fit in bytes. */
const MEMORY_PAGE_BYTES = 4096
const BYTE_UNIT = 1
/** The largest `unsigned long` on wasm32. */
const ULONG_MAX = 0xffff_ffff
const ULONG_BYTES = 4

/**
 * Byte offsets in Linux's 32-bit `struct sysinfo`. `sharedram`, `bufferram`, the swap and high
 * memory words, `pad` and the trailing reserved bytes stay zero.
 */
const SysinfoField = {
  UPTIME: 0,
  LOADS: 4,
  TOTAL_RAM: 16,
  FREE_RAM: 20,
  PROCS: 40,
  MEM_UNIT: 52,
} as const

/**
 * Write `load` as the record `runtime_fs.sysinfo` returns and return its length. As Linux's
 * `do_sysinfo`: uptime rounds a partial second up, `procs` keeps the low 16 bits of the task count,
 * and memory is counted in whole pages, reported in bytes with `mem_unit` 1 when the total fits in
 * a 32-bit `unsigned long` and in pages with `mem_unit` set to the page size otherwise.
 */
export function encodeSysinfo(load: SystemLoad, out: Uint8Array): number {
  const record = out.subarray(0, SYSINFO_RECORD_BYTES)
  record.fill(0)
  const view = new DataView(record.buffer, record.byteOffset, SYSINFO_RECORD_BYTES)
  view.setUint32(SysinfoField.UPTIME, Math.ceil(load.uptimeMs / MS_PER_SECOND), true)
  for (const [index, average] of load.loads.entries()) {
    view.setUint32(SysinfoField.LOADS + index * ULONG_BYTES, average * LOAD_SCALE, true)
  }
  const totalPages = Math.floor(load.totalBytes / MEMORY_PAGE_BYTES)
  const freePages = Math.floor(load.freeBytes / MEMORY_PAGE_BYTES)
  const inBytes = totalPages * MEMORY_PAGE_BYTES <= ULONG_MAX
  const unit = inBytes ? BYTE_UNIT : MEMORY_PAGE_BYTES
  const scale = inBytes ? MEMORY_PAGE_BYTES : BYTE_UNIT
  view.setUint32(SysinfoField.TOTAL_RAM, totalPages * scale, true)
  view.setUint32(SysinfoField.FREE_RAM, freePages * scale, true)
  view.setUint16(SysinfoField.PROCS, load.tasks, true)
  view.setUint32(SysinfoField.MEM_UNIT, unit, true)
  return SYSINFO_RECORD_BYTES
}
