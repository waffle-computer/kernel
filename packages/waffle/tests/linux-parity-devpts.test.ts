import { expect, test } from "bun:test"
import { mountedTerminal } from "./linux-parity-devpts.ts"

const GROUP = 1000
const devpts = (options: string, path = "/dev/pts") => `devpts ${path} devpts ${options} 0 0\n`

test("a new terminal has the mode and group that /dev/pts is mounted with", () => {
  const other = `proc /proc proc rw 0 0\n${devpts("rw,gid=7,mode=666", "/jail/dev/pts")}`
  const mounts = (options: string) => devpts(options) + other
  expect(mountedTerminal(mounts("rw,nosuid,gid=5,mode=600,ptmxmode=000"), GROUP)).toBe(
    "mode=600 group=5",
  )
  expect(mountedTerminal(mounts("rw,mode=620,ptmxmode=000"), GROUP)).toBe("mode=620 group=1000")
  // The last mount on a path covers the ones before it.
  expect(mountedTerminal(devpts("rw,mode=600") + devpts("rw,gid=5,mode=620"), GROUP)).toBe(
    "mode=620 group=5",
  )
  expect(() => mountedTerminal(other, GROUP)).toThrow("no devpts mounted")
})
