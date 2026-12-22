/*
 * anymux-proc-snapshot.c — Fast macOS process snapshot with real phys_footprint.
 *
 * Uses sysctl(KERN_PROC_ALL) (~0.4 ms) + proc_pid_rusage(RUSAGE_INFO_V4)
 * (~2.5 ms for all same-UID processes) + selective KERN_PROCARGS2 for
 * tty-attached process trees and proc_pidpath for significant ppid=1 processes
 * to replace `/bin/ps -ww -eo ...` (~39 ms, RSS-only) with a fast
 * Activity-Monitor-grade snapshot.
 *
 * Non-same-UID processes hit EPERM on proc_pid_rusage and fall back cleanly
 * to PROC_PIDTASKINFO (when permitted) or kinfo_proc metadata (rss=0, fp=0),
 * still exposing accurate pid, ppid, pgid, uid, tdev, stat, startKey, and comm.
 *
 * Output: one TSV line per live process (headerless):
 *   pid\tppid\tpgid\tuid\ttdev\tcputime_sec\tfootprint_bytes\trss_bytes\tstat\tstart_sec.usec\tcomm\tcmdline\n
 */

#include <errno.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc.h>
#include <sys/proc_info.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <sys/types.h>
#include <unistd.h>

#define MAX_CMDLINE_OUT 512
#define MAX_ARGBUF_SIZE (64 * 1024)
#define ORPHAN_PATH_MIN_BYTES (8ULL * 1024ULL * 1024ULL)
#define ORPHAN_PATH_MIN_CPU_SEC 0.05

static void sanitize_field(char *dst, size_t dst_cap, const char *src, size_t src_len) {
    if (dst_cap == 0) return;
    size_t j = 0;
    for (size_t i = 0; i < src_len && src[i] != '\0' && j + 1 < dst_cap; i++) {
        unsigned char c = (unsigned char)src[i];
        if (c == '\t' || c == '\n' || c == '\r') {
            dst[j++] = ' ';
        } else if (c >= 0x20 && c != 0x7f) {
            dst[j++] = (char)c;
        }
    }
    while (j > 0 && dst[j - 1] == ' ') j--;
    dst[j] = '\0';
}

static size_t read_cmdline_procargs2(int pid, char *argbuf, size_t argbuf_cap, char *out, size_t out_cap) {
    int mib[3] = { CTL_KERN, KERN_PROCARGS2, pid };
    size_t len = argbuf_cap;
    if (sysctl(mib, 3, argbuf, &len, NULL, 0) != 0 || len <= sizeof(int)) {
        return 0;
    }

    int argc = 0;
    memcpy(&argc, argbuf, sizeof(int));
    if (argc <= 0) return 0;
    if (argc > 1024) argc = 1024;

    const char *p = argbuf + sizeof(int);
    const char *end = argbuf + len;

    /* Skip exec_path */
    while (p < end && *p != '\0') p++;
    /* Skip trailing NULs between exec_path and argv[0] */
    while (p < end && *p == '\0') p++;
    if (p >= end) return 0;

    size_t pos = 0;
    for (int i = 0; i < argc && p < end; i++) {
        const char *arg_start = p;
        while (p < end && *p != '\0') p++;
        size_t arg_len = (size_t)(p - arg_start);
        if (i > 0 && pos + 1 < out_cap) {
            out[pos++] = ' ';
        }
        for (size_t k = 0; k < arg_len && pos + 1 < out_cap; k++) {
            unsigned char c = (unsigned char)arg_start[k];
            if (c == '\t' || c == '\n' || c == '\r') {
                out[pos++] = ' ';
            } else if (c >= 0x20 && c != 0x7f) {
                out[pos++] = (char)c;
            }
        }
        if (pos + 1 >= out_cap) break;
        if (p < end) p++;
    }
    while (pos > 0 && out[pos - 1] == ' ') pos--;
    out[pos] = '\0';
    return pos;
}

