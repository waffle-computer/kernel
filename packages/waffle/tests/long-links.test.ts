import { afterEach, describe, expect, test } from "bun:test"
import { decodePathBytes, encodePathBytes } from "../core/path-bytes.js"
import { allocateTtyTable } from "../proc/tty/table.js"
import { landingAt } from "../vfs/engine-wasi-ops.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { preview1 } from "./fixtures/rooted-symlinks-guest.js"
import { watchedEngine } from "./fixtures/watched-volume.js"
import { TestVfs } from "./vfs-test-fs.js"

const FILE = 4
const DIRECTORY = 3
const FD_READ = 1n << 1n
const O_CREAT = 1
const O_DIRECTORY = 2
const ENOENT = 44
const ENOTDIR = 54
const ENAMETOOLONG = 37
const ELOOP = 32
const EPERM = 63
const D = "d".repeat(230)
/** 2,106 bytes that lead back to the directory they start in: two links of them pass 4,096. */
const AROUND = `${D}/../`.repeat(9)

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanups.splice(0).toReversed()) stop()
})

let requests = 0
class CountingClient extends VfsGuestClient {
  override invokeSync(...args: Parameters<VfsGuestClient["invokeSync"]>) {
    requests += 1
    return super.invokeSync(...args)
  }
}

function setup(options: ConstructorParameters<typeof TestVfs>[0] = {}) {
  const fs = new TestVfs({ guestClient: CountingClient, ...options })
  cleanups.push(() => fs.close())
  fs.mkdirp(`/${D}`)
  const guest = preview1(fs)
  cleanups.push(guest.dispose)
  const link = (path: string, target: string) => {
    expect(fs.symlink(fs.resolveAbsolute(path, false), target)).toBe(0)
  }
  const top = fs.resolveAbsolute("/").node!
  return {
    fs,
    guest,
    link,
    /** What a probe, a followed stat and a followed open each say of `path`. */
    ask: (path: string) => {
      const opened = guest.open(path, true, 0, guest.root, FD_READ)
      return {
        probe: fs.probe(top, [path], "file", true, true) === 0,
        stat: guest.stat(path, true),
        open: opened < 0 ? opened : guest.read(opened),
      }
    },
  }
}

/** `a` leads to `end` through two links of over 2,106 bytes each. */
function twoLongLinks(link: (path: string, target: string) => void, end: string): void {
  link("/a", `${AROUND}b`)
  link("/b", AROUND + end)
}

