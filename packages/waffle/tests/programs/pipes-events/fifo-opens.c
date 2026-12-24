/* When the open of a FIFO goes on, and what the next ones find. */
#include "common.h"
#include <signal.h>

enum { SIGNALS = 3 };
static int up[2], reached[2];
static int volatile runs;

static int open_fifo(int flags) { return open("fifo", flags); }
static void fresh(void) {
  unlink("fifo");
  sure(mkfifo("fifo", 0600), "mkfifo");
}
static const char *side(int flags) { return flags == O_RDONLY ? "reader" : "writer"; }
static int other(int flags) { return flags == O_RDONLY ? O_WRONLY : O_RDONLY; }

/* The other side comes and goes at once, and the one that waited gets its end all the same. */
static void short_visits(void) {
  enum { ROUNDS = 100 };
  int opened = 0;
  fresh();
  pid_t child = checked(fork());
  if (child == 0) {
    for (int round = 0; round < ROUNDS; round++) {
      tell(up[1], 'o');
      int fd = open_fifo(round % 2 ? O_RDONLY : O_WRONLY);
      if (fd < 0) _exit(1);
      close(fd);
      tell(up[1], 'c');
    }
    _exit(0);
  }
  for (int round = 0; round < ROUNDS; round++) {
    hear(up[0]);
    /* Sometimes it waits already, and sometimes not yet. */
    if (round % 4 < 2) rest(2);
    close(sure(open_fifo(round % 2 ? O_WRONLY : O_RDONLY), "open"));
    opened += hear(up[0]) == 'c';
  }
  printf("%d of %d opens went on, and the child %s\n", opened, ROUNDS, news_of(child));
}

/*
 * Both sides open again and again, so an open often meets the last close. A reader that saw the end may close after the
 * writer has opened, and then the byte needs the next reader. So the writer repeats it until it is told that it came.
 */
static void many_opens(void) {
  enum { BYTES = 100, REPEAT_MS = 5 };
  fresh();
  pid_t child = checked(fork());
  if (child == 0) {
    signal(SIGPIPE, SIG_IGN);
    for (char byte = 0; byte < BYTES; byte++) {
      do {
        int fd = sure(open_fifo(O_WRONLY), "open to write");
        write(fd, &byte, 1);
        close(fd);
      } while (!comes(up[0], REPEAT_MS));
      hear(up[0]);
    }
    _exit(0);
  }
  int got = 0, wrong = 0, turns = 0;
  for (; got < BYTES; turns++) {
    int fd = sure(open_fifo(O_RDONLY), "open to read");
    for (char byte; read(fd, &byte, 1) == 1;) {
      wrong += byte > got;
      if (byte != got) continue;
      got++;
      tell(up[1], 'c');
    }
    close(fd);
  }
  /* A writer that repeats needs a reader until it is told. */
  int last = open_fifo(O_RDONLY | O_NONBLOCK);
  printf("%d bytes, %d wrong, in more than one turn: %d\n", got, wrong, turns > 1);
  printf("%s\n", news_of(child));
  close(last);
}

/* With both ends closed the FIFO is empty again. */
static void nothing_left(void) {
  fresh();
  int reader = sure(open_fifo(O_RDONLY | O_NONBLOCK), "open");
  int writer = sure(open_fifo(O_WRONLY), "open");
  put(writer, "old");
  close(reader);
  close(writer);
  reader = sure(open_fifo(O_RDONLY | O_NONBLOCK), "open");
  printf("no writer: %s\n", take(reader));
  writer = sure(open_fifo(O_WRONLY), "open");
  printf("a new writer: %s\n", take(reader));
  put(writer, "gone too");
  close(writer);
  close(reader);
  pid_t child = checked(fork());
  if (child == 0) {
    int fd = sure(open_fifo(O_WRONLY), "open");
    put(fd, "second");
    _exit(0);
  }
  rest(AT_REST_MS);
  reader = sure(open_fifo(O_RDONLY), "open");
  printf("the second writer: %s\n", take(reader));
  printf("then: %s\n", take(reader));
  news_of(child);
}

/* The next reader finds what the last one left, as long as a writer stays. */
static void next_reader(void) {
  char two[3] = "";
  fresh();
  int reader = sure(open_fifo(O_RDONLY | O_NONBLOCK), "open");
  int writer = sure(open_fifo(O_WRONLY), "open");
  put(writer, "abcdef");
  read(reader, two, 2);
  close(reader);
  reader = sure(open_fifo(O_RDONLY | O_NONBLOCK), "open");
  printf("the first one: %s\n", two);
  printf("the next one: %s\n", take(reader));
  printf("then: %s\n", take(reader));
}

