import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { makeHostScratch } from "./support/host-tree.js"

const wrapper = resolve(import.meta.dir, "../../../scripts/with-build-cache.sh")

test.skipIf(process.platform === "win32")(
  "a mounted but unwritable cache falls back without overriding an explicit directory",
  () => {
    const scratch = makeHostScratch("waffle-build-cache-")
    try {
      // Simulate a mounted /work that refuses directory creation without touching the host mount.
      const tool = (name: string, body: string) =>
        writeFileSync(join(scratch.path, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
      tool("mountpoint", "exit 0")
      tool("mkdir", "exit 1")
      tool("sccache", 'test "$1" = --stop-server && echo "$SCCACHE_SERVER_UDS"')
      const explicit = join(scratch.path, "custom cache")
      const cases = [
        [undefined, "unset"],
        ["", "unset"],
        [explicit, explicit],
      ] as const
      for (const [value, expected] of cases) {
        const result = spawnSync(
          "bash",
          [
            wrapper,
            "bash",
            "-c",
            'echo "${SCCACHE_DIR-unset}"; echo "$SCCACHE_SERVER_UDS"; exit 47',
          ],
          {
            encoding: "utf8",
            env: {
              PATH: `${scratch.path}:/usr/bin:/bin`,
              SCCACHE_SOCKET_ROOT: scratch.path,
              SCCACHE_DIR: value,
            },
          },
        )
        expect(result.status, result.stderr).toBe(47)
        const [selected, server, stopped] = result.stdout.trim().split("\n")
        expect(selected).toBe(expected)
        expect(server?.startsWith(join(scratch.path, "sc."))).toBe(true)
        expect(stopped).toBe(server)
        expect(readdirSync(scratch.path).some((name) => name.startsWith("sc."))).toBe(false)
      }
    } finally {
      scratch.remove()
    }
  },
)
