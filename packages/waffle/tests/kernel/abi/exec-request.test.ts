import { expect, test } from "bun:test"
import { FileActionKind, type StringBlock } from "../../../kernel/abi/calls.ts"
import {
  candidates,
  interpreterArguments,
  HEAD_BYTES,
  interpreterOf,
  MAX_STRING,
  MAX_STRINGS,
  readExec,
  readSpawn,
} from "../../../kernel/abi/exec-request.ts"
import {
  E2BIG,
  EFAULT,
  EINVAL,
  ENAMETOOLONG,
  ENOENT,
  ENOSYS,
  Guest,
} from "../../../kernel/abi/wire.ts"

const PAGE = 65536
const EXEC_BYTES = 12
const SPAWN_BYTES = 36

/** A program's memory, filled from the bottom. */
class Memory {
  readonly guest = new Guest()
  private top = 64
  constructor(pages = 1) {
    this.guest.bind(new WebAssembly.Memory({ initial: pages }))
  }
  put(bytes: readonly number[] | Uint8Array, at = this.top): number {
    this.guest.bytes.set(bytes, at)
    if (at === this.top) this.top += (bytes.length + 7) & ~7
    return at
  }
  string(text: string | readonly number[]): number {
    const bytes = typeof text === "string" ? Array.from(new TextEncoder().encode(text)) : text
    return this.put(bytes.concat(0))
  }
  words(...values: readonly number[]): number {
    return this.put(new Uint8Array(Uint32Array.from(values).buffer))
  }
  list(...strings: readonly (string | readonly number[])[]): number {
    return this.words(...strings.map((text) => this.string(text)), 0)
  }
}
const plain = ({ bytes, count }: StringBlock): [string, number] => [
  Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""),
  count,
]
const lists = (memory: Memory, argv: number, envp: number): ReturnType<typeof readExec> => {
  const path = memory.string("/bin/x")
  return readExec(memory.guest, memory.words(path, argv, envp), EXEC_BYTES)
}

