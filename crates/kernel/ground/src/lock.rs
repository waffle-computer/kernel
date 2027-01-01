//! The lock on the tables, and what can be done while it is taken. It is the one that TypeScript uses.
//!
//! [`with`] takes it for the time of a closure, [`crate::edit::edit`] for one that changes files, and [`crate::change::commit`]
//! for a change that is made as a whole. Nobody else gets it. What the closure gets is the proof that the lock is taken, and functions that need the lock ask for that.
use crate::abi::layout::{FileKind, WorkerState};
use crate::abi::stored::{Bits, Stored};
use crate::abi::{Numbered, Refusal, Stop};
use crate::edit::tell_disk;
use crate::host;
use crate::ids::{FileId, InotifyId, Owner, Slot, TerminalId, WorkerId};
use crate::layout::{DiskState, store};
use crate::rows::Cut;
use crate::tables::files::{InFolder, mask_words};
use crate::tables::global;
use crate::tables::processes::Lives;
use crate::tables::sockets::Network;
use crate::tables::store::head;
use crate::undo::{self, Notes, settle, undo_with_readers};
use crate::word::{Count, Unnoted, Word};
use core::marker::PhantomData;
use core::mem::ManuallyDrop;

const SPINS: u32 = 200;

// What closes files is in the module around this crate, and every way in which Rust gives the lock back is here. TypeScript leaves
// a lock that a call in Rust has kept to [`abandon`], see `take` in `table-owner.ts`.
//
// SAFETY: each module that is made of this crate has both, with exactly this signature, or it does not link. They take the proof
// that the lock is taken, and only `Held` makes one.
unsafe extern "Rust" {
    /// Closes the files that messages have lost, and finds sockets that only messages have.
    safe fn finish_dropped(me: Locked<'_>);
    /// A change of `gone` was cut off behind a savepoint. Finishes what it was closing. `gone` is this Worker, or has stopped.
    safe fn finish_interrupted(me: Locked<'_>, gone: Owner);
}

/// Proof that this Worker does not have the lock. Whoever takes it borrows this until it is given back. So in between nobody takes
/// it once more, which would wait for itself, and nobody calls JavaScript, which would run while all others wait.
pub struct Outside(());
impl Outside {
    /// For the start of a call, because this Worker doesn't have the lock then. A second one under the lock would hide that it is
    /// taken, so `clippy.toml` has this on its list.
    #[inline(always)]
    pub fn at_the_start() -> Outside {
        Outside(())
    }
}

/// How a closure under the lock ends without its result.
pub trait Ending: From<Refusal> + Copy {
    /// Whether what it has changed is taken back.
    fn takes_back(self) -> bool;
}
impl Ending for Refusal {
    #[inline(always)]
    fn takes_back(self) -> bool {
        true
    }
}
/// Who waits has put itself on a list, and that stays.
impl Ending for Stop {
    #[inline(always)]
    fn takes_back(self) -> bool {
        match self {
            Stop::Refused(_) => true,
            Stop::NotYet(_)
            | Stop::FromDisk(_)
            | Stop::StillAsked(_)
            | Stop::LookAt(_)
            | Stop::Limited(_)
            | Stop::LimitedOnce(_) => false,
        }
    }
}
/// Does `work` with the lock. Its changes stay when it has a result, and are taken back when it refuses. Everybody whom it wants
/// to wake is woken after that.
///
/// `Refusal::Busy` when it takes long to get the lock, when an earlier call of this Worker was cut off, or when it was told to
/// stop. JavaScript waits, repairs or leaves then.
///
/// What this and the functions of [`Locked`] do is one call each, because most calls of the kernel are rare, and all of it in
/// each of them is half of the module. A call that programs make all the time has it inside, with the functions whose names end
/// with `_hot`.
#[inline(always)]
pub fn with<T, E: Ending>(
    outside: &mut Outside,
    worker: Owner,
    work: impl FnOnce(Locked<'_>) -> Result<T, E>,
) -> Result<T, E> {
    let Some(held) = Held::take_rarely(outside, worker) else {
        return Err(Refusal::Busy.into());
    };
    let result = work(held.changes());
    held.end_rarely(matches!(result, Err(ending) if ending.takes_back()));
    result
}
/// [`with`] with all of it in the caller, for a call that is hot.
#[inline(always)]
pub fn with_hot<T, E: Ending>(
    outside: &mut Outside,
    worker: Owner,
    work: impl FnOnce(Locked<'_>) -> Result<T, E>,
) -> Result<T, E> {
    let Some(held) = Held::take(outside, worker) else {
        return Err(Refusal::Busy.into());
    };
    let result = work(held.changes());
    match result {
        Err(ending) if ending.takes_back() => held.give_up(),
        _ => held.finish(),
    }
    result
}
/// Takes the lock from the Worker `gone`, puts right what it left half done, and gives the lock back. Answers what `settle` did.
/// Nothing when that Worker doesn't have the lock, or no longer: one that was told to stop may have won it once more, and whoever
/// waits may take it from there at any moment. What the list says is theirs then. So the swap comes first, and only who wins it
/// gets to the list.
///
/// # Safety
///
/// The caller must ensure that the Worker `gone` has stopped for good, and that `worker` doesn't have the lock.
#[inline(always)]
pub unsafe fn take_over(_: &mut Outside, worker: Owner, gone: Owner) -> Option<i32> {
    // Somebody may be asleep on the lock, and this makes sure that they are woken.
    let mine = owner_word(worker, life(worker)) | store::LOCK_WAITERS;
    if !replace(store::LOCK_NUMBER, gone.word(), mine) {
        return None;
    }
    let held = Held { worker };
    // Whoever had the lock may have said that it is at work. It is gone, so it doesn't say that this is over.
    head().at_work().put(0);
    let settled = settle();
    // The change may have been over, and only the disk not told yet. Or that Worker has said that the disk Worker is awake, and ended
    // before it woke it. Then `tell_disk` would believe that, and so would everybody after it. To wake it once too often does no harm.
    head().disk_state().store(DiskState::Awake);
    head().disk_wake().wake();
    held.savepoint();
    count_recovered(held.changes(), settled);
    note_terminals(held.changes());
    // Somebody else may get the lock before it is buried, and must not give it a program. What follows may already look for a Worker.
    if let Lives::In(gone) = Lives::from(gone) {
        held.changes().set(gone.row().state(), WorkerState::Dead);
    }
    held.savepoint();
    finish_interrupted(held.changes(), gone);
    held.finish();
    Some(settled)
}

/// A change was cut off, and only the lock's holder makes one. It may have taken the notes about terminals and served none, or
/// have changed a terminal and told nobody: output is shown only after the change that counts. Which terminal that was is not
/// known, so whoever gives this lock back looks after all of them.
#[inline(never)]
fn note_terminals(locked: Locked) {
    for terminal in TerminalId::first(TerminalId::MOST) {
        if terminal.row().is_used().get() {
            terminal.note(locked);
        }
    }
}
/// For whoever wants to know how often this was needed.
#[inline(always)]
fn count_recovered(me: Locked, settled: i32) {
    me.add(global::locks_recovered(), 1);
    if settled > 0 {
        me.add(global::updates_undone(), 1);
        me.add(global::words_undone(), settled);
    }
}

/// After a call of this Worker that was cut off, as by a full stack: takes its change back, or finishes it when it was done but for
/// its readers, gives the lock back, and wakes whoever the change was going to wake. Without this nobody else gets the lock until
/// this Worker makes its next change, and it may have nothing to do for long. A call that left nothing needs nothing, so this may
/// follow any error.
///
/// A call can make several changes with the lock. `go_on` does what the ones before have left to do, with the tables whole and before
/// anybody else gets the lock.
#[inline(always)]
pub fn abandon(_: &mut Outside, worker: Owner, go_on: impl FnOnce(Locked<'_>)) {
    let mine = owner_word(worker, life(worker));
    // Nobody works under it any more: that call is over, and `Outside` says that no other has begun.
    if is_owned_as(mine) && may_keep(worker, mine) {
        // It may have been a call in TypeScript, which says that it is at work.
        head().at_work().put(0);
        settle();
        let held = Held { worker };
        note_terminals(held.changes());
        // The change may have been over, and only the disk not told yet.
        tell_disk();
        // This may run out of stack too. Then the lock stays with this Worker. Its next call finds that, and TypeScript comes here
        // once more before it repeats the call.
        finish_interrupted(held.changes(), worker);
        // Closing files can end a process as well, so this comes behind it.
        go_on(held.changes());
        held.savepoint();
        return held.finish();
    }
    wake_marked(worker);
}

/// The lock is this Worker's. It has to be given back with one of the functions that take it. Dropping it any other way calls an
/// import that nobody offers. The compiler leaves that call out where it cannot happen, so it is only in the module when some
/// path forgets the lock, and then the build refuses the module.
#[must_use]
pub(crate) struct Held {
    worker: Owner,
}
impl Held {
    #[inline(always)]
    pub(crate) fn take(_: &mut Outside, worker: Owner) -> Option<Held> {
        if take(worker) {
            Some(Held { worker })
        } else {
            None
        }
    }
    #[inline(always)]
    pub(crate) fn take_rarely(_: &mut Outside, worker: Owner) -> Option<Held> {
        if take_rarely(worker) {
            Some(Held { worker })
        } else {
            None
        }
    }
    /// The lock that this Worker has kept with [`Held::keep`], or else as [`Held::take_rarely`]. A call that was cut off leaves it
    /// behind too, and then the change of that is still on the list.
    ///
    /// Only the disk Worker keeps it. That runs no program and buries nobody, so no call of it that was cut off leaves a process half
    /// ended behind, which somebody would have to go on with here.
    #[inline(always)]
    pub(crate) fn take_kept(outside: &mut Outside, worker: Owner) -> Option<Held> {
        if is_owned_as(owner_word(worker, life(worker))) && head().undo().is(0) {
            Some(Held { worker })
        } else {
            Held::take_rarely(outside, worker)
        }
    }
    /// The lock stays with this Worker when its call is over. The tables are whole here.
    #[inline(always)]
    pub(crate) fn keep(self) {
        self.savepoint();
        let _ = ManuallyDrop::new(self);
    }
    /// Gives the lock back, with the changes or without them.
    #[inline(always)]
    pub(crate) fn end_rarely(self, takes_back: bool) {
        end_rarely(ManuallyDrop::new(self).worker, takes_back);
    }
    /// The same for a change of files.
    #[inline(always)]
    pub(crate) fn end_edit(self, takes_back: bool) {
        end_edit(ManuallyDrop::new(self).worker, takes_back);
    }
    #[inline(always)]
    pub(crate) fn quiet(&self) -> Quiet<'_> {
        Quiet(PhantomData)
    }
    #[inline(always)]
    pub(crate) fn changes(&self) -> Locked<'_> {
        Locked {
            worker: self.worker,
            quiet: self.quiet(),
        }
    }
    #[inline(always)]
    pub(crate) fn savepoint(&self) {
        self.changes().savepoint();
    }
    /// The change is done, and what it leaves to do follows.
    #[inline(always)]
    pub(crate) fn finish(self) {
        self.savepoint();
        self.release();
    }
    /// The change failed. What it has written down since the last savepoint is taken back.
    #[inline(always)]
    pub(crate) fn give_up(self) {
        if !head().undo().is(0) {
            undo::undo();
        }
        self.release();
    }
    /// The same for a change that readers wait for. Their sequence words move on.
    #[inline(always)]
    pub(crate) fn give_up_with_readers(self) {
        undo_with_readers();
        self.release();
    }
    #[inline(always)]
    pub(crate) fn release(self) {
        // Also after an undo, because an earlier savepoint of the same call may have left some.
        if !Network::first_dropped().is(None) || Network::search_due().get() {
            finish_dropped(self.changes());
        }
        let worker = ManuallyDrop::new(self).worker;
        unlock();
        wake_marked(worker);
    }
}
#[inline(never)]
fn take_rarely(worker: Owner) -> bool {
    take(worker)
}
#[inline(never)]
fn end_rarely(worker: Owner, takes_back: bool) {
    let held = Held { worker };
    if takes_back {
        held.give_up();
    } else {
        held.finish();
    }
}
#[inline(never)]
fn end_edit(worker: Owner, takes_back: bool) {
    crate::edit::end(Held { worker }, takes_back);
}
// SAFETY: it takes nothing and gives nothing. No page offers it, so a module that has it is not even made.
#[link(wasm_import_module = "refused")]
unsafe extern "C" {
    #[link_name = "the lock is not given back"]
    safe fn forgotten();
}
impl Drop for Held {
    #[inline(always)]
    fn drop(&mut self) {
        forgotten();
    }
}

/// Proof that the lock is taken, so nobody else changes the tables. It is nothing at run time.
#[derive(Clone, Copy)]
pub struct Quiet<'held>(pub(crate) PhantomData<&'held Held>);

/// The same, and changes to the tables, each written down right before it is made. How much is written down is in the tables
/// only, so this is one register, and functions may pass it on.
#[derive(Clone, Copy)]
pub struct Locked<'held> {
    worker: Owner,
    quiet: Quiet<'held>,
}
impl<'held> Locked<'held> {
    #[inline(always)]
    pub fn worker(self) -> Owner {
        self.worker
    }
    #[inline(always)]
    pub fn quiet(self) -> Quiet<'held> {
        self.quiet
    }
    /// Change a word that others may already rely on.
    #[inline(always)]
    pub fn set<T: Stored>(self, word: &Word<T>, value: T::Written) {
        set_plain(self, word.plain(), T::bits(value));
    }
    #[inline(always)]
    pub fn add<T: Count>(self, word: &Word<T>, more: i32) {
        self.set(word.raw(), word.raw().get().wrapping_add(more));
    }
    /// [`Locked::set`] with all of it in the caller, for a call that is hot.
    #[inline(always)]
    pub fn set_hot<T: Stored>(self, word: &Word<T>, value: T::Written) {
        let mut notes = Notes::so_far(self.quiet);
        let word = notes.note_hot(word);
        notes.mark_alone().put(word, value);
    }
    #[inline(always)]
    pub fn add_hot<T: Count>(self, word: &Word<T>, more: i32) {
        self.set_hot(word.raw(), word.raw().get().wrapping_add(more));
    }
    /// Fill in a word that nobody relies on yet, see [`Unnoted`]. No undo puts it back.
    #[inline(always)]
    pub fn fill<W: Unnoted>(self, word: W, value: <W::What as Stored>::Written) {
        word.word().put(value);
    }
    /// The same, with whatever another word says.
    #[inline(always)]
    pub fn fill_from<W: Unnoted>(self, word: W, from: &Word<W::What>) {
        word.word().put_from(from);
    }
    /// Stores once more what a word says, in the one order that all Workers agree on. So of two that each change a word and then
    /// look at that of the other, one sees the other, also when the other has no lock.
    #[inline(always)]
    pub fn confirm<T: Stored<Bits = i32>>(self, word: &Word<T>) {
        word.confirm();
    }
    /// For several words that are written down before the first of them changes. That is less work than one by one.
    #[inline(always)]
    pub fn notes(self) -> Notes<'held> {
        Notes::so_far(self.quiet)
    }
    /// How many words this change has written down so far. For one that could be told to very many.
    #[inline(always)]
    pub fn written(self) -> u32 {
        head().undo().get() as u32
    }
    /// What a word said before this change began, or since the last `savepoint`. For what happens seldom.
    #[inline(always)]
    pub fn before(self, word: &Word<i32>) -> i32 {
        undo::before(word)
    }
    /// The tables are whole here, so what came before need not be undone. The lock stays taken.
    #[inline(always)]
    pub fn savepoint(self) {
        // The load looks useless. But without one after the last mark an engine may leave that mark out, because it is written
        // over here and this thread never reads it.
        let undo = head().undo();
        if !undo.is(0) {
            undo.put(0);
        }
    }
    /// Wake a process or thread when the lock is given back.
    #[inline(always)]
    pub fn wake(self, slot: Slot) {
        mark(self.worker, slot);
    }
    /// This Worker may change nothing from now on. It looks at its mark each time that it has got the lock, and whoever waits may
    /// take the lock from a Worker with this mark. So only who has the lock says so. No undo takes it back.
    #[inline(always)]
    pub fn retire(self, worker: WorkerId) {
        let life = life_of(worker.into());
        life.store(life.load() | store::IS_RETIRED);
    }
    /// Another Worker can have the number now, and a word of its own in the lock.
    #[inline(always)]
    pub fn admit(self, worker: WorkerId) {
        let life = life_of(worker.into());
        life.store((life.load() | store::IS_RETIRED) + 1);
    }
    /// The same for whoever waits until the system is over, or somebody leaves.
    #[inline(always)]
    pub fn wake_system(self) {
        self.wake_beside(beside::SYSTEM);
    }
    /// The same for whoever draws the terminals.
    #[inline(always)]
    pub fn wake_screen(self) {
        self.wake_beside(beside::SCREEN);
    }
    /// The same for the page when it watches files.
    #[inline(always)]
    pub fn wake_watcher(self, inotify: InotifyId) {
        let word = (self.worker.area().wakes_watchers()).at(inotify.index() / u32::BITS);
        word.put(word.get() | 1u32.wrapping_shl(inotify.index()));
        self.wake_beside(beside::WATCHERS);
    }
    /// The same for whoever watches which servers there are.
    #[inline(always)]
    pub fn wake_listeners(self) {
        self.wake_beside(beside::SERVERS);
    }
    #[inline(always)]
    fn wake_beside(self, who: u32) {
        let area = self.worker.area();
        let word = area.wakes_beside();
        word.put(word.get() | who);
        walk_to(self.worker, 1);
    }
}
/// Notes that this one is to be woken.
#[inline(always)]
fn mark(own: Owner, slot: Slot) {
    let part = slot.index() / u32::BITS;
    let word = own.area().wakes().at(part);
    word.put(word.get() | bit_of(slot));
    walk_to(own, part + 1);
}
/// Whoever gives the lock back looks at so many words of marks at least, and at all else that is to be done then.
#[inline(always)]
fn walk_to(own: Owner, words: u32) {
    let end = own.area().wakes_end();
    end.put(end.get().max(words));
}
#[inline(never)]
fn set_plain<T: Bits>(locked: Locked, word: &Word<T>, value: T) {
    locked.set_hot(word, value);
}
/// The bit of a process in its word of a list.
#[inline(always)]
pub fn bit_of(slot: Slot) -> u32 {
    1u32.wrapping_shl(slot.index())
}

