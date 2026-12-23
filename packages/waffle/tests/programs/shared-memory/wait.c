/* A process waits for a word in shared memory, and another one wakes it. */
#define _GNU_SOURCE
#include <pthread.h>
#include <signal.h>
#include <sys/mman.h>

#include "futex.h"
/* `<pthread.h>` is for the threads and for the instructions that wait, and `fork(` stands here for the runner. */
#define BOTH (PROT_READ | PROT_WRITE)
#define NAME "/wait"
#define EVERYBODY 1000

/* The words of all scenes. Each has its own memory. */
enum word { DOOR, OTHER_DOOR, READY, WORDS };

static int *memory_of(int fd) { return (int *)SHARED(fd, 1); }
static int named(void) {
  int fd = shm_open(NAME, O_RDWR | O_CREAT | O_EXCL, 0600);
  MUST(fd >= 0 && ftruncate(fd, (off_t)PIECE(1)) == 0);
  return fd;
}
/* Wakes until somebody was there. So the waiter slept, and nobody has to guess how long it needs to get there. */
static int wake_one(int *word) {
  int woken;
  while ((woken = wake(word, 1)) == 0) usleep(500);
  return woken;
}
static const char *is(const char *result, const char *wanted) {
  return strcmp(result, wanted) == 0 ? "yes" : result;
}

static int waits_once(struct other me, void *with) {
  int *words = with;
  const char *result = wait_for(&words[DOOR], 0, FOR_EVER);
  tell(me.out);
  return strcmp(result, "woken") == 0 && words[OTHER_DOOR] == 7 ? 0 : 1;
}
static void woken(void) {
  int *words = memory_of(memory_file(1));
  struct other child = start(waits_once, words);
  words[OTHER_DOOR] = 7;
  printf("woken: %d\n", wake_one(&words[DOOR]));
  hear(child.in);
  printf("one that sees what was stored before: %s\n", ending(&child));
  printf("nobody is left: %d\n", wake(&words[DOOR], EVERYBODY));
}

