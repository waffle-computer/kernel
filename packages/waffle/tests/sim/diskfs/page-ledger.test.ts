import { describe, expect, test } from "bun:test"
import { NodeKinds } from "../../../core/node-kinds.js"
import { Errno } from "../../../vfs/errno.js"
import { Durability, type DurableReceipt } from "../../../vfs/public/types.js"
import { MutationKind } from "../../../vfs/types.js"
import { DiskFaultKind } from "./oracle/disk-steps.js"
import { nameOf } from "./oracle/harness.js"
import { DiskHistory } from "./oracle/history.js"
import { OperationKind, type DiskOperation } from "./oracle/operations.js"
import { DiskProperty } from "./oracle/properties.js"
import { PageLedger, PageProperty } from "./page-ledger.js"
import { PageRequestKind, type PageAnswer, type PageRequest } from "./page-requests.js"

const ROOT = 1n
const FILE = 2n
const BYTES = new Uint8Array(300).fill(1)
const OWNER = { uid: 0, gid: 0 }
const VERSION = {} as DurableReceipt["version"]

/** What the kernel says of a save, or of a sync when no path is given. */
const receipt = (commit: bigint, throughMutation: bigint, path?: string): PageAnswer["receipt"] => {
  const given = { kind: "durable", volume: "volume", commit, throughMutation } as const
  if (path === undefined) return given
  const effect: DurableReceipt["effect"] = "published"
  return {
    ...given,
    effect,
    operation: `save ${path}` as DurableReceipt["operation"],
    version: VERSION,
  }
}

const save = (path: string, isDurable = false): PageRequest => ({
  kind: PageRequestKind.REPLACE_FILE,
  path,
  bytes: BYTES,
  operation: `save ${path}`,
  isDurable,
})
/** What the kernel answers to a save. */
const visible = (mutation: bigint): PageAnswer => ({ mutation, durability: Durability.VISIBLE })
const durable = (mutation: bigint, proof: PageAnswer["receipt"]): PageAnswer => ({
  mutation,
  durability: Durability.DURABLE,
  version: VERSION,
  receipt: proof,
})
const install = (name: string, bytes = BYTES, mode = 0o644): DiskOperation => ({
  kind: OperationKind.INSTALL_FILE,
  parent: ROOT,
  name: nameOf(name),
  opId: `save ${name}`,
  bytes,
  mode,
  sealed: false,
  isConditional: false,
  ...OWNER,
})
const unlink = (name: string): DiskOperation => ({
  kind: OperationKind.MUTATION,
  tx: { kind: MutationKind.UNLINK, parent: ROOT, name: nameOf(name) },
})
const replace = (name: string, opId: string): DiskOperation => ({
  kind: OperationKind.REPLACE_CONTENT,
  parent: ROOT,
  name: nameOf(name),
  opId,
  bytes: BYTES,
  fill: false,
  isConditional: false,
})
const symlink = (target: string, name: string): DiskOperation => ({
  kind: OperationKind.MUTATION,
  tx: {
    kind: MutationKind.SYMLINK,
    parent: ROOT,
    name: nameOf(name),
    target: nameOf(target),
    ...OWNER,
  },
})
const directory = (name: string): DiskOperation => ({
  kind: OperationKind.MUTATION,
  tx: {
    kind: MutationKind.CREATE,
    parent: ROOT,
    name: nameOf(name),
    nodeKind: NodeKinds.DIRECTORY,
    mode: 0o755,
    exclusive: true,
    ...OWNER,
  },
})

/** A ledger whose volume does what the test says. */
class TestLedger {
  readonly history = new DiskHistory()
  readonly broken: PageProperty[] = []
  private readonly ledger = new PageLedger(this.history, (property, holds) => {
    if (!holds) this.broken.push(property)
  })
  private changes = 0n
  private inos = ROOT

  /** The volume answers `operation` as its next change. */
  change(operation: DiskOperation, ino = (this.inos += 1n)): bigint {
    const mutationSeq = (this.changes += 1n)
    this.history.answer(this.history.request(operation), { mutationSeq, ino })
    return mutationSeq
  }

  /** A root with every change so far reaches the disk. */
  land(commitSequence: bigint): void {
    this.history.diskEvents.onLanded!({ commitSequence, mutationSeq: this.changes })
  }

  ask(request: PageRequest) {
    return this.ledger.ask(request)
  }

  /** The file "a", saved as the page asked. */
  static withFile(): TestLedger {
    const ledger = new TestLedger()
    const asked = ledger.ask(save("a"))
    asked.done(visible(ledger.change(install("a"), FILE)))
    return ledger
  }
}

test("a request that changes the volume as it says is fine", () => {
  expect(TestLedger.withFile().broken).toEqual([])
})

