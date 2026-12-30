//! Calls with a path that leads into a folder of the computer. The kernel stops there, and the import that was there before makes the
//! call. That one can find that the path leaves the folder again. Then it puts what is left of it where the kernel looks, and the call is
//! made here once more, from there on.
use crate::program::Path;
use crate::turns::{Call, Done, finish, missed, returns, turns};
use abi::Refusal;
use abi::layout::{Errno, goes_on};

/// Which paths of a call go on where they have left the folder.
#[derive(Clone, Copy)]
pub struct Led(i32);
impl Led {
    const NOWHERE: Led = Led(0);
    /// Nothing for the result of a call that is over.
    #[inline(always)]
    pub fn by(result: i32) -> Option<Led> {
        const BOTH: i32 = goes_on::FIRST_PATH | goes_on::SECOND_PATH;
        let paths = result.wrapping_sub(goes_on::ANEW);
        if paths & !BOTH == 0 {
            Some(Led(paths))
        } else {
            None
        }
    }
    /// With those that have left it only now. The other path of the call has left it before and hasn't come back, so it goes on from there
    /// too. Otherwise two paths could send each other back for ever. After a wait the call begins anew, and then no path goes on.
    #[inline(always)]
    fn and(self, now: Led) -> Led {
        if now.0 == 0 {
            Led::NOWHERE
        } else {
            Led(self.0 | now.0)
        }
    }
    /// Whether the first path goes on where it has left the folder.
    #[inline(always)]
    pub fn leads_first(&self) -> bool {
        self.0 & goes_on::FIRST_PATH != 0
    }
    /// The path to call the kernel with, whose text is where the kernel looks for it. It goes on from the folder only once: a walk may
    /// have written over what is left of it by the next try. That one begins anew, and comes to the folder again.
    #[inline(always)]
    pub fn first(&mut self, path: Path) -> Path {
        if self.takes(goes_on::FIRST_PATH) {
            return path.led();
        }
        path.send();
        path
    }
    /// The same for the second one of a call.
    #[inline(always)]
    pub fn second(&mut self, path: Path) -> Path {
        if self.takes(goes_on::SECOND_PATH) {
            return path.led();
        }
        path.send_second();
        path
    }
    #[inline(always)]
    fn takes(&mut self, path: i32) -> bool {
        let is_led = self.0 & path != 0;
        self.0 &= !path;
        is_led
    }
}

/// So often a call begins anew because its path has left the folder. Others can make each of these rounds vain, for example when they
/// use what the call needs. Most paths take one, and nobody is that unlucky.
const MOST_ROUNDS: u32 = 1000;
/// Makes a call with a path: `here`, or else `there`, by the import that was there before. As often as the path leaves a folder of the
/// computer, `here` makes it again, but not for ever: then it is `ELOOP`. `bytes` are those of `path`, and `more_bytes` those of another
/// text of the call.
///
/// The path is looked at once, before the first try. In the loop the compiler would get ready for each call what only a path at the end of
/// the memory needs.
#[inline(always)]
pub fn through(
    call: Call,
    path: u32,
    bytes: u32,
    more_bytes: u32,
    here: impl Fn(Led, Path) -> Option<i32>,
    there: impl Fn() -> i32,
) -> Done {
    turns(bytes.saturating_add(more_bytes));
    let Some(text) = Path::of(path, bytes) else {
        return finish(call, bytes + more_bytes, Errno::EFAULT as i32);
    };
    let mut led = Led::NOWHERE;
    for _ in 0..MOST_ROUNDS {
        if let Some(result) = here(led, text) {
            return finish(call, bytes + more_bytes, result);
        }
        missed(call, path, bytes);
        let result = there();
        match Led::by(result) {
            Some(now) => led = led.and(now),
            None => return returns(result),
        }
    }
    returns(Errno::ELOOP as i32)
}

/// If the host no longer finds a mounted file, retry the whole step. Only the caller
/// can restore staged write or terminal input after another program gets a turn.
#[inline(always)]
pub fn on_file<T: OnFile>(fd: i32, answer: T) -> T {
    if answer.in_folder() && !found(fd) {
        return answer.retry();
    }
    answer
}

#[cfg(not(feature = "lane"))]
#[inline(always)]
pub fn found(fd: i32) -> bool {
    // SAFETY: the host checks the descriptor and stages the open file for the following import.
    #[link(wasm_import_module = "stage")]
    unsafe extern "C" {
        safe fn open_file(fd: i32) -> bool;
    }
    open_file(fd)
}

// A lane hands off the entire call to the host.
#[cfg(feature = "lane")]
#[inline(always)]
pub fn found(_fd: i32) -> bool {
    true
}

pub trait OnFile {
    fn in_folder(&self) -> bool;
    fn retry(self) -> Self;
}
impl OnFile for abi::Answer {
    #[inline(always)]
    fn in_folder(&self) -> bool {
        self.number() == abi::layout::answer::OUTSIDE
    }
    #[inline(always)]
    fn retry(self) -> Self {
        Refusal::Busy.into()
    }
}
impl OnFile for abi::Reply {
    #[inline(always)]
    fn in_folder(&self) -> bool {
        self.words().0.in_folder()
    }
    #[inline(always)]
    fn retry(self) -> Self {
        Err(Refusal::Busy).into()
    }
}
impl OnFile for abi::LongAnswer {
    #[inline(always)]
    fn in_folder(&self) -> bool {
        matches!(self.result(), Err(abi::RefusalOf::Outside))
    }
    #[inline(always)]
    fn retry(self) -> Self {
        Err(Refusal::Busy).into()
    }
}
impl OnFile for (abi::Answer, crate::registers::Found) {
    #[inline(always)]
    fn in_folder(&self) -> bool {
        self.0.in_folder()
    }
    #[inline(always)]
    fn retry(self) -> Self {
        (Refusal::Busy.into(), self.1)
    }
}
