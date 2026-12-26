/**
 * Faults in how the core in Rust keeps signals back. Those with the name of one in `parts/mask/faults.ts` do the same.
 * `slept-without-a-second-look` is missing, because the same code in TypeScript sleeps with both cores.
 */
import { ThreadProperty } from "../engine.ts"
import { fault } from "../lock/changes.ts"
import { MaskProperty } from "../parts/mask/rules.ts"
import { PartProperty } from "../parts/rules.ts"
import { Crate } from "./crates.ts"

const { CALLS, LOCK, MASKS, SIGNALS } = Crate
const { ARRIVES, FIRST, HELD } = MaskProperty

export const maskFaults = [
  fault("held-back-although-it-came-before", FIRST, MASKS, "old.within(next)", "next"),
  fault(
    "only-the-first-thread-looks-at-a-signal-for-all",
    ARRIVES,
    SIGNALS,
    "    settle_all(me, home);\n    if row.blocked().load().has(signal) {\n        wake_threads(me, home);\n    }\n",
    "    settle(me, row);\n    if row.blocked().load().has(signal) {\n        wake_threads(me, home);\n    }\n",
  ),
  fault(
    "let-in-and-left-waiting",
    ARRIVES,
    MASKS,
    "    me.set(row.blocked(), next);\n    settle(me, row);\n",
    "    me.set(row.blocked(), next);\n",
  ),
  fault(
    "signal-stays-after-its-handler",
    ARRIVES,
    MASKS,
    "    drop(locked, shared, SignalSet::of(signal));\n",
    "",
  ),
  fault(
    "let-in-without-a-look-for-signals",
    ARRIVES,
    MASKS,
    "holds_more && lock::is_taken() || uncovers(me, held)",
    "holds_more && lock::is_taken()",
  ),
  fault(
    "held-back-without-a-look-for-a-sender",
    HELD,
    MASKS,
    "    let holds_more = !next.without(old).is_empty();\n",
    "    let holds_more = false;\n",
  ),
  // The store and the look the other way round, as a compiler or a processor could have them.
  fault(
    "looked-for-a-sender-before-the-mask-changed",
    HELD,
    MASKS,
    "    if next == old {\n        return Ok(old);\n    }\n",
    `    if next == old {
        return Ok(old);
    }
    let is_sent = !next.without(old).is_empty() && lock::is_taken();
    mask.without_lock().store(next);
    if is_sent || uncovers(me, held) {
        mask.without_lock().store(old);
        return Err(Refusal::NotHere);
    }
    return Ok(old);
`,
  ),
  // Only a thread that is over may have such a mask.
  fault(
    "holds-back-what-nobody-can",
    PartProperty.TABLES,
    MASKS,
    "change.map_or(old, |change| mask_after(change, old, signals))",
    "change.map_or(old, |change| mask_after(change, old, signals).and(UNCATCHABLE))",
  ),
  // Then it goes on for ever if it computes and makes no call that waits.
  fault(
    "ended-by-a-signal-and-not-told",
    ThreadProperty.NO_ERROR,
    CALLS,
    "has_signal || thread.kill().get().is_some() || process.stopped().get().is_some()",
    "has_signal",
  ),
  fault(
    "called-before-the-word-changes",
    ThreadProperty.PROGRESS,
    LOCK,
    "    worker.row().wake().wake();\n",
    "    worker.row().wake().notify(u32::MAX);\n    worker.row().wake().add_one();\n",
  ),
]