static void format_kinfo_stat(char *buf, size_t cap, const struct kinfo_proc *kp) {
    size_t n = 0;
    char pstat = kp->kp_proc.p_stat;
    if (pstat == SZOMB) {
        buf[n++] = 'Z';
    } else if (pstat == SSTOP) {
        buf[n++] = 'T';
    } else if (pstat == SRUN) {
        buf[n++] = 'R';
    } else {
        buf[n++] = 'S';
    }
    if ((kp->kp_eproc.e_flag & EPROC_SLEADER) && n + 1 < cap) {
        buf[n++] = 's';
    }
    dev_t tdev = kp->kp_eproc.e_tdev;
    if (tdev != (dev_t)-1 && tdev != 0 && kp->kp_eproc.e_tpgid == kp->kp_eproc.e_pgid && n + 1 < cap) {
        buf[n++] = '+';
    }
    buf[n] = '\0';
}

static int fetch_all_kinfo_procs(struct kinfo_proc **out_kp, int *out_count) {
    int mib[3] = { CTL_KERN, KERN_PROC, KERN_PROC_ALL };
    size_t len = 0;
    for (int attempt = 0; attempt < 3; attempt++) {
        if (sysctl(mib, 3, NULL, &len, NULL, 0) != 0 || len == 0) {
            return -1;
        }
        size_t alloc_len = len + (len / 8) + 65536;
        struct kinfo_proc *buf = (struct kinfo_proc *)malloc(alloc_len);
        if (!buf) return -1;
        size_t got = alloc_len;
        if (sysctl(mib, 3, buf, &got, NULL, 0) == 0) {
            *out_kp = buf;
            *out_count = (int)(got / sizeof(struct kinfo_proc));
            return 0;
        }
        int err = errno;
        free(buf);
        if (err != ENOMEM) return -1;
    }
    return -1;
}

/*
 * Mark processes that have a controlling TTY or descend from one (up to 4 hops),
 * so detached child processes inside tmux pane trees still receive full argv.
 */
static void mark_tty_trees(const struct kinfo_proc *kp, int count, uid_t self_uid, uint8_t *in_tty_tree) {
    for (int i = 0; i < count; i++) {
        dev_t tdev = kp[i].kp_eproc.e_tdev;
        if (kp[i].kp_eproc.e_ucred.cr_uid == self_uid && tdev != (dev_t)-1 && tdev != 0) {
            in_tty_tree[i] = 1;
        }
    }
    for (int pass = 0; pass < 4; pass++) {
        int changed = 0;
        for (int i = 0; i < count; i++) {
            if (in_tty_tree[i]) continue;
            if (kp[i].kp_eproc.e_ucred.cr_uid != self_uid) continue;
            pid_t ppid = kp[i].kp_eproc.e_ppid;
            if (ppid <= 1) continue;
            for (int j = 0; j < count; j++) {
                if (in_tty_tree[j] && kp[j].kp_proc.p_pid == ppid) {
                    in_tty_tree[i] = 1;
                    changed = 1;
                    break;
                }
            }
        }
        if (!changed) break;
    }
}

