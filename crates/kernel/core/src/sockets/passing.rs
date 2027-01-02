//! Each row holds one reference, transferable to a descriptor without opening the file again.
//! The pipe owns the bytes. Positions here wrap with its counters, including when it grows.
use super::{circles, peers};
use crate::calls::Caller;
use crate::ends;
use crate::files::free_descriptor;
use crate::held::Step;
use abi::layout::{Domain, Errno, FileKind, area, message, moved, socket_wire, step};
use ground::Place;
use ground::ids::{FileId, PipeId, SocketId};
use ground::lock::Locked;
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::Descriptor;
use ground::tables::passing::PassedId;
use ground::tables::sockets::{Network, Socket};
use ground::word::{OrZero, Word};

const LIMIT: u32 = 1024;
const BATCH: u32 = socket_wire::FILES_PER_MESSAGE as u32;
const WORD: u32 = size_of::<u32>() as u32;
const _: () = assert!(LIMIT + BATCH <= PassedId::MOST);
const _: () = assert!((BATCH + 2) * WORD <= area::PATH_ROOM);

/// While sending or receiving, no path is in use. The stage itself is full of data.
#[unsafe(no_mangle)]
pub extern "C" fn offer_file(caller: u32, index: u32, fd: u32) {
    if index < BATCH {
        Caller::of(caller).area().aside().put_word(index * WORD, fd);
    }
}

/// Once the bytes have reached the program the stage is free for the descriptor numbers.
#[unsafe(no_mangle)]
pub extern "C" fn received_files(caller: u32) -> u32 {
    let area = Caller::of(caller).area();
    let result = area.aside();
    let count = result.word(0).min(BATCH);
    area.stage().take(result.part(2 * WORD, count * WORD));
    count << step::FILES_SHIFT | result.word(WORD)
}

#[inline(always)]
pub fn unix_socket(file: FileId) -> Option<SocketId> {
    let row = file.row();
    if !row.kind().is(FileKind::Socket) {
        return None;
    }
    let socket = row.socket().get();
    socket.row().domain().is(Domain::Unix).then_some(socket)
}

/// A decrement outside the queue can leave a socket held only by messages.
#[inline(always)]
pub fn lost_holder(me: Locked, file: FileId) {
    if let Some(socket) = unix_socket(file)
        && socket.row().in_flight().is(file.row().refs().get())
    {
        me.set(Network::search_due(), true);
    }
}

#[inline(always)]
fn count(me: Locked, file: FileId, by: i32) {
    me.add(Network::passed(), by);
    if let Some(socket) = unix_socket(file) {
        me.add(socket.row().in_flight(), by);
        me.add(Network::sockets_passed(), by);
    }
}

/// The first successful step, in the same change as put_in. Its final head accounts for
/// a restart of an empty ring. A bad descriptor undoes the bytes and every earlier row.
#[inline(never)]
pub fn attach(
    me: Locked,
    caller: u32,
    row: &Socket,
    pipe: PipeId,
    bytes: u32,
    files: u32,
) -> Result<(), Errno> {
    if files > BATCH {
        return Err(Errno::EINVAL);
    }
    if Network::passed().get() > LIMIT {
        return Err(Errno::ENOBUFS);
    }
    let to = peers::live(row).ok_or(Errno::EPIPE)?;
    let caller = Caller::of(caller);
    let until = pipe.row().head().get();
    let mut free = PassedId::all().filter(|id| id.row().file().is(None));
    let mut last = to.last_passed().get();
    for index in 0..files {
        let fd = caller.area().aside().word(index * WORD) as i32;
        let file = caller.descriptor(fd).ok_or(Errno::EBADF)?.file();
        let id = free.next().ok_or(Errno::ENOBUFS)?;
        let entry = id.row();
        me.set(entry.file(), Some(file));
        me.set(entry.from(), until.wrapping_sub(bytes));
        me.set(entry.until(), until);
        me.add(file.row().refs(), 1);
        count(me, file, 1);
        let link = last.map_or(to.first_passed(), |old| old.row().next());
        me.set(link, Some(id));
        last = Some(id);
    }
    if let Some(last) = last {
        me.set(last.row().next(), None);
        me.set(to.last_passed(), Some(last));
    }
    Ok(())
}

/// How many of the `bytes` that a read may have come with this step, at most a stage. They end with the first message that has files,
/// and a step that reaches even its first byte takes those, so the next call can cross the rest.
///
/// A message that fits is never cut by the stage: the step ends in front of it, and the next one begins there. Only whoever hears of
/// files is told to make that step. A message that is longer than the stage ends with it.
#[inline(never)]
pub fn receive(
    me: Locked,
    caller: u32,
    row: &Socket,
    first: PassedId,
    tail: u32,
    bytes: u32,
    step: Step,
) -> u32 {
    let entry = first.row();
    let before = entry.from().get().wrapping_sub(tail);
    if bytes.min(STAGE_BYTES) <= before {
        return bytes.min(STAGE_BYTES);
    }
    let is_told = step.0 & step::REPORT_FILES != 0;
    let length = bytes.min(entry.until().get().wrapping_sub(tail));
    let is_cut = before > 0 && length > STAGE_BYTES;
    if is_told && is_cut {
        return before | moved::NEEDS_MORE;
    }
    // One that waits for everything goes on in a promise of the host, where nobody can take the files. The call itself does it.
    if is_cut || !is_told && step.wants_all() {
        return before;
    }
    let length = length.min(STAGE_BYTES);
    deliver(me, caller, row, first, step);
    if !is_told {
        return length;
    }
    length | moved::END_MESSAGE
}

