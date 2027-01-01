//! Locks on files, as on Linux: `flock` for an open file, and ranges of bytes for a process or an open file. They keep out nobody
//! but others who ask for a lock.
//!
//! Whoever finds a lock in the way waits on the list of that file. Everybody on it asks again when a lock there goes or gets
//! smaller. Two processes that wait for each other would sleep for good, so a thread notes for whom it waits, and whoever would
//! close such a circle hears of it instead.
//!
//! Locks go with whoever has them: those of a process with the first descriptor of the file that it closes, and those of an open
//! file with the last one that anybody has. [`descriptor_closed`] and [`reference_dropped`] are for that.
use crate::calls::{Caller, begin, is_stored};
use crate::held::{Step, hold, opened};
use crate::waits::{wait_in, wake_waiters};
use abi::layout::{Errno, FileKind, LockKind, LockMode, ProcessState, Whence};
use abi::locks::{KEPT_FOR_RANGE, LockAsk};
use abi::{Answer, Numbered, Refusal, Reply, Stop};
use ground::Cut;
use ground::ids::{FileId, LockId, Node, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::files::{Descriptor, File, words_in_use};
use ground::tables::global;
use ground::tables::locks::{Lock, LockOwner, LockPlace, Waiter, waiters_of};
use ground::tables::processes::Pid;
use ground::word::Named;

/// The last byte of a range without an end. JavaScript counts as far.
const NO_END: i64 = (1 << 53) - 1;
/// A change makes at most two rows: the lock itself, and the rest of one that it cuts in two.
const MOST_NEW: u32 = 2;

/// What `fd_lock` or `flock` asks for. Nothing where a number is none that we know.
#[derive(Clone, Copy)]
struct Asked {
    kind: Option<LockKind>,
    ask: Option<LockAsk>,
    mode: Option<LockMode>,
    whence: Option<Whence>,
    start: i64,
    /// 0 for all that comes, and below 0 for what is before `start`.
    length: i64,
}
/// A lock as it would be in the table. With the mode `None` its owner gives up what it has there.
#[derive(Clone, Copy)]
struct Wanted {
    kind: LockKind,
    owner: LockOwner,
    place: LockPlace,
    mode: LockMode,
    start: i64,
    end: i64,
}
impl Asked {
    /// The checks are in the order in which Linux makes them.
    #[inline(always)]
    fn on(self, me: Caller, file: FileId) -> Result<(LockAsk, Wanted), Refusal> {
        let (Some(kind), Some(ask), Some(whence)) = (self.kind, self.ask, self.whence) else {
            return Err(Errno::EINVAL.into());
        };
        let is_lock = matches!(self.mode, Some(LockMode::Read | LockMode::Write));
        if ask == LockAsk::Get && !is_lock {
            return Err(Errno::EINVAL.into());
        }
        let row = file.row();
        let place = place_of(row).ok_or(Errno::EBADF)?;
        let (start, end) = self.range(base_of(row, whence)?)?;
        let mode = self.mode.ok_or(Errno::EINVAL)?;
        let owner = match kind {
            LockKind::Process => me.process.pid().get().into(),
            LockKind::Flock | LockKind::File => file.into(),
        };
        let flags = row.flags().get();
        let is_open_for_it = match mode {
            LockMode::Read => flags.may_read(),
            LockMode::Write => flags.may_write(),
            LockMode::None => true,
        };
        let needs_access = kind != LockKind::Flock && ask != LockAsk::Get;
        if needs_access && !is_open_for_it {
            return Err(Errno::EBADF.into());
        }
        let wanted = Wanted {
            kind,
            owner,
            place,
            mode,
            start,
            end,
        };
        Ok((ask, wanted))
    }
    /// The first and the last byte.
    #[inline(always)]
    fn range(self, base: i64) -> Result<(i64, i64), Errno> {
        let from = base.saturating_add(self.start);
        let to = from.saturating_add(self.length);
        let start = from.min(to);
        let end = if self.length == 0 {
            NO_END
        } else {
            from.max(to).saturating_sub(1)
        };
        if start < 0 {
            return Err(Errno::EINVAL);
        }
        if start > NO_END || end > NO_END {
            return Err(Errno::EOVERFLOW);
        }
        Ok((start, end))
    }
}
/// Where a range begins that is told from there. Only a file has a position and a size, and for one in a folder of the computer the host
/// knows them.
#[inline(always)]
fn base_of(row: &File, whence: Whence) -> Result<i64, Refusal> {
    let kind = row.kind().get();
    if kind == Some(FileKind::Folder) && whence != Whence::Set {
        return Err(Refusal::Outside);
    }
    let handle = row.handle().get();
    let Some(handle) = handle.filter(|_| is_stored(kind)) else {
        return Ok(0);
    };
    let base = match whence {
        Whence::Set => 0.0,
        Whence::Cur => handle.row().position().get(),
        Whence::End => match handle.row().node().get() {
            Some(Node::Stored(inode)) => inode.row().size().get(),
            Some(Node::Computed(_)) | None => 0.0,
        },
    };
    Ok(base as i64)
}
impl Wanted {
    #[inline(always)]
    fn has_owner_of(self, row: &Lock) -> bool {
        row.kind().is(Some(self.kind)) && row.owner().is(self.owner)
    }
}

/// `kind` and `ask` are of `LockKind` and `LockAsk`. When a `Get` finds a lock in the way, this answers 1, and the lock is on the
/// stage as `fd_lock` tells it.
#[unsafe(no_mangle)]
pub extern "C" fn lock(
    caller: u32,
    fd: i32,
    kind: i32,
    ask: i32,
    mode: i32,
    whence: i32,
    start: i64,
    length: i64,
    how: u32,
) -> Reply {
    let (me, mut outside) = begin(caller);
    let asked = Asked {
        kind: LockKind::from_number(kind),
        ask: LockAsk::from_number(ask),
        mode: LockMode::from_number(mode),
        whence: Whence::from_number(whence),
        start,
        length,
    };
    lock::with_hot(&mut outside, me.worker, |locked| {
        // Linux looks at the operation of a `flock` before the descriptor, and at the numbers of an `fcntl` after it.
        if asked.kind == Some(LockKind::Flock) && asked.mode.is_none() {
            return Err(Errno::EINVAL.into());
        }
        let file = file_of(me, fd, Step(how))?;
        let (ask, wanted) = match asked.on(me, file) {
            // Commit the reference before the host looks up the position or size.
            Err(Refusal::Outside) if me.has_threads() => {
                hold(locked, me, file);
                return Ok(Ok(KEPT_FOR_RANGE));
            }
            other => other?,
        };
        if ask != LockAsk::Get {
            begin_change(locked, me, wanted);
        }
        let holder = match wanted.mode {
            LockMode::None => None,
            LockMode::Read | LockMode::Write => conflict(locked.quiet(), wanted),
        };
        match (ask, holder) {
            (LockAsk::Get, None) => Ok(Ok(0)),
            (LockAsk::Get, Some(holder)) => {
                tell(me, holder.row());
                Ok(Ok(1))
            }
            (LockAsk::Set, Some(_)) => Ok(Err(Errno::EAGAIN)),
            (LockAsk::SetWait, Some(holder)) => wait_for(locked, me, file, wanted, holder),
            // A concurrent close released the process's locks. Like Linux fcntl_setlk, check the descriptor
            // before adding a new lock, but let an unlock finish on the file we kept.
            (LockAsk::Set | LockAsk::SetWait, None)
                if wanted.kind == LockKind::Process
                    && wanted.mode != LockMode::None
                    && !stands_for(me, fd, file) =>
            {
                Ok(Err(Errno::EBADF))
            }
            (LockAsk::Set | LockAsk::SetWait, None) => Ok(put(locked, wanted).map(|()| 0)),
        }
    })
    .and_then(|changed| changed.map_err(Stop::from))
    .into()
}
/// The page closes a file of its own. The caller, which need not have that open, loses its ranges there, as with a descriptor.
#[unsafe(no_mangle)]
pub extern "C" fn unlock_ranges(caller: u32, node: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if let Some(node) = Node::from_word(node) {
            let owner = me.process.pid().get().into();
            give_up(locked, LockPlace::of_store(node), owner, Loss::Ranges);
        }
        Ok::<(), Refusal>(())
    })
    .into()
}
/// As `opened`, but a mere name can't be locked.
#[inline(always)]
fn file_of(me: Caller, fd: i32, step: Step) -> Result<FileId, Refusal> {
    let file = opened(me, fd, step)?;
    let row = file.row();
    if row.flags().get().is_path_only() {
        return Err(Errno::EBADF.into());
    }
    Ok(file)
}
#[inline(always)]
fn stands_for(me: Caller, fd: i32, file: FileId) -> bool {
    me.descriptor(fd).map(Descriptor::file) == Some(file)
}
/// Puts the lock that is in the way on the stage.
#[inline(always)]
fn tell(me: Caller, row: &Lock) {
    /// As Linux tells of a lock that no process has.
    const NOBODY: Pid = Pid(-1);
    let pid = if row.kind().is(Some(LockKind::Process)) {
        row.owner().get().pid()
    } else {
        NOBODY
    };
    let mode = row.mode().raw().get() as u32;
    let stage = me.area().stage();
    stage.put_word(0, mode);
    stage.put_word(4, pid.0 as u32);
    tell_range(me, row.start().get(), row.end().get());
}
#[inline(always)]
fn tell_range(me: Caller, start: i64, end: i64) {
    let length = if end == NO_END { 0 } else { end - start + 1 };
    let stage = me.area().stage();
    stage.put_long(8, start as u64);
    stage.put_long(16, length as u64);
}

