//! `poll_oneoff` and `ppoll`. The questions of a program go onto the stage one by one, and the kernel puts its answers beside them.
//! Clocks are not its business: this part knows when they are due, and that is when the call stops waiting.
use crate::program::Span;
use crate::signals::{Masked, has_come};
use crate::sleeps::moment_of;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tried, Tries, deadline};
use crate::{Here, host, or_negative};
use abi::layout;
use abi::layout::{Clock, Errno, Subscription, answer, step, wire};
use abi::questions::{Question, Ready, Want};
use abi::{Answer, Numbered, RefusalOf, Reply, StopOf};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers functions with these types. They take numbers, and cut an offset to the stage.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn poll(caller: u32, count: u32, how: u32) -> Reply;
        pub safe fn put_long(caller: u32, offset: u32, value: u64);
        pub safe fn take_long(caller: u32, offset: u32) -> u64;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.poll_oneoff"]
        pub safe fn poll_oneoff(asked: u32, told: u32, count: u32, out: u32) -> i32;
        #[link_name = "runtime_proc.ppoll"]
        pub safe fn ppoll(asked: u32, told: u32, count: u32, out: u32, mask: u32) -> i32;
    }
}

const ASKED_BYTES: u32 = layout::poll::SUBSCRIPTION_BYTES as u32;
const TOLD_BYTES: u32 = layout::poll::EVENT_BYTES as u32;
/// Eight questions take about as long as one call more.
const COST: u32 = 16;

#[unsafe(export_name = "wasi_snapshot_preview1.poll_oneoff")]
pub extern "C" fn poll_oneoff(asked: u32, told: u32, count: u32, out: u32) -> Done {
    match poll(asked, told, count, out, 0).result() {
        Ok(_) => finish(Call::Poll, count * COST, wire::SUCCESS),
        Err(RefusalOf::Errno(failure)) => finish(Call::Poll, count * COST, failure.number()),
        Err(
            RefusalOf::NotHere
            | RefusalOf::Outside
            | RefusalOf::Busy
            | RefusalOf::FromPage
            | RefusalOf::Needs,
        ) => elsewhere(Call::Poll, 0, 0, || {
            slow::poll_oneoff(asked, told, count, out)
        }),
    }
}
/// With another signal mask while it waits, unless `mask` is 0.
#[unsafe(export_name = "runtime_proc.ppoll")]
pub extern "C" fn ppoll(asked: u32, told: u32, count: u32, out: u32, mask: u32) -> Done {
    let made = poll(asked, told, count, out, mask);
    match made.result() {
        Ok(_) | Err(RefusalOf::Errno(_)) => finish(Call::Poll, count * COST, made.number()),
        Err(
            RefusalOf::NotHere
            | RefusalOf::Outside
            | RefusalOf::Busy
            | RefusalOf::FromPage
            | RefusalOf::Needs,
        ) => elsewhere(Call::Poll, 0, 0, || {
            slow::ppoll(asked, told, count, out, mask)
        }),
    }
}

