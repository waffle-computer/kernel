//! What every change of a file does to its inode: its times, and that the disk Worker has to save it.
use crate::create::runs_as_group;
use crate::needs::Need;
use crate::path::Who;
use abi::Refusal;
use abi::layout::{Durable, Errno, mode_bit, mode_flag, store};
use ground::edit::Edit;
use ground::ids::InodeId;
use ground::lock::{Locked, Quiet};
use ground::tables::processes::{Process, Uid};
use ground::tables::store::{Inode, Mode, head};
use ground::word::{Named, Word};

/// The time that programs are told, and the one that no other change has. The same, unless the clock was put back.
#[derive(Clone, Copy)]
pub struct Times {
    pub now: i64,
    pub latest: i64,
}
impl Times {
    /// Takes the time for a change. `ms` is what the clock said just before. Each time is later than all before it in this volume,
    /// if only by a nanosecond. It is not undone: nobody minds a time that was not used.
    #[inline(always)]
    pub fn take(_: Quiet, ms: f64) -> Times {
        const NS_PER_MS: i64 = 1_000_000;
        let clock = ms as i64 * NS_PER_MS;
        let last = head().latest().get();
        let latest = if clock > last { clock } else { last + 1 };
        // Many changes in one millisecond keep their order in what programs see. A clock that was put back shows.
        let is_put_back = (last >> 32) - (clock >> 32) > 1;
        head().latest().put(latest);
        Times {
            now: if is_put_back { clock } else { latest },
            latest,
        }
    }
}

/// Whether a disk Worker takes changes out of the shared memory, onto a disk or into its own. Without one nothing ever leaves it.
#[inline(always)]
pub fn has_disk_worker() -> bool {
    !head().durable().is(Durable::No)
}
/// Whether the disk Worker has the files of this volume.
#[inline(always)]
pub fn is_kept(volume: i32) -> bool {
    volume == store::FIRST_VOLUME && has_disk_worker()
}
/// The disk has no room for more than what is unsaved now, and that is where files of this volume are.
#[inline(always)]
pub fn lacks_room(volume: i32) -> bool {
    head().full().load() != 0 && volume == store::FIRST_VOLUME
}
/// What a call says that finds no free row for something in this volume, or not the `pages` that it needs. The disk Worker may make
/// room.
#[inline(always)]
pub fn no_room(edit: Edit, volume: i32, pages: u32) -> Refusal {
    if !has_disk_worker() {
        return Errno::ENOSPC.into();
    }
    let need = if lacks_room(volume) {
        Need::Save(pages)
    } else {
        Need::Room(pages)
    };
    need.note(edit.worker().area())
}
/// Tells the disk Worker to save a row, whose list `list` is. Only what is in its volume.
#[inline(always)]
pub fn dirty<Id: Named>(edit: Edit, is_kept: bool, link: &Word<i32>, list: &Word<i32>, id: Id) {
    if !is_kept {
        return;
    }
    edit.is_for_disk();
    put_on(*edit, link, list, id);
}
#[inline(always)]
fn put_on<Id: Named>(me: Locked, link: &Word<i32>, list: &Word<i32>, id: Id) {
    if link.is(0) {
        me.set(link, list.get());
        me.set(list, id.word());
    }
}
/// The names of this one have left memory, and nobody has it open any more. So the disk Worker may take its row back. Nobody reads
/// anything else then, and so no reader has to wait.
#[inline(always)]
pub fn hand_back(me: Locked, inode: InodeId) {
    let row = inode.row();
    if is_kept(row.volume().get()) {
        put_on(me, row.dirty(), head().dirty_inodes(), inode);
        me.tell_disk();
    }
}
#[inline(always)]
pub fn dirty_inode(edit: Edit, inode: InodeId) {
    let row = inode.row();
    let is_kept = is_kept(row.volume().get());
    dirty(edit, is_kept, row.dirty(), head().dirty_inodes(), inode);
}

/// The names in a directory changed. Its readers wait already.
#[inline(always)]
pub fn touch_directory(edit: Edit, inode: InodeId, times: Times) {
    let row = inode.row();
    let mut notes = edit.notes();
    let modified = notes.note(row.modified());
    let changed = notes.note(row.changed());
    let marked = notes.mark();
    marked.put(modified, times.now);
    marked.put(changed, times.latest);
    dirty_inode(edit, inode);
}
/// The bytes of a file changed, and with them its size. Its readers wait already. `by` is the program that has done it, and nobody
/// when the file is gone.
#[inline(always)]
pub fn touch_file(edit: Edit, inode: InodeId, size: f64, times: Times, by: Option<&Process>) {
    // Hardly any file has one of these, so one look is enough for all.
    const MARKS: i32 = mode_flag::OF_IMAGE | (mode_bit::SET_USER | mode_bit::SET_GROUP) as i32;
    let row: &Inode = inode.row();
    let mut notes = edit.notes();
    let old_size = notes.note(row.size());
    let modified = notes.note(row.modified());
    let changed = notes.note(row.changed());
    let contents = notes.note(row.contents());
    let marked = notes.mark();
    marked.put(old_size, size);
    marked.put(modified, times.now);
    marked.put(changed, times.latest);
    marked.put(contents, times.latest);
    let mode = row.mode().get();
    if mode.has(MARKS) {
        let mode = mode.without(mode_flag::OF_IMAGE);
        let left = by.map_or(mode, |by| mode_after(Who::of(by), row, mode));
        edit.set(row.mode(), left);
    }
    dirty_inode(edit, inode);
}
/// What is left of a file's mode when `who` changes its bytes. Only root can put other bytes into a program that runs as somebody
/// else and leave it one, as on Linux.
#[inline(always)]
fn mode_after(who: Who, row: &Inode, mode: Mode) -> Mode {
    if who.uid == Uid::ROOT {
        return mode;
    }
    let bits = mode.bits() & !mode_bit::SET_USER;
    let keeps_group = row.gid().is(who.gid) && !runs_as_group(bits);
    let gone = if keeps_group { 0 } else { mode_bit::SET_GROUP };
    mode.permitting(bits & !gone)
}
