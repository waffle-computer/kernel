//! What a program can ask about locks on files.

crate::numbered! { LockAsk
    // Which lock is in the way.
    Get = 0,
    Set = 1,
    // The same, and to wait until nothing is in the way.
    SetWait = 2,
}
/// How many of these there are. `fd_lock` has them for the locks of a process, and behind those once more for the locks of an open
/// file.
pub const ASKS: i32 = 3;

/// How long the answer to `Get` is: the mode and the process, the first byte, and how many.
pub const RECORD_BYTES: u32 = 24;