/// Not inlined, because both calls have it.
#[inline(never)]
fn poll(asked: u32, told: u32, count: u32, out: u32, mask: u32) -> Answer {
    let made = match Poll::of(asked, told, count, out) {
        Ok(poll) => poll.make(mask),
        Err(errno) => Some(Err(errno.into())),
    };
    match made {
        Some(made) => Answer::from_number(or_negative(made)),
        None => Answer::from_number(answer::NOT_HERE),
    }
}
/// The lists of a call. Both are in the memory of the program, and what goes into the second one is not read from the first
/// afterwards.
#[derive(Clone, Copy)]
struct Poll {
    asked: Span,
    told: Span,
    count: u32,
    /// Where the number of answers goes.
    out: Span,
}
impl Poll {
    #[inline(always)]
    fn of(asked: u32, told: u32, count: u32, out: u32) -> Result<Poll, Errno> {
        const MOST: u32 = wire::MOST_PIECES as u32;
        turns(count.min(MOST) * COST);
        if count == 0 || count > MOST {
            return Err(Errno::EINVAL);
        }
        // An answer is shorter than a question. So one list may lie on the other, but it may not begin in the middle of it.
        let distance = told.wrapping_sub(asked);
        if distance > 0 && distance < count * ASKED_BYTES {
            return Err(Errno::EINVAL);
        }
        let place = |at, bytes| Span::of(at, bytes).ok_or(Errno::EFAULT);
        Ok(Poll {
            asked: place(asked, count * ASKED_BYTES)?,
            told: place(told, count * TOLD_BYTES)?,
            count,
            out: place(out, size_of::<u32>() as u32)?,
        })
    }
    /// The first look waits for nothing. So a call that finds something ready doesn't ask what time it is.
    ///
    /// The computer's clock may be set while the call waits, so it asks anew when a time on that clock is due, each time that
    /// something wakes it.
    #[inline(always)]
    fn make(self, mask: u32) -> Here<u32> {
        let _masked = match Masked::at(mask)? {
            Ok(masked) => masked,
            Err(failure) => return Some(Err(failure)),
        };
        let mut tries = Tries::new(Handled::Ends).saying(step::LATE);
        let (mut began, mut woken) = (None, None);
        let mut has_looked = false;
        let told = loop {
            // Others use the stage while this one waits, so the questions go there each time, and nothing looks at them before.
            let timed = self.ask();
            if let Some(since) = woken.take() {
                tries = tries.until(self.first_due(since));
            }
            match tries.after(self.look(tries.how())) {
                Tried::Done(0) => {}
                Tried::Done(_) => break self.tell(0.0, f64::NEG_INFINITY),
                Tried::Again => {
                    woken = began;
                    continue;
                }
                Tried::Failed(failure) => return Some(Err(failure)),
                Tried::NotHere => return None,
            }
            tries = Tries::new(Handled::Ends);
            if timed == 0 {
                continue;
            }
            let now = host::now();
            let since = *began.get_or_insert(now);
            let first = self.first_due(since);
            if first > now {
                tries = tries.until(first);
                continue;
            }
            if mask == 0 || has_looked || !has_come() {
                break self.tell(since, now);
            }
            // A signal that only this mask lets in ends the call also when it has no time. The wait sees it. When the program leaves
            // that signal for later, the call ends in time.
            has_looked = true;
            tries = tries.until_after_a_look(first);
        };
        self.out.put_word::<0>(told);
        Some(Ok(0))
    }
    /// How many files are ready. A look that is late waits for nothing.
    ///
    /// A program behind a lane may have an event loop. It asks without waiting, and hears of it when one of the files gets ready
    /// after that. So there every look puts it on their lists.
    #[inline(always)]
    fn look(self, how: u32) -> Reply {
        let hears = cfg!(feature = "lane") && how & step::LATE != 0;
        if !hears {
            return kernel::poll(caller(), self.count, how);
        }
        let reply = kernel::poll(caller(), self.count, how & !step::LATE);
        match reply.result() {
            Err(StopOf::NotYet(_) | StopOf::LookAt(_)) => Reply::with(Answer::DONE, 0),
            _ => reply,
        }
    }
    /// Puts all questions onto the stage. Answers how many of them the kernel leaves alone: those about a clock, and those that
    /// nobody knows.
    #[inline(always)]
    fn ask(self) -> u32 {
        let mut left = self.asked;
        let mut timed = 0;
        for index in 0..self.count {
            let question = question_in(left.split_off(ASKED_BYTES));
            timed += u32::from(!question.is_of_file());
            kernel::put_long(caller(), index * Question::BYTES, question.0);
        }
        timed
    }
    /// When the first of its clocks is due, on the clock of `host::now`. Times that aren't moments count from `since`, when the
    /// call began to look at the clock. Nobody waits for the answer to an unknown question.
    #[inline(always)]
    fn first_due(self, since: f64) -> f64 {
        let mut first = f64::INFINITY;
        let mut left = self.asked;
        for index in 0..self.count {
            let asked = left.split_off(ASKED_BYTES);
            let question = staged(index);
            if question.is_unknown() {
                return f64::NEG_INFINITY;
            }
            if !question.is_of_file() {
                first = first.min(due(asked, since));
            }
        }
        first
    }
    /// Tells the program what is ready, and which clocks were due by `over`. Answers how much that is.
    #[inline(always)]
    fn tell(self, since: f64, over: f64) -> u32 {
        let (mut left, mut free) = (self.asked, self.told);
        let mut told = 0;
        for index in 0..self.count {
            let asked = left.split_off(ASKED_BYTES);
            let question = staged(index);
            let is_told = if question.is_of_file() || question.is_unknown() {
                question.answer().is_any()
            } else {
                over > f64::NEG_INFINITY && due(asked, since) <= over
            };
            if !is_told {
                continue;
            }
            let name = asked.long::<0>();
            let to = free.split_off(TOLD_BYTES);
            to.put_long::<0>(name);
            to.put_half::<8>(if question.is_unknown() {
                Errno::EINVAL as u32
            } else {
                wire::SUCCESS as u32
            });
            to.put_byte::<10>(question.note() as u32);
            to.put_long::<16>(0);
            to.put_half::<24>(marks_of(question));
            told += 1;
        }
        told
    }
}
/// One question of the program. It is read only once.
#[inline(always)]
fn question_in(asked: Span) -> Question {
    let kind = asked.byte::<8>();
    let about = asked.word::<16>();
    let note = kind as u8;
    let want = match Subscription::from_number(kind as i32) {
        // A read is over at the end too, so it asks whether there is one.
        Some(Subscription::FdRead) => Want::READ.and(Want::END),
        Some(Subscription::FdWrite) => Want::WRITE,
        Some(Subscription::FdState) => Want::NOTHING,
        Some(Subscription::FdRdhup) => Want::END,
        Some(Subscription::Clock) if is_known(about) => return Question::of_nothing(note),
        Some(Subscription::Clock) | None => return Question::of_unknown(note),
    };
    Question::of_file(about, want, note)
}
#[inline(always)]
fn is_known(clock: u32) -> bool {
    matches!(
        Clock::from_number(clock as i32),
        Some(Clock::Realtime | Clock::Monotonic)
    )
}
#[inline(always)]
fn staged(index: u32) -> Question {
    Question(kernel::take_long(caller(), index * Question::BYTES))
}
/// When a clock is due, on that of `host::now`.
#[inline(always)]
fn due(asked: Span, since: f64) -> f64 {
    const IS_MOMENT: u32 = 1;
    const NS_PER_MS: f64 = 1e6;
    let ms = asked.long::<24>() as f64 / NS_PER_MS;
    let until = if asked.half::<40>() & IS_MOMENT == 0 {
        since + ms
    } else {
        // Only these two came past `question_in`.
        let clock = Clock::from_number(asked.word::<16>() as i32).unwrap_or(Clock::Monotonic);
        moment_of(clock, ms)
    };
    deadline(until, ms)
}
/// What is ready, as the C library reads it from an answer.
#[inline(always)]
fn marks_of(question: Question) -> u32 {
    const MOVED: Ready = Ready::READ
        .and(Ready::WRITE)
        .and(Ready::ERROR)
        .and(Ready::HANGUP)
        .and(Ready::INVALID);
    if !question.is_of_file() {
        return 0;
    }
    let ready = question.answer();
    let only_if = |bit: Ready, mark: i32| if ready.within(bit).is_any() { mark } else { 0 };
    let marks = layout::poll::REVENTS_MARK
        | ready.within(MOVED).bits() << layout::poll::REVENTS_SHIFT
        | only_if(Ready::HANGUP, layout::poll::HANGUP)
        | only_if(Ready::END, layout::poll::RDHUP_MARK);
    marks as u32
}