describe("links longer than one pathname together", () => {
  test("reach a file", () => {
    const { fs, link, ask } = setup()
    fs.writeFile("/sub/file", "text")
    twoLongLinks(link, "sub/file")
    expect(ask("a")).toEqual({ probe: true, stat: FILE, open: "text" })
    link("/through", "sub")
    link("/absolute", `/${AROUND}through/../a`)
    expect(ask("absolute")).toEqual({ probe: true, stat: FILE, open: "text" })
  })

  test("reach a served file, with a real /etc and without one", () => {
    const { fs, link, ask } = setup()
    twoLongLinks(link, "etc/hosts")
    const served = { probe: true, stat: FILE, open: ask("etc/hosts").open }
    expect(served.open).toContain("localhost")
    expect(ask("a")).toEqual(served)
    fs.mkdirp("/etc")
    expect(ask("a")).toEqual(served)
    fs.writeFile("/etc/hosts", "real")
    expect(ask("a")).toEqual({ probe: true, stat: FILE, open: "real" })
  })

  test("reach a directory, and a file below it", () => {
    const { fs, guest, link, ask } = setup()
    fs.writeFile("/sub/file", "text")
    twoLongLinks(link, "sub/")
    expect(ask("a").stat).toBe(DIRECTORY)
    const fd = guest.open("a", true, O_DIRECTORY)
    expect(guest.contents("file", fd)).toBe("text")
    expect(ask("a/file")).toEqual({ probe: true, stat: FILE, open: "text" })
  })

  test("end at a missing name, which an open can create", () => {
    const { fs, guest, link, ask } = setup()
    fs.mkdirp("/sub")
    twoLongLinks(link, "sub/new")
    expect(ask("a")).toEqual({ probe: false, stat: -ENOENT, open: -ENOENT })
    expect(guest.write("a", "made")).toBe(-0)
    expect(guest.contents("sub/new")).toBe("made")
    link("/gone", `${AROUND}missing/new`)
    expect(ask("gone")).toEqual({ probe: false, stat: -ENOENT, open: -ENOENT })
    expect(guest.open("gone", true, O_CREAT)).toBe(-ENOENT)
  })

  test("reach places no single pathname could", () => {
    const { fs, guest, link, ask } = setup()
    const half = Array.from({ length: 10 }, () => D).join("/")
    fs.mkdirp(`/${half}`)
    fs.mkdirp("/sub")
    link("/half", half)
    const below = guest.open("half", true, O_DIRECTORY)
    const names = half.split("/")
    for (let depth = 1; depth <= names.length; depth++) {
      expect(guest.mkdir(names.slice(0, depth).join("/"), below)).toBe(0)
    }
    // Links that climb first, so they lead nowhere from the directory they are in alone.
    link("/sub/deep", `../half/${half}`)
    link("/sub/name", `../half/${half}/name`)
    expect(guest.stat("sub/deep", true)).toBe(DIRECTORY)
    expect(ask("sub/name")).toEqual({ probe: false, stat: -ENOENT, open: -ENOENT })
    expect(guest.write("sub/name", "text")).toBe(-0)
    expect(ask("sub/name")).toEqual({ probe: true, stat: FILE, open: "text" })
    for (const path of ["/sub/name", "/sub/deep"]) {
      const node = fs.resolveAbsolute(path).node!
      expect(fs.setMode(node, 0o700)).toBe(0)
      expect(fs.setTimes(node, 5n, 6n)).toBe(0)
      expect(fs.stat(fs.resolveAbsolute(path).node!)).toMatchObject({ mode: 0o700, mtime: 6n })
    }
  })

  test("stay inside a directory that confines them", () => {
    const { fs, link } = setup()
    fs.writeFile(`/box/${D}/keep`, "")
    fs.writeFile("/box/file", "text")
    fs.writeFile("/outside", "text")
    link("/box/a", `${AROUND}b`)
    link("/box/b", `${AROUND}file`)
    link("/box/out", `${AROUND}../outside`)
    link("/box/root", "/outside")
    const box = fs.resolveAbsolute("/box").node!
    expect(fs.resolve(box, "a")).toMatchObject({ name: "file", trailingSlash: false })
    expect(fs.resolve(box, "out")).toBe(EPERM)
    expect(fs.resolve(box, "root")).toBe(EPERM)
  })
})

test("a landing is reached from a directory below one the caller may not search", () => {
  const { fs, guest, link } = setup()
  fs.writeFile("/shut/open/file", "text")
  fs.mkdirp("/shut/open/in")
  link("/shut/open/in/up", "../in/../file")
  link("/shut/open/in/new", "../made")
  const fd = guest.open("shut/open/in", true, O_DIRECTORY)
  const shut = fs.resolveAbsolute("/shut").node!
  expect(fs.setMode(shut, 0)).toBe(0)
  expect(() => fs.resolveAbsolute("/shut/open/file")).toThrow("errno 2")
  expect(guest.contents("up", fd)).toBe("text")
  const made = guest.open("new", true, O_CREAT, fd)
  expect(made).toBeGreaterThan(0)
  expect(fs.setMode(shut, 0o755)).toBe(0)
  expect(guest.stat("shut/open/made", true)).toBe(FILE)
})

test("a link that asks for a directory does not get a served file through another link", () => {
  const { fs, link, ask } = setup()
  link("/a", "b/")
  link("/b", "etc/hosts")
  const refused = { probe: false, stat: -ENOTDIR, open: -ENOTDIR }
  expect(ask("a")).toEqual(refused)
  fs.mkdirp("/etc")
  expect(ask("a")).toEqual(refused)
})

