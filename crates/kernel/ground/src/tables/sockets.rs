//! Sockets between programs of this computer, and the words that all of them share.
use crate::abi::layout::{
    Domain, Errno, SocketState, SocketType, feature, network, shut, socket, socket_mark,
};
use crate::abi::stored::Stored;
use crate::bytes::Bytes;
use crate::ids::{PipeId, SocketId};
use crate::rows::{piece, row, row_at};
use crate::tables::files::WaitList;
use crate::tables::passing::PassedId;
use crate::tables::processes::{Gid, Pid, Uid};
use crate::tables::store::Mode;
use crate::word::{Named, OrZero, Word};

const WORD: u32 = 4;

row! {
    /// One side of a connection, a listener, or a socket for datagrams. A connection is two pipes, so its bytes need no code of
    /// their own.
    Socket at socket, socket::WORDS, aligned 8 {
        state: Word<SocketState> = STATE;
        domain: Word<Domain> = DOMAIN;
        kind: Word<SocketType> = TYPE;
        /// What it reads from. Of a socket for datagrams nobody else has the other end.
        incoming: Word<OrZero<PipeId>> = IN;
        /// What it writes to.
        outgoing: Word<OrZero<PipeId>> = OUT;
        shut: Word<Shut> = SHUT;
        /// For the next call that asks.
        error: Word<OrZero<Errno>> = ERROR;
        /// Its own port and the one that it talks to, or 0.
        port: Word<u32> = PORT;
        peer_port: Word<u32> = PEER_PORT;
        /// The process that made the other side.
        peer_pid: Word<Pid> = PEER_PID;
        /// The file that is its name, or for others that listen a number of their own.
        inode: Word<i32> = INODE;
        marks: Word<Marks> = OPTIONS;
        name_length: Word<u32> = NAME_LENGTH;
        /// Connections that nobody has accepted yet: the first and the last, each names the one after it, how many there are and
        /// how many there may be.
        first: Word<OrZero<SocketId>> = FIRST;
        last: Word<OrZero<SocketId>> = LAST;
        next: Word<OrZero<SocketId>> = NEXT;
        queued: Word<u32> = QUEUED;
        backlog: Word<u32> = BACKLOG;
        /// The other side of a connection, as long as it is there.
        peer: Word<OrZero<SocketId>> = PEER;
        /// How many milliseconds a call waits at most, 0 for as long as it takes, or `Socket::NEVER_WAITS`.
        receive_limit: Word<u32> = RECEIVE_LIMIT;
        send_limit: Word<u32> = SEND_LIMIT;
        /// Which of its programs that process ran then, as its `Process::executed`. It stays, whatever the process does later.
        peer_image: Word<u32> = PEER_IMAGE;
        /// The seconds of `SO_LINGER` plus one, or 0 when it is off. No close waits here, so it is only told.
        linger: Word<u32> = LINGER;
        /// Who waits for a connection, or for a place among those that wait for `accept`.
        wait: WaitList = WAIT;
        /// Reserved TCP children that are not yet in the accept queue, linked through next.
        pending_first: Word<OrZero<SocketId>> = PENDING_FIRST;
        pending_last: Word<OrZero<SocketId>> = PENDING_LAST;
        /// The listener holding this client's reserved child, until admission or cancellation.
        pending_on: Word<OrZero<SocketId>> = PENDING_ON;
        /// Blocking calls that still have a claim on the current attempt.
        connectors: Word<u32> = CONNECTORS;
        /// Independent of the inode at a bound path.
        mode: Word<Mode> = MODE;
        accessed: Word<i64> = ACCESSED;
        modified: Word<i64> = MODIFIED;
        changed: Word<i64> = CHANGED;
        /// Its queue of files, which came with bytes of `incoming`.
        first_passed: Word<OrZero<PassedId>> = FIRST_PASSED;
        last_passed: Word<OrZero<PassedId>> = LAST_PASSED;
        /// In how many rows of such queues it is itself.
        in_flight: Word<u32> = IN_FLIGHT;
        /// How many sockets have it as their peer. A closed one stays `Gone` until the last of them lets go.
        peers: Word<u32> = PEERS;
        /// Who made the other side, beside `peer_pid`. A listener has its own.
        peer_user: Word<Uid> = PEER_USER;
        peer_group: Word<Gid> = PEER_GROUP;
    }
}
const _: () = assert!(feature::SOCKET_BASE % 2 == 0);
impl SocketId {
    #[inline(always)]
    pub fn row(self) -> &'static Socket {
        // SAFETY: every memory has `MAX_SOCKETS` rows there, and the number of a socket is below that.
        unsafe { row_at(feature::SOCKET_BASE as u32 * WORD, self.index()) }
    }
}
impl Socket {
    /// The limit of a socket whose calls don't wait at all. No time that a program gives is as long.
    pub const NEVER_WAITS: u32 = u32::MAX;
    /// Everything but the first word, which says whether anybody has it.
    #[inline(always)]
    pub(crate) fn all_but_state(&self) -> &Bytes {
        const { assert!(socket::STATE == 0) };
        piece(self, WORD, socket::WORDS - WORD)
    }
    /// The bytes of its name, of which `name_length` count.
    #[inline(always)]
    pub fn name(&self) -> &Bytes {
        piece(self, socket::NAME, socket::PENDING_FIRST - socket::NAME)
    }
}
/// An errno that waits for somebody to ask.
impl Named for Errno {
    #[inline(always)]
    fn from_word(word: i32) -> Option<Errno> {
        crate::abi::Numbered::from_number(word)
    }
    #[inline(always)]
    fn word(self) -> i32 {
        crate::abi::Numbered::number(self)
    }
}

