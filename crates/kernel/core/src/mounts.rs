//! Volumes: a part of the tree of names that is not on the disk. A mounted one is found through the name of the directory that it
//! hides, so a walk never asks whether something is mounted.
use crate::calls::{Caller, begin, can_be_path};
use crate::create::{Maker, NewInode};
use crate::entries::take_away;
use crate::files::open_nodes;
use crate::inodes::{Times, dirty_inode};
use crate::making::find_for_page;
use crate::names::{let_die, lose_name, reap_apart};
use crate::outside;
use crate::path::{Miss, Who, above, skip_slashes};
use crate::rights::expect;
use crate::room::with_room;
use crate::rooted::keeps_name;
use crate::whole_path::name_in;
use abi::layout::{Errno, FileType, MountState, mode_flag};
use abi::{Answer, Refusal, Small};
use ground::Cut;
use ground::edit::{Edit, Names, edit};
use ground::host;
use ground::ids::{EntryId, InodeId, Node, VolumeId};
use ground::lock::{Outside, Quiet};
use ground::tables::area::{Area, Side};
use ground::tables::store::{Mode, head};
use ground::word::Named;

/// The number of a volume, or of the name with which a sweep goes on.
struct Number(u32);
impl Small for Number {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}
/// What the files of a volume may fill, see [`mount`].
#[derive(Clone, Copy)]
pub struct Room {
    pub pages: u32,
    pub own_room: u32,
}
/// Mounts a new, empty volume on a directory. The answer is its number. `mode` can have `NAMES_COMPUTED`, for `/proc`, or `OUTSIDE`, for
/// a folder of the computer, and `pages` is how many its files may fill. When `own_room` is 1, these don't count for what all files in
/// memory may have together. The path is on the stage, and begins at the root.
#[unsafe(no_mangle)]
pub extern "C" fn mount(caller: u32, mode: u32, pages: u32, own_room: u32, bytes: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let room = Room { pages, own_room };
    mount_on(&mut outside, me, bytes, mode, room).into()
}
/// Takes a volume away. Its files go with [`sweep`].
#[unsafe(no_mangle)]
pub extern "C" fn unmount(caller: u32, bytes: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        let root = directory_at(edit.quiet(), me, bytes)?;
        let volume = still_mounted_at(root).ok_or(Errno::EINVAL)?;
        if is_busy(edit.quiet(), volume) {
            return Err(Errno::EBUSY.into());
        }
        let row = volume.row();
        let (Some(name), Some(covered)) = (row.name().get(), row.covered().get()) else {
            ground::broken(ground::Place::MountWithoutDirectory, volume.index());
        };
        lead(edit, name, covered);
        edit.set(row.state(), MountState::Ending);
        edit.add(root.row().opens(), -1);
        Ok::<_, Refusal>(())
    })
    .into()
}
#[inline(always)]
fn mount_on(
    outside: &mut Outside,
    me: Caller,
    bytes: u32,
    mode: u32,
    room: Room,
) -> Result<Number, Refusal> {
    let ms = host::now(outside);
    with_room::<false, _, _>(outside, me.worker, |edit| {
        let covered = directory_at(edit.quiet(), me, bytes)?;
        let volume = hide(edit, covered, mode, room, ms)?;
        Ok(Number(volume.index()))
    })
}
/// Hides a directory behind a new, empty volume. `EBUSY` when one is there already.
#[inline(always)]
pub fn hide(
    edit: Edit,
    covered: InodeId,
    mode: u32,
    room: Room,
    ms: f64,
) -> Result<VolumeId, Refusal> {
    let quiet = edit.quiet();
    // On top of another one, or of everything, nobody needs one.
    if covered == InodeId::ROOT || mounted_at(covered).is_some() {
        return Err(Errno::EBUSY.into());
    }
    let volume = free_volume(quiet).ok_or(Errno::ENOSPC)?;
    let is_computed = mode & mode_flag::NAMES_COMPUTED as u32 != 0;
    // One place in the tree is enough for it.
    if is_computed && VolumeId::computed().is_some() {
        return Err(Errno::ENOTSUP.into());
    }
    let hidden = covered.row();
    // A process can still name this directory through /proc after rmdir. Its parent may have been reused.
    if hidden.links().is(0) {
        return Err(Errno::ENOENT.into());
    }
    let above = above(Some(quiet), covered).map_err(Miss::when_quiet)?;
    let name = name_in(above, covered).ok_or_else(|| hidden_by_a_mount(covered))?;
    let root = NewInode::plan(edit, volume.index() as i32)?;

    // Its readers wait from here on.
    lead(edit, name, root.id());
    // Whoever has the directory has what hides it.
    let maker = Maker {
        kind: FileType::Dir,
        who: Who {
            uid: hidden.uid().get(),
            gid: hidden.gid().get(),
        },
        permissions: mode,
        aux: 0,
        ms,
    };
    let new = root.make(edit, maker, above, Times::take(quiet, ms));
    // It counts as open. So no name above it leaves memory: the disk knows nothing of what is mounted.
    edit.set(new.id().row().opens(), 1);
    let row = volume.row();
    edit.set(row.root(), Some(new.id()));
    edit.set(row.covered(), Some(covered));
    edit.set(row.name(), Some(name));
    edit.set(row.pages(), 0);
    edit.set(row.limit(), room.pages);
    edit.set(row.own_room(), room.own_room);
    edit.set(row.state(), MountState::Mounted);
    Ok(volume)
}
/// A process can also hold the directory hidden by a mount. Any other linked directory must have a name.
#[inline(always)]
fn hidden_by_a_mount(covered: InodeId) -> Errno {
    let hides = |volume: VolumeId| {
        let row = volume.row();
        row.state().is(MountState::Mounted) && row.covered().is(Some(covered))
    };
    if VolumeId::used().any(hides) {
        return Errno::EBUSY;
    }
    ground::broken(ground::Place::DirectoryWithoutName, covered.number())
}
/// The directory at the path on the stage. The page can say beside the call which directory it has seen there. Then no other one
/// will do. Without a path it is the one that the page says there itself, also when no path leads to it, because another volume hides it.
#[inline(always)]
fn directory_at(quiet: Quiet, me: Caller, bytes: u32) -> Result<InodeId, Refusal> {
    let asked = me.area().asked().at(0);
    let node = match asked.from().get().filter(|_| bytes == 0) {
        Some(seen) => {
            keeps_name(asked)?;
            seen
        }
        None => {
            can_be_path(bytes)?;
            match find_for_page(quiet, me, bytes, true) {
                Err(Refusal::Outside) => Node::Stored(folder_at(me.area())?),
                found => found?,
            }
        }
    };
    // Its row may have another file by now, or none.
    if let Node::Stored(inode) = node {
        expect(asked, Some(inode))?;
    }
    as_directory(node)
}
/// The path has led to a folder of the computer. The directory that stands for it is in the tables, and nothing can be mounted in it.
#[inline(always)]
fn folder_at(area: &Area) -> Result<InodeId, Errno> {
    let left = outside::left(area, Side::First);
    let rest = area.path(Side::Second).part(0, left.unread().get());
    if skip_slashes(rest, 0, rest.len()) < rest.len() {
        return Err(Errno::ENOTSUP);
    }
    left.directory().get().ok_or(Errno::ENOTSUP)
}
/// What can have a volume mounted on it.
#[inline(always)]
pub fn as_directory(node: Node) -> Result<InodeId, Refusal> {
    let Node::Stored(inode) = node else {
        return Err(Errno::ENOTSUP.into());
    };
    if inode.row().mode().get().is(FileType::Dir) {
        Ok(inode)
    } else {
        Err(Errno::ENOTDIR.into())
    }
}
/// The volume whose root this is.
#[inline(always)]
fn mounted_at(root: InodeId) -> Option<VolumeId> {
    VolumeId::used().find(|volume| volume.row().root().is(Some(root)) && is_in(root, *volume))
}
/// The same without one that is ending. That still has its root, but no name leads there any more, and [`sweep`] frees it, also when
/// somebody has opened it since.
#[inline(always)]
pub fn still_mounted_at(root: InodeId) -> Option<VolumeId> {
    mounted_at(root).filter(|volume| volume.row().state().is(MountState::Mounted))
}
#[inline(always)]
fn is_in(inode: InodeId, volume: VolumeId) -> bool {
    inode.row().volume().is(volume.index() as i32)
}
#[inline(always)]
fn free_volume(_: Quiet) -> Option<VolumeId> {
    VolumeId::first(VolumeId::MOST)
        .skip(1)
        .find(|volume| volume.row().state().is(MountState::Free))
}
/// Lets a name lead somewhere else. What anybody remembers about paths is wrong from here on.
#[inline(always)]
fn lead(edit: Edit, name: EntryId, to: InodeId) {
    edit.open_names(Names::Move, to, to);
    edit.set(name.row().child(), Some(to));
}
/// Somebody holds a file or a directory in it, or another volume is mounted in it. `opens` counts everybody who holds one: each handle,
/// also of somebody's directory, a `truncate` that hasn't come to its end, and a mapped file, which needs no descriptor for that.
#[inline(always)]
fn is_busy(quiet: Quiet, volume: VolumeId) -> bool {
    let root = volume.row().root().get();
    let is_held = |inode: InodeId| {
        // The mount itself has its root open.
        let by_mount = u32::from(root == Some(inode));
        is_in(inode, volume) && !inode.row().opens().is(by_mount)
    };
    (1..head().inode_high().get() as i32)
        .filter_map(InodeId::from_word)
        .any(is_held)
        || is_computed_open(quiet, volume)
        || VolumeId::used().any(|other| {
            let name = other.row().name().get();
            let directory = name.and_then(|name| name.row().parent().get());
            directory.is_some_and(|directory| is_in(directory, volume))
        })
}
/// The files of `/proc` have no rows that could count this.
#[inline(always)]
fn is_computed_open(quiet: Quiet, volume: VolumeId) -> bool {
    let is_computed = VolumeId::computed().is_some_and(|(computed, _)| computed == volume);
    is_computed && open_nodes(quiet).any(|node| matches!(node, Node::Computed(_)))
}