/// Gives up what the caller loses in any case. As on Linux, `flock` gives up the old lock before it asks for the new one, so that
/// two who both want more can't wait for each other. That stays, also when the call fails then.
#[inline(always)]
fn begin_change(me: Locked, caller: Caller, wanted: Wanted) {
    stop_waiting(me, caller.slot);
    if wanted.kind == LockKind::Flock {
        give_up(me, wanted.place, wanted.owner, Loss::FlockBut(wanted.mode));
    }
}
/// Meanwhile somebody may move the position or the end of the file. The range stays what it was when the call began, as on Linux, so
/// the caller hears here which one that is.
#[inline(always)]
fn wait_for(
    me: Locked,
    caller: Caller,
    file: FileId,
    wanted: Wanted,
    holder: LockId,
) -> Result<Result<u32, Errno>, Stop> {
    let (holds, holder) = (holder.row().kind().get(), holder.row().owner().get());
    let holds = holds.unwrap_or(LockKind::Flock);
    // As on Linux, only a process hears that it would close a circle, and only waits for a process are part of one.
    if wanted.kind == LockKind::Process
        && waits_for(me.quiet(), Waiter::of(holds, holder), wanted.owner.pid())
    {
        return Ok(Err(Errno::EDEADLK));
    }
    if holds == LockKind::Process {
        let wait = caller.slot.lock_wait();
        me.set(wait.waiter(), Some(Waiter::of(wanted.kind, wanted.owner)));
        me.set(wait.blocker(), holder.pid());
    }
    tell_range(caller, wanted.start, wanted.end);
    let seen = wait_in(me, caller, file, waiters_of(wanted.place));
    Err(Stop::NotYet(seen))
}

