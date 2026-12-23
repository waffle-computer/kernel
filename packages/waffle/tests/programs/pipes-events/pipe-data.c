/* What goes in comes out: once, in order, and small writes whole. */
#include "common.h"
#include <limits.h>
#include <signal.h>
#include <sys/uio.h>

/* A second name for `take` and `put` with more than a line. */
static ssize_t take_all(int fd, char *to, size_t room) {
  size_t got = 0;
  for (ssize_t count; got < room && (count = read(fd, to + got, room - got)) > 0;) got += count;
  return got;
}

/* Nothing to read or write is done at once, whatever the pipe has and whoever has gone. */
static void nothing(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  char none[1];
  printf("empty: read %s, write %s\n", said(read(ends[0], none, 0), NULL), said(write(ends[1], none, 0), NULL));
  close(ends[0]);
  printf("without a reader: write %s\n", said(write(ends[1], none, 0), NULL));
  close(ends[1]);
  sure(pipe(ends), "pipe");
  close(ends[1]);
  printf("without a writer: read %s\n", said(read(ends[0], none, 0), NULL));
}

static void wrong_end(void) {
  int ends[2];
  char buffer[8];
  sure(pipe(ends), "pipe");
  put(ends[1], "text");
  printf("read where one writes: %s\n", said(read(ends[1], buffer, sizeof buffer), NULL));
  printf("write where one reads: %s\n", put(ends[0], "x"));
  printf("and nothing is lost: %s\n", take(ends[0]));
}

/* A pipe that is full takes a part of a long write from many places, and what it had stays as it was. */
static void in_parts(void) {
  enum { MOST = 1 << 20, PART = 10007 };
  static unsigned char out[MOST], in[MOST];
  int ends[2], was_part = 0, is_right = 1;
  size_t written = 0, got = 0;
  for (size_t at = 0; at < MOST; at++) out[at] = at % 251;
  sure(pipe(ends), "pipe");
  waits(ends[0], 0);
  waits(ends[1], 0);
  while (got + 3 * PART < MOST / 2) {
    struct iovec from[3] = {{out + written, 7}, {out + written + 7, 0}, {out + written + 7, 3 * PART - 7}};
    ssize_t count = writev(ends[1], from, 3);
    was_part |= count > 0 && count < 3 * PART;
    if (count > 0) written += count;
    struct iovec to[3] = {{in + got, 1}, {in + got + 1, PART / 2}, {in + got + 1 + PART / 2, PART}};
    count = readv(ends[0], to, 3);
    if (count > 0) got += count;
  }
  for (ssize_t count; (count = read(ends[0], in + got, PART)) > 0;) got += count;
  is_right = got == written && memcmp(in, out, got) == 0;
  printf("some went in part: %d, all came as written: %d\n", was_part, is_right);
}

/* One read takes what several wrote, in their order, and fills one buffer after the other. */
static void across_writes(int reader, int writer) {
  char first[4] = "", second[3] = "", third[16] = "";
  int copy = dup(writer);
  put(writer, "a");
  put(copy, "bc");
  put(writer, "def");
  put(copy, "ghij");
  struct iovec to[3] = {{first, 3}, {second, 2}, {third, 15}};
  printf("%s:", said(readv(reader, to, 3), NULL));
  printf(" %s %s %s\n", first, second, third);
  put(writer, "one ");
  pid_t child = checked(fork());
  if (child == 0) {
    put(writer, "two ");
    _exit(0);
  }
  news_of(child);
  put(copy, "three");
  close(copy);
  close(writer);
  printf("%s\n", take(reader));
  printf("at the end: %s\n", take(reader));
}
static void across(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  across_writes(ends[0], ends[1]);
  mkfifo("fifo", 0600);
  int reader = sure(open("fifo", O_RDONLY | O_NONBLOCK), "open");
  across_writes(reader, sure(open("fifo", O_WRONLY), "open"));
}

/* A write that is over comes before each one that begins later, whoever does it. */
static void in_turns(void) {
  enum { CHILDREN = 3, TURNS = 60 };
  int ends[2], go[CHILDREN][2], done[2];
  sure(pipe(ends), "pipe");
  sure(pipe(done), "pipe");
  for (int who = 0; who < CHILDREN; who++) sure(pipe(go[who]), "pipe");
  for (int who = 0; who < CHILDREN; who++) {
    if (checked(fork()) != 0) continue;
    for (int each = 0; each < CHILDREN; each++) close(go[each][1]);
    for (char what; (what = hear(go[who][0])) != 0; tell(done[1], 'd')) tell(ends[1], what);
    _exit(0);
  }
  char wanted[TURNS + 1] = "", got[TURNS + 1] = "";
  for (int turn = 0; turn < TURNS; turn++) {
    const char what = 'a' + turn % 26;
    wanted[turn] = what;
    /* The parent takes turns with them, and it has the lowest number of all. */
    int who = (turn * 7 + turn / 5) % (CHILDREN + 1);
    if (who == CHILDREN) {
      tell(ends[1], what);
      continue;
    }
    tell(go[who][1], what);
    hear(done[0]);
  }
  for (int who = 0; who < CHILDREN; who++) close(go[who][1]);
  while (wait(NULL) > 0) continue;
  close(ends[1]);
  take_all(ends[0], got, TURNS);
  printf("in the order of the calls: %d\n", strcmp(got, wanted) == 0);
}

