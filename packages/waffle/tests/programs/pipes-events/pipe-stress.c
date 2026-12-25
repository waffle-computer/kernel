/* Many pipes one after the other, and ends that close while somebody waits. */
#include "common.h"
#include <signal.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>

extern char **environ;

/* A new pipe has nothing of the one that was closed before it, nor does anybody hear of it who watched the old one. */
static void again(void) {
  enum { ROUNDS = 300 };
  static char block[70000];
  int events = sure(epoll_create1(0), "epoll_create1");
  int wrong = 0, heard = 0, same = 0, last = -1;
  for (int round = 0; round < ROUNDS; round++) {
    int ends[2], unread = -1;
    char byte;
    sure(pipe2(ends, O_NONBLOCK), "pipe");
    same += ends[0] == last;
    last = ends[0];
    wrong += read(ends[0], &byte, 1) != -1 || errno != EAGAIN;
    wrong += ioctl(ends[0], FIONREAD, &unread) != 0 || unread != 0;
    wrong += ready(ends[0], POLLIN, 0) != 0 || ready(ends[1], POLLOUT, 0) != POLLOUT;
    write(ends[1], block, 1 + round * 997 % sizeof block);
    struct epoll_event event = {.events = EPOLLIN};
    heard += epoll_wait(events, &event, 1, 0) != 0;
    event = (struct epoll_event){.events = EPOLLIN, .data.fd = round};
    wrong += epoll_ctl(events, EPOLL_CTL_ADD, ends[0], &event) != 0;
    wrong += epoll_wait(events, &event, 1, 0) != 1 || event.data.fd != round;
    if (round % 3) read(ends[0], block, round % 3 == 1 ? 40 : sizeof block);
    close(ends[0]);
    close(ends[1]);
    wrong += read(ends[0], &byte, 1) != -1 || errno != EBADF;
    wrong += write(ends[1], &byte, 1) != -1 || errno != EBADF;
    wrong += close(ends[0]) != -1 || errno != EBADF;
  }
  printf("wrong %d, heard of a new pipe %d, the same number again: %d\n", wrong, heard, same == ROUNDS - 1);
}

/* The writer writes a last time and closes at once. Whoever waits hears of the end only when all has been read. */
enum waiter { BY_READ, BY_POLL, BY_EPOLL, WAITERS };
static const char *const waiter_names[WAITERS] = {"read", "poll", "epoll"};
/* Waits until something is to be read or it is the end, and says whether only a hangup was reported. */
static int only_hangup(enum waiter waiter, int fd, int events) {
  struct epoll_event event = {0};
  if (waiter == BY_READ) return 0;
  if (waiter == BY_POLL) return ready(fd, POLLIN, PATIENCE_MS) == POLLHUP;
  while (epoll_wait(events, &event, 1, PATIENCE_MS) < 0 && errno == EINTR) continue;
  return event.events == EPOLLHUP;
}
static size_t size_of(int round) { return 1 + round * 37 % 5000; }
static int last_bytes(int ends[2], enum waiter waiter, int round, int go) {
  char block[1000];
  size_t got = 0;
  int early = 0, events = sure(epoll_create1(0), "epoll_create1");
  struct epoll_event event = {.events = EPOLLIN};
  sure(epoll_ctl(events, EPOLL_CTL_ADD, ends[0], &event), "epoll_ctl");
  waits(ends[0], waiter == BY_READ);
  tell(go, 'g');
  for (;;) {
    int is_end = only_hangup(waiter, ends[0], events);
    ssize_t count = read(ends[0], block, 1 + (round * 7 + got) % sizeof block);
    early += is_end && count != 0;
    if (count == 0) break;
    if (count > 0) got += count;
    else if (errno != EAGAIN) early++;
  }
  close(events);
  close(ends[0]);
  return early + (got != size_of(round));
}
static void last_byte(void) {
  enum { AT_ONCE = 50, TURNS = 4 };
  static char block[5000];
  int wrong[WAITERS] = {0};
  for (int turn = 0; turn < TURNS * WAITERS; turn++) {
    int ends[AT_ONCE][2], go[2];
    sure(pipe(go), "pipe");
    for (int each = 0; each < AT_ONCE; each++) sure(pipe(ends[each]), "pipe");
    pid_t child = checked(fork());
    if (child == 0) {
      for (int each = 0; each < AT_ONCE; each++) {
        hear(go[0]);
        size_t size = size_of(each);
        write(ends[each][1], block, size / 2);
        write(ends[each][1], block, size - size / 2);
        close(ends[each][1]);
      }
      _exit(0);
    }
    for (int each = 0; each < AT_ONCE; each++) {
      close(ends[each][1]);
      wrong[turn % WAITERS] += last_bytes(ends[each], turn % WAITERS, each, go[1]);
    }
    close(go[0]);
    close(go[1]);
    news_of(child);
  }
  for (int waiter = 0; waiter < WAITERS; waiter++) printf("%s: wrong %d\n", waiter_names[waiter], wrong[waiter]);
}