// What is in the table

/// All locks there are. Behind the last of them nobody has to look.
#[inline(always)]
fn all(_: Quiet) -> impl Iterator<Item = LockId> {
    LockId::first(LockId::MOST)
        .filter(|lock| !lock.row().kind().is(None))
        .take(global::locks().get() as usize)
}
#[inline(always)]
fn all_on(quiet: Quiet, place: LockPlace) -> impl Iterator<Item = LockId> {
    all(quiet).filter(move |lock| lock.row().place().is(Some(place)))
}
/// The first lock of somebody else that is in the way. `flock` knows only its own kind, and the other two know each other.
#[inline(always)]
fn conflict(quiet: Quiet, wanted: Wanted) -> Option<LockId> {
    let is_flock = wanted.kind == LockKind::Flock;
    all_on(quiet, wanted.place).find(|lock| {
        let row = lock.row();
        let knows = row.kind().is(Some(LockKind::Flock)) == is_flock;
        let excludes = wanted.mode == LockMode::Write || row.mode().is(LockMode::Write);
        let meets = row.start().get() <= wanted.end && wanted.start <= row.end().get();
        knows && excludes && meets && !wanted.has_owner_of(row)
    })
}
/// Puts the lock among those that its owner has: they are cut where it lies over them, and joined where they are alike.
#[inline(always)]
fn put(me: Locked, wanted: Wanted) -> Result<(), Errno> {
    // One of another mode that goes on at both sides. Nothing else of this owner touches the range then.
    let cut = all_on(me.quiet(), wanted.place).find(|lock| {
        let row = lock.row();
        let goes_on = row.start().get() < wanted.start && row.end().get() > wanted.end;
        goes_on && !row.mode().is(wanted.mode) && wanted.has_owner_of(row)
    });
    let is_lock = wanted.mode != LockMode::None;
    let most_new = if is_lock {
        MOST_NEW
    } else {
        cut.is_some() as u32
    };
    if LockId::MOST - global::locks().get() < most_new {
        return Err(Errno::ENOLCK);
    }
    let (wanted, is_less) = match cut {
        Some(cut) => {
            cut_in_two(me, cut.row(), wanted);
            (wanted, true)
        }
        None => make_room(me, wanted),
    };
    if is_lock {
        let Wanted {
            kind,
            owner,
            place,
            mode,
            start,
            end,
        } = wanted;
        add(me, kind, owner, place, mode, start, end);
    }
    if is_less {
        wake(me, wanted.place);
    }
    Ok(())
}
/// The rest behind `wanted` gets a row of its own.
#[inline(always)]
fn cut_in_two(me: Locked, row: &Lock, wanted: Wanted) {
    let (kind, owner, place) = (wanted.kind, wanted.owner, wanted.place);
    let mode = row.mode().get().unwrap_or(LockMode::Write);
    add(
        me,
        kind,
        owner,
        place,
        mode,
        wanted.end + 1,
        row.end().get(),
    );
    me.set(row.end(), wanted.start - 1);
}
/// What the owner has there already goes, or gets shorter. The lock comes back with whatever it is joined with, and whether
/// others may get in now.
#[inline(always)]
fn make_room(me: Locked, mut wanted: Wanted) -> (Wanted, bool) {
    let mut is_less = false;
    for lock in all_on(me.quiet(), wanted.place) {
        let row = lock.row();
        if !wanted.has_owner_of(row) {
            continue;
        }
        let (start, end) = (row.start().get(), row.end().get());
        let is_alike = row.mode().is(wanted.mode);
        // Those that are alike are also joined when they only touch.
        let margin = is_alike as i64;
        if end + margin < wanted.start || start > wanted.end + margin {
            continue;
        }
        if is_alike {
            wanted.start = wanted.start.min(start);
            wanted.end = wanted.end.max(end);
            free(me, lock);
            continue;
        }
        is_less = true;
        if start < wanted.start {
            me.set(row.end(), wanted.start - 1);
        } else if end > wanted.end {
            me.set(row.start(), wanted.end + 1);
        } else {
            free(me, lock);
        }
    }
    (wanted, is_less)
}
/// `put` has looked that there is room. Every word is written down, because the same change may have freed the row.
#[inline(never)]
fn add(
    me: Locked,
    kind: LockKind,
    owner: LockOwner,
    place: LockPlace,
    mode: LockMode,
    start: i64,
    end: i64,
) {
    let free = LockId::first(LockId::MOST)
        .map(LockId::row)
        .find(|row| row.kind().is(None));
    let Some(row) = free else {
        ground::broken(ground::Place::FreeRowsMissing, 0);
    };
    let mut notes = me.notes();
    let kinds = notes.note_hot(row.kind());
    let owners = notes.note_hot(row.owner());
    let places = notes.note_hot(row.place());
    let modes = notes.note_hot(row.mode());
    let starts = notes.note_hot(row.start());
    let ends = notes.note_hot(row.end());
    let count = notes.note_hot(global::locks());
    let marked = notes.mark();
    marked.put(kinds, Some(kind));
    marked.put(owners, owner);
    marked.put(places, Some(place));
    marked.put(modes, mode);
    marked.put(starts, start);
    marked.put(ends, end);
    marked.put(count, count.get() + 1);
}
#[inline(always)]
fn free(me: Locked, lock: LockId) {
    me.set_hot(lock.row().kind(), None);
    me.add_hot(global::locks(), -1);
}

