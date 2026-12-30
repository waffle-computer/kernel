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

/// A relative range needs the host, and the calling thread has kept the mounted file.
/// Other successful replies say whether there is a conflicting lock (0 or 1).
pub const KEPT_FOR_RANGE: u32 = 2;
