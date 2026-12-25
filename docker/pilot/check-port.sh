#!/usr/bin/env bash
# check-port.sh PORT PROCESS: succeeds when PROCESS listens on the TCP port PORT; otherwise says what holds the port and
# fails. As root, or the processes of the other users have no name.
set -euo pipefail
port=$1 process=$2

if ss -Hltnp "sport = :$port" | grep -F "\"$process\"" > /dev/null; then exit 0; fi

echo "$process does not listen on $port. What holds the port:"
# Every state, and the sockets bound without listening (an option of recent versions of ss): they take the port too.
holders=$(ss -Hantp "sport = :$port"; ss -Hantp --bound-inactive "sport = :$port" 2> /dev/null || true)
echo "${holders:-nothing}"
for pid in $(grep -oE 'pid=[0-9]+' <<< "$holders" | cut -d= -f2 | sort -u); do
  # Never its arguments: they can carry a token, and the logs of the CI are public.
  ps -o pid,ppid,user,lstart,comm -p "$pid" || true
  echo "/proc/$pid/exe -> $(readlink "/proc/$pid/exe" || true)"
  cat "/proc/$pid/cgroup" || true
done
exit 1
