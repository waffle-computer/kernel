import { expect } from "bun:test"
import { encodePathBytes } from "../../core/path-bytes.js"
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js"
import { encodeTwoPaths } from "../../vfs/transport/codec.js"
import { StatFlagBit, VfsOpcode } from "../../vfs/transport/lane-layout.js"

/** Makes symbolic links in the page's filesystem, which has no call for it, through a guest lane. */
export function pageLinks(connection: VfsConnection) {
  const linker = new VfsRuntimeClient(connection)
  return {
    dispose: () => linker.dispose(),
    async link(target: string, name: string): Promise<void> {
      const paths = encodeTwoPaths(encodePathBytes(target), encodePathBytes(name))
      const { errno } = await linker.client.invokeAsync(
        VfsOpcode.SYMLINK_AT,
        StatFlagBit.ROOTED,
        -1n,
        0n,
        0n,
        paths,
      )
      expect(errno).toBe(0)
    },
  }
}
