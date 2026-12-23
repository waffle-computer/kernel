/**
 * What a filesystem driver reports about the filesystem an inode lives on: Linux's `kstatfs`
 * without the identity and flags, which the mount supplies.
 */
export interface FilesystemUsage {
  readonly type: bigint
  readonly blockSize: number
  readonly blocks: bigint
  readonly freeBlocks: bigint
  readonly availableBlocks: bigint
  readonly files: bigint
  readonly freeFiles: bigint
  readonly nameMax: number
}