// Giving up

/// What an owner loses of the locks that it has on a file.
#[derive(Clone, Copy)]
enum Loss {
    /// The ranges of a process.
    Ranges,
    /// Whatever an open file has.
    OfFile,
    /// The `flock` of an open file, unless it has this mode.
    FlockBut(LockMode),
}
/// Others may get in then.
#[inline(never)]
fn give_up(me: Locked, place: LockPlace, owner: LockOwner, loss: Loss) {
    let before = global::locks().get();
    for lock in all_on(me.quiet(), place) {
        let row = lock.row();
        let is_meant = match loss {
            Loss::Ranges => row.kind().is(Some(LockKind::Process)),
            Loss::OfFile => !row.kind().is(Some(LockKind::Process)),
            Loss::FlockBut(mode) => row.kind().is(Some(LockKind::Flock)) && !row.mode().is(mode),
        };
        if is_meant && row.owner().is(owner) {
            free(me, lock);
        }
    }
    if !global::locks().is(before) {
        wake(me, place);
    }
}
/// Which file an open file is on. Everything can have locks.
#[inline(always)]
fn place_of(row: &File) -> Option<LockPlace> {
    let kind = row.kind().get();
    if kind == Some(FileKind::Folder) {
        return LockPlace::in_folder(row.in_folder().get());
    }
    if !is_stored(kind) {
        return kind.map(|kind| LockPlace::elsewhere(kind, row.target().get()));
    }
    let node = row.handle().get()?.row().node().get();
    node.map(LockPlace::of_store)
}
/// A process has closed a descriptor. It loses its ranges on that file, whatever other descriptors it has for it.
#[inline(always)]
pub fn descriptor_closed(me: Locked, pid: Pid, file: FileId) {
    if !global::locks().is(0) {
        give_up_ranges(me, pid, file);
    }
}
#[inline(never)]
fn give_up_ranges(me: Locked, pid: Pid, file: FileId) {
    let Some(place) = place_of(file.row()) else {
        return;
    };
    give_up(me, place, pid.into(), Loss::Ranges);
}
/// Somebody is about to have this open file no more, and names it nowhere now. With the last one its own locks go.
#[inline(always)]
pub fn reference_dropped(me: Locked, file: FileId) {
    if !global::locks().is(0) {
        give_up_kept(me, file);
    }
}
/// The process `ending` is over, but this file of it stays open, because its Worker may still move the position. The locks don't
/// wait for that: those of the process go, and those of the file when only such processes have it.
#[inline(always)]
pub fn stays_open(me: Locked, ending: Slot, file: FileId) {
    if !global::locks().is(0) {
        unlock_kept(me, ending, file);
    }
}
#[inline(never)]
fn unlock_kept(me: Locked, ending: Slot, file: FileId) {
    give_up_ranges(me, ending.row().pid().get(), file);
    if file.row().refs().get() <= kept_by_ended(me.quiet(), file, Some(ending)) {
        closed(me, file);
    }
}
/// Nobody has this open file any more, or nobody who runs. Its own locks go.
#[inline(never)]
pub fn closed(me: Locked, file: FileId) {
    if let Some(place) = place_of(file.row()) {
        give_up(me, place, file.into(), Loss::OfFile);
    }
}
#[inline(never)]
fn give_up_kept(me: Locked, file: FileId) {
    // Processes that are over may still have it, whose Worker isn't gone yet. Its locks don't wait for that.
    if file.row().refs().get() - 1 <= kept_by_ended(me.quiet(), file, None) {
        closed(me, file);
    }
}
/// How often those have an open file that nobody runs any more, but whose Worker may still write. `ending` is about to be one.
#[inline(always)]
fn kept_by_ended(_: Quiet, file: FileId, ending: Option<Slot>) -> u32 {
    let mut count = 0;
    for slot in Slot::first(Slot::count()) {
        let row = slot.row();
        if row.held_by().is(None) {
            continue;
        }
        let kept = [row.uses(), row.uses_too()];
        count += kept.iter().filter(|word| word.is(Some(file))).count() as u32;
        if ending != Some(slot) && row.state().is(ProcessState::Running) {
            continue;
        }
        let fds = 0..row.fd_high().get();
        let descriptors = fds.filter_map(|fd| row.fds().at(fd).get());
        count += descriptors
            .filter(|descriptor| descriptor.file() == file)
            .count() as u32;
    }
    count
}