/// Which directions of a connection are over.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Shut(i32);
crate::abi::stored_as! { Shut: i32, Shut, |shut: Shut| shut.0; }
impl Shut {
    pub const NONE: Shut = Shut(0);
    pub const READ: Shut = Shut(shut::READ);
    pub const WRITE: Shut = Shut(shut::WRITE);
    pub const BOTH: Shut = Shut(shut::BOTH);
    /// What a program asks for. Nothing when it is none of these.
    #[inline(always)]
    pub fn from_program(how: i32) -> Option<Shut> {
        if (shut::READ..=shut::BOTH).contains(&how) {
            Some(Shut(how))
        } else {
            None
        }
    }
    /// Whether it has any of those in `other`.
    #[inline(always)]
    pub fn has(self, other: Shut) -> bool {
        self.0 & other.0 != 0
    }
    /// As the page takes them.
    #[inline(always)]
    pub fn bits(self) -> i32 {
        self.0
    }
    #[inline(always)]
    pub fn and(self, other: Shut) -> Shut {
        Shut(self.0 | other.0)
    }
}
/// What a socket remembers, in the bits of `layout::socket_mark`.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Marks(i32);
crate::abi::stored_as! { Marks: i32, Marks, |marks: Marks| marks.0; }
impl Marks {
    pub const NONE: Marks = Marks(0);
    /// Closing it is a reset, whatever is in its pipes.
    pub const RESET: Marks = Marks(socket_mark::RESET);
    /// It was bound to every address.
    pub const ANY: Marks = Marks(socket_mark::ANY);
    /// An asynchronous connection has completed, and no `connect` has reported it yet.
    pub const FRESH: Marks = Marks(socket_mark::FRESH);
    /// It listens for connections to other computers.
    pub const GATEWAY: Marks = Marks(socket_mark::GATEWAY);
    /// What the socket of a new connection doesn't get from its listener. Its name is the listener's, so nobody finds it by that.
    pub const OF_LISTENER: Marks =
        Marks(socket_mark::ANY | socket_mark::GATEWAY | socket_mark::HEARS_LOCAL);
    // Who finds it by its port or its name.
    pub const HEARS_LOCAL: Marks = Marks(socket_mark::HEARS_LOCAL);
    pub const HEARS_IPV4: Marks = Marks(socket_mark::HEARS_IPV4);
    pub const HEARS_IPV6: Marks = Marks(socket_mark::HEARS_IPV6);
    pub const HEARS_IP: Marks = Marks(socket_mark::HEARS_IPV4 | socket_mark::HEARS_IPV6);
    /// It talks to its peer by IPv4. One for IPv6 can do that too, and calls the other side `::ffff:127.0.0.1` then.
    pub const PEER_IPV4: Marks = Marks(socket_mark::PEER_IPV4);
    /// Those who find a new socket of this domain.
    #[inline(always)]
    pub fn heard_by(domain: Domain) -> Marks {
        match domain {
            Domain::Inet4 => Marks::HEARS_IPV4,
            Domain::Inet6 => Marks::HEARS_IP,
            Domain::Unix => Marks::HEARS_LOCAL,
        }
    }
    // What a program has asked for and can ask about.
    pub const REUSEADDR: Marks = Marks(socket_mark::REUSEADDR);
    pub const KEEPALIVE: Marks = Marks(socket_mark::KEEPALIVE);
    pub const NODELAY: Marks = Marks(socket_mark::NODELAY);
    pub const V6ONLY: Marks = Marks(socket_mark::V6ONLY);
    pub const BROADCAST: Marks = Marks(socket_mark::BROADCAST);
    #[inline(always)]
    pub fn has(self, other: Marks) -> bool {
        self.0 & other.0 != 0
    }
    #[inline(always)]
    pub fn and(self, other: Marks) -> Marks {
        Marks(self.0 | other.0)
    }
    #[inline(always)]
    pub fn without(self, other: Marks) -> Marks {
        Marks(self.0 & !other.0)
    }
    #[inline(always)]
    pub fn only(self, other: Marks) -> Marks {
        Marks(self.0 & other.0)
    }
    /// With those in `other`, or without them.
    #[inline(always)]
    pub fn set_to(self, other: Marks, is_on: bool) -> Marks {
        let rest = self.without(other);
        if is_on { rest.and(other) } else { rest }
    }
}

/// What all sockets share.
pub struct Network;
impl Network {
    /// The number of the newest listener or gateway. None is used twice.
    #[inline(always)]
    pub fn number() -> &'static Word<i32> {
        Network::word::<_, { network::NUMBER }>()
    }
    /// Counts up when a server begins or ends to listen, for the page.
    #[inline(always)]
    pub fn listeners() -> &'static Word<i32> {
        Network::word::<_, { network::LISTENERS }>()
    }
    /// Where the next search for a free port begins, or 0 before the first.
    #[inline(always)]
    pub fn next_port() -> &'static Word<u32> {
        Network::word::<_, { network::NEXT_PORT }>()
    }
    /// The word that begins at the byte `PLACE` of them. A place where none can begin is refused when the core is built.
    #[inline(always)]
    pub(super) fn word<T: Stored<Bits = i32>, const PLACE: u32>() -> &'static Word<T> {
        const {
            assert!((PLACE as usize).is_multiple_of(align_of::<Word<T>>()));
            assert!(PLACE <= network::WORDS - size_of::<Word<T>>() as u32);
        };
        // SAFETY: every memory has `network::WORDS` bytes there, from a whole word on. By the checks all of this one is in them,
        // and aligned.
        unsafe { row_at(feature::NETWORK_BASE as u32 * WORD + PLACE, 0) }
    }
}
