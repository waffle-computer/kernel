#pragma once
/* Client build only. Declarations from musl include/sys/epoll.h (MIT).
 * The linker must discard every reference to these server APIs. */
#include <fcntl.h>
#define EPOLL_CLOEXEC O_CLOEXEC
int epoll_create(int);
int epoll_create1(int);
