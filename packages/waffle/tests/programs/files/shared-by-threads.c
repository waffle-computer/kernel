/* The threads of a program have one mask for new files and one folder to work in. */
#define _GNU_SOURCE 1
#include "files.h"
#include <pthread.h>
#include <sys/wait.h>

static void in_thread(void *(*work)(void *)) {
  pthread_t thread;
  must(pthread_create(&thread, NULL, work, NULL) == 0, "a thread");
  must(pthread_join(thread, NULL) == 0, "its end");
}
static void *with_mask(void *unused) {
  close(open("file", O_WRONLY | O_CREAT, 0666));
  MUST(mkdir("dir", 0777) == 0 && mkfifo("fifo", 0666) == 0);
  printf("in the thread it was %03o\n", (unsigned)umask(0));
  return unused;
}
static void mask(void) {
  umask(027);
  in_thread(with_mask);
  printf("file %04o, dir %04o, fifo %04o\n", mode_of("file"), mode_of("dir"), mode_of("fifo"));
  printf("back in the first it was %03o\n", (unsigned)umask(022));
  fflush(stdout);
  pid_t child = fork();
  MUST(child >= 0);
  if (child == 0) {
    printf("a child has %03o\n", (unsigned)umask(077));
    fflush(stdout);
    _exit(0);
  }
  int status = 0;
  MUST(waitpid(child, &status, 0) == child && status == 0);
  printf("and leaves its parent's at %03o\n", (unsigned)umask(022));
}
static void where(const char *who) {
  char path[64];
  printf("%s: %s\n", who, getcwd(path, sizeof path) ? path : error_name(errno));
}
static void *with_folder(void *unused) {
  where("the thread");
  close(open("made", O_WRONLY | O_CREAT, 0644));
  TRY(chdir(".."));
  return unused;
}
/* The folder got another name meanwhile, and it is still the same one. */
static void folder(void) {
  MUST(mkdir("before", 0755) == 0 && chdir("before") == 0 && rename("/work/before", "/work/after") == 0);
  in_thread(with_folder);
  where("the first thread");
  stats("after/made");
}
enum { READERS = 40, ROUNDS = 2000, MOST_ROUNDS = 5000000 };
static int stop, wrong, ones, twos;
static void *moves(void *unused) {
  while (!__atomic_load_n(&stop, __ATOMIC_ACQUIRE)) MUST(chdir("/work/one") == 0 && chdir("/work/two") == 0);
  return unused;
}
/* Looks at a path and opens it, again and again, and goes on until it has met the other thread in both folders. */
static void *reads(void *path) {
  int in_one = 0, in_two = 0;
  char text;
  struct stat found;
  for (int at = 0; at < ROUNDS || ((!in_one || !in_two) && at < MOST_ROUNDS); at++) {
    int fd = open(path, O_RDONLY), here = open("marker", O_RDONLY);
    if (fd < 0 || stat(path, &found) != 0) wrong++;
    if (here >= 0 && read(here, &text, 1) == 1) *(text == '1' ? &in_one : &in_two) += 1;
    close(fd);
    close(here);
  }
  ones += in_one > 0;
  twos += in_two > 0;
  return NULL;
}
/* Many threads one after the other, because a mistake shows most often in the first moments of one. */
static void while_moving(char *path) {
  pthread_t mover, reader;
  MUST(mkdir("one", 0755) == 0 && mkdir("two", 0755) == 0);
  put("one/marker", "1");
  put("two/marker", "2");
  MUST(chdir("one") == 0 && pthread_create(&mover, NULL, moves, NULL) == 0);
  for (int at = 0; at < READERS; at++)
    MUST(pthread_create(&reader, NULL, reads, path) == 0 && pthread_join(reader, NULL) == 0);
  __atomic_store_n(&stop, 1, __ATOMIC_RELEASE);
  MUST(pthread_join(mover, NULL) == 0);
  printf("%d of %d saw both folders, wrong: %d\n", ones < twos ? ones : twos, READERS, wrong);
}
static void whole(void) { while_moving("/work/one/marker"); }
static void relative(void) { while_moving("marker"); }

SCENES({"mask", mask}, {"folder", folder}, {"whole", whole}, {"relative", relative})
