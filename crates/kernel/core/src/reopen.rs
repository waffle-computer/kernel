//! Opening what somebody has open already and what has no name of its own, such as a pipe. The link of its descriptor in `/proc` leads
//! to it, which is what `/dev/fd/N` and `/dev/stdin` are too.
//!
//! As on Linux that makes a new open file with flags of its own. Who may do it is said by the file that is open, and not by how that
//! was opened: the end of a pipe for reading leads to one for writing as well.
use crate::attributes::{tell_linked, told_rights};
use crate::calls::{Behind, Caller};
use crate::files::bind;
use crate::path::Who;
use crate::pipes::open_end;
use crate::proc;
use crate::terminals::{TerminalName, open_named};
use abi::Refusal;
use abi::layout::Errno;
use ground::ids::{Fd, ProcId};
use ground::lock::Locked;
use ground::packed::Packed;
use ground::tables::files::FileFlags;

/// `wanted` are the rights that it takes, of the bits in `layout::may`. `takes` is for a terminal, see `open_named`.
#[inline(never)]
pub fn reopen(
    locked: Locked,
    caller: u32,
    link: ProcId,
    wanted: i32,
    flags: FileFlags,
    closes_with_exec: bool,
    takes: bool,
) -> Packed<Result<Fd, Refusal>> {
    let me = Caller::of(caller);
    let how = How {
        flags,
        closes_with_exec,
        takes,
    };
    Packed::new(open_linked(locked, me, link, wanted, how))
}
#[derive(Clone, Copy)]
struct How {
    flags: FileFlags,
    closes_with_exec: bool,
    takes: bool,
}
#[inline(always)]
fn open_linked(
    locked: Locked,
    me: Caller,
    link: ProcId,
    wanted: i32,
    how: How,
) -> Result<Fd, Refusal> {
    let How {
        flags,
        closes_with_exec: closes,
        takes,
    } = how;
    let quiet = locked.quiet();
    let file = proc::open_file(quiet, link).ok_or(Errno::ENOENT)?;
    // It has no name to open. So that `fstat` and the like work, the descriptor is for the very same open file.
    if flags.is_path_only() {
        return Ok(bind(locked, me, file, closes)?);
    }
    tell_linked(quiet, me.number(), link).unpack()?;
    told_rights(me.area().out()).let_use(Who::of(me.process), wanted)?;
    let row = file.row();
    let name = match Behind::of(row.kind().get()) {
        Behind::Pipe(_) => return Ok(open_end(locked, me, row, flags, closes)?),
        // The other side of a terminal leads to a new one, as its name does.
        Behind::Tty | Behind::Master => TerminalName::of_open(row),
        // Such a system has only one, and no name for it.
        Behind::Terminal => return Ok(bind(locked, me, file, closes)?),
        Behind::Event
        | Behind::Timer
        | Behind::Signals
        | Behind::Epoll
        | Behind::Socket
        | Behind::Watching
        | Behind::Process => return Err(Errno::ENXIO.into()),
        // The walk goes on to the file of these.
        Behind::Store | Behind::Fifo | Behind::Folder | Behind::Elsewhere => {
            return Err(Refusal::NotHere);
        }
    };
    Ok(open_named(locked, me.number(), name, flags, closes, takes).unpack()?)
}