test("the limits on one pathname and on the number of links stay", () => {
  const { fs, guest, link, ask } = setup()
  fs.writeFile("/file", "text")
  for (let hop = 0; hop < 41; hop++)
    link(`/hop${hop}`, AROUND + (hop < 40 ? `hop${hop + 1}` : "file"))
  expect(ask("hop1")).toEqual({ probe: true, stat: FILE, open: "text" })
  expect(ask("hop0")).toEqual({ probe: false, stat: -ELOOP, open: -ELOOP })
  link("/name", "n".repeat(256))
  expect(ask("name")).toEqual({ probe: false, stat: -ENAMETOOLONG, open: -ENAMETOOLONG })
  expect(guest.stat(`${"./".repeat(2048)}file`, true)).toBe(-ENAMETOOLONG)
})

test("a chain of links costs the same requests however long it is", () => {
  const cost = (links: number) => {
    const { fs, guest, link } = setup()
    fs.writeFile("/file", "text")
    for (let hop = 1; hop <= links; hop++) link(`/hop${hop}`, hop > 1 ? `hop${hop - 1}` : "file")
    requests = 0
    expect(guest.stat(`hop${links}`, true)).toBe(FILE)
    return requests
  }
  expect(cost(1)).toBe(3)
  expect(cost(40)).toBe(3)
})

test("a landing is spelled with the names the walk went through and no links", async () => {
  const { engine, root } = await watchedEngine()
  await root.mkdir("a/b/c", { recursive: true })
  for (const [target, name] of [
    ["a/b", "near"],
    ["/a/b/", "far"],
    ["../../../up/down", "a/b/climb"],
    ["/usr/share/zoneinfo/Asia", "zones"],
  ] as const) {
    await root.symlink(target, name)
  }
  const cwd = await engine.retainDirectory(encodePathBytes("/a/b"))
  const ask = (path: string) =>
    landingAt(engine, encodePathBytes(path), { caller: ROOT_CALLER, cwd, rooted: true })
  const landing = async (path: string) => decodePathBytes((await ask(path)).landing)
  expect(await landing("/near/c/../new")).toBe("/a/b/new")
  expect(await landing("/far")).toBe("/a/b/")
  expect(await landing("c/..")).toBe(".")
  expect(await landing("/near/../..")).toBe("/.")
  expect(await landing("../b/../../../../near/c")).toBe("../../a/b/c")
  await root.mkdir("up")
  expect(await landing("climb")).toBe("../../up/down")
  // With no `/usr/share` in the volume the names of the served directory count as walked too.
  expect(await landing("/zones/Tokyo")).toBe("/usr/share/zoneinfo/Asia/Tokyo")
  // The namespace epoch covers changes to stored files only.
  expect((await ask("/zones/Tokyo")).cacheable).toBe(false)
  expect((await ask("/near")).cacheable).toBe(true)
  await root.mkdir("usr/share", { recursive: true })
  expect(await landing("../../usr/share/zoneinfo/../../../zones")).toBe("/usr/share/zoneinfo/Asia")
  expect(await landing("../../usr/share/zoneinfo/../none")).toBe("../../usr/share/none")
  await engine.releaseRetainedDirectory(cwd)
  await root.close()
})

test("where a link lands is asked again only after the tree changed", () => {
  const { fs, guest, link } = setup()
  fs.writeFile("/file", "text")
  fs.writeFile("/other", "other text")
  link("/link", "file")
  expect(guest.stat("link", true)).toBe(FILE)
  requests = 0
  expect(guest.stat("link", true)).toBe(FILE)
  expect(requests).toBe(0)
  expect(guest.unlink("link")).toBe(0)
  link("/link", "other")
  expect(guest.contents("link")).toBe("other text")
})

test("a link to a terminal still names that terminal", () => {
  const { fs, link } = setup({ ttyTable: allocateTtyTable() })
  link("/tty", "dev/tty")
  link("/link", "tty")
  const direct = fs.stat(fs.resolveAbsolute("/dev/tty").node!).ttyDevice
  expect(direct).toBeDefined()
  expect(fs.stat(fs.resolveAbsolute("/link").node!).ttyDevice).toEqual(direct)
})
