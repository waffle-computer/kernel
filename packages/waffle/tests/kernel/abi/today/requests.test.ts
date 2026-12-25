/** What a program writes into a request for a new process reaches the kernel only in the shape that the kernel expects. */
import { expect, test } from "bun:test"
import { readAnyExec, readAnySpawn } from "../../../../kernel/abi/today/exec-json.ts"
import { E2BIG, EINVAL, Guest, writeByteString } from "../../../../kernel/abi/wire.ts"

const AT = 100
const GOOD = {
  executable: "/bin/x",
  argv: ["x"],
  env: { A: "1" },
  cwd: "/",
  exactDescriptors: true,
}
function spawn(text: string): ReturnType<typeof readAnySpawn> {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 1 }))
  writeByteString(text, guest.bytes, AT)
  return readAnySpawn(guest, AT, text.length, () => false)
}
const withPart = (part: object): ReturnType<typeof readAnySpawn> =>
  spawn(JSON.stringify({ ...GOOD, ...part }))
/** JSON.stringify would write the character itself. */
const withText = (field: string, text: string): ReturnType<typeof readAnySpawn> =>
  spawn(JSON.stringify({ ...GOOD, [field]: "HERE" }).replace("HERE", text))

test("a request as libc writes it is read", () => {
  const fileActions = [
    { kind: "open", fd: 1, path: "/tmp/a", oflags: 0x10000000, mode: 0o666 },
    { kind: "dup2", oldFd: 1, newFd: 2 },
    { kind: "closefrom", lowFd: 3 },
  ]
  expect(
    withPart({
      fileActions,
      searchPath: "/bin:/usr/bin",
      signalMask: "18446744073709551615",
      signalDefault: "0",
    }),
  ).toMatchObject({
    executable: "/bin/x",
    search: "/bin:/usr/bin",
    signalMask: 2n ** 64n - 1n,
    fileActions: [{ path: "/tmp/a" }, { source: 1, fd: 2 }, { fd: 3 }],
  })
})

test("no character that is more than one byte, and no NUL", () => {
  // The low byte of U+012F is a slash: it would end up in the middle of a name.
  for (const field of ["executable", "searchPath", "cwd"])
    for (const text of ["a\\u012fb", "a\\u0000b"]) expect(withText(field, text)).toBe(-EINVAL)
  expect(spawn('{"executable":"/bin/x","argv":["\\u012f"],"env":{},"cwd":"/"}')).toBe(-EINVAL)
  expect(spawn('{"executable":"/bin/x","argv":[],"env":{"\\u0000":"1"},"cwd":"/"}')).toBe(-EINVAL)
  expect(
    spawn(
      '{"executable":"/bin/x","argv":[],"env":{},"cwd":"/","fileActions":[{"kind":"open","fd":1,"path":"\\u012f","oflags":0,"mode":0}]}',
    ),
  ).toBe(-EINVAL)
})

test("no other types", () => {
  const wrong: object[] = [
    { executable: 5 },
    { argv: "x" },
    { argv: [5] },
    { argv: null },
    { env: null },
    { env: ["A"] },
    { env: { A: 1 } },
    { cwd: {} },
    { fds: 5, exactDescriptors: false },
    { fds: [null] },
    { fds: Array.from({ length: 100 }, (_, i) => ({ child: i, parent: 0 })) },
    { fds: [{ child: 0.5, parent: 0 }] },
    { fileActions: {} },
    { fileActions: [null] },
    { fileActions: [{ kind: "toString" }] },
    { fileActions: [{ kind: "open", fd: 1 }] },
    { fileActions: [{ kind: "close", fd: "1" }] },
    { fileActions: [{ kind: "closefrom", lowFd: -1e10 }] },
    { searchPath: 1 },
    { signalMask: "x" },
    { signalMask: 5 },
    { signalDefault: "-1" },
  ]
  for (const part of wrong) expect([part, withPart(part)]).toEqual([part, -EINVAL])
  for (const text of ["null", "[]", "5", `"${"x".repeat(40)}"`, "[".repeat(20_000)])
    expect(spawn(text.padEnd(40))).toBe(-EINVAL)
})

test("only a child that gets all descriptors can do without a directory", () => {
  const withoutPlace = { cwd: undefined }
  expect(withPart({ ...withoutPlace, exactDescriptors: false })).toBe(-EINVAL)
  expect(withPart({ ...withoutPlace, exactDescriptors: undefined })).toBe(-EINVAL)
  expect(withPart(withoutPlace)).toMatchObject({ executable: "/bin/x", fileActions: [] })
})

test("no request longer than the limit for arguments", () => {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 1000 }))
  expect(readAnyExec(guest, 0, 60_000_000)).toBe(-E2BIG)
})