/* Writers come and go and fill it each time, so what is in it never gets more than it has room for. */
static void next_writers(void) {
  enum { ROUNDS = 8, BLOCK = 1 << 16 };
  static unsigned char block[BLOCK], sent[ROUNDS * BLOCK];
  size_t written = 0, got = 0;
  int is_right = 1, was_full = 0;
  fresh();
  int reader = sure(open_fifo(O_RDONLY | O_NONBLOCK), "open");
  for (int round = 0; round < ROUNDS; round++) {
    int writer = sure(open_fifo(O_WRONLY | O_NONBLOCK), "open");
    for (int at = 0; at < BLOCK; at++) block[at] = round * 31 + at;
    ssize_t count = write(writer, block, BLOCK);
    was_full |= count < BLOCK;
    if (count > 0) memcpy(sent + written, block, count);
    if (count > 0) written += count;
    close(writer);
    count = read(reader, block, 5000);
    if (count > 0) is_right &= memcmp(block, sent + got, count) == 0;
    if (count > 0) got += count;
  }
  for (ssize_t count; (count = read(reader, block, BLOCK)) > 0; got += count)
    is_right &= memcmp(block, sent + got, count) == 0;
  printf("it was full: %d, all came: %d, as written: %d\n", was_full, got == written, is_right);
}

/* A writer that comes after another one has gone ends the hangup, and a reader waits for what it writes. */
static void writer_returns(void) {
  fresh();
  int reader = sure(open_fifo(O_RDONLY | O_NONBLOCK), "open");
  close(sure(open_fifo(O_WRONLY), "open"));
  printf("without a writer: hangup %d, read %s\n", ready(reader, POLLIN, 0) == POLLHUP, take(reader));
  int writer = sure(open_fifo(O_WRONLY), "open");
  printf("with a new one: poll says %d, read %s\n", ready(reader, POLLIN, 0), take(reader));
  waits(reader, 1);
  pid_t child = checked(fork());
  if (child == 0) {
    close(writer);
    tell(up[1], 'r');
    printf("poll says POLLIN: %d\n", ready(reader, POLLIN, PATIENCE_MS) == POLLIN);
    printf("it read %s\n", take(reader));
    tell(up[1], 'r');
    printf("it read %s\n", take(reader));
    _exit(0);
  }
  hear(up[0]);
  rest(AT_REST_MS);
  put(writer, "one");
  hear(up[0]);
  rest(AT_REST_MS);
  put(writer, "two");
  printf("%s\n", news_of(child));
}

static void count_run(int signal) { runs++; }
static void tell_run(int signal) { tell(reached[1], 's'); }

/* A signal with a handler ends an open that waits, and then nobody waits there any more. */
static void interrupted(int flags) {
  fresh();
  pid_t child = checked(fork());
  if (child == 0) {
    handle(SIGUSR1, count_run, 0);
    tell(up[1], 'r');
    int fd = open_fifo(flags);
    int error = errno;
    signal(SIGUSR1, SIG_IGN);
    printf("%s: %s, handled: %d\n", side(flags), fd < 0 ? error_name(error) : "opened", runs > 0);
    tell(up[1], 'e');
    hear(reached[0]);
    _exit(0);
  }
  hear(up[0]);
  /* One that comes before the open has begun ends nothing, so there may be more. */
  while (!comes(up[0], AT_REST_MS)) send_to(child, SIGUSR1);
  hear(up[0]);
  int fd = open_fifo(other(flags) | O_NONBLOCK);
  if (flags == O_RDONLY) printf("a writer finds no reader: %s\n", fd < 0 ? error_name(errno) : "it does");
  else printf("a reader finds no writer: %s\n", take(fd));
  if (fd >= 0) close(fd);
  tell(reached[1], 'e');
  news_of(child);
}
static void eintr(void) {
  interrupted(O_RDONLY);
  interrupted(O_WRONLY);
}

/* With SA_RESTART the open goes on after the handler, and meets the other side. */
static void restarted(int flags) {
  fresh();
  pid_t child = checked(fork());
  if (child == 0) {
    handle(SIGUSR1, tell_run, SA_RESTART);
    tell(up[1], 'r');
    int fd = open_fifo(flags);
    if (fd < 0) printf("%s: %s\n", side(flags), error_name(errno));
    else printf("%s: %s\n", side(flags), flags == O_RDONLY ? take(fd) : put(fd, "text"));
    _exit(0);
  }
  hear(up[0]);
  for (int turn = 0; turn < SIGNALS; turn++) {
    rest(AT_REST_MS);
    send_to(child, SIGUSR1);
    hear(reached[0]);
  }
  rest(AT_REST_MS);
  int fd = sure(open_fifo(other(flags)), "open");
  const char *got = flags == O_RDONLY ? put(fd, "text") : take(fd);
  close(fd);
  printf("%s, and here it was %s\n", news_of(child), got);
}
static void restart(void) {
  restarted(O_RDONLY);
  restarted(O_WRONLY);
}