// Waking

/// Who waits for something else than its own wake word, a bit each.
mod beside {
    pub const SYSTEM: u32 = 1;
    pub const SCREEN: u32 = 2;
    /// Whoever watches which servers there are.
    pub const SERVERS: u32 = 4;
    /// The page, when it watches files. The words beside this one say which of its watchers.
    pub const WATCHERS: u32 = 8;
}
/// The lock is free, and whoever a change was going to wake is woken.
#[inline(always)]
fn wake_marked(worker: Owner) {
    if !worker.area().wakes_end().is(0) {
        wake_all(worker);
    }
}
/// Each mark goes after its wake, and the one that says that there are any goes last. JavaScript hears of some, and a full stack
/// may cut that short: then the marks are still there, and `abandon` makes up for it, or the next call that gives the lock back.
/// To wake somebody twice does no harm. If this Worker ends before it is through, whoever buries it wakes everybody.
///
/// Whoever is woken first here also runs first, and may take all that the others were woken for too, such as the bytes of a pipe.
/// So it begins behind the process that was first the last time, and those that wait for the same thing take turns.
#[inline(never)]
fn wake_all(worker: Owner) {
    let area = worker.area();
    let end = area.wakes_end().get();
    let before = Slot::at(area.first_woken().get());
    let mut part = before.index() / u32::BITS;
    let mut open = !(bit_of(before) | (bit_of(before) - 1));
    let mut first = None;
    let mut woken = 0;
    // The part where it begins comes once more at the end, with its other processes.
    for _ in 0..=end {
        let word = area.wakes().at(part);
        while word.get() & open != 0 {
            let bit = (word.get() & open).trailing_zeros();
            let slot = Slot::at(part * u32::BITS + bit);
            wake_now(worker, slot);
            word.put(word.get() & !bit_of(slot));
            first = first.or(Some(slot));
            woken += 1;
        }
        open = u32::MAX;
        part = if part + 1 < end { part + 1 } else { 0 };
    }
    // One alone takes nobody's turn.
    if let Some(slot) = first
        && woken > 1
    {
        area.first_woken().put(slot.index());
    }
    if !area.wakes_beside().is(0) {
        wake_beside(worker);
    }
    if !area.closed().is(None) {
        tell_closed(worker);
    }
    area.wakes_end().put(0);
}
/// Nobody has this file in a folder of the computer any more, but the host has a descriptor of it. It hears so once the lock is given
/// back, because it may take long to close a file. Until then the row is not free.
///
/// Every way in which a file is closed comes here, and none has to think of the host. If this Worker ends before it has told, whoever
/// buries it takes its files over with this.
#[inline(never)]
pub fn tell_later(me: Locked, file: FileId) {
    let row = file.row();
    let area = me.worker().area();
    me.set(row.next_closed(), area.closed().get());
    me.set(row.in_folder(), InFolder::told_by(me.worker()));
    me.set(area.closed(), Some(file));
    walk_to(me.worker(), 1);
}
/// Each row is free after the host has heard of it, and somebody else may have it at once. When JavaScript is cut short here, as by a
/// full stack, that file is still the first of them, and the host hears of it once more.
#[inline(never)]
fn tell_closed(worker: Owner) {
    let area = worker.area();
    let first = area.closed();
    while let Some(file) = first.get() {
        let row = file.row();
        if let Some(errno) = host::closed(row.ticket().get()) {
            area.close_errno().put(errno.number());
        }
        first.put(row.next_closed().get());
        // Nobody else writes this row, with or without the lock, until this word says that it is free.
        row.kind().store(FileKind::Free);
    }
}
#[inline(never)]
fn wake_beside(worker: Owner) {
    let area = worker.area();
    let waiting = area.wakes_beside();
    if waiting.get() & beside::SYSTEM != 0 {
        global::over_wake().wake();
    }
    if waiting.get() & beside::SCREEN != 0 {
        global::screen_wake().wake();
    }
    if waiting.get() & beside::SERVERS != 0 {
        Network::listeners().wake();
    }
    if waiting.get() & beside::WATCHERS != 0 {
        wake_watchers(worker);
    }
    waiting.put(0);
}
/// The page watches files, and some of its watchers have something to read.
#[inline(never)]
fn wake_watchers(worker: Owner) {
    for part in 0..InotifyId::WORDS as u32 {
        let word = worker.area().wakes_watchers().at(part);
        while !word.is(0) {
            let bit = word.get().trailing_zeros();
            let watcher = InotifyId::at(part * u32::BITS + bit);
            watcher.row().page_wake().wake();
            word.put(word.get() & !1u32.wrapping_shl(bit));
        }
    }
}
/// A process sees that its wake word moved, and the Worker where it lives sleeps on one word for all its processes.
#[inline(always)]
fn wake_now(own: Owner, slot: Slot) {
    let row = slot.row();
    row.wake().add_one();
    match row.worker().load() {
        Lives::Nowhere => {}
        Lives::Elsewhere(_) => row.wake().notify(u32::MAX),
        Lives::In(worker) if Owner::from(worker) == own => host::woken(slot),
        Lives::In(worker) => {
            let there = worker.row();
            there
                .woken()
                .at(slot.index() / u32::BITS)
                .set_bits(bit_of(slot));
            wake_worker(worker);
        }
    }
}