int main(void) {
    static char stdout_buf[256 * 1024];
    setvbuf(stdout, stdout_buf, _IOFBF, sizeof(stdout_buf));

    mach_timebase_info_data_t tb = { 1, 1 };
    mach_timebase_info(&tb);
    const double ticks_to_sec = ((double)tb.numer / (double)tb.denom) / 1e9;
    const uid_t self_uid = getuid();

    struct kinfo_proc *kp = NULL;
    int count = 0;
    if (fetch_all_kinfo_procs(&kp, &count) != 0 || count <= 0) {
        return 1;
    }

    char *argbuf = (char *)malloc(MAX_ARGBUF_SIZE);
    uint8_t *in_tty_tree = (uint8_t *)calloc((size_t)count, 1);
    if (!argbuf || !in_tty_tree) {
        free(in_tty_tree);
        free(argbuf);
        free(kp);
        return 1;
    }

    mark_tty_trees(kp, count, self_uid, in_tty_tree);

    char comm_clean[MAXCOMLEN + 2];
    char cmdline_clean[MAX_CMDLINE_OUT + 1];
    char pathbuf[PROC_PIDPATHINFO_MAXSIZE];
    char stat_buf[8];
    char tdev_buf[24];

    for (int i = 0; i < count; i++) {
        const struct kinfo_proc *entry = &kp[i];
        pid_t pid = entry->kp_proc.p_pid;
        if (pid <= 0) continue;

        pid_t ppid = entry->kp_eproc.e_ppid;
        pid_t pgid = entry->kp_eproc.e_pgid;
        uid_t uid = entry->kp_eproc.e_ucred.cr_uid;
        dev_t tdev = entry->kp_eproc.e_tdev;
        int has_tty = (tdev != (dev_t)-1 && tdev != 0);

        uint64_t footprint_bytes = 0;
        uint64_t rss_bytes = 0;
        uint64_t cpu_ticks = 0;

        if (uid == self_uid) {
            struct rusage_info_v4 ru;
            if (proc_pid_rusage((int)pid, RUSAGE_INFO_V4, (rusage_info_t *)&ru) == 0) {
                footprint_bytes = ru.ri_phys_footprint;
                rss_bytes = ru.ri_resident_size;
                cpu_ticks = ru.ri_user_time + ru.ri_system_time;
            } else {
                struct proc_taskinfo ti;
                if (proc_pidinfo((int)pid, PROC_PIDTASKINFO, 0, &ti, (int)sizeof(ti)) == (int)sizeof(ti)) {
                    rss_bytes = ti.pti_resident_size;
                    cpu_ticks = ti.pti_total_user + ti.pti_total_system;
                }
            }
        } else {
            /* Non-same-UID processes usually EPERM on proc_pid_rusage; try taskinfo fallback cleanly. */
            struct proc_taskinfo ti;
            if (proc_pidinfo((int)pid, PROC_PIDTASKINFO, 0, &ti, (int)sizeof(ti)) == (int)sizeof(ti)) {
                rss_bytes = ti.pti_resident_size;
                cpu_ticks = ti.pti_total_user + ti.pti_total_system;
            }
        }

        double cputime_sec = (double)cpu_ticks * ticks_to_sec;

        if (has_tty) {
            snprintf(tdev_buf, sizeof(tdev_buf), "%d/%d", (int)major(tdev), (int)minor(tdev));
        } else {
            tdev_buf[0] = '0';
            tdev_buf[1] = '\0';
        }

        format_kinfo_stat(stat_buf, sizeof(stat_buf), entry);

        sanitize_field(comm_clean, sizeof(comm_clean), entry->kp_proc.p_comm, sizeof(entry->kp_proc.p_comm));
        if (comm_clean[0] == '\0') {
            strcpy(comm_clean, "unknown");
        }

        cmdline_clean[0] = '\0';
        if (uid == self_uid) {
            if (in_tty_tree[i]) {
                read_cmdline_procargs2((int)pid, argbuf, MAX_ARGBUF_SIZE, cmdline_clean, sizeof(cmdline_clean));
            } else if (
                ppid == 1
                && (footprint_bytes >= ORPHAN_PATH_MIN_BYTES
                    || rss_bytes >= ORPHAN_PATH_MIN_BYTES
                    || cputime_sec >= ORPHAN_PATH_MIN_CPU_SEC)
            ) {
                int plen = proc_pidpath((int)pid, pathbuf, sizeof(pathbuf));
                if (plen > 0) {
                    sanitize_field(cmdline_clean, sizeof(cmdline_clean), pathbuf, (size_t)plen);
                }
            }
        }
        if (cmdline_clean[0] == '\0') {
            sanitize_field(cmdline_clean, sizeof(cmdline_clean), comm_clean, strlen(comm_clean));
        }

        printf(
            "%d\t%d\t%d\t%u\t%s\t%.3f\t%llu\t%llu\t%s\t%lld.%06d\t%s\t%s\n",
            (int)pid,
            (int)ppid,
            (int)pgid,
            (unsigned int)uid,
            tdev_buf,
            cputime_sec,
            (unsigned long long)footprint_bytes,
            (unsigned long long)rss_bytes,
            stat_buf,
            (long long)entry->kp_proc.p_starttime.tv_sec,
            (int)entry->kp_proc.p_starttime.tv_usec,
            comm_clean,
            cmdline_clean
        );
    }

    fflush(stdout);
    free(in_tty_tree);
    free(argbuf);
    free(kp);
    return 0;
}