describe("page.changes", () => {
  const WRONG: readonly (readonly [string, DiskOperation])[] = [
    ["bytes the page never sent", install("a", BYTES.subarray(1))],
    ["another name", install("b")],
    ["another mode", install("a", BYTES, 0o600)],
    ["another change", directory("a")],
  ]
  test.each(WRONG)("%s", (_, operation) => {
    const ledger = new TestLedger()
    ledger.ask(save("a"))
    ledger.change(operation)
    expect(ledger.broken).toEqual([PageProperty.CHANGES])
  })

  test("the page's bytes are those it had when it asked", () => {
    const ledger = new TestLedger()
    const bytes = new Uint8Array(BYTES)
    ledger.ask({ ...save("a"), bytes } as PageRequest)
    bytes.fill(2)
    ledger.change(install("a"))
    expect(ledger.broken).toEqual([])
  })

  test("the kernel writes to the page's bytes", () => {
    const ledger = new TestLedger()
    const bytes = new Uint8Array(BYTES)
    const asked = ledger.ask({ ...save("a"), bytes } as PageRequest)
    const mutation = ledger.change(install("a"))
    bytes.fill(2)
    asked.done(visible(mutation))
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
  })

  test("one request that is carried out twice", () => {
    const ledger = TestLedger.withFile()
    const request = { kind: PageRequestKind.MKDIR, path: "p", recursive: false } as const
    const asked = ledger.ask(request)
    const made = 3n
    ledger.change(directory("p"), made)
    const tx = { kind: MutationKind.RMDIR, parent: ROOT, name: nameOf("p") }
    ledger.change({ kind: OperationKind.MUTATION, tx }, made)
    ledger.change(directory("p"), made + 1n)
    asked.done({})
    // Nobody asked for the removal, and one of the two creations is too many.
    expect(ledger.broken).toEqual([PageProperty.CHANGES, PageProperty.CHANGES])
  })

  test("two requests that both claim the same change", () => {
    const ledger = TestLedger.withFile()
    const request = { kind: PageRequestKind.UNLINK, path: "a" } as const
    const asked = [ledger.ask(request), ledger.ask(request)] as const
    ledger.change(unlink("a"), FILE)
    asked[1].done({ value: true })
    asked[0].done({ value: true })
    expect(ledger.broken).toEqual([PageProperty.CHANGES])
  })

  test("equal requests may be served in any order", () => {
    const ledger = TestLedger.withFile()
    const request = { kind: PageRequestKind.UNLINK, path: "a" } as const
    const asked = [ledger.ask(request), ledger.ask(request)] as const
    ledger.change(unlink("a"), FILE)
    asked[1].done({ value: true })
    asked[0].done({ value: false })
    expect(ledger.broken).toEqual([])
  })
})

describe("page.answers", () => {
  const read = { kind: PageRequestKind.READ_FILE, path: "a" } as const

  test("a read gives what the file held at some moment since the request", () => {
    const ledger = TestLedger.withFile()
    const asked = [ledger.ask(read), ledger.ask(read), ledger.ask(read)] as const
    const removal = ledger.ask({ kind: PageRequestKind.UNLINK, path: "a" })
    ledger.change(unlink("a"), FILE)
    removal.done({ value: true })
    asked[0].done({ value: BYTES })
    asked[1].refused(Errno.ENOENT, "missing")
    expect(ledger.broken).toEqual([])
    asked[2].done({ value: BYTES.subarray(1) })
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
  })

  test("a success without its change", () => {
    const ledger = new TestLedger()
    ledger.ask(save("a")).done({ durability: Durability.VISIBLE })
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
  })

  test("a refusal that nothing on the volume explains", () => {
    const ledger = TestLedger.withFile()
    ledger.ask(read).refused(Errno.ENOENT, "missing")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
  })

  test("a repeated request is another one once its path leads elsewhere", () => {
    const ledger = TestLedger.withFile()
    const replacing = {
      kind: PageRequestKind.REPLACE_CONTENT,
      path: "a",
      bytes: BYTES,
      operation: "again",
      isDurable: false,
    } as const
    const first = ledger.ask(replacing)
    first.done(visible(ledger.change(replace("a", "again"), FILE)))
    const removal = ledger.ask({ kind: PageRequestKind.UNLINK, path: "a" })
    ledger.change(unlink("a"), FILE)
    removal.done({ value: true })
    const linking = ledger.ask({ kind: PageRequestKind.SYMLINK, target: "b", path: "a" })
    ledger.change(symlink("b", "a"), 3n)
    linking.done({})
    ledger.ask(replacing).refused(Errno.EINVAL, "conflict")
    ledger.ask({ ...replacing, operation: "new" }).refused(Errno.ENOENT, "missing")
    expect(ledger.broken).toEqual([])
    ledger.ask({ ...replacing, operation: "new" }).refused(Errno.EINVAL, "conflict")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
  })

  test("a refusal with the wrong error", () => {
    const ledger = new TestLedger()
    ledger.ask(read).refused(Errno.EEXIST, "exists")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
  })

  test("an I/O error needs a disk that failed", () => {
    const ledger = new TestLedger()
    ledger.ask({ kind: PageRequestKind.SYNC }).refused(Errno.EIO, "failed")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
    const asked = ledger.ask({ kind: PageRequestKind.SYNC })
    ledger.history.diskEvents.onFault!(DiskFaultKind.REFUSED)
    asked.refused(Errno.EIO, "failed")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
    ledger.ask({ kind: PageRequestKind.SYNC }).refused(Errno.EIO, "failed")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS, PageProperty.ANSWERS])
  })

  test("a name may vanish under a request when the volume goes back, but not later", () => {
    const ledger = TestLedger.withFile()
    const making = { kind: PageRequestKind.MKDIR, path: "p/q", recursive: true } as const
    const asked = ledger.ask(making)
    ledger.change(directory("p"))
    const sync = ledger.ask({ kind: PageRequestKind.SYNC })
    ledger.history.diskEvents.onRootFailed!()
    ledger.history.wentBack()
    asked.refused(Errno.ENOENT, "missing")
    expect(ledger.broken).toEqual([])
    ledger.ask(making).refused(Errno.ENOENT, "missing")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
    // It follows no path.
    sync.refused(Errno.ENOENT, "missing")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS, PageProperty.ANSWERS])
  })

  test("what was not saved is gone only when the disk lost a root", () => {
    const ledger = TestLedger.withFile()
    ledger.ask(read).refused(Errno.ENOENT, "missing")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
    const before = ledger.ask(read)
    ledger.history.diskEvents.onRootFailed!()
    ledger.history.wentBack()
    ledger.ask(read).refused(Errno.ENOENT, "missing")
    before.done({ value: BYTES })
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
    ledger.ask(read).done({ value: BYTES })
    expect(ledger.broken).toEqual([PageProperty.ANSWERS, PageProperty.ANSWERS])
  })

  test("a full disk is not the reason when the disk failed in another way", () => {
    const ledger = TestLedger.withFile()
    const asked = [Errno.EIO, Errno.ENOSPC, Errno.EROFS].map(
      (errno) => [ledger.ask({ kind: PageRequestKind.SYNC }), errno] as const,
    )
    ledger.history.diskEvents.onFault!(DiskFaultKind.REFUSED)
    for (const [sync, errno] of asked) sync.refused(errno, "failed")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS, PageProperty.ANSWERS])
  })

  test("a publication names the change it made", () => {
    const ledger = new TestLedger()
    const asked = ledger.ask(save("a"))
    const mutation = ledger.change(install("a"))
    asked.done(visible(mutation + 1n))
    expect(ledger.broken).toContain(PageProperty.ANSWERS)
  })
})

