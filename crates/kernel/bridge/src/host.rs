//! What only JavaScript can do for a call. The errnos are 0 when there is none.
use abi::{Failure, Seen};

// SAFETY: JavaScript offers functions with these types. They take numbers, and look at every address themselves.
#[link(wasm_import_module = "host")]
unsafe extern "C" {
    #[link_name = "wait"]
    safe fn wait_until_changed(seen: Seen) -> i32;
    #[link_name = "wait_for_rest"]
    safe fn wait_until_rest(seen: Seen) -> i32;
    #[link_name = "wait_for_child"]
    safe fn wait_until_child(seen: Seen) -> i32;
    /// Wait until the lock was free once, and repair what an earlier call left. It does not return to a Worker that was told
    /// to stop.
    pub safe fn wait_for_lock();
    /// The kernel's module cannot let go of the open file that this call kept.
    pub safe fn let_go();
    #[link_name = "broken_pipe"]
    safe fn tell_broken_pipe() -> i32;
    /// The `read` or `write` with `fd` that is made next has moved so many bytes already. It goes on in the open file that this
    /// call kept.
    pub safe fn progress(bytes: u32, fd: i32);
}
/// Wait until the caller's wake word is no longer `seen`, and run the signal handlers that are due. Then the call is made again, or
/// it ends with an errno. This does not return to a program that has ended.
#[inline(always)]
pub fn wait(seen: Seen) -> Result<(), Failure> {
    Failure::from_wait(wait_until_changed(seen))
}
/// The same for a call that has done a part. It ends with that part when a handler has run, as on Linux.
#[inline(always)]
pub fn wait_for_rest(seen: Seen) -> Result<(), Failure> {
    Failure::from_wait(wait_until_rest(seen))
}
#[inline(always)]
pub fn wait_for_child(seen: Seen) -> Result<(), Failure> {
    Failure::from_wait(wait_until_child(seen))
}
/// Nobody can read what the caller writes. The errno, once its handler has run.
#[inline(always)]
pub fn broken_pipe() -> Result<(), Failure> {
    Failure::from_wait(tell_broken_pipe())
}