static char self[64];
static void say_both(void) {
  for (int at = 0; at < 32; at++) write(1 + at % 2, at % 2 ? "e" : "o", 1);
}
/* Output and errors in one pipe, before an exec and after it. */
static void two_names(void) {
  int ends[2];
  char got[65] = "";
  sure(pipe(ends), "pipe");
  pid_t child = checked(fork());
  if (child == 0) {
    dup2(ends[1], 1);
    dup2(ends[1], 2);
    say_both();
    execl(self, self, "say-both", NULL);
    _exit(1);
  }
  close(ends[1]);
  take_all(ends[0], got, 64);
  printf("%s\n%s\n", got, news_of(child));
}

/* What a reader leaves is for the next one, also when a signal ended it. Later writes come after it. */
static void reader_goes(void) {
  for (int is_killed = 0; is_killed < 2; is_killed++) {
    int ends[2], ready_[2];
    sure(pipe(ends), "pipe");
    sure(pipe(ready_), "pipe");
    put(ends[1], "abcdef");
    pid_t child = checked(fork());
    if (child == 0) {
      char two[3] = "";
      read(ends[0], two, 2);
      printf("it reads %s\n", two);
      tell(ready_[1], 'r');
      if (!is_killed) _exit(0);
      for (;;) pause();
    }
    hear(ready_[0]);
    if (is_killed) send_to(child, SIGKILL);
    printf("%s\n", news_of(child));
    put(ends[1], " and more");
    printf("the next one reads %s\n", take(ends[0]));
  }
}

/*
 * Two writers with blocks of PIPE_BUF bytes: no block has bytes of another one in it. Each begins its second half when
 * the other one has written its first, so neither is done before the other begins.
 */
static void write_blocks(int fd, char letter, int count, int mine, int other) {
  static char block[PIPE_BUF];
  memset(block, letter, sizeof block);
  for (int at = 0; at < count; at++) {
    if (at == count / 2) {
      tell(mine, 'h');
      hear(other);
    }
    if (write(fd, block, sizeof block) != sizeof block) _exit(1);
  }
  _exit(0);
}
static void whole_blocks(void) {
  enum { BLOCKS = 300 };
  static char block[PIPE_BUF];
  int counts[2] = {0, 0}, torn = 0, turns = 0, halves[2][2];
  char last = 0;
  mkfifo("fifo", 0600);
  int reader = sure(open("fifo", O_RDONLY | O_NONBLOCK), "open");
  int writer = sure(open("fifo", O_WRONLY), "open");
  waits(reader, 1);
  for (int who = 0; who < 2; who++) sure(pipe(halves[who]), "pipe");
  for (int who = 0; who < 2; who++) {
    if (checked(fork()) != 0) continue;
    int own = who == 0 ? writer : sure(open("fifo", O_WRONLY), "open");
    write_blocks(own, 'a' + who, BLOCKS, halves[who][1], halves[1 - who][0]);
  }
  close(writer);
  while (take_all(reader, block, sizeof block) == sizeof block) {
    for (size_t at = 1; at < sizeof block; at++) torn += block[at] != block[0];
    counts[block[0] == 'b']++;
    turns += block[0] != last;
    last = block[0];
  }
  for (int who = 0, status; who < 2; who++) torn += wait(&status) < 0 || status != 0;
  printf("%d and %d blocks, torn: %d, both wrote at the same time: %d\n", counts[0], counts[1], torn, turns > 2);
}

