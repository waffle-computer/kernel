/* Several processes have the same bytes mapped. */
#define _GNU_SOURCE
#include <pthread.h>
#include <signal.h>
#include <sys/mman.h>

#include "pieces.h"
/* `<pthread.h>` is here only so that it gets a memory that others can map, and `fork(` because the runner looks for it. */
#define SELF "/tests/shared-memory/share"
#define BOTH (PROT_READ | PROT_WRITE)
#define NAME "/share"
#define ROUNDS 1000
#define ADDS 20000
#define PROCESSES 3

static int named(size_t pages) {
  int fd = shm_open(NAME, O_RDWR | O_CREAT | O_EXCL, 0600);
  MUST(fd >= 0 && ftruncate(fd, (off_t)PIECE(pages)) == 0);
  return fd;
}
/* The process opens it by itself and has nothing from its parent. */
static int by_name(void) {
  int fd = shm_open(NAME, O_RDWR, 0);
  MUST(fd >= 0);
  return fd;
}
static void forget(void) { MUST(shm_unlink(NAME) == 0); }
static void finish(struct other *child) { printf("child: %s\n", ending(child)); }

/* Both store and look, one after the other. */
static int answers(struct other me, void *with) {
  char *mapped = with;
  hear(me.in);
  int right = strcmp(mapped, "from the parent") == 0;
  strcpy(mapped + 100, right ? "from the child" : "nothing seen");
  tell(me.out);
  hear(me.in);
  return strcmp(mapped, "once more") == 0 ? 0 : 1;
}
static void talk(char *mapped, struct other *child) {
  strcpy(mapped, "from the parent");
  tell(child->out);
  hear(child->in);
  printf("the parent sees: %s\n", mapped + 100);
  strcpy(mapped, "once more");
  tell(child->out);
  finish(child);
}
/* Memory without a file, which a child gets from its parent. */
static void anonymous(void) {
  char *mapped = MAP(PIECE(1), BOTH, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  struct other child = start(answers, mapped);
  talk(mapped, &child);
}
static void inherited(void) {
  int fd = memory_file(1);
  char *mapped = SHARED(fd, 1);
  MUST(close(fd) == 0);
  struct other child = start(answers, mapped);
  talk(mapped, &child);
}
static int answers_by_name(struct other me, void *with) {
  (void)with;
  hear(me.in);
  char *mapped = SHARED(by_name(), 1);
  tell(me.out);
  return answers(me, mapped);
}
static void by_two(void) {
  struct other child = start(answers_by_name, NULL);
  char *mapped = SHARED(named(1), 1);
  tell(child.out);
  hear(child.in);
  talk(mapped, &child);
  forget();
}

/* Private memory is copied, whichever side writes. */
static int changes_private(struct other me, void *with) {
  char *mapped = with;
  strcpy(mapped, "child");
  tell(me.out);
  hear(me.in);
  return strcmp(mapped, "child") == 0 ? 0 : 1;
}
static void private_memory(void) {
  char *mapped = MAP(PIECE(1), BOTH, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  strcpy(mapped, "parent");
  struct other child = start(changes_private, mapped);
  hear(child.in);
  printf("the parent sees: %s\n", mapped);
  strcpy(mapped, "changed");
  tell(child.out);
  finish(&child);
}

/* A child of a child. */
static int grandchild(struct other me, void *with) {
  hear(me.in);
  strcat(with, " grandchild");
  return 0;
}
static int between(struct other me, void *with) {
  strcat(with, " child");
  struct other child = start(grandchild, with);
  tell(child.out);
  (void)me;
  return strcmp(ending(&child), "status 0");
}
static void generations(void) {
  char *mapped = MAP(PIECE(1), BOTH, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  strcpy(mapped, "parent");
  struct other child = start(between, mapped);
  finish(&child);
  printf("all of them: %s\n", mapped);
}

/* A counter goes back and forth, with a pipe that says whose turn it is. */
static int counts_too(struct other me, void *with) {
  int *count = with;
  for (int i = 0; i < ROUNDS; i++) {
    hear(me.in);
    ++*count;
    tell(me.out);
  }
  return 0;
}
static void turns(void) {
  int *count = (int *)SHARED(memory_file(1), 1);
  struct other child = start(counts_too, count);
  for (int i = 0; i < ROUNDS; i++) {
    ++*count;
    tell(child.out);
    hear(child.in);
  }
  printf("%d of %d\n", *count, 2 * ROUNDS);
  finish(&child);
}

/* Each writes every second byte, both at the same time. No store of one may undo one of the other. */
static void fill(char *mapped, size_t first, char with) {
  for (size_t i = first; i < PIECE(2); i += 2) mapped[i] = with;
}
static int fills_odd(struct other me, void *with) {
  hear(me.in);
  for (int i = 0; i < 20; i++) {
    fill(with, 1, (char)('a' + i));
    /* A call in between, which is where a kernel could move bytes. */
    tell(me.out);
  }
  return 0;
}
static void neighbours(void) {
  char *mapped = SHARED(memory_file(2), 2);
  struct other child = start(fills_odd, mapped);
  tell(child.out);
  for (int i = 0; i < 20; i++) {
    fill(mapped, 0, (char)('A' + i));
    hear(child.in);
  }
  finish(&child);
  int wrong = 0;
  for (size_t i = 0; i < PIECE(2); i++) wrong += mapped[i] != (i % 2 == 0 ? 'A' + 19 : 'a' + 19);
  printf("wrong bytes: %d\n", wrong);
}

/* One maps a page and the other one three, or only the third. */
static int maps_more(struct other me, void *with) {
  (void)with;
  int fd = by_name();
  char *all = SHARED(fd, 3), *last = MAP(PIECE(1), BOTH, MAP_SHARED, fd, (off_t)PIECE(2));
  tell(me.out);
  hear(me.in);
  if (strcmp(all, "first page") != 0) return 1;
  strcpy(all + 100, "same page");
  strcpy(last, "third page");
  tell(me.out);
  return 0;
}
static void lengths(void) {
  int fd = named(3);
  char *mapped = SHARED(fd, 1);
  struct other child = start(maps_more, NULL);
  hear(child.in);
  strcpy(mapped, "first page");
  tell(child.out);
  hear(child.in);
  printf("in the page of both: %s\n", mapped + 100);
  printf("in the third page: %s\n", bytes_at(fd, PIECE(2), 10));
  finish(&child);
  forget();
}

/* One only reads and writes the file, the other one only has it mapped. */
static int uses_calls(struct other me, void *with) {
  int fd = *(int *)with;
  hear(me.in);
  if (strcmp(bytes_at(fd, 0, 6), "stored") != 0) return 1;
  MUST(pwrite(fd, "written", 7, 100) == 7);
  tell(me.out);
  return 0;
}
static void calls(void) {
  int fd = memory_file(1);
  struct other child = start(uses_calls, &fd);
  char *mapped = SHARED(fd, 1);
  strcpy(mapped, "stored");
  tell(child.out);
  hear(child.in);
  printf("what the other one wrote: %s\n", mapped + 100);
  finish(&child);
}

/* A process with a mapping that it can only read sees each change. */
static int only_reads(struct other me, void *with) {
  (void)with;
  int fd = shm_open(NAME, O_RDONLY, 0);
  MUST(fd >= 0);
  const char *mapped = MAP(PIECE(1), PROT_READ, MAP_SHARED, fd, 0);
  int wrong = 0;
  tell(me.out);
  for (int i = 0; i < 10; i++) {
    hear(me.in);
    wrong += mapped[0] != 'a' + i || mapped[PIECE(1) - 1] != 'a' + i;
    tell(me.out);
  }
  return wrong;
}
static void reader(void) {
  char *mapped = SHARED(named(1), 1);
  struct other child = start(only_reads, NULL);
  hear(child.in);
  for (int i = 0; i < 10; i++) {
    mapped[0] = mapped[PIECE(1) - 1] = (char)('a' + i);
    tell(child.out);
    hear(child.in);
  }
  /* Its status is the number of changes that it missed. */
  finish(&child);
  forget();
}

/* A process with a mapping goes, without giving it back. */
enum way { EXITS, IS_KILLED, RUNS_ANOTHER, UNMAPS };
static int leaves(struct other me, void *with) {
  enum way way = *(enum way *)with;
  char *mapped = SHARED(by_name(), 1);
  strcpy(mapped, "left behind");
  tell(me.out);
  hear(me.in);
  /* The last store comes right before the end, and no call tells the kernel. */
  *(volatile char *)mapped = 'L';
  while (way == IS_KILLED) {}
  if (way == UNMAPS) MUST(munmap(mapped, PIECE(1)) == 0);
  if (way == RUNS_ANOTHER) execl(SELF, "share", "nothing", (char *)NULL);
  return 0;
}
/* It goes now, and what it stored last is in the file. */
static const char *leave(struct other *child, enum way way, int fd) {
  tell(child->out);
  if (way != IS_KILLED) return ending(child);
  while (*bytes_at(fd, 0, 1) != 'L') usleep(1000);
  MUST(kill(child->pid, SIGKILL) == 0);
  return ending(child);
}
/* The one that goes had it first, so its memory may be where the bytes are. */
static void after(enum way way) {
  int fd = named(1);
  struct other child = start(leaves, &way);
  hear(child.in);
  char *mapped = SHARED(fd, 1);
  printf("while it is there: %s\n", mapped);
  strcpy(mapped + 100, "mine");
  printf("child: %s\n", leave(&child, way, fd));
  printf("in memory: %s, %s\n", mapped, mapped + 100);
  printf("in the file: %s\n", bytes_at(fd, 0, 11));
  strcpy(mapped, "goes on");
  printf("and it goes on: %s\n", bytes_at(by_name(), 0, 7));
  forget();
}
static void after_exit(void) { after(EXITS); }
static void after_kill(void) { after(IS_KILLED); }
static void after_exec(void) { after(RUNS_ANOTHER); }
static void after_unmap(void) { after(UNMAPS); }

/* Nobody else has it, neither mapped nor open. Only its name is left. */
static void only_name(void) {
  enum way way = EXITS;
  MUST(close(named(1)) == 0);
  struct other child = start(leaves, &way);
  hear(child.in);
  tell(child.out);
  finish(&child);
  printf("whoever opens it later: %s\n", bytes_at(by_name(), 0, 11));
  forget();
}

/* The first of three goes, and the other two still have the same bytes. */
static int stays(struct other me, void *with) {
  (void)with;
  char *mapped = SHARED(by_name(), 1);
  tell(me.out);
  hear(me.in);
  if (strcmp(mapped, "Left behind") != 0) return 1;
  strcpy(mapped, "from the third");
  tell(me.out);
  hear(me.in);
  return strcmp(mapped, "from the second") == 0 ? 0 : 2;
}
static void first_leaves(void) {
  enum way way = IS_KILLED;
  int fd = named(1);
  struct other first = start(leaves, &way);
  hear(first.in);
  char *mapped = SHARED(fd, 1);
  struct other third = start(stays, NULL);
  hear(third.in);
  printf("first: %s\n", leave(&first, way, fd));
  tell(third.out);
  hear(third.in);
  printf("the second sees: %s\n", mapped);
  strcpy(mapped, "from the second");
  tell(third.out);
  printf("third: %s\n", ending(&third));
  forget();
}

/* The child gives it back, and its parent still has it. */
static int gives_back(struct other me, void *with) {
  (void)me;
  strcpy(with, "child");
  return munmap(with, PIECE(1)) == 0 ? 0 : 1;
}
static void child_unmaps(void) {
  char *mapped = MAP(PIECE(1), BOTH, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  struct other child = start(gives_back, mapped);
  finish(&child);
  printf("the parent sees: %s\n", mapped);
  strcat(mapped, " and parent");
  printf("and stores: %s\n", mapped);
}

/* The next program of a process has no mapping any more. It has the file, and maps it anew. */
static void next_program(int fd) {
  char *mapped = SHARED(fd, 1);
  printf("the next program sees: %s\n", mapped);
}
static void through_exec(void) {
  int fd = memfd_create("exec", 0);
  char number[12];
  MUST(fd >= 0 && ftruncate(fd, (off_t)PIECE(1)) == 0);
  strcpy(SHARED(fd, 1), "before exec");
  snprintf(number, sizeof number, "%d", fd);
  fflush(stdout);
  execl(SELF, "share", "next", number, (char *)NULL);
  MUST(!"exec came back");
}

/* The reader makes no call while it waits, so nothing tells a kernel that it looks. */
static int stores_late(struct other me, void *with) {
  volatile int *words = with;
  tell(me.out);
  while (words[1] == 0) {}
  words[2] = 42;
  __atomic_store_n(&words[0], 1, __ATOMIC_SEQ_CST);
  return 0;
}
static void without_calls(void) {
  volatile int *words = (int *)SHARED(memory_file(1), 1);
  struct other child = start(stores_late, (void *)words);
  hear(child.in);
  words[1] = 1;
  while (__atomic_load_n(&words[0], __ATOMIC_SEQ_CST) == 0) {}
  printf("both have waited, and the value is %d\n", words[2]);
  finish(&child);
}

/* No call and no lock: only the instructions of the processor keep the sum right. */
static int adds(struct other me, void *with) {
  int *sum = with;
  hear(me.in);
  for (int i = 0; i < ADDS; i++) __atomic_fetch_add(sum, 1, __ATOMIC_SEQ_CST);
  return 0;
}
static void sums(void) {
  int *sum = (int *)SHARED(memory_file(1), 1);
  struct other all[PROCESSES];
  for (int i = 0; i < PROCESSES; i++) all[i] = start(adds, sum);
  for (int i = 0; i < PROCESSES; i++) tell(all[i].out);
  for (int i = 0; i < PROCESSES; i++) MUST(strcmp(ending(&all[i]), "status 0") == 0);
  printf("%d of %d\n", *sum, PROCESSES * ADDS);
}

int main(int argc, char **argv) {
  static const struct scene scenes[] = {
      {"anonymous", anonymous}, {"inherited", inherited},   {"named", by_two},
      {"private", private_memory}, {"generations", generations}, {"turns", turns},
      {"neighbours", neighbours}, {"lengths", lengths},     {"calls", calls},
      {"reader", reader},       {"exit", after_exit},       {"killed", after_kill},
      {"exec", after_exec},     {"unmap", after_unmap},     {"only-name", only_name},
      {"first-leaves", first_leaves}, {"child-unmaps", child_unmaps},
      {"through-exec", through_exec}, {"without-calls", without_calls}, {"sums", sums},
  };
  if (argc == 2 && strcmp(argv[1], "nothing") == 0) return 0;
  if (argc == 3 && strcmp(argv[1], "next") == 0) {
    next_program(atoi(argv[2]));
    return 0;
  }
  return PLAY(scenes, argc, argv);
}
