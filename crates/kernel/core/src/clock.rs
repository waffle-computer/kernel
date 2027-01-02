//! The clock that nobody can set, as all threads and processes see it.
//!
//! Each Worker has a clock of its own, and has found out how far it is from the page's, to within some microseconds. So a thread could read a
//! time, hand it to a thread of another Worker, and that one could read an earlier time. Linux promises that this never happens, neither
//! between threads nor between processes.
//!
//! So the tables have the latest moment that anybody was told, and each look at the clock raises it before it answers. What a look answers
//! is in the tables by then, and every look that begins later finds it there. Two looks may answer the same.
//!
//! A Worker that is ahead has to write too. If only those wrote that are behind, a second one could not know what it has to catch up with.
//!
//! A length of time begins at the moment that programs are told, because they measure from there. Whether a wait is over, the Worker's
//! own clock says: that one is never ahead of what is told, so what a program reads after a wait is never too early.
//!
//! The wall clock is another one, and goes on as if no other Worker were there. So nothing that waits for a moment of it may look at
//! what is told.
//!
//! Programs behind a lane are left out. Their Worker has JavaScript that nobody trusts, so it doesn't get the tables, and with them it
//! could set everybody's clock. Each has only one thread, which reads one clock.
use abi::times::Moment;
use ground::host;
use ground::lock::Outside;
use ground::tables::global;

/// One look at the clock.
#[derive(Clone, Copy)]
pub struct Look {
    /// What the clock of this Worker says. A moment of the wall clock in the tables is to be compared with this.
    pub own: Moment,
    /// What programs are told, which is never before that.
    pub told: Moment,
}
#[inline(always)]
pub fn look(outside: &Outside) -> Look {
    let own = host::moment(outside);
    Look {
        own,
        told: tell(own),
    }
}
#[inline(always)]
pub fn told(outside: &Outside) -> Moment {
    look(outside).told
}
/// `own` is what the clock of this Worker says. Answers what the caller is told.
#[unsafe(no_mangle)]
pub extern "C" fn tell(own: Moment) -> Moment {
    // No lock: the word only grows, and whoever raises it does so in one step.
    global::told().without_lock().raise(own)
}
