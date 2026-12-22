import { describe, expect, test } from "bun:test"
import { NodeKinds } from "../../../core/node-kinds.js"
import { Errno } from "../../../vfs/errno.js"
import { MutationKind } from "../../../vfs/types.js"
import { DiskFaultKind } from "./oracle/disk-steps.js"
import { nameOf } from "./oracle/harness.js"
import { DiskHistory } from "./oracle/history.js"
import { OperationKind, type DiskOperation } from "./oracle/operations.js"
import { PageLedger, PageProperty } from "./page-ledger.js"
import { PageRequestKind, type PageRequest } from "./page-requests.js"

const ROOT = 1n
const FILE = 2n
const BYTES = new Uint8Array(300).fill(1)
const OWNER = { uid: 0, gid: 0 }

const save = (path: string, isDurable = false): PageRequest => ({
  kind: PageRequestKind.REPLACE_FILE,
  path,
  bytes: BYTES,
  operation: `save ${path}`,
  isDurable,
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

  ask(request: PageRequest) {
    return this.ledger.ask(request)
  }

  /** The file "a", saved as the page asked. */
  static withFile(): TestLedger {
    const ledger = new TestLedger()
    const asked = ledger.ask(save("a"))
    ledger.change(install("a"), FILE)
    asked.done({})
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
    ledger.ask(save("a")).done({})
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
    ledger.change(replace("a", "again"), FILE)
    first.done({})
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
    ledger.history.diskEvents.onRootFailed!()
    asked.refused(Errno.ENOENT, "missing")
    expect(ledger.broken).toEqual([])
    ledger.ask(making).refused(Errno.ENOENT, "missing")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
  })

  test("what was not saved is gone only when the disk lost a root", () => {
    const ledger = TestLedger.withFile()
    ledger.ask(read).refused(Errno.ENOENT, "missing")
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
    ledger.history.diskEvents.onRootFailed!()
    ledger.ask(read).refused(Errno.ENOENT, "missing")
    ledger.ask(read).done({ value: BYTES })
    expect(ledger.broken).toEqual([PageProperty.ANSWERS])
  })
})

describe("page.sync-coverage", () => {
  const sync = { kind: PageRequestKind.SYNC } as const

  test("a sync covers what was answered before it", () => {
    const ledger = TestLedger.withFile()
    ledger.ask(sync).done({ receipt: { commit: 1n, throughMutation: 1n } })
    expect(ledger.broken).toEqual([])
    ledger.ask(sync).done({ receipt: { commit: 1n, throughMutation: 0n } })
    expect(ledger.broken).toEqual([PageProperty.SYNC_COVERAGE])
  })

  test("a sync without a receipt", () => {
    const ledger = TestLedger.withFile()
    ledger.ask(sync).done({})
    expect(ledger.broken).toEqual([PageProperty.SYNC_COVERAGE])
  })

  test("a durable save covers its own change, and is never merely visible", () => {
    const ledger = new TestLedger()
    const saves = ["a", "b", "c"].map((path) => ledger.ask(save(path, true)))
    const changes = ["a", "b", "c"].map((name) => ledger.change(install(name)))
    saves[0]!.done({ receipt: { commit: 1n, throughMutation: changes[0]! } })
    expect(ledger.broken).toEqual([])
    saves[1]!.done({ receipt: { commit: 1n, throughMutation: changes[0]! } })
    expect(ledger.broken).toEqual([PageProperty.SYNC_COVERAGE])
    saves[2]!.done({})
    expect(ledger.broken).toEqual([PageProperty.SYNC_COVERAGE, PageProperty.SYNC_COVERAGE])
  })
})