/* Where `poll` promises room, there is room for PIPE_BUF bytes, also when many other pipes are full. */
static void room_for_a_block(void) {
  enum { OTHERS = 60 };
  static char block[PIPE_BUF];
  int ends[2], other[2], filled = 0;
  sure(pipe(ends), "pipe");
  for (; filled < OTHERS && pipe(other) == 0; filled++) {
    waits(other[1], 0);
    while (write(other[1], block, sizeof block) > 0) continue;
  }
  waits(ends[1], 0);
  int blocks = 0, refused = 0;
  while (ready(ends[1], POLLOUT, 0) == POLLOUT && blocks < 1000) {
    refused += write(ends[1], block, sizeof block) != sizeof block;
    blocks++;
  }
  printf("%d others are full. It took a block: %d, refused: %d\n", filled, blocks > 0, refused);
  /* One byte less than a block is no room. */
  read(ends[0], block, sizeof block - 1);
  int events = ready(ends[1], POLLOUT, 0);
  ssize_t count = write(ends[1], block, sizeof block);
  printf("no part of a block: %d\n", events == POLLOUT ? count == sizeof block : count == -1 && errno == EAGAIN);
}

/* A writer waits for room, and the last reader closes. The writer has its part, and the next write finds nobody. */
static void last_reader(void) {
  enum { MUCH = 300000 };
  static char much[MUCH];
  int ends[2], up[2];
  sure(pipe(ends), "pipe");
  sure(pipe(up), "pipe");
  pid_t child = checked(fork());
  if (child == 0) {
    close(ends[0]);
    ssize_t count = write(ends[1], much, sizeof much);
    tell(up[1], 'w');
    printf("a part was written: %d", count > 0 && count < MUCH);
    printf(", then %s\n", put(ends[1], "x"));
    _exit(0);
  }
  close(ends[1]);
  /* The write has begun. By the end of the rest it waits, as a rule. */
  ready(ends[0], POLLIN, PATIENCE_MS);
  rest(AT_REST_MS);
  close(ends[0]);
  printf("%s\n", news_when_woken(child, up[0]));
}

/* Pipes that are empty again keep nobody from filling another one, though all stay open. */
static void empty_again(void) {
  enum { PIPES = 120, ALL = 65536 };
  static char block[ALL];
  int ends[2], full = 0, came = 0;
  for (int each = 0; each < PIPES; each++) {
    sure(pipe(ends), "pipe");
    waits(ends[0], 0);
    waits(ends[1], 0);
    full += write(ends[1], block, sizeof block) == ALL && write(ends[1], block, 1) == -1 && errno == EAGAIN;
    came += take_all(ends[0], block, sizeof block) == ALL;
  }
  printf("filled %d of %d, emptied %d\n", full, PIPES, came);
}

/* Four that write blocks or less without waiting. Each write is refused or whole. */
static void crowd(void) {
  enum { WRITERS = 4, TURNS = 400 };
  int ends[2];
  long sent = 0, got = 0;
  static char block[PIPE_BUF * 3];
  int counts[2];
  sure(pipe(ends), "pipe");
  sure(pipe(counts), "pipe");
  waits(ends[1], 0);
  for (int who = 0; who < WRITERS; who++) {
    if (checked(fork()) != 0) continue;
    close(ends[0]);
    long mine = 0;
    srand(who + 1);
    for (int turn = 0; turn < TURNS; turn++) {
      size_t size = turn % 3 ? 1 + rand() % PIPE_BUF : PIPE_BUF;
      if (ready(ends[1], POLLOUT, PATIENCE_MS) != POLLOUT) _exit(2);
      ssize_t count = write(ends[1], block, size);
      if (count >= 0 && count != (ssize_t)size) _exit(3);
      if (count < 0 && errno != EAGAIN) _exit(4);
      if (count > 0) mine += count;
    }
    write(counts[1], &mine, sizeof mine);
    _exit(0);
  }
  close(ends[1]);
  for (ssize_t count; (count = read(ends[0], block, 1 + got % sizeof block)) > 0;) got += count;
  int wrong = 0, status;
  for (int who = 0; who < WRITERS; who++) {
    long mine = 0;
    if (wait(&status) < 0 || status != 0) wrong++, printf("%s\n", outcome(status));
    else read(counts[0], &mine, sizeof mine);
    sent += mine;
  }
  printf("writers that were wrong: %d, all bytes came: %d\n", wrong, sent == got && got > 0);
}

/* More than the pipe behind the output holds. */
static void output(void) {
  static char much[200000];
  if (write(1, much, sizeof much) != sizeof much) _exit(1);
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"nothing", nothing},           {"wrong-end", wrong_end},     {"in-parts", in_parts},
      {"across", across},             {"in-turns", in_turns},       {"two-names", two_names},
      {"reader-goes", reader_goes},   {"blocks", whole_blocks},     {"room", room_for_a_block},
      {"crowd", crowd},               {"say-both", say_both},
      {"output", output},             {"last-reader", last_reader}, {"empty-again", empty_again},
  };
  begin();
  signal(SIGPIPE, SIG_IGN);
  strcpy(self, path_of(args[0]));
  return PLAY(scenes, args[1]);
}
