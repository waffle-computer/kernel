import { afterEach, describe, expect, test } from "bun:test"
import { decodePathBytes, encodePathBytes } from "../core/path-bytes.js"
import { NodeKinds } from "../core/node-kinds.js"
import { encodeProbePayload } from "../vfs/wasi/errno-map.js"
import {
  landingAt,
  readlinkAt,
  statAtWithCacheability,
  StatAtResultKind,
} from "../vfs/engine-wasi-ops.js"
import type { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import type { RetainedDirRef } from "../vfs/engine-helpers.js"
import { normalizeLazyPath, type LazyPathLookup } from "../vfs/transport/kernel-lazy-paths.js"
import { OpenFlagBit, ProbeFlagBit, StatFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { namesAlongLinks } from "../vfs/shared/lazy-names.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { inProcessDispatcher } from "./fixtures/in-process-dispatcher.js"
import { watchedEngine } from "./fixtures/watched-volume.js"

const LAYOUTS = 400
const NAMES = ["a", "b", "c"]

const link = (target: string, left: number) => ({ target: encodePathBytes(target), left })

describe("namesAlongLinks", () => {
  test("starts with the path, then the name its final links spell, then the place", () => {
    // /lib -> usr/lib, /app/l -> /lib/x.so
    expect(namesAlongLinks("app/l", [link("/lib/x.so", 0), link("usr/lib", 1)])).toEqual([
      "app/l",
      "/lib/x.so",
      "/usr/lib/x.so",
    ])
  })

  test("keeps links to directories as they are written before a final link", () => {
    // /lib -> usr/lib, /usr/lib/l.so -> x.so
    expect(namesAlongLinks("/lib/l.so", [link("usr/lib", 1), link("x.so", 0)])).toEqual([
      "/lib/l.so",
      "/lib/x.so",
      "/usr/lib/x.so",
      "/usr/lib/l.so",
    ])
  })

  test("leaves a directory link whose target goes through another link", () => {
    // a -> b, b -> c, c/l -> x
    expect(namesAlongLinks("a/l", [link("b", 1), link("c", 1), link("x", 0)])).toEqual([
      "a/l",
      "a/x",
      "c/x",
      "b/l",
      "c/l",
    ])
  })

  test("is the path alone without links", () => {
    expect(namesAlongLinks("a/../b", [])).toEqual(["a/../b"])
  })
})

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0).toReversed()) await close()
})

function random(seed: number) {
  let state = seed
  return (below: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return (state >>> 8) % below
  }
}

/** A directory tree of a few names, with links that often lead to each other or to nothing. */
async function randomTree(seed: number) {
  const pick = random(seed)
  const path = (most: number) =>
    Array.from({ length: 1 + pick(most) }, () => NAMES[pick(NAMES.length)]!).join("/")
  const { engine, root } = await watchedEngine()
  for (let count = pick(4); count > 0; count--) {
    await root.mkdir(path(2)).catch(() => {})
  }
  for (let count = 1 + pick(5); count > 0; count--) {
    const start = ["", "", "", "/", "/a/", "../"][pick(6)]!
    const target = start + path(3) + (pick(8) === 0 ? "/" : "")
    await root.symlink(target, path(2)).catch(() => {})
  }
  const asked = path(3) + (pick(6) === 0 ? `/../${path(2)}` : "")
  return { engine, root, asked }
}

interface Walk {
  readonly engine: VfsEngine
  readonly cwd: RetainedDirRef | undefined
  readonly rooted: boolean
}

const failed = () => undefined

/** Where a guest that reads and follows each final link itself ends, if nothing is there. */
async function chase({ engine, ...walk }: Walk, asked: string): Promise<string | undefined> {
  let path = asked
  for (let links = 0; links <= 40; links++) {
    const raw = encodePathBytes(path)
    const options = { ...walk, caller: ROOT_CALLER }
    const found = await statAtWithCacheability(engine, raw, { ...options, follow: false }).catch(
      failed,
    )
    if (found?.kind === StatAtResultKind.ENOENT) return path
    if (found?.stat.kind !== NodeKinds.SYMLINK) return undefined
    const target = decodePathBytes((await readlinkAt(engine, raw, options)).target)
    path = target.startsWith("/") ? target : path.slice(0, path.lastIndexOf("/") + 1) + target
  }
  return undefined
}

