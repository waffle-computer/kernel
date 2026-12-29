import { expect, test } from "bun:test"
import { holderAmong, RetentionProbe } from "../../precise-retainers.ts"
import { bootWith } from "../check.ts"
import { sceneOf } from "../scene.ts"
import { sh } from "./driver.ts"
import { build } from "./module.ts"

const PATH = "/tmp/checked"
const SOURCE = build({ functions: [{ code: [], export: "_start" }], pages: 1 })
const MORE_FILES = 64

test("checking reused instances lets go of an evicted file program", async () => {
  let key = ""
  const host = await bootWith([], () => "", undefined, {
    checked: true,
    shareFile: (file) => void (key = file.key),
  })
  try {
    const { root } = await sceneOf(host)
    root.put(PATH, SOURCE, 0o755)
    await host.compileAhead(PATH)
    expect(key).not.toBe("")
    const probe = new RetentionProbe(host.programs.settledIn(key)!)
    for (let run = 0; run < 2; run++)
      expect(await sh(host, "", { argv: [PATH], cwd: "/" })).toMatchObject({ status: 0, err: "" })
    expect(host.slots.counts.checked).toBeGreaterThan(0)
    host.slots.makeRoom()
    for (let i = 0; i < MORE_FILES; i++) host.programs.in(`other-${i}`)
    expect(host.programs.settledIn(key)).toBeUndefined()
    expect(await holderAmong([probe])).toBeUndefined()
  } finally {
    host.stop()
  }
})
