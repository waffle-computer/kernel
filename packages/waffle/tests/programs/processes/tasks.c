/*
 * The threads of another process as `/proc` shows them: one waits, one computes, and the first one waits for both.
 * Only the one that computes can say for sure that it does: for others it may be waiting for a processor.
 */
#include <pthread.h>
#include "common.h"
#include <signal.h>
#include <stdatomic.h>

enum { THREADS = 2 };
static atomic_int is_over;
static int down[2], up[2];
/* What the thread that computes has seen of itself. */
static char looked;

static void *waits(void *unused) {
  (void)unused;
  tell(up[1], 'r');
  hear(down[0]);
  return NULL;
}
/* The numbers of the tasks but the leader's. The one that waits began first, so its number is lower. */
static int others(pid_t leader, pid_t *found) {
  DIR *all = opendir(proc_path(leader, "task"));
  int count = 0;
  for (struct dirent *entry; all && (entry = readdir(all));) {
    pid_t task = (pid_t)atoi(entry->d_name);
    if (task > 0 && task != leader && count < THREADS) found[count++] = task;
  }
  if (all) closedir(all);
  if (count == THREADS && found[0] > found[1]) {
    pid_t later = found[0];
    found[0] = found[1], found[1] = later;
  }
  return count;
}
static const char *task_path(pid_t leader, pid_t task, const char *name) {
  static char paths[2][96];
  static int next;
  char *path = paths[next++ % 2];
  snprintf(path, sizeof paths[0], "/proc/%d/task/%d/%s", (int)leader, (int)task, name);
  return path;
}
static void *computes(void *unused) {
  (void)unused;
  pid_t tasks[THREADS] = {0};
  if (others(getpid(), tasks) != THREADS) _exit(1);
  tell(up[1], state_at(task_path(getpid(), tasks[1], "stat")));
  while (!atomic_load(&is_over)) continue;
  return NULL;
}
static pid_t begin_group(void) {
  close_others();
  two_ends(up);
  two_ends(down);
  pid_t child = checked(fork());
  if (child != 0) {
    close(up[1]);
    close(down[0]);
    for (int i = 0; i < THREADS; i++) {
      char said = hear(up[0]);
      if (said == 0) give_up("the threads");
      if (said != 'r') looked = said;
    }
    return child;
  }
  not_forever();
  close(up[0]);
  close(down[1]);
  pthread_t waiting, computing;
  if (pthread_create(&waiting, NULL, waits, NULL) || pthread_create(&computing, NULL, computes, NULL)) _exit(1);
  pthread_join(waiting, NULL);
  tell(up[1], 'w');
  hear(down[0]);
  _exit(0);
}
static int links_of(int folder) {
  struct stat about;
  return fstat(folder, &about) == 0 ? (int)about.st_nlink : -errno;
}
static int is_mine(int fd) {
  struct stat about;
  return fstat(fd, &about) == 0 && about.st_uid == getuid() && about.st_gid == getgid();
}
static void states(char **args) {
  (void)args;
  pid_t leader = begin_group(), tasks[THREADS] = {0};
  printf("other threads: %d\n", others(leader, tasks));
  pid_t waiting = tasks[0], computing = tasks[1];
  printf("one waits: %c, the other computes: %c\n", state_until(task_path(leader, waiting, "stat"), 'S'), looked);
  printf("the first one waits: %c, and the process with it: %c\n", state_until(task_path(leader, leader, "stat"), 'S'),
         state_until(proc_path(leader, "stat"), 'S'));
  send_to(leader, SIGSTOP);
  printf("%s: ", news(leader, WUNTRACED));
  printf("%c %c %c\n", state_until(task_path(leader, leader, "stat"), 'T'), state_until(task_path(leader, waiting, "stat"), 'T'),
         state_until(task_path(leader, computing, "stat"), 'T'));
  send_to(leader, SIGCONT);
  printf("again: %c\n", state_until(task_path(leader, waiting, "stat"), 'S'));
  send_to(leader, SIGKILL);
  until_zombie(leader);
  printf("ended: %c\n", state_until(proc_path(leader, "stat"), 'Z'));
  puts(end_of(leader));
}
static void folders(char **args) {
  pid_t leader = begin_group(), tasks[THREADS] = {0};
  if (others(leader, tasks) != THREADS) give_up("the threads");
  pid_t waiting = tasks[0], left[THREADS];
  int folder = (int)must(open(proc_path(leader, "task"), O_RDONLY | O_DIRECTORY), "open");
  int file = (int)must(open(task_path(leader, waiting, "status"), O_RDONLY), "open");
  int before = links_of(folder);
  printf("mine: the folder of its threads %d, a thread's file %d\n", is_mine(folder), is_mine(file));
  tell(down[1], 'w');
  expect(up[0], 'w');
  struct stat about;
  for (int waited = 0; waited < PATIENCE_MS && others(leader, left) == THREADS; waited++) rest(1);
  char text[8];
  if (args[0]) printf("links: %d, and without one thread %d\n", before, links_of(folder));
  printf("a thread has ended: its path: %s, its open file: mine %d, %s\n", answer(stat(task_path(leader, waiting, "status"), &about)), is_mine(file), answer(pread(file, text, 8, 0)));
  send_to(leader, SIGKILL);
  until_zombie(leader);
  puts(end_of(leader));
  printf("all have ended: links %d, the path: %s\n", links_of(folder), answer(stat(proc_path(leader, "task"), &about)));
}
/* `/proc/THREAD` isn't listed, but can be used, and stays under that name. */
static void aliases(char **args) {
  (void)args;
  pid_t leader = begin_group(), tasks[THREADS] = {0};
  static char text[256], wanted[256], link[256];
  others(leader, tasks);
  must(chdir(proc_path(tasks[0], "task")), "chdir");
  snprintf(wanted, sizeof wanted, "/proc/%d/task", (int)tasks[0]);
  printf("in the folder of a thread: %d\n", getcwd(text, sizeof text) && strcmp(text, wanted) == 0);
  snprintf(link, sizeof link, "%d", (int)tasks[1]);
  must(chdir(link), "chdir");
  snprintf(wanted, sizeof wanted, "/proc/%d/task/%d", (int)tasks[0], (int)tasks[1]);
  printf("another thread below it: %d\n", getcwd(text, sizeof text) && strcmp(text, wanted) == 0);
  must(chdir("../../fd/.."), "chdir");
  snprintf(wanted, sizeof wanted, "/proc/%d", (int)tasks[0]);
  printf("and up again: %d\n", getcwd(text, sizeof text) && strcmp(text, wanted) == 0);
  read_path("cmdline", text, sizeof text);
  ssize_t length = readlink("exe", link, sizeof link - 1);
  link[length > 0 ? length : 0] = 0;
  printf("its program: %s, %s\n", text, link);
  snprintf(wanted, sizeof wanted, "fd/%d", down[0]);
  length = readlink(wanted, link, sizeof link - 1);
  printf("its files: %d, its user: ", length > 5 && strncmp(link, "pipe:", 5) == 0);
  read_path("status", text, sizeof text);
  printf("%d\n", (uid_t)atoi(field_of(text, "Uid:\t")) == getuid() || strstr(text, "Uid") == NULL);
  must(chdir("/"), "chdir");
  DIR *all = opendir("/proc");
  int found = 0;
  for (struct dirent *entry; (entry = readdir(all));) found |= atoi(entry->d_name) == tasks[0];
  printf("listed: %d\n", found);
  send_to(leader, SIGKILL);
  puts(end_of(leader));
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"states", states}, {"folders", folders}, {"aliases", aliases}, {0}}, args);
}
