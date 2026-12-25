#!/bin/sh
# Wazo's database on a volume: `db-init.sh <directory>`, run in the database's own image before it starts. The image
# carries the database already made: copied to the volume the first time. The password of its account (Wazo's public
# default in the image) becomes WAZO_DB_PASSWORD at each start, before anything listens.
set -eu
data=${1:?db-init.sh <directory>}
made=/var/lib/postgresql/15/main
printf '%s\n' "${WAZO_DB_PASSWORD:-}" | grep -Eqx '[A-Za-z0-9._-]{8,64}' || { echo "WAZO_DB_PASSWORD: 8 to 64 letters, digits, '.', '_' or '-'" >&2; exit 1; }
if [ ! -d "$data" ]; then
  # Under another name until it is whole: a copy cut short is made again.
  rm -rf "$data.new"
  cp -R "$made" "$data.new"
  mv "$data.new" "$data"
fi
# At each start: a volume mounted with a group of its own (fsGroup) may add rights PostgreSQL refuses to start with.
chmod 700 "$data"
printf "ALTER ROLE asterisk PASSWORD '%s'\n" "$WAZO_DB_PASSWORD" |
  /usr/lib/postgresql/15/bin/postgres --single -D "$data" --config-file=/etc/postgresql/15/main/postgresql.conf -c data_directory="$data" -c log_statement=none -c exit_on_error=on asterisk > /dev/null
