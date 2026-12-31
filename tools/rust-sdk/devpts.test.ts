import { execFileSync } from "node:child_process"
import { expect, test } from "bun:test"
import { PROBE } from "./caps.ts"
import { expectedOnThisHost } from "./devpts.ts"
import { rustParityExpected } from "./parity.ts"

const waffle = rustParityExpected("pty")
const slave = "slave: chr=1 mode=620 group=5 owner=1 isatty=1 ttyname=1"

test.skipIf(process.platform !== "linux")("native parity matches fstat on a fresh slave", () => {
  const probe = `
import os, stat
master, slave = os.openpty()
try:
    info = os.fstat(slave)
    print(f"mode={stat.S_IMODE(info.st_mode):o} group={info.st_gid}")
finally:
    os.close(slave)
    os.close(master)
`
  const actual = execFileSync("python3", ["-I", "-c", probe], { encoding: "utf8", ...PROBE })
  expect(waffle).toContain(slave)
  expect(expectedOnThisHost(waffle)).toBe(waffle.replace("mode=620 group=5", actual.trim()))
})

test("only the slave mode and group follow the visible devpts mount", () => {
  const expected = `other: mode=620 group=5\n${slave}\n`
  for (const [mode, gid, fields] of [
    [0o20600, 5, "mode=600 group=5"],
    [0o20620, 1000, "mode=620 group=1000"],
    [0o20620, 5, "mode=620 group=5"],
    [0o20600, 65534, "mode=600 group=65534"],
  ] as const) {
    expect(expectedOnThisHost(expected, () => ({ mode, gid }))).toBe(
      `other: mode=620 group=5\nslave: chr=1 ${fields} owner=1 isatty=1 ttyname=1\n`,
    )
  }
})

test("a missing terminal fails only the PTY fixture", () => {
  const unavailable = () => {
    throw new Error("no devpts mounted")
  }
  expect(() => expectedOnThisHost(waffle, unavailable)).toThrow("no devpts mounted")
  const other = rustParityExpected("statfs")
  expect(expectedOnThisHost(other, unavailable)).toBe(other)
})
