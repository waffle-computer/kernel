//! What the page does with its sockets and no program can. Connections to other computers go through a gateway, which is a socket
//! of the page that listens. And a service of the page has a name in the file tree, whose file the page has made by itself.
use super::connections::begin_listening;
use super::datagrams::sender_of_first;
use super::names::{set_name, staged};
use super::{fail, wake_all, with_socket};
use crate::groups::processes;
use abi::layout::{Domain, Errno, SocketState, SocketType, socket_facts};
use abi::{Answer, Numbered, Small};
use ground::ids::{PipeId, SocketId};
use ground::lock::Locked;
use ground::tables::processes::{Gid, Uid};
use ground::tables::sockets::{Marks, Socket};
use ground::word::Named;

/// Of a gateway, for the processes that go through it.
struct Number(i32);
impl Small for Number {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0 as u32
    }
}
/// This socket takes the connections to other computers from now on, of every process that has the number which this answers.
#[unsafe(no_mangle)]
pub extern "C" fn open_gateway(caller: u32, fd: i32) -> Answer {
    with_socket(caller, fd, |me, _, socket| {
        let row = socket.row();
        // When whoever holds it ends, all its connections are lost.
        me.set(row.marks(), Marks::GATEWAY.and(Marks::RESET));
        me.set(row.backlog(), SocketId::MOST);
        Ok(Number(begin_listening(me, row)))
    })
    .into()
}
/// The connection that a gateway has accepted as `fd` is made, or `errno` says why not. The program that wants it hears of that.
#[unsafe(no_mangle)]
pub extern "C" fn settle(caller: u32, fd: i32, errno: i32) -> Answer {
    with_socket(caller, fd, |me, _, socket| {
        let own = socket.row();
        // The program has given up otherwise.
        let peer = own.peer().get().ok_or(Errno::ECONNRESET)?;
        settle_for(me, own, peer.row(), errno);
        Ok(())
    })
    .into()
}
#[inline(always)]
fn settle_for(me: Locked, own: &Socket, program: &Socket, errno: i32) {
    if errno != 0 {
        me.set(own.peer(), None);
        me.set(program.peer(), None);
        let error = Errno::from_number(errno).unwrap_or(Errno::ECONNABORTED);
        return fail(me, program, error);
    }
    me.set(program.state(), SocketState::Connected);
    me.set(program.marks(), program.marks().get().and(Marks::FRESH));
    wake_all(me, program);
}
/// The socket gets the name of a file that the page has made for it. The name is on the stage, and `inode` is the number that
/// `at_path` finds the socket by.
#[unsafe(no_mangle)]
pub extern "C" fn bind_to_file(caller: u32, fd: i32, inode: i32, bytes: u32) -> Answer {
    with_socket(caller, fd, |me, _, socket| {
        let row = socket.row();
        if !row.domain().is(Domain::Unix) || !row.name_length().is(0) {
            return Err(Errno::EINVAL.into());
        }
        me.set(row.inode(), inode);
        set_name(me, row, staged(me.worker(), 0, bytes));
        Ok(())
    })
    .into()
}
/// Puts onto the stage what the page wants to know of one of its sockets, as `layout::socket_facts` says. For a connection the
/// process there is the one at the other end, and for datagrams the one that has sent the first that waits.
#[unsafe(no_mangle)]
pub extern "C" fn look_at_socket(caller: u32, fd: i32) -> Answer {
    with_socket(caller, fd, |me, _, socket| {
        let row = socket.row();
        let stage = me.worker().area().stage();
        let pid = if row.kind().is(SocketType::Dgram) {
            sender_of_first(row)
        } else {
            row.peer_pid().get()
        };
        let whose = processes(me.quiet()).find(|slot| slot.row().pid().is(pid));
        let (uid, gid, gateway) = whose.map_or((NOBODY, NOBODY, 0), |slot| {
            let process = slot.row();
            let (Uid(uid), Gid(gid)) = (process.uid().get(), process.gid().get());
            (uid, gid, process.gateway().get())
        });
        let is_gone = row.outgoing().get().is_none_or(is_unread);
        let host = row.name().part(0, row.name_length().get());
        stage.put_word(socket_facts::NUMBER, socket.word() as u32);
        stage.put_word(socket_facts::SHUT, row.shut().get().bits() as u32);
        stage.put_word(socket_facts::IS_GONE, is_gone as u32);
        stage.put_word(socket_facts::PID, pid.0 as u32);
        stage.put_word(socket_facts::UID, uid as u32);
        stage.put_word(socket_facts::GID, gid as u32);
        stage.put_word(socket_facts::GATEWAY, gateway as u32);
        stage.put_word(socket_facts::PORT, row.port().get());
        stage.put_word(socket_facts::HOST_BYTES, host.len());
        stage.part(socket_facts::HOST, host.len()).take(host);
        Ok(())
    })
    .into()
}
/// The user that Linux names when it doesn't know one, because the process has ended.
const NOBODY: i32 = 65_534;
/// Nobody can read any more what goes into it.
#[inline(always)]
fn is_unread(pipe: PipeId) -> bool {
    pipe.row().readers().is(0)
}
