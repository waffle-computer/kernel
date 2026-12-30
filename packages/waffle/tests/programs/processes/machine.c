/* The files of `/proc` that speak of the whole machine. */
#include "common.h"
#include <signal.h>
#include <sys/sysinfo.h>
#include <sys/utsname.h>

static const char *const files[] = {"uptime", "loadavg", "stat", "meminfo", "cpuinfo", "sys/kernel/osrelease"};
enum { FILES = sizeof files / sizeof *files, LOOKS_MS = 11000, KIB = 1024 };
static const char *path_at(const char *name) {
  static char path[64];
  snprintf(path, sizeof path, "/proc/%s", name);
  return path;
}

static void modes(char **args) {
  (void)args;
  static char text[TEXT];
  for (int at = 0; at < FILES; at++) {
    struct stat about;
    const char *path = path_at(files[at]);
    must(stat(path, &about), path);
    printf("%s: mode %o, size %d, links %d, has text: %d, ", files[at], about.st_mode & 07777, (int)about.st_size,
           (int)about.st_nlink, read_path(path, text, sizeof text) > 0);
    printf("writing it: %s\n", answer(open(path, O_WRONLY)));
  }
}
static void ends(char **args) {
  (void)args;
  for (int at = 0; at < FILES; at++) {
    int fd = (int)must(open(path_at(files[at]), O_RDONLY), files[at]);
    printf("%s: %s\n", files[at], answer(lseek(fd, 0, SEEK_END)));
    close(fd);
  }
}
static void folders(char **args) {
  (void)args;
  static const char *const names[] = {"sys", "sys/kernel", "sys/kernel/pid_max"};
  for (int at = 0; at < 3; at++) {
    struct stat about;
    must(stat(path_at(names[at]), &about), names[at]);
    printf("%s: folder %d, mode %o, links %d\n", names[at], S_ISDIR(about.st_mode), about.st_mode & 07777, (int)about.st_nlink);
  }
}
static void release(char **args) {
  (void)args;
  static char text[TEXT];
  struct utsname about;
  must(uname(&about), "uname");
  read_path("/proc/sys/kernel/osrelease", text, sizeof text);
  text[strcspn(text, "\n")] = 0;
  if (strcmp(about.release, text) != 0) printf("uname says %s, and /proc says %s\n", about.release, text);
  printf("one release: %d\n", *text != 0 && strcmp(about.release, text) == 0);
}
/* The last number of `loadavg` is that of the newest process, and `processes` of `stat` counts all that began. */
static long newest(void) {
  static char text[TEXT];
  read_path("/proc/loadavg", text, sizeof text);
  const char *last = strrchr(text, ' ');
  return last ? atol(last) : -1;
}
static long begun(void) {
  static char text[TEXT];
  read_path("/proc/stat", text, sizeof text);
  return atol(field_of(text, "processes "));
}
static void counts(char **args) {
  (void)args;
  pid_t child = checked(fork());
  if (child == 0) _exit(0);
  until_zombie(child);
  long count = begun();
  printf("the newest process is the child: %d\n", newest() == child);
  end_of(child);
  printf("and still when it is collected: %d, fewer began: %d\n", newest() == child, begun() < count);
}
/* Linux looks every 5 seconds how many want a processor. */
static void load(char **args) {
  (void)args;
  static char text[TEXT];
  long long end = now_ms() + LOOKS_MS;
  do read_path("/proc/loadavg", text, sizeof text);
  while (atof(text) == 0 && now_ms() < end);
  printf("somebody computes, and the load is above 0: %d\n", atof(text) > 0);
}
/* Whatever ours says is said as Linux says it: these names in this order, and each number below 100 GiB ends in the same column. */
static void memory(char **args) {
  (void)args;
  static const char *const order[] = {"MemTotal", "MemFree", "MemAvailable", "Buffers", "Cached", "SwapCached", "Active",
                                      "Inactive", "SwapTotal", "SwapFree", "Shmem", "Slab"};
  static char text[TEXT];
  read_path("/proc/meminfo", text, sizeof text);
  const char *last = text;
  for (size_t at = 0; at < sizeof order / sizeof *order; at++) {
    char label[24];
    snprintf(label, sizeof label, "\n%s:", order[at]);
    const char *line = at == 0 ? text : strstr(text, label);
    if (!line) continue;
    if (line < last) printf("%s is out of order\n", order[at]);
    last = line;
    if (*line == '\n') line++;
    size_t length = strcspn(line, "\n");
    if (length < 27 || strncmp(line + length - 3, " kB", 3) != 0) printf("%s has another form\n", order[at]);
  }
  long total = atol(field_of(text, "MemTotal:")), free_now = atol(field_of(text, "MemFree:"));
  long available = atol(field_of(text, "MemAvailable:"));
  printf("begins with MemTotal: %d, free within the total: %d, available too: %d\n", strncmp(text, "MemTotal:", 9) == 0,
         free_now > 0 && free_now <= total, available > 0 && available <= total);
}
/* A program that asks how much memory the machine has gets one answer, wherever it asks. */
static void total(char **args) {
  (void)args;
  static char text[TEXT];
  struct sysinfo about;
  must(sysinfo(&about), "sysinfo");
  read_path("/proc/meminfo", text, sizeof text);
  long long said = atoll(field_of(text, "MemTotal:")) * KIB, told = (long long)about.totalram * about.mem_unit;
  long long pages = (long long)sysconf(_SC_PHYS_PAGES) * sysconf(_SC_PAGESIZE);
  if (said != told || said != pages) printf("/proc says %lld, sysinfo %lld and sysconf %lld\n", said, told, pages);
  printf("one size: %d\n", said == told && said == pages);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"modes", modes}, {"ends", ends}, {"folders", folders}, {"release", release}, {"memory", memory}, {"total", total}, {"counts", counts},
                                     {"load", load}, {0}}, args);
}
