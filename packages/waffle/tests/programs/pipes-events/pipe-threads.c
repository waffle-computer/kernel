/* A thread gives a descriptor another meaning, or closes it, while another thread uses it. */
#include "common.h"
#include <pthread.h>
#include <signal.h>
#include <sys/ioctl.h>

/* More than a pipe holds, so the write takes many parts. */
enum { MUCH = 200000, TRIES = 10 };
static char block[MUCH];
static int first[2], second[2], turn[2], back[2];

static void begin_thread(pthread_t *thread, void *(*body)(void *), void *what) {
  errno = pthread_create(thread, NULL, body, what);
  if (errno != 0) give_up("pthread_create");
}
static void open_all(void) {
  sure(pipe(first), "pipe");
  sure(pipe(second), "pipe");
  sure(pipe(turn), "pipe");
  sure(pipe(back), "pipe");
}
static long drain(int fd) {
  static char part[5000];
  long bytes = 0;
  for (ssize_t count; (count = read(fd, part, sizeof part)) > 0;) bytes += count;
  return bytes;
}

/* It gives both numbers their new meaning, and lives on. */
static void *replace_both(void *none) {
  dup2(second[0], first[0]);
  dup2(second[1], first[1]);
  tell(back[1], 'r');
  hear(turn[0]);
  return NULL;
}
static void before(void) {
  pthread_t thread;
  open_all();
  int old_reader = dup(first[0]);
  put(first[1], "old");
  waits(old_reader, 0);
  begin_thread(&thread, replace_both, NULL);
  hear(back[0]);
  put(second[1], "new");
  printf("read: %s\n", take(first[0]));
  printf("write: %s, and it is in the new one: ", put(first[1], "here"));
  printf("%s\n", take(second[0]));
  printf("the old one has %s", take(old_reader));
  printf(" and then %s\n", take(old_reader));
  tell(turn[1], 'e');
  pthread_join(thread, NULL);
}

static void *write_much(void *result) {
  *(ssize_t *)result = write(first[1], block, sizeof block);
  return NULL;
}
/* `is_closed`: the only writing end goes, and otherwise its number becomes the one of the second pipe. */
static void during(int is_closed) {
  pthread_t thread;
  ssize_t written = 0;
  int held = 0;
  open_all();
  begin_thread(&thread, write_much, &written);
  while (held == 0) ioctl(first[0], FIONREAD, &held);
  rest(AT_REST_MS);
  if (is_closed) close(first[1]);
  else dup2(second[1], first[1]);
  const long came = drain(first[0]);
  pthread_join(thread, NULL);
  printf("written %zd, and the first pipe got %ld\n", written, came);
  if (is_closed) return;
  close(second[1]);
  put(first[1], "next");
  close(first[1]);
  printf("the second one got %s\n", take(second[0]));
}
static void replaced(void) { during(0); }
static void closed(void) { during(1); }

/* The same for a read that waits. */
static void *read_first(void *got) {
  tell(back[1], 'r');
  strcpy(got, take(first[0]));
  return NULL;
}
static void read_once(char *got) {
  pthread_t thread;
  open_all();
  begin_thread(&thread, read_first, got);
  hear(back[0]);
  rest(AT_REST_MS);
  dup2(second[0], first[0]);
  put(second[1], "second");
  rest(AT_REST_MS);
  put(first[1], "first");
  pthread_join(thread, NULL);
}
static void reading(void) {
  char got[48] = "";
  /* When the machine is slow, the read may begin only after the change. Then it says nothing about a read that waits. */
  for (int turn = 0; turn < TRIES && strcmp(got, "first") != 0; turn++) read_once(got);
  printf("the read that waited: %s\n", got);
  printf("the next one: %s\n", take(first[0]));
}

/* A program with a second thread that writes much to its output. */
static void *idle(void *none) {
  hear(turn[0]);
  return NULL;
}
static void output(void) {
  pthread_t thread;
  open_all();
  begin_thread(&thread, idle, NULL);
  ssize_t count = write(1, block, sizeof block);
  tell(turn[1], 'e');
  pthread_join(thread, NULL);
  if (count != sizeof block) _exit(1);
}

/* The directory that an open began in may close while the open waits. */
static int directory;
static void *open_there(void *result) {
  tell(back[1], 'o');
  *(int *)result = openat(directory, "fifo", O_RDONLY);
  return NULL;
}
static void directory_goes(void) {
  pthread_t thread;
  int reader = -1;
  mkdir("there", 0700);
  sure(mkfifo("there/fifo", 0600), "mkfifo");
  /* As above: an open that begins after the close finds no directory. */
  for (int turn = 0; turn < TRIES && reader < 0; turn++) {
    open_all();
    directory = sure(open("there", O_RDONLY | O_DIRECTORY), "open");
    begin_thread(&thread, open_there, &reader);
    hear(back[0]);
    rest(AT_REST_MS);
    close(directory);
    int writer = open("there/fifo", O_RDWR);
    put(writer, "text");
    pthread_join(thread, NULL);
    /* Or the next turn finds this text too. */
    if (reader < 0) close(writer);
  }
  printf("%s\n", reader < 0 ? "no reader" : take(reader));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"before", before}, {"replaced", replaced}, {"closed", closed}, {"output", output}, {"reading", reading}, {"directory", directory_goes},
  };
  begin();
  signal(SIGPIPE, SIG_IGN);
  return PLAY(scenes, args[1]);
}
