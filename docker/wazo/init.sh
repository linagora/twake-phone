#!/bin/sh
# Writes the files of this directory for a deployment that mounts them from a volume (docker/wazo/Dockerfile), with the
# passwords of that deployment in place of those of the development stack: `init.sh <directory>`, an empty one. It stops
# when a development password is left in what it wrote.
#
#   WAZO_LISTEN_IP     where wazo-auth, wazo-confd, wazo-calld and wazo-websocketd listen (127.0.0.1 by default; 0.0.0.0
#                      where the Gateway is on another host: the network must then let only the Gateway in). The
#                      services of Wazo find each other on 127.0.0.1: they share one network namespace
#   WAZO_DB_PASSWORD, WAZO_BUS_PASSWORD, WAZO_ARI_PASSWORD, WAZO_AMI_PASSWORD, WAZO_SYSCONFD_AMI_PASSWORD,
#   WAZO_GATEWAY_AMI_PASSWORD, WAZO_GATEWAY_ORIGINATE_PASSWORD, WAZO_BOOTSTRAP_PASSWORD
#                      required, 8 to 64 letters, digits, '.', '_' or '-'. WAZO_BOOTSTRAP_PASSWORD never changes on the
#                      same database: wazo-auth does not start when its first user has another password
set -eu
out=${1:?init.sh <directory>}
src=$(dirname "$0")
: "${WAZO_LISTEN_IP:=127.0.0.1}"

printf '%s\n' "$WAZO_LISTEN_IP" | grep -Eqx '([0-9]{1,3}\.){3}[0-9]{1,3}' || { echo "WAZO_LISTEN_IP must be an IPv4 address" >&2; exit 1; }
script=''
for name in DB BUS ARI AMI SYSCONFD_AMI GATEWAY_AMI GATEWAY_ORIGINATE BOOTSTRAP; do
  eval "value=\${WAZO_${name}_PASSWORD:-}"
  case "$value" in
    *[!A-Za-z0-9._-]* | *dev-only*) value='' ;;
  esac
  if [ "${#value}" -lt 8 ] || [ "${#value}" -gt 64 ]; then
    echo "WAZO_${name}_PASSWORD: 8 to 64 letters, digits, '.', '_' or '-', not the development stack's" >&2; exit 1
  fi
  case "$name" in
    SYSCONFD_AMI) suffix=-sysconfd ;;
    BOOTSTRAP) suffix='' ;;
    *) suffix=-$(printf '%s' "$name" | tr 'A-Z_' 'a-z-') ;;
  esac
  # The whole word: another password that begins with this one is not touched, and stops the check below.
  script="$script
s/twake-wazo-dev-only$suffix\\([^A-Za-z0-9._-]\\|\$\\)/$value\\1/g"
done

cp -R "$src/asterisk" "$src/config" "$src/bootstrap.py" "$src/sysconfd.py" "$src/healthcheck.py" "$src/db-init.sh" "$out/"
for file in "$out"/config/*.yml "$out/asterisk/entrypoint.sh"; do
  sed "$script" "$file" > "$out/.new"
  # Not mv: the entrypoint stays executable.
  cat "$out/.new" > "$file"
done
for service in auth confd calld websocketd; do
  sed "s/^  listen: 127\.0\.0\.1\$/  listen: $WAZO_LISTEN_IP/" "$out/config/wazo-$service.yml" > "$out/.new"
  cat "$out/.new" > "$out/config/wazo-$service.yml"
done
rm "$out/.new"
if left=$(grep -rl 'dev-only' "$out"); then
  echo "a password of the development stack is left in: $left" >&2; exit 1
fi
