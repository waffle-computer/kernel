/*
 * A file that is only in a message belongs to nobody. It stays open while somebody can still take the message, and is
 * closed when nobody can: also when the sockets hold each other.
 */
#include "messages.h"
#include <signal.h>
#include <sys/file.h>

static int over[2];
static void sends(int fd, int file) { must(send_file(fd, "x", file), "sendmsg"); }

static void sender_gone(void) {
  pair_of(SOCK_STREAM, over);
  struct witness pipe = witness();
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    sends(over[0], pipe.writer);
    _exit(0);
  }
  close(over[0]);
  close(pipe.writer);
  printf("the sender %s", end_of(child));
  printf(", the pipe: %s\n", is_now(pipe));
  int got = take_file(over[1]);
  must(write(got, "still", 5), "write");
  char text[ROOM + 1] = {0};
  must(read(pipe.reader, text, ROOM), "read");
  printf("through it: %s", text);
  close(got);
  printf(", then: %s\n", is_now(pipe));
}

static const char *const ENDS[] = {"close", "exit", "SIGKILL"};
enum { BY_CLOSE, BY_EXIT, BY_SIGNAL, WAYS };
static void leave(int way, int ready) {
  if (way == BY_CLOSE) close(over[1]);
  tell(ready);
  if (way == BY_EXIT) _exit(0);
  for (;;) pause();
}
static void reader_gone(void) {
  for (int way = 0; way < WAYS; way++) {
    pair_of(SOCK_STREAM, over);
    struct witness pipe = witness(), ready = witness();
    sends(over[0], pipe.writer);
    pid_t child = must(fork(), "fork");
    if (child == 0) {
      close(over[0]);
      close(pipe.writer);
      leave(way, ready.writer);
    }
    close(over[1]);
    close(pipe.writer);
    hear(ready.reader);
    if (way == BY_SIGNAL) printf("before the signal: %s\n", is_now(pipe));
    if (way == BY_SIGNAL) end(child);
    printf("the only reader leaves by %s, the pipe: %s\n", ENDS[way], is_soon(pipe));
    if (way == BY_CLOSE) end(child);
    printf("it %s\n", end_of(child));
    close(over[0]);
  }
}

/* A lock and the bytes of a file without a name belong to the open file, so a message keeps both. */
static int is_locked(const char *path) {
  int fd = must(open(path, O_RDWR), path);
  int is_free = flock(fd, LOCK_EX | LOCK_NB) == 0;
  close(fd);
  return !is_free;
}
static void kept(void) {
  pair_of(SOCK_STREAM, over);
  int file = must(open("locked", O_CREAT | O_RDWR, 0600), "open");
  must(flock(file, LOCK_EX), "flock");
  sends(over[0], file);
  close(file);
  printf("a lock in a message: %s", is_locked("locked") ? "held" : "free");
  close(take_file(over[1]));
  printf(", then: %s\n", is_locked("locked") ? "held" : "free");

  file = must(open("nameless", O_CREAT | O_RDWR, 0600), "open");
  must(write(file, "its bytes", 9), "write");
  must(unlink("nameless"), "unlink");
  sends(over[0], file);
  close(file);
  file = take_file(over[1]);
  char text[ROOM + 1] = {0};
  must(pread(file, text, ROOM, 0), "pread");
  printf("a file without a name: %s\n", text);
}

/* The queue of `over[1]` gets the pipe and the socket itself. */
static struct witness circle_of_one(void) {
  pair_of(SOCK_STREAM, over);
  struct witness pipe = witness();
  int files[] = {over[1], pipe.writer};
  must(send_files(over[0], "x", files, 2), "sendmsg");
  close(pipe.writer);
  return pipe;
}
static void itself(void) {
  struct witness pipe = circle_of_one();
  close(over[1]);
  printf("only in its own queue: %s\n", is_soon(pipe));
  /* Linux closes the files of one message one by one, and the pipe may be the first. */
  waits_for(over[0], POLLIN, PATIENCE_MS);
  printf("the other end then: %s\n", send(over[0], "y", 1, 0) < 0 ? error_name(errno) : "sent");
  close(over[0]);

  pipe = circle_of_one();
  struct parcel got = take_all(over[1]);
  close(over[1]);
  must(send(over[0], "over", 4, 0), "send");
  show("taken out of its own queue again", take_all(got.files[0]));
  close(got.files[1]);
  printf("the pipe: %s\n", is_now(pipe));
}

/* What takes the last number of a socket away is not always `close`. */
static void last_by_dup2(void) {
  struct witness pipe = circle_of_one();
  printf("a number still leads to it: %s", is_now(pipe));
  must(dup2(over[0], over[1]), "dup2");
  printf(", dup2 puts another file there: %s\n", is_soon(pipe));
}
static void last_by_exec(void) {
  struct witness pipe = circle_of_one(), go = witness();
  must(fcntl(over[1], F_SETFD, FD_CLOEXEC), "F_SETFD");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    hear(go.reader);
    execlp("sleep", "sleep", "60", (char *)NULL);
    give_up("sleep");
  }
  close(over[1]);
  printf("only the child has it: %s", is_now(pipe));
  tell(go.writer);
  printf(", it runs another program: %s", is_soon(pipe));
  end(child);
  printf(", it %s\n", end_of(child));
}
static void last_by_end(int way) {
  struct witness pipe = witness(), ready = witness(), go = witness();
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    pair_of(SOCK_STREAM, over);
    int files[] = {over[1], pipe.writer};
    must(send_files(over[0], "x", files, 2), "sendmsg");
    close(pipe.writer);
    tell(ready.writer);
    hear(go.reader);
    if (way == BY_EXIT) _exit(0);
    for (;;) pause();
  }
  close(pipe.writer);
  hear(ready.reader);
  printf("only a child has it: %s", is_now(pipe));
  tell(go.writer);
  if (way == BY_SIGNAL) end(child);
  printf(", it leaves by %s: %s", ENDS[way], is_soon(pipe));
  printf(", it %s\n", end_of(child));
}
static void last(void) {
  last_by_dup2();
  last_by_exec();
  last_by_end(BY_EXIT);
  last_by_end(BY_SIGNAL);
}