/// Wakes somebody at once, after a change that needs no lock.
#[inline(always)]
pub fn wake_one(_: &mut Outside, own: Owner, slot: Slot) {
    mark(own, slot);
    wake_all(own);
}
/// Everybody looks again at what they wait for, also those who wait for the lock. For when somebody may have changed something and
/// told nobody.
#[inline(never)]
pub fn wake_everybody(_: &mut Outside, own: Owner) {
    head().lock().raw().notify(u32::MAX);
    for slot in Slot::first(Slot::count()) {
        let row = slot.row();
        row.wake().add_one();
        match row.worker().load() {
            Lives::Elsewhere(_) => row.wake().notify(u32::MAX),
            Lives::In(worker) if Owner::from(worker) == own => host::woken(slot),
            Lives::In(_) | Lives::Nowhere => {}
        }
    }
    for worker in WorkerId::first(WorkerId::MOST) {
        for part in 0..mask_words() {
            worker.row().woken().at(part).set_bits(u32::MAX);
        }
        wake_worker(worker);
    }
}
/// It sleeps on one word for all its processes, and on another one when it has the programs without the tables.
#[inline(always)]
fn wake_worker(worker: WorkerId) {
    worker.row().wake().wake();
    if worker == WorkerId::LANES {
        host::ring();
    }
}

