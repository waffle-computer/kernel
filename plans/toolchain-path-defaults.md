# Build cache directory

Status: Approved, scheduled later.

The remaining machine-specific cache default is in `scripts/with-build-cache.sh`. If
`SCCACHE_DIR` is unset and `/work` is a mount point, the wrapper selects
`/work/cache/sccache`. A mount alone does not establish whether this directory is writable.

Keep explicit `SCCACHE_DIR` values and check sccache's own cache default before changing
the wrapper. Verify the cached and uncached paths and the existing server cleanup.
