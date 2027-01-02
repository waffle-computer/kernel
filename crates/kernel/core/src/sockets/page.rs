//! What the page does with its sockets and no program can. Connections to other computers go through a gateway, which is a socket
//! of the page that listens. And a service of the page has a name in the file tree.
use super::connections::begin_listening;
use super::datagrams::sender_of_first;
use super::paths::bind_for;
use super::peers;
use super::{connected, fail, with_socket};
use crate::calls::begin;
use crate::groups::processes;
use crate::path::Who;
use crate::pipes::is_broken;
use abi::layout::{Errno, SocketType, socket_facts};
use abi::{Answer, Numbered, Small};
use ground::ids::SocketId;
use ground::lock::Locked;
use ground::tables::processes::{Gid, Pid, Uid};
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
        let program = peers::live(own).ok_or(Errno::ECONNRESET)?;
        settle_for(me, own, program, errno);
        Ok(())
    })
    .into()
}
#[inline(always)]
fn settle_for(me: Locked, own: &Socket, program: &Socket, errno: i32) {
    if errno != 0 {
        peers::leave(me, own);
        peers::leave(me, program);
        let error = Errno::from_number(errno).unwrap_or(Errno::ECONNABORTED);
        return fail(me, program, error);
    }
    connected(me, program);
}
/// Makes a file with the name on the stage, in the directory that the page says beside the call, and gives the socket that name. The
/// file belongs to this user, who must be allowed to make it. On the stage is its number then.
#[unsafe(no_mangle)]
pub extern "C" fn bind_to_file(caller: u32, fd: i32, bytes: u32, uid: i32, gid: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let owner = Who {
        uid: Uid(uid),
        gid: Gid(gid),
    };
    let made = bind_for(&mut outside, me, fd, bytes, owner);
    made.map(|number| me.area().stage().put_word(0, number as u32))
        .into()
}
/// Puts onto the stage what the page wants to know of one of its sockets, as `layout::socket_facts` says. For a connection the
/// process there is the one at the other end, and for datagrams the one that has sent the first that waits.
#[unsafe(no_mangle)]
pub extern "C" fn look_at_socket(caller: u32, fd: i32) -> Answer {
    with_socket(caller, fd, |me, _, socket| {
        let row = socket.row();
        let stage = me.worker().area().stage();
        let is_datagram = row.kind().is(SocketType::Dgram);
        let pid = if is_datagram {
            sender_of_first(row)
        } else {
            row.peer_pid().get()
        };
        let whose = processes(me.quiet()).find(|slot| slot.row().pid().is(pid));
        let gateway = whose.map_or(0, |slot| slot.row().gateway().get());
        // A connection keeps who it was at `connect`, once somebody is known. A datagram has only the number of its sender.
        let known = if is_datagram {
            whose.map(|slot| (slot.row().uid().get(), slot.row().gid().get()))
        } else {
            (pid != Pid(0)).then(|| (row.peer_user().get(), row.peer_group().get()))
        };
        let (Uid(uid), Gid(gid)) = known.unwrap_or((Uid(NOBODY), Gid(NOBODY)));
        let is_gone = row.outgoing().get().is_none_or(is_broken);
        let host = row.name().part(0, row.name_length().get());
        stage.put_word(socket_facts::NUMBER, socket.word() as u32);
        stage.put_word(socket_facts::SHUT, row.shut().get().bits() as u32);
        stage.put_word(socket_facts::IS_GONE, is_gone as u32);
        stage.put_word(socket_facts::PID, pid.0 as u32);
        stage.put_word(socket_facts::UID, uid as u32);
        stage.put_word(socket_facts::GID, gid as u32);
        stage.put_word(socket_facts::GATEWAY, gateway as u32);
        stage.put_word(socket_facts::IMAGE, row.peer_image().get());
        stage.put_word(socket_facts::PORT, row.port().get());
        stage.put_word(socket_facts::HOST_BYTES, host.len());
        stage.part(socket_facts::HOST, host.len()).take(host);
        Ok(())
    })
    .into()
}
/// The user that Linux names when it doesn't know one: nobody is connected, or the sender of a datagram has ended.
const NOBODY: i32 = 65_534;