describe("page.sync-coverage", () => {
  const sync = { kind: PageRequestKind.SYNC } as const

  test("a sync covers what was answered before it", () => {
    const ledger = TestLedger.withFile()
    ledger.land(1n)
    ledger.ask(sync).done({ receipt: receipt(1n, 1n) })
    expect(ledger.broken).toEqual([])
    ledger.ask(sync).done({ receipt: receipt(0n, 0n) })
    expect(ledger.broken).toEqual([PageProperty.SYNC_COVERAGE])
    expect(ledger.history.violations).toEqual([])
  })

  test("a receipt whose commit does not reach as far as it says", () => {
    const ledger = TestLedger.withFile()
    ledger.land(1n)
    ledger.ask(sync).done({ receipt: receipt(0n, 1n) })
    ledger.ask(sync).done({ receipt: receipt(2n, 1n) })
    const broken = ledger.history.violations.map(({ property }) => property)
    expect(broken).toEqual([DiskProperty.SYNC_COVERAGE, DiskProperty.SYNC_COVERAGE])
  })

  test("a save says that it is as safe as another was asked to be", () => {
    for (const isDurable of [true, false]) {
      const ledger = new TestLedger()
      const asked = ledger.ask(save("a", isDurable))
      const mutation = ledger.change(install("a"))
      ledger.land(mutation)
      const proof = isDurable ? receipt(1n, 1n, "a") : undefined
      const durability = isDurable ? Durability.VISIBLE : Durability.DURABLE
      asked.done({ ...durable(mutation, proof), durability })
      expect(ledger.broken).toEqual([PageProperty.SYNC_COVERAGE])
    }
  })

  test("a sync without a receipt", () => {
    const ledger = TestLedger.withFile()
    ledger.ask(sync).done({})
    expect(ledger.broken).toEqual([PageProperty.SYNC_COVERAGE])
  })

  test("a durable save covers its own change, and is never merely visible", () => {
    const ledger = new TestLedger()
    const [first, second, third, last] = ["a", "b", "c", "d"].map((path) => {
      const asked = ledger.ask(save(path, true))
      const mutation = ledger.change(install(path))
      ledger.land(mutation)
      return { asked, mutation }
    })
    first!.asked.done(durable(1n, receipt(1n, 1n, "a")))
    expect(ledger.broken).toEqual([])
    second!.asked.done(durable(2n, receipt(1n, 1n, "b")))
    expect(ledger.broken).toEqual([PageProperty.SYNC_COVERAGE])
    third!.asked.done(durable(3n, undefined))
    expect(ledger.broken).toHaveLength(2)
    last!.asked.done(durable(4n, receipt(4n, 4n, "a")))
    expect(ledger.broken).toHaveLength(3)
    expect(new Set(ledger.broken)).toEqual(new Set([PageProperty.SYNC_COVERAGE]))
    expect(ledger.history.violations).toEqual([])
  })
})