/* Every queue holds the reading end of the next pair, the last one that of the first, and each the same pipe. */
enum { MOST_IN_RING = 50 };
struct ring {
  int count;
  int readers[MOST_IN_RING];
  struct witness pipe;
};
static struct ring ring_of(int count) {
  struct ring ring = {.count = count, .pipe = witness()};
  int writers[MOST_IN_RING];
  for (int at = 0; at < count; at++) {
    pair_of(SOCK_STREAM, over);
    writers[at] = over[0];
    ring.readers[at] = over[1];
  }
  for (int at = 0; at < count; at++) {
    int files[] = {ring.readers[(at + 1) % count], ring.pipe.writer};
    must(send_files(writers[at], "x", files, 2), "sendmsg");
  }
  for (int at = 0; at < count; at++) close(writers[at]);
  close(ring.pipe.writer);
  return ring;
}
static void let_go(struct ring *ring, int from) {
  for (int at = from; at < ring->count; at++) close(ring->readers[at]);
}
static void circles(void) {
  static const int sizes[] = {2, 3, MOST_IN_RING};
  for (int at = 0; at < 3; at++) {
    struct ring ring = ring_of(sizes[at]);
    let_go(&ring, 0);
    printf("a circle of %d: %s\n", sizes[at], is_soon(ring.pipe));
  }
}
/* A circle that somebody still holds in one place has to stay whole, also when another one beside it goes. */
static void held_circle(void) {
  struct ring ring = ring_of(5);
  let_go(&ring, 1);
  struct ring other = ring_of(5);
  let_go(&other, 0);
  printf("the one that nobody holds: %s\n", is_soon(other.pipe));
  printf("the one that is held: %s\n", is_now(ring.pipe));
  int fd = ring.readers[0], round = 0;
  while (round < ring.count) {
    struct parcel got = take_all(fd);
    if (got.count != 2) break;
    round++;
    close(fd);
    close(got.files[1]);
    fd = got.files[0];
  }
  printf("taken out one by one: %d, the pipe: %s\n", round, is_now(ring.pipe));
  close(fd);
}

/* A queue in a queue in a queue. Nothing here is a circle, and one `close` ends them all. */
enum { DEEP = 200 };
static void nested(void) {
  struct witness pipe = witness();
  int file = pipe.writer;
  for (int at = 0; at < DEEP; at++) {
    pair_of(SOCK_STREAM, over);
    if (send_file(over[0], "x", file) < 0) {
      printf("%d deep: %s\n", at, error_name(errno));
      return;
    }
    close(file);
    close(over[0]);
    file = over[1];
  }
  printf("%d deep: %s", DEEP, is_now(pipe));
  close(file);
  printf(", then: %s\n", is_soon(pipe));
}

/* A connection that nobody has accepted has a queue too. */
static void not_accepted(void) {
  int listener = listening(at_path("listener"));
  int client = connected(SOCK_STREAM, at_path("listener"));
  struct witness pipe = witness();
  sends(client, pipe.writer);
  close(pipe.writer);
  int served = must(accept(listener, NULL, NULL), "accept");
  close(client);
  int got = take_file(served);
  close(got);
  printf("sent before accept: %s when it was taken\n", is_now(pipe));

  client = connected(SOCK_STREAM, at_path("listener"));
  pipe = witness();
  sends(client, pipe.writer);
  close(pipe.writer);
  close(client);
  printf("the client left: %s", is_now(pipe));
  close(listener);
  printf(", the listener left: %s\n", is_soon(pipe));

  unlink("listener");
  listener = listening(at_path("listener"));
  client = connected(SOCK_STREAM, at_path("listener"));
  pipe = witness();
  int files[] = {listener, pipe.writer};
  must(send_files(client, "x", files, 2), "sendmsg");
  close(pipe.writer);
  close(client);
  close(listener);
  printf("a listener in a connection that waits for it: %s\n", is_soon(pipe));
}

/* More circles than any table has rows. Linux closes them a tick later, so many of them share one pipe and one wait. */
enum { ROUNDS = 120, IN_A_ROUND = 50 };
static void add_circle(int writer) {
  pair_of(SOCK_STREAM, over);
  int files[] = {over[1], writer};
  must(send_files(over[0], "x", files, 2), "sendmsg");
  close(over[0]);
  close(over[1]);
}
static void rounds(void) {
  int whole = 0;
  for (; whole < ROUNDS; whole++) {
    struct witness pipe = witness();
    for (int at = 0; at < IN_A_ROUND; at++) add_circle(pipe.writer);
    close(pipe.writer);
    if (strcmp(is_soon(pipe), "closed") != 0) break;
    close(pipe.reader);
  }
  printf("circles that went: %d of %d\n", whole * IN_A_ROUND, ROUNDS * IN_A_ROUND);
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"sender", sender_gone}, {"reader", reader_gone}, {"kept", kept},     {"itself", itself},
      {"circles", circles},    {"held", held_circle},   {"nested", nested}, {"not-accepted", not_accepted},
      {"rounds", rounds},      {"last", last},
  };
  return count == 2 ? play(scenes, sizeof scenes / sizeof *scenes, args) : 2;
}