/* A new reader comes before the old one goes, so a writer always has one. */
static void next_reader(void) {
  enum { ROUNDS = 1000 };
  mkfifo("fifo", 0600);
  int begun[2], end[2], old = sure(open("fifo", O_RDONLY | O_NONBLOCK), "open");
  sure(pipe(begun), "pipe");
  sure(pipe(end), "pipe");
  int writer = sure(open("fifo", O_WRONLY | O_NONBLOCK), "open");
  pid_t child = checked(fork());
  if (child == 0) {
    close(writer);
    char buffer[64];
    tell(begun[1], 'b');
    for (int round = 0; round < ROUNDS; round++) {
      /* The writer has begun by then, however long it had to wait for its turn. */
      if (round == ROUNDS / 2) hear(end[0]);
      int next = sure(open("fifo", O_RDONLY | O_NONBLOCK), "open");
      read(old, buffer, sizeof buffer);
      close(old);
      old = next;
    }
    tell(begun[1], 's');
    hear(end[0]);
    _exit(0);
  }
  hear(begun[0]);
  close(old);
  int writes = 0, broken = 0;
  for (; !comes(begun[0], 0); writes++) {
    broken += (ready(writer, POLLOUT, 0) & POLLERR) != 0;
    broken += write(writer, "x", 1) < 0 && errno == EPIPE;
    if (writes == 0) tell(end[1], 'w');
  }
  printf("it wrote meanwhile: %d, without a reader: %d\n", writes > 0, broken);
  tell(end[1], 'e');
  printf("%s\n", news_of(child));
}

/* Two read from one end. Each byte is for one of them, and a read ends with nothing only at the end. Whoever has read once waits
   until the other one has too, because a fast one could take everything. */
