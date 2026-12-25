/* What a lock needs, which part of a file it takes, whom F_GETLK names, and the errors. */
#include "peers.h"
#include <signal.h>
#include <sys/socket.h>

static const long long END = INT64_MAX;
static long long try_at(int fd, int how, int type, int whence, long long start, long long length) {
  struct flock lock = {.l_type = type, .l_whence = whence, .l_start = start, .l_len = length};
  return lock_call(fd, how, &lock);
}
static void copies(void) {
  begin_peers(8);
  start(B, checked(fork()));
  int fd = open("f", O_RDWR), copy = dup(fd);
  say("flock", flock(fd, LOCK_EX | LOCK_NB));
  say("the same through a copy", flock(copy, LOCK_EX | LOCK_NB));
  close(fd);
  printf("one closed: %s\n", seen(B, OWN_FILE));
  close(copy);
  printf("both closed: %s\n", seen(B, OWN_FILE));
}
static void access_modes(void) {
  begin_peers(8);
  int reader = open("f", O_RDONLY), writer = open("f", O_WRONLY), folder = open("d", O_RDONLY);
  say("flock of a file for reading", flock(reader, LOCK_EX | LOCK_NB));
  flock(reader, LOCK_UN);
  say("flock of a folder", flock(folder, LOCK_EX | LOCK_NB));
  int hows[] = {F_SETLK, F_OFD_SETLK};
  for (int each = 0; each < 2; each++) {
    say("read lock of a file for reading", try_at(reader, hows[each], F_RDLCK, SEEK_SET, 0, 0));
    say("write lock of a file for reading", try_at(reader, hows[each], F_WRLCK, SEEK_SET, 0, 0));
    say("unlock of a file for reading", try_at(reader, hows[each], F_UNLCK, SEEK_SET, 0, 0));
    say("read lock of a file for writing", try_at(writer, hows[each], F_RDLCK, SEEK_SET, 0, 0));
    say("write lock of a file for writing", try_at(writer, hows[each], F_WRLCK, SEEK_SET, 0, 0));
    say("unlock of a file for writing", try_at(writer, hows[each], F_UNLCK, SEEK_SET, 0, 0));
  }
}
static void errors(void) {
  begin_peers(8);
  int fd = open("f", O_RDWR), reader = open("f", O_RDONLY), closed = dup(fd);
  close(closed);
  say("flock 0", flock(fd, 0));
  say("flock of nothing but LOCK_NB", flock(fd, LOCK_NB));
  say("flock for both at once", flock(fd, LOCK_SH | LOCK_EX));
  say("flock 16", flock(fd, 16));
  say("flock of a closed one", flock(closed, LOCK_SH));
  say("a closed one with a wrong type", try_at(closed, F_SETLK, 9, SEEK_SET, 0, 0));
  say("a wrong type", try_at(fd, F_SETLK, 9, SEEK_SET, 0, 0));
  say("a wrong whence", try_at(fd, F_SETLK, F_WRLCK, 7, 0, 0));
  say("before the start, and not for writing", try_at(reader, F_SETLK, F_WRLCK, SEEK_SET, -1, 1));
  say("F_GETLK for an unlock", try_at(fd, F_GETLK, F_UNLCK, SEEK_SET, 0, 0));
  need(lseek(fd, 2, SEEK_SET), "lseek");
  say("before the start from here", try_at(fd, F_SETLK, F_WRLCK, SEEK_CUR, -10, 1));
  say("a length back over the start", try_at(fd, F_SETLK, F_WRLCK, SEEK_CUR, 1, -5));
  say("behind the last offset from here", try_at(fd, F_SETLK, F_WRLCK, SEEK_CUR, END, 1));
  say("a length over the last offset", try_at(fd, F_SETLK, F_WRLCK, SEEK_SET, END - 1, 10));
}
static void looks_from(const char *what, int whence, long long start, long long length) {
  ask(B, (struct order){RECORD, OWN_FILE, F_GETLK, F_WRLCK, whence, start, length});
  struct answer found = answer_of(B);
  if (found.type == F_UNLCK) printf("%s: free\n", what);
  else printf("%s: %lld+%lld from %d, of A %d\n", what, found.start, found.length, found.whence, found.holder == getpid());
}
static void ranges(void) {
  begin_peers(10);
  start(B, checked(fork()));
  int fd = open("f", O_RDWR);
  need(lseek(fd, 5, SEEK_SET), "lseek");
  say("three back from here", try_at(fd, F_SETLK, F_WRLCK, SEEK_CUR, 0, -3));
  looks_from("in front of it", SEEK_SET, 0, 2);
  looks_from("behind it", SEEK_SET, 5, 0);
  looks_from("all", SEEK_SET, 0, 0);
  try_at(fd, F_SETLK, F_UNLCK, SEEK_SET, 0, 0);
  need(ftruncate(fd, 16), "ftruncate");
  say("four back from the new end", try_at(fd, F_SETLK, F_WRLCK, SEEK_END, 0, -4));
  looks_from("the last one", SEEK_END, -1, 1);
  looks_from("from the end on", SEEK_END, 0, 0);
  try_at(fd, F_SETLK, F_UNLCK, SEEK_SET, 0, 0);
  say("own record, eight back from the end", try_at(fd, F_OFD_SETLK, F_WRLCK, SEEK_END, 0, -8));
  look(B, record(F_GETLK, F_RDLCK, 0, 0));
  look(B, record(F_OFD_GETLK, F_RDLCK, 0, 0));
}
static void holders(void) {
  begin_peers(64);
  start(B, checked(fork()));
  start(C, checked(fork()));
  now(A, record(F_SETLK, F_WRLCK, 0, 10));
  now(B, record(F_SETLK, F_WRLCK, 0, 10));
  now(B, record(F_SETLK, F_WRLCK, 20, 10));
  look(A, record(F_GETLK, F_WRLCK, 0, 0));
  look(B, record(F_GETLK, F_WRLCK, 0, 0));
  look(C, record(F_GETLK, F_WRLCK, 0, 0));
  look(C, record(F_GETLK, F_WRLCK, 10, 0));
  look(A, record(F_GETLK, F_WRLCK, 0, 10));
  look(B, record(F_GETLK, F_RDLCK, 20, 10));
  /* B's end takes only what B had. */
  ask(B, (struct order){.act = OPEN});
  int second = answer_of(B).fd;
  ask(B, (struct order){.act = CLOSE, .fd = second});
  answer_of(B);
  puts("B closes another opening");
  look(C, record(F_GETLK, F_WRLCK, 0, 0));
  look(C, record(F_GETLK, F_WRLCK, 10, 0));
}
static void same_name(void) {
  begin_peers(8);
  int old = open("f", O_RDWR);
  need(unlink("f"), "unlink");
  make("f", "new");
  int new = open("f", O_RDWR);
  say("the old file", flock(old, LOCK_EX | LOCK_NB));
  say("the new one of that name", flock(new, LOCK_EX | LOCK_NB));
  say("another opening of the old one", flock(own_file, LOCK_EX | LOCK_NB));
}
/* What isn't in a file system has whole locks too. Others may use `/dev/null` at the same time, so it is only shared. */
static void not_stored(void) {
  int ends[2], sockets[2], null = open("/dev/null", O_RDWR);
  need(pipe(ends), "pipe");
  need(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets), "socketpair");
  say("flock of /dev/null", flock(null, LOCK_SH | LOCK_NB));
  say("flock of a socket", flock(sockets[0], LOCK_EX | LOCK_NB));
  say("flock of a pipe", flock(ends[0], LOCK_EX | LOCK_NB));
  say("flock of its other end", flock(ends[1], LOCK_EX | LOCK_NB));
}
/* Two that touch are one for whoever looks. */
static void joined(void) {
  begin_peers(64);
  start(B, checked(fork()));
  now(B, record(F_SETLK, F_WRLCK, 0, 10));
  now(B, record(F_SETLK, F_WRLCK, 10, 10));
  look(A, record(F_GETLK, F_WRLCK, 0, 0));
}
/* The bytes are those of the moment when the call began, whatever others do to the position and the end of the file meanwhile. */
static void moves(void) {
  begin_peers(0);
  int shared = open("f", O_RDWR), places[] = {SEEK_CUR, SEEK_END};
  start(B, checked(fork()));
  start(C, checked(fork()));
  for (int each = 0; each < 2; each++) {
    now(B, record(F_SETLK, F_WRLCK, 0, 0));
    later(C, (struct order){RECORD, shared, F_SETLKW, F_WRLCK, places[each], 0, 10});
    need(write(shared, "0123456789012345678901234", 25), "write");
    now(B, record(F_SETLK, F_UNLCK, 0, 0));
    then(C);
    look(A, record(F_GETLK, F_WRLCK, 0, 0));
    now(C, on(shared, record(F_SETLK, F_UNLCK, 0, 0)));
  }
}
/* C waits with a lock of its own open file for B, so B would wait for good. */
static void mixed_ring(void) {
  begin_peers(8);
  start(B, checked(fork()));
  start(C, checked(fork()));
  now(B, record(F_SETLK, F_WRLCK, 0, 1));
  now(C, record(F_OFD_SETLK, F_WRLCK, 1, 1));
  later(C, record(F_OFD_SETLKW, F_WRLCK, 0, 1));
  now(B, record(F_SETLKW, F_WRLCK, 1, 1));
  now(B, record(F_SETLK, F_UNLCK, 0, 1));
  then(C);
}
/* The first file of each of two file systems. */
static void two_systems(void) {
  int one = need(open("/work/first", O_RDWR | O_CREAT, 0600), "/work/first");
  int other = need(open("/tmp/first", O_RDWR | O_CREAT, 0600), "/tmp/first");
  say("one", flock(one, LOCK_EX | LOCK_NB));
  say("the other", flock(other, LOCK_EX | LOCK_NB));
  unlink("/tmp/first");
}

static const struct scene SCENES[] = {
    {"copies", copies}, {"access-modes", access_modes}, {"errors", errors},         {"ranges", ranges},
    {"holders", holders}, {"same-name", same_name},     {"not-stored", not_stored},
    {"joined", joined}, {"moves", moves}, {"mixed-ring", mixed_ring}, {"two-systems", two_systems},
};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }
