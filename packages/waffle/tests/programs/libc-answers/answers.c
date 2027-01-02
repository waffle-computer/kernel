/* Calls of the C library that have to answer as with glibc, one topic for each run. */
#define _GNU_SOURCE
#include <dirent.h>
#include <err.h>
#include <errno.h>
#include <fcntl.h>
#include <getopt.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static void give_up(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  fflush(stdout);
  _exit(98);
}
static long must(long result, const char *what) {
  if (result < 0) give_up(what);
  return result;
}
/* By name, because musl has another text for ECHILD. */
static const char *answer(long result) {
  static const struct {
    int error;
    const char *name;
  } known[] = {{EACCES, "EACCES"}, {EAGAIN, "EAGAIN"}, {ECHILD, "ECHILD"}, {EINVAL, "EINVAL"}};
  if (result >= 0) return "ok";
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (known[at].error == errno) return known[at].name;
  return strerror(errno);
}

/* A lock of another process, seen and waited for. The child says through one pipe that it has the lock, and hears through the other. */
static void locks(void) {
  int file = must(open("locked", O_RDWR | O_CREAT, 0600), "open"), ready[2], go[2];
  char byte = 'x';
  must(write(file, "0123456789", 10), "write");
  must(pipe(ready), "pipe");
  must(pipe(go), "pipe");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    close(go[1]);
    must(lseek(file, 2, SEEK_SET), "lseek");
    must(lockf(file, F_LOCK, 3), "the child's lock");
    must(write(ready[1], &byte, 1), "ready");
    must(read(go[0], &byte, 1), "go");
    _exit(0);
  }
  must(read(ready[0], &byte, 1), "the child");
  must(lseek(file, 0, SEEK_SET), "lseek");
  printf("before it: %s\n", answer(lockf(file, F_TEST, 2)));
  printf("over it: %s\n", answer(lockf(file, F_TEST, 3)));
  printf("taking it: %s\n", answer(lockf(file, F_TLOCK, 0)));
  must(write(go[1], &byte, 1), "go");
  printf("waiting for it: %s\n", answer(lockf(file, F_LOCK, 0)));
  printf("letting go: %s\n", answer(lockf(file, F_ULOCK, 0)));
  must(waitpid(child, NULL, __WALL), "waitpid with __WALL");
}

static void options(int count, char **args) {
  static const struct option known[] = {{"first", no_argument, NULL, 'f'}, {"value", required_argument, NULL, 'v'}, {0}};
  for (int found; (found = getopt_long(count, args, "ab:", known, NULL)) != -1;)
    printf("%c %s\n", found, optarg ? optarg : "-");
  for (int at = optind; at < count; at++) printf("operand %s\n", args[at]);
}

/* How far a stream reads ahead, and what a second one on the same file finds after it. */
static void streams(void) {
  FILE *file = fopen("long", "w");
  for (int at = 0; at < 3000; at++) fprintf(file, "%04d\n", at);
  fclose(file);
  file = fopen("long", "r");
  fgetc(file);
  printf("read ahead: %ld\n", (long)lseek(fileno(file), 0, SEEK_CUR));
  printf("fflush: %s\n", answer(fflush(file)));
  printf("after it: %ld\n", (long)lseek(fileno(file), 0, SEEK_CUR));
  printf("the next one: %c\n", fgetc(file));
  fclose(file);
}

static void times(void) {
  static const char *const zones[] = {"IST-2IDT,M3.4.4/26,M10.5.0", "<-02>2<-01>,M3.5.0/-1,M10.5.0/0", "UTC0"};
  const time_t summer = 1720000000, winter = 1705000000;
  char text[200];
  for (size_t at = 0; at < sizeof zones / sizeof *zones; at++) {
    setenv("TZ", zones[at], 1);
    tzset();
    for (int one = 0; one < 2; one++) {
      strftime(text, sizeof text, "%Y-%m-%d %H:%M %z %Z", localtime(one ? &winter : &summer));
      puts(text);
    }
  }
  const time_t early = 1704269045;
  strftime(text, sizeof text, "[%k] [%l] [%P] [%-d] [%_m] [%^a] [%05d]", gmtime(&early));
  puts(text);
}

static void names(void) {
  printf("%s, %s\n", program_invocation_short_name, strrchr(program_invocation_name, '/') ? "with its path" : "as it was called");
  fflush(stdout);
  dup2(1, 2);
  errno = ENOENT;
  warn("a file %d", 1);
  warnx("no error");
  errno = EACCES;
  err(3, "the end");
}

/* A name of 255 bytes in a copy of its whole record. */
static void folder(void) {
  char longest[256];
  memset(longest, 'n', 255);
  longest[255] = 0;
  must(mkdir("names", 0700), "mkdir");
  must(chdir("names"), "chdir");
  must(close(must(open(longest, O_CREAT | O_WRONLY, 0600), "open")), "close");
  DIR *dir = opendir(".");
  for (struct dirent *entry; (entry = readdir(dir));) {
    struct dirent copy = *entry;
    if (copy.d_name[0] == 'n') printf("%zu bytes, the same: %s\n", strlen(copy.d_name), strcmp(copy.d_name, longest) ? "no" : "yes");
  }
  printf("room for a name: %zu\n", sizeof ((struct dirent *)0)->d_name);
}

static void pushed(void) {
  must(ungetc('X', stdin), "ungetc");
  printf("fflush: %s\n", answer(fflush(stdin)));
  printf("first byte: %c\n", getc(stdin));
}

static void signals(void) {
  printf("raise(0): %s\n", answer(raise(0)));
  printf("raise(-1): %s\n", answer(raise(-1)));
  siginfo_t info;
  printf("waitid with an unknown option: %s\n", answer(waitid(P_ALL, 0, &info, WEXITED | 0x02000000)));
  printf("waitpid without a child: %s\n", answer(waitpid(-1, NULL, __WALL)));
}

/* The files of a case are only data. */
static void allow(const char *file) { must(chmod(file, 0755), "chmod"); }

int main(int count, char **args) {
  const char *topic = count > 1 ? args[1] : "";
  if (!strcmp(topic, "locks")) locks();
  else if (!strcmp(topic, "options")) options(count - 1, args + 1);
  else if (!strcmp(topic, "pushed")) pushed();
  else if (!strcmp(topic, "streams")) streams();
  else if (!strcmp(topic, "times")) times();
  else if (!strcmp(topic, "names")) names();
  else if (!strcmp(topic, "folder")) folder();
  else if (!strcmp(topic, "signals")) signals();
  else if (!strcmp(topic, "start")) { allow(args[2]); execlp(args[2], args[2], "one", "two words", (char *)NULL); give_up("execlp"); }
  else if (!strcmp(topic, "start as it is")) { allow(args[2]); execl(args[2], args[2], (char *)NULL); give_up("execl"); }
  else return 2;
  return 0;
}