test("order, repeated names, empty strings and bytes that are not UTF-8 arrive unchanged", () => {
  const memory = new Memory()
  const argv = memory.list("x", "", [0xff, 0x80, 0xc3], "é", '"\\\n')
  const envp = memory.list("B=1", "A=2", "B=3", "no equals sign", "=C", "A=", [0x41, 0x3d, 0xfe])
  const request = lists(memory, argv, envp)
  if (typeof request === "number") throw new Error(String(request))
  expect(request.executable).toBe("/bin/x")
  expect(plain(request.argv)).toEqual(['x\0\0\xff\x80\xc3\0\xc3\xa9\0"\\\n\0', 5])
  expect(plain(request.environ)).toEqual(["B=1\0A=2\0B=3\0no equals sign\0=C\0A=\0A=\xfe\0", 7])
})
test("the copy stays as it was when the program changes its memory", () => {
  const memory = new Memory()
  const request = lists(memory, memory.list("first"), memory.list("A=1"))
  memory.guest.bytes.fill(0x7a)
  if (typeof request === "number") throw new Error(String(request))
  expect(plain(request.argv)).toEqual(["first\0", 1])
  const next = new Memory()
  lists(next, next.list("other", "words"), next.list("B=2"))
  expect(plain(request.argv)).toEqual(["first\0", 1])
  expect(plain(request.environ)).toEqual(["A=1\0", 1])
})
test("null lists are empty", () => {
  const request = lists(new Memory(), 0, 0)
  if (typeof request === "number") throw new Error(String(request))
  expect([request.argv.count, request.argv.bytes.length, request.environ.count]).toEqual([0, 0, 0])
})
test("bad pointers are EFAULT wherever they are", () => {
  const memory = new Memory()
  const good = memory.list("x")
  for (const bad of [PAGE, PAGE - 2, 0x7fffffff, 0xfffffffc, 0xffffffff]) {
    expect(lists(memory, bad, good)).toBe(-EFAULT)
    expect(lists(memory, good, bad)).toBe(-EFAULT)
    expect(lists(memory, memory.words(bad === PAGE - 2 ? PAGE : bad, 0), good)).toBe(-EFAULT)
    expect(
      readExec(memory.guest, memory.words(bad === PAGE - 2 ? PAGE : bad, good, good), EXEC_BYTES),
    ).toBe(-EFAULT)
  }
  expect(readExec(memory.guest, memory.words(0, good, good), EXEC_BYTES)).toBe(-EFAULT)
  expect(readExec(memory.guest, PAGE - 8, EXEC_BYTES)).toBe(-EFAULT)
  expect(readExec(memory.guest, memory.string('{"executable":"/bin/x"}'), 23)).toBe(-EINVAL)
})
test("a string may end with the last byte of memory, but not go past it", () => {
  const memory = new Memory()
  memory.put([0x61, 0x62, 0], PAGE - 3)
  const good = lists(memory, memory.words(PAGE - 3, PAGE - 1, 0), 0)
  if (typeof good === "number") throw new Error(String(good))
  expect(plain(good.argv)).toEqual(["ab\0\0", 2])
  memory.put([0x63], PAGE - 1)
  expect(lists(memory, memory.words(PAGE - 3, 0), 0)).toBe(-EFAULT)
  // A list that ends with memory has no null pointer.
  memory.guest.view.setUint32(PAGE - 4, memory.string("x"), true)
  expect(lists(memory, PAGE - 4, 0)).toBe(-EFAULT)
})
test("too much is E2BIG, and the most that fits arrives", () => {
  const memory = new Memory(64)
  const longest = memory.put(new Uint8Array(MAX_STRING).fill(0x61, 0, MAX_STRING - 1))
  const most = (MAX_STRINGS / (MAX_STRING + 4)) | 0
  const full = lists(memory, memory.words(...Array<number>(most).fill(longest), 0), 0)
  if (typeof full === "number") throw new Error(String(full))
  expect([full.argv.count, full.argv.bytes.length]).toEqual([most, most * MAX_STRING])
  expect(lists(memory, memory.words(...Array<number>(most + 1).fill(longest), 0), 0)).toBe(-E2BIG)
  // Both lists count together.
  expect(
    lists(memory, memory.words(...Array<number>(most).fill(longest), 0), memory.words(longest, 0)),
  ).toBe(-E2BIG)
  const longer = memory.put(new Uint8Array(MAX_STRING + 1).fill(0x61, 0, MAX_STRING))
  expect(lists(memory, memory.words(longer, 0), 0)).toBe(-E2BIG)
  // Many short strings are limited by their pointers.
  const short = memory.string("")
  expect(
    lists(memory, memory.words(...Array<number>(Math.ceil(MAX_STRINGS / 5)).fill(short), 0), 0),
  ).toBe(-E2BIG)
})
test("paths have a limit, and an empty one names nothing", () => {
  const memory = new Memory()
  const path = (text: string): unknown =>
    readExec(memory.guest, memory.words(memory.string(text), 0, 0), EXEC_BYTES)
  expect(path("")).toBe(-ENOENT)
  expect(path("a".repeat(4096))).toBe(-ENAMETOOLONG)
  expect(path("a".repeat(4095))).toMatchObject({ executable: "a".repeat(4095) })
})
test("spawn reads the actions in order, the search path and the signal sets", () => {
  const memory = new Memory()
  const action = (
    next: number,
    kind: number,
    fd: number,
    source = 0,
    oflags = 0,
    mode = 0,
    path = "",
  ): number => {
    const at = memory.put(new Uint8Array(28 + path.length + 1))
    ;[next, 0, kind, fd, source, oflags, mode].forEach((word, i) =>
      memory.guest.view.setUint32(at + i * 4, word, true),
    )
    memory.put(new TextEncoder().encode(path), at + 28)
    return at
  }
  const oldest = action(0, FileActionKind.OPEN, 1, 0, 0x5000, 0o644, "out")
  const newest = action(
    action(action(oldest, FileActionKind.DUP2, 2, 1), FileActionKind.CHDIR, -100, 0, 0, 0, "/tmp"),
    FileActionKind.CLOSE,
    5,
  )
  const sets = memory.put(
    new Uint8Array(BigUint64Array.from([0x8000_0000_0000_0001n, 0x4000n]).buffer),
  )
  const spawn = (
    search: number,
    actions: number,
    mask = 0,
    defaults = 0,
    flags = 0,
    group = 0,
  ): ReturnType<typeof readSpawn> =>
    readSpawn(
      memory.guest,
      memory.words(
        memory.string("prog"),
        memory.list("prog"),
        0,
        search,
        actions,
        mask,
        defaults,
        flags,
        group,
      ),
      SPAWN_BYTES,
    )
  const request = spawn(memory.string("/a::/b"), newest, sets, sets + 8)
  if (typeof request === "number") throw new Error(String(request))
  expect(request.fileActions).toEqual([
    { kind: FileActionKind.OPEN, fd: 1, path: "out", oflags: 0x5000, mode: 0o644 },
    { kind: FileActionKind.DUP2, fd: 2, source: 1 },
    { kind: FileActionKind.CHDIR, path: "/tmp" },
    { kind: FileActionKind.CLOSE, fd: 5 },
  ])
  expect(candidates(request)).toEqual(["/a/prog", "prog", "/b/prog"])
  const tooLong = "d".repeat(4096)
  expect(candidates({ ...request, search: `${tooLong}:/b` })).toEqual(["/b/prog"])
  expect(candidates({ ...request, search: tooLong })).toBe(-ENOENT)
  expect(candidates({ ...request, executable: "n".repeat(256) })).toBe(-ENAMETOOLONG)
  expect([request.signalMask, request.signalDefault]).toEqual([0x8000_0000_0000_0001n, 0x4000n])
  expect(spawn(0, 0)).toMatchObject({
    search: undefined,
    fileActions: [],
    signalMask: undefined,
    signalDefault: 0n,
    beginsSession: false,
    group: undefined,
  })
  const [IDS, GROUP, SESSION] = [1, 2, 128]
  const place = (flags: number, group: number): unknown => spawn(0, 0, 0, 0, flags, group)
  expect(place(SESSION, 7)).toMatchObject({ beginsSession: true, group: undefined })
  expect(place(GROUP, 0)).toMatchObject({ beginsSession: false, group: 0 })
  expect(place(IDS | GROUP | SESSION, -1)).toMatchObject({ beginsSession: true, group: -1 })
  // Whoever asks for more than the kernel knows hears of it.
  expect(place(SESSION | 64, 0)).toBe(-EINVAL)
  expect(spawn(0, action(0, 99, 0))).toBe(-ENOSYS)
  expect(spawn(0, PAGE - 4)).toBe(-EFAULT)
  expect(spawn(PAGE, 0)).toBe(-EFAULT)
  expect(spawn(0, 0, PAGE - 4)).toBe(-EFAULT)
  expect(spawn(0, 0, 0, PAGE - 4)).toBe(-EFAULT)
  // A list that leads back to itself.
  const loop = action(0, FileActionKind.CLOSE, 3)
  memory.guest.view.setUint32(loop, loop, true)
  expect(spawn(0, loop)).toBe(-E2BIG)
})
test("only the first 256 bytes of a script say what its interpreter is", () => {
  const line = (text: string): unknown => interpreterOf(new TextEncoder().encode(text))
  const path = (length: number): string => "/".repeat(length)
  const [longest, tooLong] = [path(HEAD_BYTES - 3), path(HEAD_BYTES - 2)]
  for (const end of ["", "\n", "\0more\n", " more\n", "\tmore"])
    expect(line(`#!${longest}${end}`)).toEqual([longest])
  for (const end of ["", "\n", " more\n"]) expect(line(`#!${tooLong}${end}`)).toBeUndefined()
  expect(line(`#!/a ${"b".repeat(HEAD_BYTES)}`)).toEqual(["/a", "b".repeat(HEAD_BYTES - 6)])
  expect(line(`#!${path(HEAD_BYTES - 5)} bc\n`)).toEqual([path(HEAD_BYTES - 5), "b"])
  expect(line(`#!/a${" ".repeat(HEAD_BYTES)}b\n`)).toEqual(["/a"])
})
test("a zero byte ends the path or the argument of a script's interpreter", () => {
  const line = (text: string): unknown => interpreterOf(new TextEncoder().encode(text))
  expect(line("#!/bin/sh\0 -e\n")).toEqual(["/bin/sh"])
  expect(line("#!/bin/sh -e\0-u\n")).toEqual(["/bin/sh", "-e"])
  expect(line("#!/bin/sh -e \0-u\n")).toEqual(["/bin/sh", "-e "])
  // On Linux it gets an argument without a byte then.
  expect(line("#!/bin/sh \0-e\n")).toEqual(["/bin/sh", ""])
  expect(line("#!/bin/sh ")).toEqual(["/bin/sh", ""])
  // The current folder.
  expect(line("#! \0/bin/sh\n")).toEqual(["."])
})
test("a script's interpreter gets one argument, the script and its arguments", () => {
  const line = (text: string): unknown => interpreterOf(new TextEncoder().encode(text))
  expect(line("#!/bin/sh\necho")).toEqual(["/bin/sh"])
  expect(line("#! /usr/bin/env  -S a  b \t\n")).toEqual(["/usr/bin/env", "-S a  b"])
  expect(line("#!/bin/sh")).toEqual(["/bin/sh"])
  expect(line("#!\n")).toBeUndefined()
  expect(line("#!  \n/bin/sh")).toBeUndefined()
  expect(line("echo #!/bin/sh")).toBeUndefined()
  expect(line(`#!${" ".repeat(HEAD_BYTES)}/bin/sh\n`)).toBeUndefined()
  const argv = { bytes: Uint8Array.from([0x73, 0, 0xff, 0, 0]), count: 3 }
  expect(plain(interpreterArguments(["/bin/sh", "-e", "./\xe9"], argv))).toEqual([
    "/bin/sh\0-e\0./\xe9\0\xff\0\0",
    5,
  ])
  expect(
    plain(interpreterArguments(["/bin/sh", "s"], { bytes: new Uint8Array(0), count: 0 })),
  ).toEqual(["/bin/sh\0s\0", 2])
})
