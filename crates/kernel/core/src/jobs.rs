//! Work that goes from one Worker to another: a process with the program that it begins, a copy that `fork` has made, or a thread.
//! It waits in the row of the process until a Worker takes it. What does not fit there, JavaScript has laid out in blocks.
use crate::calls::begin;
use crate::ends::drop_from;
use crate::memories::{has_bit, has_memory, memory_of, put_bit};
use crate::pipes::{allocate, count_freed};
use crate::signals::rows_in_use;
use abi::layout::{Errno, Job, ProcessState, WorkerState, job_for};
use abi::times::Moment;
use abi::{Answer, Numbered, Refusal};
use core::cmp::Reverse;
use ground::ids::{BlockId, MemoryId, Owner, ProgramId, Slot, WorkerId};
use ground::lock::{self, Locked};
use ground::tables::files::BlockOwner;
use ground::tables::global;
use ground::tables::processes::{Lives, Process, Programs};
use ground::word::Named;

/// What a Worker needs to know to go on with a process.
#[derive(Clone, Copy)]
pub struct Request {
    pub kind: Job,
    /// Nothing for a program that is only in a file, which the process has open then.
    pub program: Option<ProgramId>,
    pub block: BlockId,
    pub bytes: u32,
    pub value: i32,
    pub arena: i32,
    pub from: i32,
}
impl Request {
    /// Decode the host's job before any of its resources change hands.
    #[inline(always)]
    pub fn new(
        kind: i32,
        program: i32,
        block: u32,
        value: i32,
        bytes: u32,
        arena: i32,
        from: i32,
    ) -> Result<Request, Refusal> {
        Ok(Request {
            kind: Job::from_number(kind).ok_or(Errno::EINVAL)?,
            program: program_of(program),
            block: BlockId::at(block),
            bytes,
            value,
            arena,
            from,
        })
    }
}
/// -1 stands for none.
#[inline(always)]
fn program_of(number: i32) -> Option<ProgramId> {
    ProgramId::from_word(number.wrapping_add(1))
}
/// To whom a job goes.
#[derive(Clone, Copy)]
enum To {
    /// Somebody who has nothing to do. Without one it is not given away.
    Idle,
    /// Whoever can take it first.
    Anybody,
    Only(WorkerId),
}
impl To {
    #[inline(always)]
    fn from_number(number: i32) -> To {
        match number {
            job_for::IDLE => To::Idle,
            job_for::ANYBODY => To::Anybody,
            _ => To::Only(WorkerId::at(number as u32)),
        }
    }
}

