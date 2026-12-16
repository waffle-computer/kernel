/**
 * The byte lengths of the records `runtime_fs.fd_statfs`, `runtime_fs.path_statfs` and
 * `runtime_fs.sysinfo` write (docs/host-abi.md#filesystem-and-system-statistics). Each import
 * requires exactly its length, as Linux's `fstatfs64` requires its record's size.
 */

/** musl's `struct statfs` on wasm32, padding included. */
export const STATFS_RECORD_BYTES = 88

/** Linux's `struct sysinfo` on a 32-bit target. */
export const SYSINFO_RECORD_BYTES = 64
