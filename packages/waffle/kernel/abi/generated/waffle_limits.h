/* Made by packages/waffle/tooling/kernel-tables.ts. Do not edit. */
#ifndef WAFFLE_LIMITS_H
#define WAFFLE_LIMITS_H

/*
 * What the kernel takes when a program starts another one with a record of docs/host-abi.md, as the C library does for
 * execve and posix_spawn. More is E2BIG.
 *
 * A program with a JavaScript adapter can hand over less. Its whole request has to fit into 131064 bytes: the record, both
 * lists with their null pointers, the path, the strings and all that posix_spawn adds. Each of them begins at a multiple of
 * eight.
 */

/*
 * The most bytes of the arguments and the environment together. Each string counts with its NUL and with four bytes for
 * its pointer. The path of the program and the null pointers that end the two lists don't count.
 */
#define WAFFLE_ARG_MAX 2097152

/* The most bytes of one of these strings with its NUL, without its pointer. */
#define WAFFLE_ARG_STRING_MAX 131072

#endif
