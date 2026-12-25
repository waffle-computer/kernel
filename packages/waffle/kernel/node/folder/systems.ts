/** Which file systems of the computer a program may use. All others are interfaces of its kernel, such as `/proc`, or unknown. */

/** Numbers of file systems, from Linux's `magic.h` and the sources of those that aren't in there. */
export const System = {
  PROC: 0x9fa0n,
  EXT4: 0xef53n,
  XFS: 0x58465342n,
  BTRFS: 0x9123683en,
  TMPFS: 0x01021994n,
  OVERLAY: 0x794c7630n,
  ZFS: 0x2fc12fc1n,
  F2FS: 0xf2f52010n,
  BCACHEFS: 0xca451a4en,
  VFAT: 0x4d44n,
  EXFAT: 0x2011bab0n,
  NTFS3: 0x7366746en,
  SQUASHFS: 0x73717368n,
  EROFS: 0xe0f5e1e2n,
  ISO9660: 0x9660n,
  NFS: 0x6969n,
  CIFS: 0xff534d42n,
  SMB2: 0xfe534d42n,
  V9FS: 0x01021997n,
  FUSE: 0x65735546n,
} as const

const SYSTEMS: ReadonlySet<bigint> = new Set(Object.values(System))
export const isStorage = (system: bigint): boolean => system !== System.PROC && SYSTEMS.has(system)
/** As `stat -f` shows it. */
export const nameOf = (system: bigint): string => `0x${system.toString(16)}`