/// Moves the process that calls to another Worker. Answers whether it goes.
#[unsafe(no_mangle)]
pub extern "C" fn send_job(
    caller: u32,
    to: i32,
    now: Moment,
    kind: i32,
    program: i32,
    block: u32,
    value: i32,
    bytes: u32,
    arena: i32,
    from: i32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let request = Request::new(kind, program, block, value, bytes, arena, from);
    lock::with(&mut outside, me.worker, |locked| {
        let request = request?;
        let to = To::from_number(to);
        if let To::Only(worker) = to {
            set_job(locked, me.slot, request, me.thread);
            place_in(locked, me.slot, worker);
            return Ok(true);
        }
        let memory = job_memory(me.thread, request.kind, request.from);
        let found = idle_worker(me.worker, request.program, request.kind, memory);
        // Only the sender may know a reused memory. Keep running here if nobody can take it now.
        let kept = memory.is_some() && me.thread.kept_memory().get().is_some();
        if found.is_none() && (matches!(to, To::Idle) || kept) {
            return Ok(false);
        }
        set_job(locked, me.slot, request, me.thread);
        place_job(locked, me.slot, now, found);
        Ok(true)
    })
    .into()
}
/// The job's blocks go to the process that will run it, whoever reserved them, and end with it. So does the file of a program that
/// `opener` has opened, and that of the program before closes: its threads need it no more.
// A request is more than one register holds, so a call of its own would need a stack.
#[inline(always)]
pub fn set_job(me: Locked, slot: Slot, job: Request, opener: &Process) {
    let row = slot.row();
    for block in blocks_of(job.block, job.bytes) {
        me.set(block.owner(), Some(BlockOwner::from(slot)));
    }
    me.set(row.job(), job.kind);
    me.set(row.job_program(), job.program);
    me.set(row.job_block(), job.block);
    me.set(row.job_value(), job.value);
    me.set(row.job_bytes(), job.bytes);
    me.set(row.job_arena(), job.arena);
    me.set(row.job_from(), job.from);
    if job.kind != Job::Exec {
        return;
    }
    drop_from(me, row.program());
    if job.program.is_none() {
        me.set(row.program(), opener.uses().get());
        me.set(opener.uses(), None);
    }
}
/// The blocks that so many bytes from the start of the first one take.
#[inline(always)]
pub fn blocks_of(first: BlockId, bytes: u32) -> impl Iterator<Item = BlockId> {
    let count = bytes.div_ceil(BlockId::BYTES).min(BlockId::MOST);
    (0..count).map(move |more| BlockId::at(first.index() + more))
}
/// Gives a process that has a job to somebody who has nothing to do, or else puts it into the queue.
#[inline(never)]
pub fn place(me: Locked, slot: Slot, now: Moment) {
    let row = slot.row();
    let kind = row.job().get().unwrap_or(Job::None);
    let memory = job_memory(row, kind, row.job_from().get());
    let found = idle_worker(me.worker(), row.job_program().get(), kind, memory);
    place_job(me, slot, now, found);
}
fn place_job(me: Locked, slot: Slot, now: Moment, found: Option<WorkerId>) {
    let row = slot.row();
    me.set(slot.sent(), stamp(now));
    if let Some(worker) = found {
        me.set(worker.row().state(), WorkerState::Busy);
        return place_in(me, slot, worker);
    }
    me.set(row.state(), ProcessState::Ready);
    me.set(row.worker(), Lives::Nowhere);
    me.add(global::queued(), 1);
}
/// Gives it to `only`, or else to any that can start it. One that is gone takes nothing, and whoever buries it would end this with the
/// programs that it had. A program that only one Worker should start is compiled there and has kept its file, so every other one can
/// read it from that.
///
/// A program with an adapter is different: only the Worker for lanes can start it, whether that is there or not. It goes there as any
/// other start of such a program does. After its burial the next one takes what it finds.
pub fn place_there(me: Locked, slot: Slot, only: Option<WorkerId>, now: Moment) {
    match only.filter(|&only| only == WorkerId::LANES || !only.row().state().is(WorkerState::Dead))
    {
        Some(only) => place_in(me, slot, only),
        None => place(me, slot, now),
    }
}
/// Nobody waits for this Worker any more with the program that comes after its threads. Whoever gets its number may never begin, or
/// know nothing of that program. Only the Worker for lanes stays the one for its programs.
pub fn forget_wish(me: Locked, gone: WorkerId) {
    if gone == WorkerId::LANES {
        return;
    }
    for slot in rows_in_use(me.quiet()) {
        let wish = slot.row().after_in();
        if wish.is(Some(gone)) {
            me.set(wish, None);
        }
    }
}
/// Whether it takes programs from the queue. The one for lanes never does, so it stays `Off`.
#[inline(always)]
fn is_there(worker: WorkerId) -> bool {
    matches!(
        worker.row().state().get(),
        Some(WorkerState::Idle | WorkerState::Busy)
    )
}
/// Gives it to a certain Worker, which takes it when it can.
pub fn place_in(me: Locked, slot: Slot, worker: WorkerId) {
    let row = slot.row();
    me.set(row.worker(), Lives::In(worker));
    me.set(row.state(), ProcessState::Running);
    me.wake(slot);
}
/// Milliseconds as they are in the tables, where the number goes around.
#[inline(always)]
fn stamp(now: Moment) -> i32 {
    now.0 as i64 as i32
}

// Who can do what

/// The Worker with the lowest number that has nothing to do and all that the job needs, so that those which the page has added last
/// have the least to do and can go again. Never `own`, which wants to give it away.
///
/// A Worker says without the lock that it has nothing to do, so it may say that while somebody gives it a process. Until it has taken
/// that one, it gets no other.
fn idle_worker(
    own: Owner,
    program: Option<ProgramId>,
    kind: Job,
    memory: Option<MemoryId>,
) -> Option<WorkerId> {
    WorkerId::first(WorkerId::MOST).find(|&worker| {
        Owner::from(worker) != own
            && worker.row().state().is(WorkerState::Idle)
            && knows(worker, program, kind)
            && has_memory(worker, memory)
            && given_to(worker).is_none()
    })
}
#[inline(always)]
fn knows(worker: WorkerId, program: Option<ProgramId>, kind: Job) -> bool {
    match program {
        Some(program) => has_bit(programs(worker, kind), program.index()),
        // Any Worker can read one from its file.
        None => matches!(kind, Job::Exec | Job::Begin),
    }
}
/// What a Worker has to know about a program for a job of this kind.
#[inline(always)]
fn programs(worker: WorkerId, kind: Job) -> &'static Programs {
    let all = worker.knowledge();
    match kind {
        Job::Resume => all.forks(),
        Job::ResumeWhole => all.all_forks(),
        Job::None | Job::Exec | Job::Thread | Job::Begin => all.start(),
    }
}
/// A thread joins its process. A fork needs its own memory or a kept one that was already made.
#[inline(always)]
fn job_memory(row: &Process, kind: Job, from: i32) -> Option<MemoryId> {
    match kind {
        Job::Thread => MemoryId::from_word(from.wrapping_add(1)),
        Job::Resume | Job::ResumeWhole => memory_of(row)
            .get()
            .or_else(|| row.kept_memory().get().filter(|id| !id.row().size().is(0))),
        Job::None | Job::Exec | Job::Begin => None,
    }
}
/// From now on this Worker can take jobs of that kind for the program.
#[unsafe(no_mangle)]
pub extern "C" fn add_program(caller: u32, program: u32, kind: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let Some(kind) = Job::from_number(kind) else {
        return Refusal::Errno(Errno::EINVAL).into();
    };
    lock::with(&mut outside, me.worker, |locked| {
        let known = programs(me.worker.as_worker(), kind);
        put_bit(locked, known, ProgramId::at(program).index(), true);
        Ok::<_, Refusal>(())
    })
    .into()
}

