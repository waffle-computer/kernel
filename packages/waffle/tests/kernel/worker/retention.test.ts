import { expect } from "bun:test"
import { collectGarbage } from "../../collect-garbage.ts"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { sh } from "./driver.ts"
import { build } from "./module.ts"

const PATH = "/tmp/checked"
const SOURCE = build({ functions: [{ code: [], export: "_start" }], pages: 1 })
const MORE_FILES = 64

testReleased("checking reused instances lets go of an evicted file program", async () => {
  let key = ""
  const host = await bootReleased({
    checked: true,
    shareFile: (file) => void (key = file.key),
  })
  try {
    const { root } = await sceneOf(host)
    root.put(PATH, SOURCE, 0o755)
    await host.compileAhead(PATH)
    expect(key).not.toBe("")
    const probe = new WeakRef(host.programs.settledIn(key)!)
    expect(await sh(host, `${PATH} && ${PATH}`)).toMatchObject({ status: 0, err: "" })
    expect(host.slots.counts.checked).toBeGreaterThan(0)
    host.slots.makeRoom()
    for (let i = 0; i < MORE_FILES; i++) host.programs.in(`other-${i}`)
    expect(host.programs.settledIn(key)).toBeUndefined()
    expect(await collectGarbage(() => probe.deref() === undefined)).toBe(true)
  } finally {
    host.stop()
  }
})
