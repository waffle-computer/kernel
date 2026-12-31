//! Moments and lengths of time. They are apart, so that nobody takes one for the other.

/// A moment in milliseconds since 1970, on the clock of the times in the tables: `performance.timeOrigin` and `performance.now()`
/// of any Worker. It goes on evenly when somebody sets the clock of the computer. The times of files are on that other one.
#[derive(Clone, Copy, PartialEq, PartialOrd)]
#[repr(transparent)]
pub struct Moment(pub f64);
impl Moment {
    #[inline(always)]
    pub fn since(self, earlier: Moment) -> Milliseconds {
        Milliseconds(self.0 - earlier.0)
    }
    #[inline(always)]
    pub fn after(self, time: Milliseconds) -> Moment {
        Moment(self.0 + time.0)
    }
}
/// A length of time.
#[derive(Clone, Copy, PartialEq, PartialOrd)]
#[repr(transparent)]
pub struct Milliseconds(pub f64);
crate::stored_as! {
    Moment: f64, Moment, |moment: Moment| moment.0;
    Milliseconds: f64, Milliseconds, |time: Milliseconds| time.0;
}

/// What becomes of a call that waits when a signal handler has run.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Handled {
    /// It is made again when the handler has `SA_RESTART`, and ends with `EINTR` otherwise.
    Restarts,
    /// It ends with `EINTR`.
    Ends,
    /// It goes on, and the handler runs when the call is over, as after a wait for the disk on Linux. Only while the page brings a file
    /// does it run at once.
    GoesOn,
}
/// How long a call waits at most, because its open file says so and not the program that calls.
#[derive(Clone, Copy)]
pub struct Limit {
    /// From when it begins to wait. What the file says later is for later calls.
    pub time: Milliseconds,
    /// A handler may end such a call where it would not end one without a limit.
    pub handled: Handled,
}
