//! What only JavaScript can do for a call. The errnos are 0 when there is none.
use crate::waits::Handled;
use abi::times::Moment;
use abi::{Failure, Seen};

// SAFETY: JavaScript offers functions with these types. They take numbers, and look at every address themselves.
#[link(wasm_import_module = "host")]
unsafe extern "C" {
    #[link_name = "wait"]
    safe fn wait_and_restart(seen: Seen, until: f64, is_for_child: bool, is_again: bool) -> i32;
    #[link_name = "wait_once"]
    safe fn wait_and_end(seen: Seen, until: f64, is_for_child: bool, is_again: bool) -> i32;
    #[link_name = "wait_on"]
    safe fn wait_and_go_on(seen: Seen, until: f64, is_for_child: bool, is_again: bool) -> i32;
    #[cfg(not(feature = "lane"))]
    pub safe fn transfer(fd: i32, at: u32, left: u32, how: u32, socket: bool) -> i32;
    #[cfg(not(feature = "lane"))]
    pub safe fn wait_again(seen: Seen, until: f64);
    /// Refill the turn budget without suspending a second Wasm stack. True when the promise should yield.
    #[cfg(not(feature = "lane"))]
    pub safe fn renew() -> bool;
    #[link_name = "called"]
    safe fn run_due_handlers() -> i32;
    /// A lane runs a handler before changing its mask, then restores the room on the waiting stack.
    #[cfg(feature = "lane")]
    pub safe fn before_mask() -> i32;
    /// The clock of all time limits, in milliseconds.
    pub safe fn now() -> f64;
    /// A moment of the clock that all Workers share, on the clock of `now`.
    pub safe fn of_shared(moment: Moment) -> f64;
    /// Milliseconds since 1970 on the clock of `now`, as far as anybody can know it today: the computer's clock can be set.
    pub safe fn of_wall(moment: f64) -> f64;
    /// Whether the caller can sleep. The page cannot: there, a wait and `wait_for_lock` end the call at once.
    pub safe fn may_sleep() -> bool;
    /// Wait until the lock was free once, and repair what an earlier call left. It does not return to a Worker that was told
    /// to stop.
    pub safe fn wait_for_lock();
    /// So many bytes are moved. Look at the clock when the budget is used up, and let others run when it is their turn. It does
    /// not return to a program that has ended.
    pub safe fn pause(bytes: u32) -> i32;
    /// The part of a file that the last call needs, or 0 when the disk has to bring something, or -1 when `mapping_resize` has to get
    /// the length of the file ready, also after a call that was done with a part. See `homes`. This and the next three
    /// leave what is on the stage, but for the bytes that a read gets.
    pub safe fn file_need(caller: u32) -> u32;
    /// Takes that part if it can do so at once. 0 when this Worker has it now, -1 when the call has to wait, or an errno.
    pub safe fn file_take(caller: u32, part: u32) -> i32;
    /// Waits as `wait_on` until it is worth to make the call again, and takes nothing. The errno, or 0.
    pub safe fn file_wait(caller: u32, part: u32) -> i32;
    /// The call that was made with the part has answered this. Copies what it said, into the home when `changes` is 1, and gives the
    /// part back.
    pub safe fn file_finish(caller: u32, part: u32, answer: i32, changes: i32);
    /// The kernel's module cannot let go of the open file that this call kept.
    pub safe fn let_go();
    /// The caller has set the alarm of its process, or stopped it.
    pub safe fn alarm_is_set();
    /// The program has taken this signal, and runs its handler next.
    pub safe fn handles(signal: i32);
    #[link_name = "broken_pipe"]
    safe fn tell_broken_pipe() -> i32;
    /// A call on a stack of its own is over, with this result. JavaScript takes what it has told the program out of the room now,
    /// because the next call uses the same room.
    #[cfg(feature = "lane")]
    pub safe fn over(result: i32);
    /// See `again`. Whether this try can't wait, so that another one follows.
    #[cfg(feature = "lane")]
    pub safe fn hands_on(done: u32) -> bool;
    /// What the try before this one has handed on, or 0. It says so once.
    #[cfg(feature = "lane")]
    pub safe fn done_before() -> u32;
    /// The call with `fd` that is made next has moved so many bytes already. It goes on in the open file that this call kept.
    pub safe fn progress(bytes: u32, fd: i32);
    /// The call with paths that is made next has waited already. It goes on from the directories that this one has kept for the
    /// descriptors `from` and `to`, or `start::AT_CWD`.
    pub safe fn go_on_from(from: i32, to: i32);
}
/// Wait until the caller's wake word is no longer `seen` or the clock says `until`, and run the signal handlers that are due. Then
/// the call is made again, or it ends with an errno. This does not return to a program that has ended. `is_again` says that this
/// call has waited before.
#[inline(always)]
pub fn wait(
    seen: Seen,
    until: f64,
    is_for_child: bool,
    is_again: bool,
    handled: Handled,
) -> Result<(), Failure> {
    Failure::from_wait(match handled {
        Handled::Restarts => wait_and_restart(seen, until, is_for_child, is_again),
        Handled::Ends => wait_and_end(seen, until, is_for_child, is_again),
        Handled::GoesOn => wait_and_go_on(seen, until, is_for_child, is_again),
    })
}
/// Runs the signal handlers that are due. A program that is stopped goes on after this when it is continued, and one that has ended
/// does not. `returns` in `turns.rs` calls it at the end of every call, and besides that only `signals.rs` before a call that would
/// hold signals back.
#[inline(always)]
pub fn run_handlers() -> i32 {
    run_due_handlers()
}
/// Nobody can read what the caller writes. The errno, once its handler has run.
#[inline(always)]
pub fn broken_pipe() -> Result<(), Failure> {
    Failure::from_wait(tell_broken_pipe())
}
