//! `statfs`: on what kind of file system a file is, and how much room there is.
use crate::calls::{Behind, Caller, Given, begin, with_paths};
use crate::files::find_goal;
use crate::held::Step;
use crate::inodes::has_disk_worker;
use crate::pages::{has_room_for, left_in_memory, pages_left};
use crate::path::{Ending, Nameless};
use crate::renewals::drop_unseen;
use crate::room::with_room;
use crate::shares::{left_of, most_of};
use crate::stat::Head64;
use crate::writes::{Target, target_of};
use abi::layout::{Durable, Errno, store};
use abi::{Answer, Refusal};
use core::arch::wasm32::v128;
use ground::bytes::Bytes;
use ground::ids::{EntryId, FileId, InodeId, Node, VolumeId};
use ground::lock::{self, Quiet};
use ground::tables::store::{PAGE_BYTES, head, page_count};

/// `struct statfs` of musl on wasm32, in bytes. The numbers of the file system and the reserved words stay 0.
mod record {
    pub const TYPE: u32 = 0;
    pub const BLOCK_BYTES: u32 = 4;
    pub const ALL_BLOCKS: u32 = 8;
    pub const FREE: u32 = 16;
    pub const AVAILABLE: u32 = 24;
    pub const ALL_FILES: u32 = 32;
    pub const FREE_FILES: u32 = 40;
    pub const LONGEST_NAME: u32 = 56;
    pub const FRAGMENT_BYTES: u32 = 60;
    pub const FLAGS: u32 = 64;
    pub const BYTES: u32 = 88;
}
/// Kinds of file systems, by the numbers that Linux has for them. The first one is ours, and says `WAFF`.
#[derive(Clone, Copy)]
#[repr(u32)]
enum Kind {
    Saved = 0x4646_4157,
    /// `tmpfs`.
    Memory = 0x0102_1994,
    Proc = 0x9fa0,
    Pipes = 0x5049_5045,
    Sockets = 0x534f_434b,
    /// `devpts`.
    Terminals = 0x1cd1,
    /// What has no name and is none of the others.
    Nameless = 0x0904_1934,
}
/// All in blocks of a page.
struct Room {
    kind: Kind,
    blocks: i32,
    /// What nothing uses, and what of that programs may fill.
    free: i32,
    available: i32,
    /// 0 where their number has no limit of its own.
    files: i32,
    free_files: i32,
}
impl Room {
    #[inline(always)]
    fn none(kind: Kind) -> Room {
        Room {
            kind,
            blocks: 0,
            free: 0,
            available: 0,
            files: 0,
            free_files: 0,
        }
    }
    /// What programs have changed and nobody has saved yet takes its room already.
    #[inline(always)]
    fn of(volume: i32) -> Room {
        if volume != store::FIRST_VOLUME {
            return Room::of_mounted(volume);
        }
        let head = head();
        let (kind, most) = match head.durable().get() {
            Some(Durable::Disk) => (Kind::Saved, i32::MAX),
            Some(Durable::Worker) => (Kind::Memory, left_in_memory()),
            Some(Durable::No) | None => {
                let free = head.pages_left().get();
                return Room {
                    blocks: page_count() as i32,
                    free,
                    available: free,
                    ..Room::none(Kind::Memory)
                };
            }
        };
        // The disk Worker doesn't write the three at once, so they may not fit each other for a moment.
        let blocks = head.disk_pages().load();
        let unused = head.disk_free().load().min(blocks) - head.dirty_page_count().get() as i32;
        let free = unused.min(most).max(0);
        Room {
            blocks,
            free,
            available: free.min(head.disk_available().load()),
            ..Room::none(kind)
        }
    }
    /// Of any volume but the first.
    #[inline(always)]
    fn of_mounted(volume: i32) -> Room {
        // The first row holds the budget of all tmpfs files together.
        let budget = if volume == crate::memory_files::ANONYMOUS {
            store::FIRST_VOLUME
        } else {
            volume
        };
        let row = VolumeId::at(budget as u32);
        if VolumeId::computed().is_some_and(|(computed, _)| computed == row) {
            return Room::none(Kind::Proc);
        }
        let free = pages_left(volume).max(0);
        let (files, free_files) = if has_disk_worker() {
            // Each needs an inode and a row for its name.
            let left = left_of::<InodeId>().min(left_of::<EntryId>());
            (most_of::<InodeId>(), left.max(0))
        } else {
            (0, 0)
        };
        Room {
            blocks: row.row().limit().get() as i32,
            free,
            available: free,
            files,
            free_files,
            ..Room::none(Kind::Memory)
        }
    }
    #[inline(always)]
    fn of_node(node: Node) -> Room {
        match node {
            Node::Stored(inode) => Room::of(inode.row().volume().get()),
            Node::Computed(_) => Room::none(Kind::Proc),
        }
    }
    #[inline(always)]
    fn put(self, out: &Bytes) {
        const VALID: u32 = 0x20;
        out.clear();
        out.put_word(record::TYPE, self.kind as u32);
        out.put_word(record::BLOCK_BYTES, PAGE_BYTES);
        for (at, count) in [
            (record::ALL_BLOCKS, self.blocks),
            (record::FREE, self.free),
            (record::AVAILABLE, self.available),
            (record::ALL_FILES, self.files),
            (record::FREE_FILES, self.free_files),
        ] {
            out.put_long(at, count as u64);
        }
        out.put_word(record::LONGEST_NAME, store::LONGEST_NAME as u32);
        out.put_word(record::FRAGMENT_BYTES, PAGE_BYTES);
        out.put_word(record::FLAGS, VALID);
    }
}
#[inline(always)]
fn tell(me: Caller, room: Room) {
    room.put(me.area().stage().part(0, record::BYTES));
}

