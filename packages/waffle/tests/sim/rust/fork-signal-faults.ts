/** Faults in what a child gets of the signals that come while it is made. */
import { fault } from "../lock/changes.ts"
import { ForkProperty } from "../parts/fork-signals/rules.ts"
import { Crate } from "./crates.ts"

const { PROCESSES, SIGNALS, SPAWNS } = Crate
const { CHILD, GOES_ON } = ForkProperty
const forks = `        let slot = make_child(locked, me)?;
        crate::mappings::fork::inherit(locked, me, slot)?;
        be_born(Some(me.slot), slot, now);
        Ok::<Slot, Refusal>(slot)
    })
    .into()
`
const call = `    lock::with(&mut outside, me.worker, |locked| {
        // Its memory is not its own, so nobody can copy it.
        if group_of(me.process).is_some() {
            return Err(Errno::ENOSYS.into());
        }
`
export const forkSignalFaults = [
  // It decides with what it has seen before it had the lock.
  fault(
    "looked-for-signals-before-the-lock",
    CHILD,
    PROCESSES,
    call + forks,
    `    let (shared, meanwhile) = (me.process.shared(), me.thread.meanwhile());
    let seen = (shared.load(), meanwhile.load());
${call}        let since = (shared.get(), meanwhile.get());
        locked.set(shared, seen.0);
        locked.set(meanwhile, seen.1);
        let made = make_child(locked, me);
        locked.set(shared, since.0);
        locked.set(meanwhile, since.1);
        let slot = made?;
        crate::mappings::fork::inherit(locked, me, slot)?;
        be_born(Some(me.slot), slot, now);
        Ok::<Slot, Refusal>(slot)
    })
    .into()
`,
  ),
  fault("child-of-one-that-will-end", CHILD, PROCESSES, "will_end(caller)", "false"),
  fault(
    "child-not-told-of-the-signals-of-its-group",
    CHILD,
    PROCESSES,
    "me.fill(new.field(Process::shared), for_child(caller));",
    "",
  ),
  fault(
    "child-told-of-a-signal-for-its-parent",
    CHILD,
    PROCESSES,
    "me.fill(new.field(Process::shared), for_child(caller));",
    "me.fill_from(new.field(Process::shared), from.shared());",
  ),
  fault(
    "what-comes-before-that-part-forgotten",
    CHILD,
    SIGNALS,
    "word.get().within(counts)",
    "SignalSet::NONE",
  ),
  fault(
    "stopped-with-a-group-that-it-has-left",
    GOES_ON,
    SPAWNS,
    "drop(locked, child.shared(), STOPS);",
    "",
  ),
]
