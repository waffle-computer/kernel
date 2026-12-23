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
enum { ROUNDS = 20000, MOST_ROUNDS = 5000000 };
static int stop;
static void *moves(void *unused) {
  while (!__atomic_load_n(&stop, __ATOMIC_ACQUIRE)) MUST(chdir("/work/one") == 0 && chdir("/work/two") == 0);
  return unused;
}
/*
 * A whole path doesn't care where the program is, and a relative one is in one of the two. The rounds count from when both
 * folders were seen, so the other thread is at it by then.
 */
static void moving(void) {
  pthread_t thread;
  int rounds = 0, whole = 0, wrong = 0, ones = 0, twos = 0;
  char text;
  MUST(mkdir("one", 0755) == 0 && mkdir("two", 0755) == 0);
  put("one/marker", "1");
  put("two/marker", "2");
  MUST(chdir("one") == 0 && pthread_create(&thread, NULL, moves, NULL) == 0);
  for (long at = 0; rounds < ROUNDS && at < MOST_ROUNDS; at++) {
    if (access("/work/one/marker", F_OK) != 0) whole++;
    int fd = open("marker", O_RDONLY);
    if (fd < 0 || read(fd, &text, 1) != 1) wrong++;
    else if (text == '1') ones++;
    else twos++;
    close(fd);
    if (ones && twos) rounds++;
  }
  __atomic_store_n(&stop, 1, __ATOMIC_RELEASE);
  MUST(pthread_join(thread, NULL) == 0);
  printf("wrong with whole paths %d, with relative ones %d, both folders seen %d\n", whole, wrong, ones && twos);
}

SCENES({"mask", mask}, {"folder", folder}, {"moving", moving})