static void two_readers(void) {
  enum { READERS = 2, ROUNDS = 5000, MOST = 300 };
  struct {
    long bytes, sum, reads;
    int error;
  } result, all = {0};
  int ends[2], results[2], begun[2], both[2];
  sure(pipe(ends), "pipe");
  sure(pipe(results), "pipe");
  sure(pipe(begun), "pipe");
  sure(pipe(both), "pipe");
  for (int who = 0; who < READERS; who++) {
    if (checked(fork()) != 0) continue;
    close(ends[1]);
    memset(&result, 0, sizeof result);
    unsigned char block[MOST];
    ssize_t count;
    srand(who + 1);
    while ((count = read(ends[0], block, 1 + rand() % sizeof block)) > 0) {
      for (ssize_t at = 0; at < count; at++) result.sum += block[at];
      result.bytes += count;
      if (result.reads++ > 0) continue;
      tell(begun[1], 'r');
      hear(both[0]);
    }
    result.error = count < 0 ? errno : 0;
    write(results[1], &result, sizeof result);
    _exit(0);
  }
  close(ends[0]);
  unsigned char block[200];
  long bytes = 0, sum = 0;
  int have_met = 0;
  srand(3);
  for (int round = 0; round < ROUNDS; round++) {
    size_t size = 1 + rand() % sizeof block;
    for (size_t at = 0; at < size; at++) sum += block[at] = (bytes + at) % 251;
    bytes += write(ends[1], block, size);
    /* More than one of them can take at once, so there is something for each. */
    if (have_met || bytes <= MOST) continue;
    have_met = 1;
    for (int who = 0; who < READERS; who++) hear(begun[0]);
    for (int who = 0; who < READERS; who++) tell(both[1], 'b');
  }
  close(ends[1]);
  int took_part = 0;
  for (int who = 0; who < READERS; who++) {
    read(results[0], &result, sizeof result);
    all.bytes += result.bytes;
    all.sum += result.sum;
    all.error |= result.error;
    took_part += result.reads > 0;
  }
  while (wait(NULL) > 0) continue;
  printf("all bytes came once: %d, errors: %d, both read: %d\n", all.bytes == bytes && all.sum == sum, all.error,
         took_part == READERS);
}

/* It reads until there is nothing and then waits for the next bytes, which must not come unheard between the two. */
static void edges(void) {
  enum { BYTES = 20000 };
  int ends[2];
  sure(pipe(ends), "pipe");
  waits(ends[0], 0);
  pid_t child = checked(fork());
  if (child == 0) {
    close(ends[0]);
    for (int at = 0; at < BYTES; at++) {
      tell(ends[1], 'x');
      /* Now and then it lets the reader fall asleep. */
      if (at % 1000 == 0) rest(1);
    }
    /* It keeps its end open, so no hangup wakes the reader. */
    for (;;) pause();
  }
  int got = 0, left = 0, events = sure(epoll_create1(0), "epoll_create1");
  struct epoll_event event = {.events = EPOLLIN | EPOLLET};
  sure(epoll_ctl(events, EPOLL_CTL_ADD, ends[0], &event), "epoll_ctl");
  while (got < BYTES && !left) {
    char block[7];
    ssize_t count;
    left = epoll_wait(events, &event, 1, PATIENCE_MS) == 0;
    while ((count = read(ends[0], block, sizeof block)) > 0) got += count;
  }
  printf("%d bytes, left alone with some: %d\n", got, left);
  send_to(child, SIGKILL);
  printf("%s\n", news_of(child));
}

/* Thousands of children, each with a pipe to its parent. Nothing of them is left behind. */
static char self[64];
static void children(void) {
  enum { CHILDREN = 3001 };
  int right = 0;
  for (int each = 0; each < CHILDREN; each++) {
    int ends[2], status = -1;
    char text[8] = "";
    sure(pipe2(ends, O_CLOEXEC), "pipe");
    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init(&actions);
    posix_spawn_file_actions_adddup2(&actions, ends[1], 1);
    char *words[] = {self, "say", NULL};
    pid_t child = -1;
    started(posix_spawn(&child, self, &actions, NULL, words, environ));
    posix_spawn_file_actions_destroy(&actions);
    close(ends[1]);
    ssize_t count = read(ends[0], text, sizeof text);
    int is_end = read(ends[0], text + 4, 1) == 0;
    close(ends[0]);
    right += waitpid(child, &status, 0) == child && status == 0 && count == 3 && is_end && !strcmp(text, "abc");
  }
  printf("%d of %d\n", right, CHILDREN);
}
static void say(void) { write(1, "abc", 3); }

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"again", again}, {"last-byte", last_byte}, {"next-reader", next_reader}, {"two-readers", two_readers},
      {"edges", edges}, {"children", children},   {"say", say},
  };
  begin();
  signal(SIGPIPE, SIG_IGN);
  strcpy(self, path_of(args[0]));
  return PLAY(scenes, args[1]);
}