async function landing({ engine, ...walk }: Walk, asked: string): Promise<string | undefined> {
  const options = { ...walk, caller: ROOT_CALLER }
  const place = await landingAt(engine, encodePathBytes(asked), options).catch(failed)
  return place && decodePathBytes(place.landing)
}

describe("a missing path on random trees of links", () => {
  for (const start of ["/", "/a"]) {
    test(`is loaded by each of its names once, from ${start}`, async () => {
      let checked = 0
      for (let seed = 1; seed <= LAYOUTS; seed++) {
        const { engine, root, asked } = await randomTree(seed)
        await root.mkdir("a").catch(() => {})
        const names: string[] = []
        const lazyPaths: LazyPathLookup = {
          epoch: 1,
          isEmpty: false,
          match: (path) => ({ registrationId: 1, path }),
          materialize: async ({ path }) => {
            names.push(path)
          },
        }
        const { client, close } = inProcessDispatcher(engine, lazyPaths, () => root.close())
        cleanups.push(close)
        const opened = await client.invokeAsync(
          VfsOpcode.OPENAT,
          OpenFlagBit.READ | OpenFlagBit.DIRECTORY | OpenFlagBit.NOFOLLOW | OpenFlagBit.ROOTED,
          -1n,
          0n,
          0n,
          encodePathBytes(start),
        )
        names.length = 0
        // `a` may be a link here, which the guest's directory never is.
        if (opened.errno !== 0) continue
        const rooted = start === "/"
        const stat = await engine.statPath(start)
        const cwd = { mountId: engine.rootMountIdentity().mountId, dirIno: stat.ino }
        const walk: Walk = { engine, cwd, rooted }
        const full = (name: string) =>
          normalizeLazyPath(name.startsWith("/") ? name : `${start}/${name}`)
        const inside = (name: string) => rooted || name === start || name.startsWith(`${start}/`)

        const last = await chase(walk, asked)
        const place = await landing(walk, asked)
        const flags = StatFlagBit.FOLLOW | (rooted ? StatFlagBit.ROOTED : 0)
        const raw = encodePathBytes(asked)
        const { errno } = await client.invokeAsync(
          VfsOpcode.STAT_AT,
          flags,
          opened.res,
          0n,
          0n,
          raw,
        )
        const byStat = names.splice(0)
        const probe = encodeProbePayload([asked])
        await client.invokeAsync(
          VfsOpcode.PROBE,
          rooted ? ProbeFlagBit.ROOTED : 0,
          opened.res,
          0n,
          0n,
          probe,
        )

        const context = { seed, asked, last, place, byStat }
        expect({ ...context, names }).toEqual({ ...context, names: byStat })
        expect(new Set(byStat).size).toBe(byStat.length)
        expect(byStat.filter((name) => !inside(name))).toEqual([])
        if (errno !== Errno.ENOENT) continue
        checked++
        const wanted = [last, place, asked].flatMap((name) =>
          name === undefined ? [] : [full(name)],
        )
        expect({
          ...context,
          missed: wanted.filter((name) => inside(name) && !byStat.includes(name)),
        }).toEqual({
          ...context,
          missed: [],
        })
        // Such a guest asks for these two, in this order. A last `/` has the kernel follow a link
        // itself, which hides that link from the chase.
        if (last === undefined || last.endsWith("/")) continue
        const asGuest = Array.from(new Set([full(asked), full(last)].filter(inside)))
        const first = byStat.slice(0, asGuest.length)
        expect({ ...context, first }).toEqual({ ...context, first: asGuest })
      }
      expect(checked).toBeGreaterThan(LAYOUTS / 4)
    })
  }
})
