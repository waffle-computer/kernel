//! What a call has done when it is made a second time. Behind a lane a call is made without a stack of its own first, and one that has
//! to wait ends there. JavaScript then makes it again on a stack that can wait. If the first try has changed something by then, it
//! says so here, and the next one goes on behind that. For all other programs a call is made once, and this is nothing.
#[cfg(feature = "lane")]
use crate::{host, turns};

/// What the try before this one has done, once, as it said in [`hands_on`].
#[inline(always)]
pub fn done_before() -> Option<u32> {
    #[cfg(feature = "lane")]
    let done = if turns::is_apart() {
        host::done_before()
    } else {
        0
    };
    #[cfg(not(feature = "lane"))]
    let done = 0;
    if done == 0 { None } else { Some(done) }
}
/// Before the wait of a call that has done something, which is `done`, or 0 when the next try begins from the start. Whether this try
/// ends here, because it can't wait.
#[inline(always)]
pub fn hands_on(_done: u32) -> bool {
    #[cfg(feature = "lane")]
    let ends = host::hands_on(_done);
    #[cfg(not(feature = "lane"))]
    let ends = false;
    ends
}
