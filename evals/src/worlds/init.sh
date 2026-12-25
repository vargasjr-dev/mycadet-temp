#!/bin/sh
# PID 1 in the offline Firecracker guest.
set -eu
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev
trap 'sync; echo b > /proc/sysrq-trigger' EXIT
ip link set lo up
mkdir -p /dev/pts /dev/shm
mount -t devpts devpts /dev/pts
mount -t tmpfs tmpfs /dev/shm
printf "127.0.0.1 localhost\n" > /etc/hosts
mount -t cgroup2 none /sys/fs/cgroup
IFS= read -r request < /dev/vdb
/cadet/evals/src/worlds/run-guest.sh "$request" > /tmp/result
dd if=/tmp/result of=/dev/vdb conv=fsync
