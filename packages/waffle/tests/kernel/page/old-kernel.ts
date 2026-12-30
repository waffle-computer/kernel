/** A kernel that compiles, has the right bridge and was built for other tables. */
import { BRIDGE_SECTION } from "../../../kernel/abi/module-shape.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { withSection } from "../../../scripts/kernel-module.ts"
import { compileWat } from "../../fixtures/compile-wat.ts"

const CURRENT = new URL(`../../../kernel/core/${CORE_FILE}`, import.meta.url)
/** No tables ever had this version. */
const OLD = '(module (func (export "version") (result i32) i32.const 0))'

export async function oldKernel(): Promise<Uint8Array<ArrayBuffer>> {
  const current = await WebAssembly.compile(await Bun.file(CURRENT).bytes())
  const [bridge] = WebAssembly.Module.customSections(current, BRIDGE_SECTION)
  return new Uint8Array(
    withSection(await compileWat("old", OLD), BRIDGE_SECTION, new Uint8Array(bridge!)),
  )
}