/// Frees a part of what was in a volume that nobody can reach any more, and answers what to call this with to free the next part, or
/// 0 when nothing is left. The first call has 0. One that is cut short goes on with the next `mount` or `unmount`.
#[unsafe(no_mangle)]
pub extern "C" fn sweep(caller: u32, from: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let ms = host::now(&outside);
    edit(&mut outside, me.worker, |edit| {
        let ending = VolumeId::used().find(|volume| volume.row().state().is(MountState::Ending));
        let Some(volume) = ending else {
            return Ok(Number(0));
        };
        // Files that somebody else had begun to free may still count their pages for this volume.
        if !head().dying().is(None) {
            reap_apart(edit, ms);
            return Ok(Number(from.max(FIRST)));
        }
        if let Some(name) = next_name(volume, from.max(FIRST)) {
            drop_name(edit, name, ms);
            return Ok(Number(name.number() + 1));
        }
        // Directories may have become empty since.
        if from <= FIRST {
            end(edit, volume);
        }
        Ok::<_, Refusal>(Number(FIRST))
    })
    .into()
}
const FIRST: u32 = 1;
/// The next name of a file or of an empty directory.
#[inline(always)]
fn next_name(volume: VolumeId, from: u32) -> Option<EntryId> {
    (from as i32..head().entry_high().get() as i32)
        .filter_map(EntryId::from_word)
        .find(|name| {
            let row = name.row();
            let (Some(parent), Some(child)) = (row.parent().get(), row.child().get()) else {
                return false;
            };
            let child = child.row();
            is_in(parent, volume) && (!child.mode().get().is(FileType::Dir) || child.count().is(0))
        })
}
#[inline(always)]
fn drop_name(edit: Edit, name: EntryId, ms: f64) {
    let row = name.row();
    let (Some(parent), Some(child)) = (row.parent().get(), row.child().get()) else {
        return;
    };
    edit.open_names(Names::Move, parent, child);
    take_away(edit, name);
    lose_name(edit, parent, child, Times::take(edit.quiet(), ms));
}
/// It has no names any more: its root goes, and when that is freed too, the volume.
#[inline(always)]
fn end(edit: Edit, volume: VolumeId) {
    let row = volume.row();
    let is_there = |root: &InodeId| !root.row().mode().is(Mode::FREE) && is_in(*root, volume);
    // Once it is freed, its row may have a file of another volume.
    if let Some(root) = row.root().get().filter(is_there) {
        edit.open(root);
        edit.set(root.row().links(), 0);
        dirty_inode(edit, root);
        let_die(*edit, root);
        return;
    }
    edit.set(row.limit(), 0);
    edit.set(row.state(), MountState::Free);
}