// The lock itself. It counts Workers from 1, because 0 means that nobody has it.

/// How often this number was given to another Worker, and whether the one that has it now was told to stop. The count doesn't
/// change as long as a Worker runs, so its own calls may read it again each time.
#[inline(always)]
fn life(worker: Owner) -> i32 {
    life_of(worker).get()
}
#[inline(always)]
fn life_of(worker: Owner) -> &'static Word<i32> {
    head().retired().at(worker.word() as u32)
}
/// A stopped Worker leaves outstanding part ownership to burial, which
/// invalidates the copies before waking the next holder.
#[inline(always)]
pub fn is_retired(worker: Owner) -> bool {
    life_of(worker).load() & store::IS_RETIRED != 0
}
/// What the lock says when this Worker has it, as `ownerWord` in TypeScript. The next one with the same number has another word.
/// So who has looked at the lock and swaps later doesn't take it from that one by mistake.
#[inline(always)]
fn owner_word(worker: Owner, life: i32) -> i32 {
    let turns = (life as u32 >> 1).wrapping_mul(store::LOCK_NUMBER as u32 + 1);
    (turns as i32 | worker.word()) & store::LOCK_OWNER
}
#[inline(always)]
fn take(worker: Owner) -> bool {
    let mine = owner_word(worker, life(worker));
    if !head().lock().exchange(0, mine) && !spin(mine) {
        return false;
    }
    may_keep(worker, mine)
}
/// Whether this Worker goes on with the lock that it has just found to be its own. One that was told to stop gives it back. Not
/// before it has the lock: whoever tells it to stop has the lock at that moment.
#[inline(always)]
fn may_keep(worker: Owner, mine: i32) -> bool {
    if life(worker) & store::IS_RETIRED != 0 {
        release_for(mine);
        return false;
    }
    true
}
#[inline(never)]
fn spin(mine: i32) -> bool {
    let lock = head().lock();
    if is_owned_as(mine) {
        return false;
    }
    (0..SPINS).any(|_| lock.load() == 0 && lock.exchange(0, mine))
}
/// After retiring a Worker under the lock, the page can release a lock it won just before
/// checking retirement. It cannot have started a change. A waiter may have taken over since.
#[inline(always)]
pub fn release_retired(worker: WorkerId) {
    let owner = Owner::from(worker);
    let retired = life(owner);
    if retired & store::IS_RETIRED != 0 {
        release_for(owner_word(owner, retired));
    }
}
/// This Worker was told to stop. Somebody may have taken the lock from it already, and then it is theirs.
#[cold]
#[inline(never)]
fn release_for(mine: i32) {
    if replace(store::LOCK_OWNER, mine, 0) {
        head().lock().notify(1);
    }
}
/// Puts `word` in place of whatever says that the lock is `owner`'s, unless it is somebody else's by then. `part` says whether
/// `owner` is a whole word or only a number. A number does for somebody who is gone, because nobody gets it before that Worker
/// is cleared away.
#[inline(always)]
fn replace(part: i32, owner: i32, word: i32) -> bool {
    let lock = head().lock();
    loop {
        let seen = lock.load();
        if seen & part != owner {
            return false;
        }
        // It fails when somebody has just noted in the same word that they wait. The lock is still the owner's then.
        if lock.exchange(seen, word) {
            return true;
        }
    }
}
/// The page leaves a note when it finds the lock taken, and whoever had it looks after giving it back.
#[inline(always)]
fn unlock() {
    let lock = head().lock();
    if lock.swap(0) & store::LOCK_WAITERS != 0 {
        lock.notify(1);
    }
    if global::notes().load() != 0 {
        host::notes();
    }
}
/// Whether the lock belongs to the Worker with this word.
#[inline(always)]
fn is_owned_as(mine: i32) -> bool {
    head().lock().load() & store::LOCK_OWNER == mine
}
/// Whether anybody has the lock.
#[inline(always)]
pub fn is_taken() -> bool {
    head().lock().load() != 0
}
