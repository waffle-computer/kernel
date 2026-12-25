//! `poll_oneoff` and `ppoll`. The questions of a program go onto the stage one by one, and the kernel puts its answers beside them.
//! Clocks are not its business: this part knows when they are due, and that is when the call stops waiting.
use crate::program::Span;
use crate::sleeps::moment_of;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tried, Tries};
use crate::{Here, host, or_negative};
use abi::layout;
use abi::layout::{Clock, Subscription, answer, step, wire};
use abi::questions::{Question, Ready, Want};
use abi::{Answer, Numbered, RefusalOf};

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
    match poll(asked, told, count, out).result() {
        Ok(_) => finish(Call::Poll, count * COST, wire::SUCCESS),
        Err(RefusalOf::Errno(failure)) => finish(Call::Poll, count * COST, failure.number()),
        Err(RefusalOf::NotHere | RefusalOf::Busy | RefusalOf::Needs) => {
            elsewhere(Call::Poll, 0, 0, || {
                slow::poll_oneoff(asked, told, count, out)
            })
        }
    }
}
/// With another signal mask while it waits. The import that was there before does that.
#[unsafe(export_name = "runtime_proc.ppoll")]
pub extern "C" fn ppoll(asked: u32, told: u32, count: u32, out: u32, mask: u32) -> Done {
    let made = if mask == 0 {
        poll(asked, told, count, out)
    } else {
        Answer::from_number(answer::NOT_HERE)
    };
    match made.result() {
        Ok(_) | Err(RefusalOf::Errno(_)) => finish(Call::Poll, count * COST, made.number()),
        Err(RefusalOf::NotHere | RefusalOf::Busy | RefusalOf::Needs) => {
            elsewhere(Call::Poll, 0, 0, || {
                slow::ppoll(asked, told, count, out, mask)
            })
        }
    }
}

/// Not inlined, because both calls have it.
#[inline(never)]
fn poll(asked: u32, told: u32, count: u32, out: u32) -> Answer {
    match Poll::of(asked, told, count, out).and_then(Poll::make) {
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
/// The clocks that a call asks about, once it has looked what time it is.
#[derive(Clone, Copy)]
struct Clocks {
    /// When the call began to look at them. Their times count from there.
    since: f64,
    /// When the first of them is due.
    first: f64,
}
impl Clocks {
    const NONE: Clocks = Clocks {
        since: 0.0,
        first: f64::INFINITY,
    };
}
impl Poll {
    #[inline(always)]
    fn of(asked: u32, told: u32, count: u32, out: u32) -> Option<Poll> {
        const MOST: u32 = wire::MOST_PIECES as u32;
        turns(count.min(MOST) * COST);
        if count == 0 || count > MOST {
            return None;
        }
        // An answer is shorter than a question. So one list may lie on the other, but it may not begin in the middle of it.
        let distance = told.wrapping_sub(asked);
        if distance > 0 && distance < count * ASKED_BYTES {
            return None;
        }
        Some(Poll {
            asked: Span::of(asked, count * ASKED_BYTES)?,
            told: Span::of(told, count * TOLD_BYTES)?,
            count,
            out: Span::of(out, size_of::<u32>() as u32)?,
        })
    }
    /// The first look waits for nothing. So a call that finds something ready doesn't ask what time it is.
    #[inline(always)]
    fn make(self) -> Here<u32> {
        let mut tries = Tries::new(Handled::Ends).saying(step::LATE);
        let mut clocks = Clocks::NONE;
        let mut may_wait = true;
        let (ready, timed) = loop {
            // Others use the stage while this one waits, so the questions go there each time.
            let timed = self.ask()?;
            let ready = match tries.after(kernel::poll(caller(), self.count, tries.how())) {
                Tried::Done(ready) => ready,
                Tried::Again => continue,
                Tried::Failed(failure) => return Some(Err(failure)),
                Tried::NotHere => {
                    if clocks.first < f64::INFINITY {
                        host::counts_from(clocks.since);
                    }
                    return None;
                }
            };
            if ready > 0 || !may_wait {
                break (ready, timed);
            }
            may_wait = false;
            if timed > 0 {
                clocks = self.clocks();
            }
            if clocks.first <= clocks.since {
                break (0, timed);
            }
            tries = Tries::new(Handled::Ends).until(clocks.first);
        };
        let over = match timed {
            _ if ready > 0 => f64::NEG_INFINITY,
            1 => clocks.first,
            // One that came first does not hide the others that have come meanwhile.
            _ => host::now(),
        };
        self.out.put_word::<0>(self.tell(clocks.since, over));
        Some(Ok(0))
    }
    /// Puts all questions onto the stage. Answers how many of them are about a clock. Nothing when one is of a kind that nobody
    /// knows.
    #[inline(always)]
    fn ask(self) -> Option<u32> {
        let mut left = self.asked;
        let mut timed = 0;
        for index in 0..self.count {
            let asked = left.split_off(ASKED_BYTES);
            let kind = asked.byte::<8>();
            let about = asked.word::<16>();
            let want = match Subscription::from_number(kind as i32)? {
                Subscription::Clock => None,
                // A read is over at the end too, so it asks whether there is one.
                Subscription::FdRead => Some(Want::READ.and(Want::END)),
                Subscription::FdWrite => Some(Want::WRITE),
                Subscription::FdState => Some(Want::NOTHING),
                Subscription::FdRdhup => Some(Want::END),
            };
            let question = if let Some(want) = want {
                Question::of_file(about, want, kind as u8)
            } else {
                // The time that somebody has used is for TypeScript.
                let (Clock::Realtime | Clock::Monotonic) = Clock::from_number(about as i32)? else {
                    return None;
                };
                timed += 1;
                Question::of_nothing(kind as u8)
            };
            kernel::put_long(caller(), index * Question::BYTES, question.0);
        }
        Some(timed)
    }
    #[inline(always)]
    fn clocks(self) -> Clocks {
        let since = host::now();
        let mut first = f64::INFINITY;
        let mut left = self.asked;
        for index in 0..self.count {
            let asked = left.split_off(ASKED_BYTES);
            if !staged(index).is_of_file() {
                first = first.min(due(asked, since));
            }
        }
        Clocks { since, first }
    }
    /// Tells the program what is ready, and which clocks were due by `over`. Answers how much that is.
    #[inline(always)]
    fn tell(self, since: f64, over: f64) -> u32 {
        let (mut left, mut free) = (self.asked, self.told);
        let mut told = 0;
        for index in 0..self.count {
            let asked = left.split_off(ASKED_BYTES);
            let question = staged(index);
            let is_told = if question.is_of_file() {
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
            to.put_half::<8>(wire::SUCCESS as u32);
            to.put_byte::<10>(question.note() as u32);
            to.put_long::<16>(0);
            to.put_half::<24>(marks_of(question));
            told += 1;
        }
        told
    }
}
#[inline(always)]
fn staged(index: u32) -> Question {
    Question(kernel::take_long(caller(), index * Question::BYTES))
}
/// When a clock is due, on that of `host::now`.
#[inline(always)]
fn due(asked: Span, since: f64) -> f64 {
    const IS_MOMENT: u32 = 1;
    const NS_PER_US: u64 = 1000;
    const US_PER_MS: f64 = 1e3;
    let ms = (asked.long::<24>() / NS_PER_US) as f64 / US_PER_MS;
    if asked.half::<40>() & IS_MOMENT == 0 {
        since + ms
    } else {
        // Only these two came past `ask`.
        let clock = Clock::from_number(asked.word::<16>() as i32).unwrap_or(Clock::Monotonic);
        moment_of(clock, ms)
    }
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