/* The same file at another address, and by its name. */
static int waits_elsewhere(struct other me, void *with) {
  int fd = shm_open(NAME, O_RDWR, 0);
  MUST(fd >= 0);
  char *in_the_way = MAP(PIECE(3), BOTH, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  int *words = memory_of(fd);
  int differs = words != *(int **)with && in_the_way != NULL;
  words[OTHER_DOOR] = differs;
  tell(me.out);
  return strcmp(wait_for(&words[DOOR], 0, FOR_EVER), "woken");
}
static void addresses(void) {
  int *words = memory_of(named());
  struct other child = start(waits_elsewhere, &words);
  hear(child.in);
  printf("at another address: %d\n", words[OTHER_DOOR]);
  printf("woken: %d\n", wake_one(&words[DOOR]));
  printf("child: %s\n", ending(&child));
  MUST(shm_unlink(NAME) == 0);
}

/* Each wake takes one, and the last takes all that are left. */
static void counted(void) {
  int *words = memory_of(memory_file(1));
  struct other all[4];
  for (int i = 0; i < 4; i++) all[i] = start(waits_once, words);
  words[OTHER_DOOR] = 7;
  int first = wake_one(&words[DOOR]), second = wake_one(&words[DOOR]);
  printf("one at a time: %d, %d\n", first, second);
  int left = 0;
  while (left < 2) left += wake(&words[DOOR], EVERYBODY);
  printf("the others: %d\n", left);
  for (int i = 0; i < 4; i++) printf("child: %s\n", ending(&all[i]));
}

/* The value is looked at in the memory that all have, not in what this process saw last. */
static int changes(struct other me, void *with) {
  int *words = with;
  __atomic_store_n(&words[DOOR], 1, __ATOMIC_SEQ_CST);
  tell(me.out);
  return 0;
}
static void changed(void) {
  int *words = memory_of(memory_file(1));
  printf("another value: %s\n", wait_for(&words[DOOR], 5, FOR_EVER));
  MUST(words[DOOR] == 0);
  struct other child = start(changes, words);
  hear(child.in);
  printf("changed by the other one: %s\n", wait_for(&words[DOOR], 0, FOR_EVER));
  printf("child: %s\n", ending(&child));
}

static void late(void) {
  int *words = memory_of(memory_file(1));
  struct timespec begin, end;
  clock_gettime(CLOCK_MONOTONIC, &begin);
  printf("nobody comes: %s\n", wait_for(&words[DOOR], 0, 30));
  clock_gettime(CLOCK_MONOTONIC, &end);
  long ms = (end.tv_sec - begin.tv_sec) * 1000 + (end.tv_nsec - begin.tv_nsec) / 1000000;
  printf("not too early: %d\n", ms >= 29);
  printf("no time at all: %s\n", wait_for(&words[DOOR], 0, 0));
  printf("it waits no more: %d\n", wake(&words[DOOR], EVERYBODY));
}

/* Neither the word beside it nor the same place of another file wakes it. */
static void other_places(void) {
  int *words = memory_of(memory_file(1)), *others = memory_of(memory_file(1));
  words[OTHER_DOOR] = 7;
  struct other child = start(waits_once, words);
  int wrong = 0;
  do {
    wrong += wake(&words[OTHER_DOOR], EVERYBODY) + wake(&others[DOOR], EVERYBODY);
    usleep(500);
  } while (wake(&words[DOOR], 1) == 0);
  printf("woken from elsewhere: %d\n", wrong);
  printf("child: %s\n", ending(&child));
}

/* After a fork both have private memory at the same address. It is not the same word. */
static int waits_alone(struct other me, void *with) {
  int *words = with;
  tell(me.out);
  const char *result = wait_for(&words[DOOR], 0, 300);
  return strcmp(result, "late");
}
static void private_word(void) {
  int *words = (int *)MAP(PIECE(1), BOTH, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  struct other child = start(waits_alone, words);
  hear(child.in);
  int woken = 0;
  for (int i = 0; i < 100; i++) {
    woken += wake(&words[DOOR], EVERYBODY);
    usleep(1000);
  }
  printf("woken: %d, and the child was late: %s\n", woken, ending(&child));
}

/* Whoever is ended while it waits takes no wake from the next one. */
static int waits_long(struct other me, void *with) {
  int *words = with;
  __atomic_fetch_add(&words[READY], 1, __ATOMIC_SEQ_CST);
  tell(me.out);
  wait_for(&words[DOOR], 0, FOR_EVER);
  return words[OTHER_DOOR] == 7 ? 0 : 1;
}
static void killed(void) {
  int *words = memory_of(memory_file(1));
  struct other first = start(waits_long, words);
  hear(first.in);
  /* Nothing shows that it waits already. The answers are the same if it doesn't. */
  usleep(20000);
  MUST(kill(first.pid, SIGKILL) == 0);
  printf("first: %s\n", ending(&first));
  printf("nobody waits: %d\n", wake(&words[DOOR], EVERYBODY));
  struct other second = start(waits_long, words);
  hear(second.in);
  words[OTHER_DOOR] = 7;
  printf("woken: %d\n", wake_one(&words[DOOR]));
  printf("second: %s\n", ending(&second));
  printf("both had come: %d\n", words[READY]);
}

/* A handler runs while the process waits. Whether the wait ends with it or goes on, the next wake counts. */
static int *for_handler;
static void on_signal(int signal) { __atomic_store_n(&for_handler[READY], signal, __ATOMIC_SEQ_CST); }
static int waits_again(struct other me, void *with) {
  int *words = for_handler = with;
  MUST(signal(SIGUSR1, on_signal) != SIG_ERR);
  tell(me.out);
  while (__atomic_load_n(&words[DOOR], __ATOMIC_SEQ_CST) == 0) wait_for(&words[DOOR], 0, FOR_EVER);
  return 0;
}
static void handler(void) {
  int *words = memory_of(memory_file(1));
  struct other child = start(waits_again, words);
  hear(child.in);
  /* It gives nothing away about the wait, so a while has to do. The answers are the same without it. */
  usleep(20000);
  MUST(kill(child.pid, SIGUSR1) == 0);
  while (__atomic_load_n(&words[READY], __ATOMIC_SEQ_CST) == 0) usleep(1000);
  printf("the handler ran: %d\n", words[READY] == SIGUSR1);
  __atomic_store_n(&words[DOOR], 1, __ATOMIC_SEQ_CST);
  wake(&words[DOOR], EVERYBODY);
  printf("child: %s\n", ending(&child));
}

/* Threads of one process and another process at the same word. */
static void *waits_in_thread(void *with) {
  int *words = with;
  return (void *)is(wait_for(&words[DOOR], 0, FOR_EVER), "woken");
}
static void threads(void) {
  int *words = memory_of(memory_file(1));
  pthread_t two[2];
  words[OTHER_DOOR] = 7;
  struct other child = start(waits_once, words);
  for (int i = 0; i < 2; i++) MUST(pthread_create(&two[i], NULL, waits_in_thread, words) == 0);
  int woken = 0;
  while (woken < 3) woken += wake(&words[DOOR], EVERYBODY);
  printf("woken: %d\n", woken);
  for (int i = 0; i < 2; i++) {
    void *result;
    MUST(pthread_join(two[i], &result) == 0);
    printf("thread: %s\n", (char *)result);
  }
  printf("child: %s\n", ending(&child));
}

/* The memory of a process that waits is only a mapping, and no file is open. */
static void without_file(void) {
  int fd = named();
  int *words = memory_of(fd);
  MUST(close(fd) == 0 && shm_unlink(NAME) == 0);
  words[OTHER_DOOR] = 7;
  struct other child = start(waits_once, words);
  printf("woken: %d\n", wake_one(&words[DOOR]));
  printf("child: %s\n", ending(&child));
}

int main(int argc, char **argv) {
  static const struct scene scenes[] = {
      {"woken", woken},     {"addresses", addresses},  {"counted", counted},
      {"changed", changed}, {"late", late},            {"other-places", other_places},
      {"private", private_word}, {"killed", killed},   {"handler", handler},
      {"threads", threads}, {"without-file", without_file},
  };
  return PLAY(scenes, argc, argv);
}