// Taking a job

/// A process that was given to this Worker and has not started here, or else a queued one if `may_queue`. This makes the Worker busy
/// in the same step. Otherwise it could be given another one that it finds only after the first has ended.
///
/// Its row and one more, or 0 for none.
#[unsafe(no_mangle)]
pub extern "C" fn next_job(caller: u32, may_queue: i32, now: Moment) -> Answer {
    let (me, mut outside) = begin(caller);
    let (worker, now) = (me.worker.as_worker(), stamp(now));
    // Without the lock first, because this is asked often and seldom true.
    let seems_there =
        given_to(worker).is_some() || may_queue != 0 && queued_for(worker, now).is_some();
    if !seems_there {
        return Ok::<Option<Slot>, Refusal>(None).into();
    }
    lock::with(&mut outside, me.worker, |locked| {
        let given = given_to(worker);
        if given.is_some() {
            make_busy(locked, worker);
        }
        if given.is_some() || may_queue == 0 {
            return Ok::<_, Refusal>(given);
        }
        Ok(take_queued(locked, worker, now))
    })
    .into()
}
fn make_busy(me: Locked, worker: WorkerId) {
    let state = worker.row().state();
    if state.is(WorkerState::Idle) {
        me.set(state, WorkerState::Busy);
    }
}
#[inline(always)]
fn take_queued(me: Locked, worker: WorkerId, now: i32) -> Option<Slot> {
    // One that has not begun would count as idle from then on. And the page marks a Worker before it ends it.
    if !is_there(worker) {
        return None;
    }
    let slot = queued_for(worker, now)?;
    let row = slot.row();
    me.set(row.state(), ProcessState::Running);
    me.set(row.worker(), Lives::In(worker));
    me.add(global::queued(), -1);
    make_busy(me, worker);
    Some(slot)
}
/// Also without the lock, and then it is only a hint.
fn given_to(worker: WorkerId) -> Option<Slot> {
    running_in(worker).find(|slot| !slot.row().job().is(Job::None))
}
/// The processes and threads that run in this Worker.
pub fn running_in(worker: WorkerId) -> impl Iterator<Item = Slot> {
    Slot::first(global::proc_high().get()).filter(move |slot| {
        let row = slot.row();
        row.state().is(ProcessState::Running) && row.worker().is(Lives::In(worker))
    })
}
/// The one that has waited longest of those that `worker` can start. A hint too without the lock.
fn queued_for(worker: WorkerId, now: i32) -> Option<Slot> {
    if global::queued().is(0) {
        return None;
    }
    // The clock of a computer can be put back. Then the time says nothing, and the process has waited enough.
    let waited = |slot: Slot| now.wrapping_sub(slot.sent().get()).unsigned_abs();
    Slot::first(global::proc_high().get())
        .filter(|slot| can_start(worker, slot.row()))
        .min_by_key(|&slot| Reverse(waited(slot)))
}
#[inline(always)]
fn can_start(worker: WorkerId, row: &Process) -> bool {
    let kind = row.job().get().unwrap_or(Job::None);
    row.state().is(ProcessState::Ready)
        && knows(worker, row.job_program().get(), kind)
        && has_memory(worker, job_memory(row, kind, row.job_from().get()))
}
/// The Worker has copied out what the job had in its blocks.
#[unsafe(no_mangle)]
pub extern "C" fn finish_job(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let row = me.thread;
        free_job_blocks(locked, row.job_block().get(), row.job_bytes().get());
        locked.set(row.job(), Job::None);
        Ok::<_, Refusal>(())
    })
    .into()
}
pub fn free_job_blocks(me: Locked, first: BlockId, bytes: u32) {
    let mut count = 0;
    for block in blocks_of(first, bytes) {
        me.set(block.owner(), None);
        count += 1;
    }
    count_freed(me, count);
}
/// Blocks for what a job of the caller needs. They return with the job, or with the caller. The first of them and one more, or 0
/// when there are not so many behind each other.
#[unsafe(no_mangle)]
pub extern "C" fn reserve(caller: u32, bytes: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        // Of what is kept for the page, the first program that it starts may have some.
        let parent = me.process.parent().get();
        let is_for_page =
            me.process.is_page().get() || parent.is_some_and(|parent| parent.row().is_page().get());
        let count = bytes.div_ceil(BlockId::BYTES);
        Ok::<_, Refusal>(allocate(locked, me.slot.into(), count, is_for_page))
    })
    .into()
}
/// It needs them no more, before a job had them.
#[unsafe(no_mangle)]
pub extern "C" fn release_blocks(caller: u32, first: u32, bytes: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        free_job_blocks(locked, BlockId::at(first), bytes);
        Ok::<_, Refusal>(())
    })
    .into()
}