/// `struct statfs` of where a path leads is on the stage then.
#[unsafe(no_mangle)]
pub extern "C" fn statfs(
    caller: u32,
    directory: i32,
    follow: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let given = Given::new(directory, follow != 0, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| {
        lock::with(outside, me.worker, |locked| {
            let quiet = locked.quiet();
            let room = match find_goal(quiet, given.by(quiet, me)?)?.ending() {
                Ending::File(node) => Room::of_node(node),
                Ending::Nameless(Nameless { file, .. }) => room_of(quiet, file)?,
            };
            tell(me, room);
            Ok(())
        })
    })
}
/// The same for an open file, also when it is open only as a name.
#[unsafe(no_mangle)]
pub extern "C" fn fstatfs(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file();
        tell(me, room_of(locked.quiet(), file)?);
        Ok::<_, Refusal>(())
    })
    .into()
}
#[inline(always)]
fn room_of(quiet: Quiet, file: FileId) -> Result<Room, Refusal> {
    let file = file.row();
    Ok(match Behind::of(file.kind().get()) {
        Behind::Store => Room::of_node(file.open_handle(quiet).open_node(quiet)),
        // Where its name is.
        Behind::Fifo => Room::of_node(file.fifo_name(quiet).open_node(quiet)),
        Behind::Pipe(_) => Room::none(Kind::Pipes),
        Behind::Socket => Room::none(Kind::Sockets),
        Behind::Tty | Behind::Master => Room::none(Kind::Terminals),
        Behind::Event
        | Behind::Timer
        | Behind::Signals
        | Behind::Epoll
        | Behind::Watching
        | Behind::Process => Room::none(Kind::Nameless),
        Behind::Folder => return Err(Refusal::Outside),
        Behind::Elsewhere => file.broken(ground::Place::InvalidOpenFileKind),
    })
}

/// Refuses what writing `size` bytes to this open file would be refused for, while its contents are elsewhere. The first change gives
/// those up, so the page asks this before it. Pages that the file has all the same go here already: nobody sees them, and they would
/// count twice. A wait for a save is part of the answer, as for a write.
#[unsafe(no_mangle)]
pub extern "C" fn has_room(caller: u32, fd: i32, size: f64) -> Answer {
    const ONLY: Step = Step(0);
    let (me, mut outside) = begin(caller);
    with_room::<false, _, _>(&mut outside, me.worker, |edit| {
        let Target { inode, .. } = target_of(Some(edit.quiet()), me, fd, ONLY)?;
        drop_unseen(edit, inode);
        has_room_for(edit, inode.row().volume().get(), size)
    })
    .into()
}
