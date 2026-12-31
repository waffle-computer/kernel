//! A file gets another length, and programs have mapped what comes or goes with that. A longer file may show a part only when that is
//! clear, and one change of the kernel can't have several parts at once. So when a file grows over any part, or shrinks over more than
//! one, the kernel says so before it has changed anything. `mapping_resize` does it in steps, with one part at most for each. What it
//! knows between two of them is [`State`], which this module keeps for it: others use the stage meanwhile.
//!
//! A write behind the end of the file has a gap in front of it. The steps make room for that, and then the write itself gives the
//! file its new length.
use crate::homes::{self, HELD, IN_USE, NO_PART, Way};
use crate::program::{Pieces, Span, put_long, take_long};
use crate::streams::give_pages_back;
use crate::turns::{caller, turns};
use crate::waits::ends_here;
use crate::{disk, host};
use abi::layout::{Errno, answer, area};
use abi::mappings::{Progress, Resize};
use abi::{Answer, Failure, Numbered, Refusal, RefusalOf, Reply};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn mapping_resize(caller: u32, fd: i32, action: i32) -> Answer;
        pub safe fn write(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply;
        pub safe fn take_pages(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply;
        pub safe fn write_pages(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply;
    }
}

/// `truncate` with a path keeps its file by itself, and this stands for that.
pub const KEPT_BY_PATH: i32 = -1;

/// The first 64 bytes of the stage. They mean something only to the kernel.
#[derive(Clone, Copy)]
struct State(u64, u64, u64, u64, u64, u64, u64, u64);
impl State {
    const NONE: State = State(0, 0, 0, 0, 0, 0, 0, 0);
    #[inline(always)]
    fn on_stage() -> State {
        State(
            take_long(0),
            take_long(8),
            take_long(16),
            take_long(24),
            take_long(32),
            take_long(40),
            take_long(48),
            take_long(56),
        )
    }
    #[inline(always)]
    fn put(self) {
        put_state(
            self.0, self.1, self.2, self.3, self.4, self.5, self.6, self.7,
        );
    }
    /// The call ends without what was got ready for it.
    #[inline(always)]
    fn abandon(self, fd: i32) {
        loop {
            self.put();
            if resize(fd, Resize::Abandon).number() != answer::BUSY {
                return;
            }
            host::wait_for_lock();
        }
    }
}
/// Not inlined, because every step has it. A state in memory would need a stack.
#[cold]
#[inline(never)]
#[expect(clippy::too_many_arguments, reason = "each is one word of the state")]
fn put_state(a: u64, b: u64, c: u64, d: u64, e: u64, f: u64, g: u64, h: u64) {
    put_long(0, a);
    put_long(8, b);
    put_long(16, c);
    put_long(24, d);
    put_long(32, e);
    put_long(40, f);
    put_long(48, g);
    put_long(56, h);
}
#[inline(always)]
fn resize(fd: i32, action: Resize) -> Answer {
    kernel::mapping_resize(caller(), fd, action.number())
}

/// How the steps ended.
enum Ended {
    /// A `truncate` is over. A write may be made, and needs the state for it.
    Ready,
    /// The thread keeps nothing of the call any more, which begins anew: the caller may not sleep, or a handler has run.
    Anew,
    Failed(Failure),
}
impl Ended {
    /// What the call hears when it may not be made now. It is for `Tries::after`.
    #[inline(always)]
    fn reply(self) -> Option<Reply> {
        match self {
            Ended::Ready => None,
            Ended::Anew => Some(Err(Refusal::Busy).into()),
            Ended::Failed(failure) => Some(Reply::with(Answer::from_number(-failure.number()), 0)),
        }
    }
}
/// The steps of one call, which begin right after the kernel has said that it needs them.
struct Steps {
    fd: i32,
    /// The Worker has the pages of a long write. They go back after the first step, which waits for nothing: others need them while this
    /// waits, and the steps charge pages too.
    has_pages: bool,
    action: Resize,
    state: State,
    /// The part that this Worker has for the next try, and the one it had for the last try.
    part: u32,
    before: u32,
    /// How often this step has asked the disk.
    asked: u32,
    /// The file has the length that the call wants. Others may have made it longer since, so the call must not begin anew: that would take away
    /// what they have written.
    is_cut: bool,
}
impl Steps {
    #[inline(always)]
    fn of(fd: i32, has_pages: bool) -> Steps {
        Steps {
            fd,
            has_pages,
            action: Resize::Begin,
            state: State::NONE,
            part: NO_PART,
            before: NO_PART,
            asked: 0,
            is_cut: false,
        }
    }
    #[inline(always)]
    fn all(&mut self) -> Ended {
        loop {
            let ended = match self.make().result() {
                Ok(0) => Some(Ended::Ready),
                Ok(said) => {
                    self.is_cut |= said == Progress::Published as u32;
                    self.go_on()
                }
                Err(RefusalOf::Errno(failure)) => Some(self.end_of(failure)),
                Err(RefusalOf::Busy) if self.must_end() => Some(self.end_cut()),
                Err(RefusalOf::Busy) => {
                    host::wait_for_lock();
                    None
                }
                Err(RefusalOf::Needs) => self.get(),
                Err(RefusalOf::NotHere | RefusalOf::Outside | RefusalOf::FromPage) => {
                    core::arch::wasm32::unreachable()
                }
            };
            if let Some(ended) = ended {
                return ended;
            }
        }
    }
    /// A try of the next step, with the part that it needs. The first one takes what it does from the answer of the call.
    #[inline(always)]
    fn make(&mut self) -> Answer {
        if self.action != Resize::Begin {
            self.state.put();
        }
        let said = resize(self.fd, self.action);
        if said.number() >= answer::DONE {
            self.state = State::on_stage();
        }
        if self.part != NO_PART {
            homes::end(self.part, said, Way::In);
        }
        self.before = self.part;
        self.part = NO_PART;
        said
    }
    #[inline(always)]
    fn go_on(&mut self) -> Option<Ended> {
        if self.has_pages && self.action == Resize::Begin {
            give_pages_back();
        }
        self.action = Resize::Continue;
        self.before = NO_PART;
        self.asked = 0;
        turns(0);
        None
    }
    /// Takes the part that the last try missed, or waits for that or the disk.
    #[inline(always)]
    fn get(&mut self) -> Option<Ended> {
        let part = homes::needed();
        if part == NO_PART {
            return self.wait(NO_PART);
        }
        match homes::take(part, self.before) {
            HELD => {
                self.part = part;
                None
            }
            IN_USE => self.wait(part),
            errno => Some(self.fail(errno)),
        }
    }
    /// Whoever may not sleep makes a call that has to wait once more from its start, and this one can't be.
    #[inline(always)]
    fn must_end(&self) -> bool {
        self.is_cut && !host::may_sleep()
    }
    /// The file is as short as the caller wants it. What is left in the homes is behind its end, and every growth clears that.
    #[inline(always)]
    fn end_cut(&self) -> Ended {
        // It takes no lock by now, so it doesn't wait for that either.
        self.state.abandon(self.fd);
        Ended::Ready
    }
    #[inline(always)]
    fn wait(&mut self, part: u32) -> Option<Ended> {
        if self.must_end() {
            return Some(self.end_cut());
        }
        let may_sleep = host::may_sleep();
        if !may_sleep {
            // The page leaves this call with an exception, and a lane with an errno. Both make it once more from its start.
            self.state.abandon(self.fd);
        }
        let errno = if part == NO_PART {
            self.asked += 1;
            disk::errno_of_bringing(self.asked - 1)
        } else {
            homes::errno_of_waiting(part)
        };
        if errno == 0 {
            return if may_sleep { None } else { Some(Ended::Anew) };
        }
        if may_sleep {
            return Some(self.fail(errno));
        }
        Some(Ended::Failed(Failure::of(errno)))
    }
    #[inline(always)]
    fn ready(&self) -> Ready {
        Ready {
            state: self.state,
            fd: self.fd,
        }
    }
    /// Of a step that the kernel has refused. By now a handler may have let go of the file that the path has led to. Then the path
    /// counts again.
    #[inline(always)]
    fn end_of(&self, failure: Failure) -> Ended {
        if self.fd == KEPT_BY_PATH && failure.number() == Failure::from(Errno::EBADF).number() {
            Ended::Anew
        } else {
            Ended::Failed(failure)
        }
    }
    #[inline(always)]
    fn fail(&self, errno: i32) -> Ended {
        if self.is_cut {
            return self.end_cut();
        }
        self.state.abandon(self.fd);
        Ended::Failed(Failure::of(errno))
    }
}

/// What comes after a `truncate` that has said it has more to do.
pub enum Cut {
    /// It is only that the file is long. The next step is the same call.
    Long,
    /// Nothing is done or kept. The call begins anew.
    Anew,
    Over(Result<(), Failure>),
}
/// Makes the steps, when it was about these. `fd` can be [`KEPT_BY_PATH`].
#[inline(always)]
pub fn cut(fd: i32) -> Cut {
    if homes::needed() != homes::GAP {
        return Cut::Long;
    }
    match errno_of_cutting(fd) {
        ANEW => Cut::Anew,
        errno => Cut::Over(Failure::from_wait(errno)),
    }
}
const ANEW: i32 = -1;
#[cold]
#[inline(never)]
fn errno_of_cutting(fd: i32) -> i32 {
    match Steps::of(fd, false).all() {
        Ended::Ready => 0,
        Ended::Anew => ANEW,
        Ended::Failed(failure) => failure.number(),
    }
}

/// Makes a step of a write that has said it has a gap in front of it. The answer is for `Tries::after`. When it is not that the bytes
/// are in the file, nothing is left of what was got ready, and the step begins anew.
#[inline(always)]
pub fn write(fd: i32, place: f64, wanted: u32, how: u32, pieces: Pieces) -> Reply {
    let (list, current) = pieces.spans();
    write_from(
        fd,
        place,
        wanted,
        how,
        list.at(),
        list.bytes(),
        current.at(),
        current.bytes(),
    )
}
/// The list is in numbers here, because all of it would need a stack.
#[cold]
#[inline(never)]
#[expect(clippy::too_many_arguments, reason = "each is one register")]
fn write_from(
    fd: i32,
    place: f64,
    wanted: u32,
    how: u32,
    list: u32,
    list_bytes: u32,
    current: u32,
    current_bytes: u32,
) -> Reply {
    if ends_here(how) {
        // The steps can wait too, and nothing is got ready yet. The next write begins with the gap.
        return Err(Refusal::from(Errno::EINTR)).into();
    }
    let is_long = wanted > area::STAGE_BYTES;
    let mut steps = Steps::of(fd, is_long);
    if let Some(reply) = steps.all().reply() {
        return reply;
    }
    let ready = steps.ready();
    let pieces = Pieces::at(
        Span::of(list, list_bytes).unwrap_or(Span::NONE),
        Span::of(current, current_bytes).unwrap_or(Span::NONE),
    );
    let reply = if is_long {
        ready.write_pages(place, wanted, how, pieces)
    } else {
        ready.write(place, wanted, how, pieces)
    };
    if reply.words().0.number() < answer::DONE || reply.words().1 == 0 {
        ready.state.abandon(fd);
    }
    if is_long {
        give_pages_back();
    }
    reply
}

/// The same for the step of an allocation that gives the file its new length. `call` is that step once more, in the file that the
/// thread keeps. The stage has what the kernel says for the next step.
#[inline(always)]
pub fn allocate(fd: i32, call: impl Fn() -> Reply) -> Reply {
    let mut steps = Steps::of(fd, false);
    if let Some(reply) = steps.all().reply() {
        return reply;
    }
    let ready = steps.ready();
    let reply = ready.make(call);
    if reply.words().0.number() < answer::DONE || reply.words().1 != 0 {
        let progress = State::on_stage();
        ready.state.abandon(fd);
        progress.put();
    }
    reply
}
/// The steps are over, and the call that needed them may be made.
#[derive(Clone, Copy)]
struct Ready {
    state: State,
    fd: i32,
}
impl Ready {
    #[inline(always)]
    fn write(self, place: f64, wanted: u32, how: u32, mut pieces: Pieces) -> Reply {
        let staged = pieces.gather(wanted.min(area::STAGE_BYTES));
        if staged == 0 {
            // Another thread has changed the list.
            return Reply::with(Answer::DONE, 0);
        }
        self.make(|| kernel::write(caller(), self.fd, place, staged, how))
    }
    /// Those pages that it had before went back when the steps began.
    #[inline(always)]
    fn write_pages(self, place: f64, wanted: u32, how: u32, mut pieces: Pieces) -> Reply {
        let taken = kernel::take_pages(caller(), self.fd, place, wanted, how);
        let (said, room) = taken.words();
        if said.number() < answer::DONE {
            return taken;
        }
        if pieces.pour(room) == 0 {
            return Reply::with(Answer::DONE, 0);
        }
        self.make(|| kernel::write_pages(caller(), self.fd, place, wanted, how))
    }
    /// What the call puts into the file is on the stage or in pages, and stays there. When it needs a part, it is made again with that.
    /// `call` stands here once, see `homes::through`.
    #[inline(always)]
    fn make(self, call: impl Fn() -> Reply) -> Reply {
        let mut part = NO_PART;
        loop {
            let said = self.let_through();
            let reply = if said.number() < answer::DONE {
                Reply::with(said, 0)
            } else {
                call()
            };
            if part != NO_PART {
                homes::end(part, reply.words().0, Way::In);
            }
            if !homes::needs(reply.words().0) {
                return reply;
            }
            let before = part;
            part = homes::needed();
            // What was got ready is out of date by now.
            if part == homes::GAP {
                return Err(Refusal::Busy).into();
            }
            if part == NO_PART {
                return reply;
            }
            match homes::take(part, before) {
                HELD => {}
                IN_USE => return Reply::with(homes::NEEDS, part),
                errno => return Reply::with(Answer::from_number(-errno), 0),
            }
        }
    }
    /// The kernel looks at the state where the first bytes are, so those are kept here meanwhile.
    #[inline(always)]
    fn let_through(self) -> Answer {
        let bytes = State::on_stage();
        self.state.put();
        let said = resize(self.fd, Resize::Ready);
        bytes.put();
        said
    }
}
