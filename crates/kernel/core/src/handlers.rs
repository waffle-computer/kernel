//! What a process does with each signal, for all of its threads: `signal` and `sigaction`.
use crate::calls::{Caller, begin};
use crate::signals::{DISCARDED, UNCATCHABLE, forget, settle_all};
use abi::layout::{Disposition, Errno, signal_mode};
use abi::{Answer, Numbered, Refusal};
use ground::lock::{self, Outside};
use ground::tables::processes::{Signal, SignalSet};
use ground::word::Named;

/// `mode` is what the program gave.
#[unsafe(no_mangle)]
pub extern "C" fn dispose(caller: u32, signal: i32, mode: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let Some(how) = Disposition::from_number(mode & signal_mode::MASK) else {
        return Refusal::Errno(Errno::EINVAL).into();
    };
    dispose_of(&mut outside, me, signal, how, mode & !signal_mode::MASK).into()
}
#[inline(always)]
fn dispose_of(
    outside: &mut Outside,
    me: Caller,
    signal: i32,
    how: Disposition,
    child_flags: i32,
) -> Result<(), Refusal> {
    let signal = Signal::from_word(signal)
        .filter(|&signal| !UNCATCHABLE.has(signal))
        .ok_or(Errno::EINVAL)?;
    let only = SignalSet::of(signal);
    lock::with(outside, me.worker, |locked| {
        let row = me.process;
        let others = (
            row.caught().get().without(only),
            row.ignored().get().without(only),
        );
        let (caught, ignored) = match how {
            Disposition::Default => others,
            Disposition::Ignore => (others.0, others.1.and(only)),
            Disposition::Handle => (others.0.and(only), others.1),
        };
        locked.set(row.caught(), caught);
        locked.set(row.ignored(), ignored);
        if signal == Signal::CHLD {
            locked.set(
                row.no_child_wait(),
                child_flags & signal_mode::NO_CHILD_WAIT != 0,
            );
            locked.set(
                row.no_child_stop(),
                child_flags & signal_mode::NO_CHILD_STOP != 0,
            );
        }
        let home = me.thread.home().get();
        // As on Linux: what does nothing from now on doesn't wait any longer, even where a thread holds it back.
        if ignored.and(DISCARDED.without(caught)).has(signal) {
            forget(locked, home, only);
        }
        // What waited for a handler may have none now.
        settle_all(locked, home);
        Ok(())
    })
}
/// What it does with `signal` now.
#[unsafe(no_mangle)]
pub extern "C" fn disposition(caller: u32, signal: i32) -> Answer {
    let row = Caller::of(caller).process;
    let has = |signals: SignalSet| Signal::from_word(signal).is_some_and(|one| signals.has(one));
    let how = if has(row.caught().get()) {
        Disposition::Handle
    } else if has(row.ignored().get()) {
        Disposition::Ignore
    } else {
        Disposition::Default
    };
    Ok(how).into()
}