// Who waits for whom

/// The thread waits for no lock any more: its call is over, or a handler runs, or it was woken.
#[inline(always)]
pub fn stop_waiting(me: Locked, slot: Slot) {
    let waiter = slot.lock_wait().waiter();
    if !waiter.is(None) {
        me.set(waiter, None);
    }
}
/// Everybody who waits for this file asks again, so until then nobody of them waits for anyone.
#[inline(never)]
fn wake(me: Locked, place: LockPlace) {
    let list = waiters_of(place);
    for part in 0..words_in_use(me) {
        let mut waiting = list.waiting.at(part).get();
        while waiting != 0 {
            stop_waiting(me, Slot::at(part * u32::BITS + waiting.trailing_zeros()));
            waiting &= waiting - 1;
        }
    }
    wake_waiters(me, list);
}
/// Whether `next` waits, by way of any number of others, for `owner`. As on Linux, one thread that waits is enough for that, and
/// of several in a process only one counts.
#[inline(always)]
fn waits_for(_: Quiet, mut next: Waiter, owner: Pid) -> bool {
    for _ in 0..Slot::count() {
        if next == owner.into() {
            return true;
        }
        let mut waits = Slot::first(Slot::count()).map(Slot::lock_wait);
        let Some(wait) = waits.find(|wait| wait.waiter().is(Some(next))) else {
            return false;
        };
        next = wait.blocker().get().into();
    }
    false
}