fn deliver(me: Locked, caller: u32, row: &Socket, first: PassedId, step: Step) {
    let caller = Caller::of(caller);
    let result = caller.area().aside();
    let room = step.0 >> step::FILES_SHIFT;
    let closes = step.0 & step::CLOEXEC != 0;
    let from = first.row().from().get();
    let mut next = Some(first);
    let mut lowest = 0;
    let mut given = 0;
    let mut flags = 0;
    for _ in 0..BATCH {
        let Some(id) = next.filter(|id| id.row().from().is(from)) else {
            break;
        };
        let entry = id.row();
        let file = id.file(Place::QueuedRowWithoutFile);
        next = entry.next().get();
        let fd = if given < room && flags == 0 {
            free_descriptor(me.quiet(), caller, lowest)
        } else {
            None
        };
        let Some(fd) = fd else {
            flags = message::CTRUNC as u32;
            if step.is_peek() {
                break;
            }
            me.set(entry.next(), None);
            me.set(dropped_after(Network::last_dropped().get()), Some(id));
            me.set(Network::last_dropped(), Some(id));
            continue;
        };
        me.set(caller.place(fd), Some(Descriptor::new(file, closes)));
        lowest = fd.index() + 1;
        result.put_word((given + 2) * WORD, fd.index());
        given += 1;
        if step.is_peek() {
            me.add(file.row().refs(), 1);
            continue;
        }
        me.set(entry.file(), None);
        count(me, file, -1);
    }
    if lowest > caller.process.fd_high().get() {
        me.set(caller.process.fd_high(), lowest);
    }
    result.put_word(0, given);
    result.put_word(WORD, flags);
    if !step.is_peek() {
        me.set(row.first_passed(), next);
        if next.is_none() {
            me.set(row.last_passed(), None);
        }
    }
}

/// The link behind the last dropped file, or the head of an empty list.
#[inline(always)]
fn dropped_after(last: Option<PassedId>) -> &'static Word<OrZero<PassedId>> {
    last.map_or(Network::first_dropped(), |last| last.row().next())
}

/// Splice a whole queue in constant time. The socket goes on without it.
#[inline(never)]
pub fn discard(me: Locked, row: &Socket) {
    let mut queues = Queues::so_far();
    queues.discard(me, row, true);
    queues.finish(me);
}

/// The queues of many sockets that end in one change, as when a listener closes. A listener can
/// have a queue for every pair of pipes, so this writes no word more than each of them needs.
pub struct Queues {
    last: Option<PassedId>,
}
impl Queues {
    #[inline(always)]
    pub fn so_far() -> Self {
        Self {
            last: Network::last_dropped().get(),
        }
    }
    /// Whoever takes a free row clears it, so only a row that `stays` has to forget its queue.
    #[inline(always)]
    pub fn discard(&mut self, me: Locked, row: &Socket, stays: bool) {
        let (Some(first), Some(last)) = (row.first_passed().get(), row.last_passed().get()) else {
            return;
        };
        me.set(dropped_after(self.last), Some(first));
        self.last = Some(last);
        if stays {
            me.set(row.first_passed(), None);
            me.set(row.last_passed(), None);
        }
    }
    #[inline(always)]
    pub fn finish(self, me: Locked) {
        if !Network::last_dropped().is(self.last) {
            me.set(Network::last_dropped(), self.last);
        }
    }
}

fn drop_one(me: Locked, id: PassedId) {
    let row = id.row();
    let file = id.file(Place::DroppedRowWithoutFile);
    let next = row.next().get();
    me.set(Network::first_dropped(), next);
    if next.is_none() {
        me.set(Network::last_dropped(), None);
    }
    me.set(row.file(), None);
    count(me, file, -1);
    // Closing watches has savepoints. At each one the row has gone and an unfinished
    // last close is visible to the ordinary orphan scan.
    if file.row().refs().is(1) {
        me.set(file.row().refs(), 0);
        ends::close_orphan(me, file);
    } else {
        ends::drop_file(me, file);
    }
    me.savepoint();
}

/// Every pass frees one row or searches. Closing the last master of a terminal can end a process here, and with it the last holder of
/// another circle, so one search is not always enough. It ends: a search leaves nothing due, and finds rows to free or is the last one.
/// Nobody sends meanwhile, so there is at most one search more than there are rows.
#[inline(never)]
#[unsafe(no_mangle)]
fn finish_dropped(me: Locked) {
    for _ in 0..2 * PassedId::MOST + 2 {
        if let Some(id) = Network::first_dropped().get() {
            drop_one(me, id);
            continue;
        }
        if !Network::search_due().get() {
            return;
        }
        circles::collect(me);
    }
}