/* A stop in the middle of the open changes nothing about it. */
static void stopped(int flags) {
  int status = 0;
  fresh();
  pid_t child = checked(fork());
  if (child == 0) {
    tell(up[1], 'r');
    int fd = open_fifo(flags);
    if (fd < 0) printf("%s: %s\n", side(flags), error_name(errno));
    else printf("%s: %s\n", side(flags), flags == O_RDONLY ? take(fd) : put(fd, "text"));
    _exit(0);
  }
  hear(up[0]);
  rest(AT_REST_MS);
  send_to(child, SIGTSTP);
  const char *news = news_of(child);
  printf("%s\n", news);
  if (strncmp(news, "stopped", 7) != 0) return;
  send_to(child, SIGCONT);
  waitpid(child, &status, WCONTINUED);
  printf("continued: %d\n", WIFCONTINUED(status));
  rest(AT_REST_MS);
  int fd = sure(open_fifo(other(flags)), "open");
  const char *got = flags == O_RDONLY ? put(fd, "text") : take(fd);
  close(fd);
  printf("%s, and here it was %s\n", news_of(child), got);
}
static void stop(void) {
  /* A group whose leader's parent is in the same session can be stopped. */
  pid_t leader = checked(fork());
  if (leader != 0) {
    news_of(leader);
    return;
  }
  setsid();
  if (checked(fork()) != 0) {
    wait(NULL);
    _exit(0);
  }
  setpgid(0, 0);
  stopped(O_RDONLY);
  stopped(O_WRONLY);
  _exit(0);
}

/* An open for both directions never waits, and is the other side for everybody. Cutting a FIFO opens nothing. */
static void both_ways(void) {
  fresh();
  printf("cut: %s\n", truncate("fifo", 0) == 0 ? "done" : error_name(errno));
  printf("no reader yet: %s\n", open_fifo(O_WRONLY | O_NONBLOCK) < 0 ? error_name(errno) : "opened");
  int fd = sure(open_fifo(O_RDWR), "open for both");
  put(fd, "own");
  printf("it reads what it wrote: %s\n", take(fd));
  close(fd);
  for (int flags = O_RDONLY, turn = 0; turn < 2; flags = other(flags), turn++) {
    pid_t child = checked(fork());
    if (child == 0) {
      tell(up[1], 'r');
      int end = sure(open_fifo(flags), "open");
      printf("%s: %s\n", side(flags), flags == O_RDONLY ? take(end) : put(end, "text"));
      _exit(0);
    }
    hear(up[0]);
    rest(AT_REST_MS);
    fd = sure(open_fifo(O_RDWR), "open for both");
    const char *got = flags == O_RDONLY ? put(fd, "text") : take(fd);
    printf("%s, and here it was %s\n", news_of(child), got);
    close(fd);
  }
}

/* An open file keeps its pipe when its name changes, and the old name can get another one. */
static void renamed(void) {
  fresh();
  unlink("moved");
  int reader = sure(open_fifo(O_RDONLY | O_NONBLOCK), "open");
  int writer = sure(open_fifo(O_WRONLY), "open");
  put(writer, "first");
  sure(rename("fifo", "moved"), "rename");
  sure(mkfifo("fifo", 0600), "mkfifo");
  int other_reader = sure(open_fifo(O_RDONLY | O_NONBLOCK), "open");
  printf("the new one: %s\n", take(other_reader));
  int other_writer = sure(open_fifo(O_WRONLY), "open");
  int late = sure(open("moved", O_WRONLY), "open");
  put(late, " and late");
  put(other_writer, "second");
  printf("the moved one: %s\n", take(reader));
  printf("the new one: %s\n", take(other_reader));
  unlink("moved");
  put(writer, "without a name");
  printf("the moved one: %s\n", take(reader));
}

/* O_CLOEXEC is for one end only. */
static void close_on_exec(void) {
  fresh();
  int reader = sure(open_fifo(O_RDONLY | O_NONBLOCK), "open");
  int writer = sure(open_fifo(O_WRONLY | O_CLOEXEC), "open");
  printf("reader %d, writer %d\n", fcntl(reader, F_GETFD) & FD_CLOEXEC, fcntl(writer, F_GETFD) & FD_CLOEXEC);
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"short-visits", short_visits}, {"many-opens", many_opens},         {"nothing-left", nothing_left},
      {"next-reader", next_reader},   {"next-writers", next_writers},     {"writer-returns", writer_returns},
      {"eintr", eintr},               {"restart", restart},               {"stop", stop},
      {"renamed", renamed},           {"close-on-exec", close_on_exec},
      {"both-ways", both_ways},
  };
  begin();
  sure(pipe(up), "pipe");
  sure(pipe(reached), "pipe");
  return PLAY(scenes, args[1]);
}
