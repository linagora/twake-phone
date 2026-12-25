#!/bin/sh
# Renders opensips.cfg from the template and the environment, makes a throwaway certificate when none is given,
# then runs OpenSIPS in the foreground. Every variable has a value fit for a local or CI stack.
set -eu

: "${SIP_DOMAIN:=127.0.0.1}"
# The host OpenSIPS announces to the phones (Via, Record-Route), which must resolve: set it when SIP_DOMAIN is a name
# without a DNS record.
case "${SIP_ADVERTISE:=}" in
  *[!A-Za-z0-9.-]*) echo "SIP_ADVERTISE must be a host name or an IPv4 address, without a port" >&2; exit 1 ;;
  '') SIP_ADVERTISE=$SIP_DOMAIN sip_advertise_from=SIP_DOMAIN ;;
  *) sip_advertise_from=SIP_ADVERTISE ;;
esac
# LISTEN_IP is for WSS. WS is for a proxy that ends TLS: set WS_LISTEN_IP to the loopback when the proxy is on this
# machine, or when there is none. UDP is for the user agents of the tests.
: "${LISTEN_IP:=127.0.0.1}"
: "${WS_LISTEN_IP:=$LISTEN_IP}"
: "${UDP_LISTEN_IP:=127.0.0.1}"
: "${SIP_PORT:=5060}"
: "${WS_PORT:=8088}"
: "${WSS_PORT:=8089}"
: "${OPENSIPS_DB_URL:=postgres://twake:twake@127.0.0.1:54320/twake}"
: "${RTPENGINE_SOCK:=udp:127.0.0.1:22222}"
: "${OPENSIPS_LOG_LEVEL:=2}"
: "${OPENSIPS_MPATH:=/usr/lib/x86_64-linux-gnu/opensips/modules/}"
: "${MI_FIFO:=/tmp/opensips_fifo}"
: "${MI_LISTEN_IP:=127.0.0.1}"
: "${MI_PORT:=8880}"
: "${MI_ALLOW_PUBLIC:=0}"
: "${TLS_CERT:=/etc/opensips/tls/cert.pem}"
: "${TLS_KEY:=/etc/opensips/tls/key.pem}"
: "${CFG_TEMPLATE:=/etc/opensips/opensips.cfg.tpl}"
: "${CFG_OUT:=/etc/opensips/opensips.cfg}"
: "${OPENSIPS_BIN:=/usr/sbin/opensips}"
: "${TRUNK_SQL:=/etc/opensips/trunk.sql}"
# The trunk's UDP socket (step 6, ADR 0016): the address OpenSIPS registers to the operator and calls from, the
# loopback like LISTEN_IP by default (set the machine's own address to reach an operator), never port 5060 by default
# (ARCHITECTURE §13). TRUNK_ADVERTISE (host[:port]) only when the operator must be told another address: by default
# none is declared, the operator answers where the packets come from.
: "${TRUNK_LISTEN_IP:=$LISTEN_IP}"
: "${TRUNK_PORT:=5070}"
: "${TRUNK_ADVERTISE:=}"
# The longest a call with the operator lasts, in seconds: OpenSIPS then ends it with a BYE to both sides (a bound on
# what the operator charges, whatever the phones do). An emergency call is never cut. 4 hours by default.
: "${TRUNK_MAX_CALL_SEC:=14400}"
case "$TRUNK_MAX_CALL_SEC" in
  '' | *[!0-9]*) echo "TRUNK_MAX_CALL_SEC must be a number of seconds" >&2; exit 1 ;;
esac
if [ "$TRUNK_MAX_CALL_SEC" -lt 60 ] || [ "$TRUNK_MAX_CALL_SEC" -gt 86400 ]; then
  echo "TRUNK_MAX_CALL_SEC must be 60 to 86400 seconds" >&2; exit 1
fi
# The shortest a call to the public network may be allotted under a minute cap (step 6b, ADR 0017): with less left
# (shared between the calls that may still be placed at once), it is refused rather than charged its first unit and
# cut. In seconds, 60 by default.
: "${TRUNK_MIN_CALL_SEC:=60}"
case "$TRUNK_MIN_CALL_SEC" in
  '' | *[!0-9]*) echo "TRUNK_MIN_CALL_SEC must be a number of seconds" >&2; exit 1 ;;
esac
if [ "$TRUNK_MIN_CALL_SEC" -lt 1 ] || [ "$TRUNK_MIN_CALL_SEC" -gt 600 ]; then
  echo "TRUNK_MIN_CALL_SEC must be 1 to 600 seconds" >&2; exit 1
fi
# The days and months of the caps are those of Europe/Paris whatever the clock (SQL); OpenSIPS's own (its logs, the
# day of fraud_detection's daily counters) too unless TZ says otherwise.
: "${TZ:=Europe/Paris}"
# How often the phone of a call with the operator is asked whether it is still there (an OPTIONS in the dialog), and
# how long it has to answer: one that does not answer within CALL_PING_TIMEOUT_SEC (put to sleep, its page closed or
# reloaded, its network gone) has the call ended, a BYE to the operator; a shorter silence (a network that switches)
# keeps it. A phone gone is noticed within CALL_PING_SEC + CALL_PING_TIMEOUT_SEC. Never an emergency call. In
# seconds, 30 and 15 by default.
: "${CALL_PING_SEC:=30}"
case "$CALL_PING_SEC" in
  '' | *[!0-9]*) echo "CALL_PING_SEC must be a number of seconds" >&2; exit 1 ;;
esac
if [ "$CALL_PING_SEC" -lt 5 ] || [ "$CALL_PING_SEC" -gt 300 ]; then
  echo "CALL_PING_SEC must be 5 to 300 seconds" >&2; exit 1
fi
: "${CALL_PING_TIMEOUT_SEC:=15}"
case "$CALL_PING_TIMEOUT_SEC" in
  '' | *[!0-9]*) echo "CALL_PING_TIMEOUT_SEC must be a number of seconds" >&2; exit 1 ;;
esac
if [ "$CALL_PING_TIMEOUT_SEC" -lt 5 ] || [ "$CALL_PING_TIMEOUT_SEC" -gt 60 ]; then
  echo "CALL_PING_TIMEOUT_SEC must be 5 to 60 seconds" >&2; exit 1
fi
# The call rules are read at each INVITE (sqlops, ADR 0013): on their own connections, whose queries PostgreSQL stops
# after this many milliseconds (the call then goes on without rules), so that a slow database never holds a call.
: "${RULES_QUERY_TIMEOUT_MS:=1000}"
case "$RULES_QUERY_TIMEOUT_MS" in
  '' | *[!0-9]*) echo "RULES_QUERY_TIMEOUT_MS must be a number of milliseconds" >&2; exit 1 ;;
esac
# The database connections of each SIP process for its asynchronous reads (review 8b, n°5): past them, OpenSIPS 3.6
# drops what a read returns. Ten SIP processes on this configuration: the database must take ten times as many, and more.
: "${DB_MAX_ASYNC_CONNECTIONS:=8}"
case "$DB_MAX_ASYNC_CONNECTIONS" in
  '' | *[!0-9]*) echo "DB_MAX_ASYNC_CONNECTIONS must be a number" >&2; exit 1 ;;
esac
if [ "$DB_MAX_ASYNC_CONNECTIONS" -lt 1 ] || [ "$DB_MAX_ASYNC_CONNECTIONS" -gt 32 ]; then
  echo "DB_MAX_ASYNC_CONNECTIONS must be 1 to 32" >&2; exit 1
fi
# The memory the SIP processes share: the calls, the registrations, the trunks (docs/CONFIGURATION.md: what it holds, and
# the container's limit that goes with it). The script refuses a new call past half of it, one that belongs to a call
# already accepted past 70 %, an emergency call past 90 %: a hang-up takes, for some seconds, as much as the call itself,
# and every call may hang up at once.
: "${OPENSIPS_SHM_MB:=128}"
case "$OPENSIPS_SHM_MB" in
  '' | *[!0-9]*) echo "OPENSIPS_SHM_MB must be a whole number of megabytes" >&2; exit 1 ;;
esac
if [ "$OPENSIPS_SHM_MB" -lt 16 ] || [ "$OPENSIPS_SHM_MB" -gt 1024 ]; then
  echo "OPENSIPS_SHM_MB must be 16 to 1024" >&2; exit 1
fi
SHM_CALLS_MAX=$((OPENSIPS_SHM_MB * 1048576 / 100 * 50))
SHM_ACCEPTED_MAX=$((OPENSIPS_SHM_MB * 1048576 / 100 * 70))
SHM_EMERGENCY_MAX=$((OPENSIPS_SHM_MB * 1048576 / 100 * 90))
# How long a call to someone without a window waits for a browser of theirs to wake (step 5, ADR 0015), in seconds,
# when they have no no-answer forward (whose delay it is otherwise).
: "${PUSH_WAIT_SEC:=30}"
case "$PUSH_WAIT_SEC" in
  '' | *[!0-9]*) echo "PUSH_WAIT_SEC must be a number of seconds" >&2; exit 1 ;;
esac
if [ "$PUSH_WAIT_SEC" -lt 5 ] || [ "$PUSH_WAIT_SEC" -gt 120 ]; then
  echo "PUSH_WAIT_SEC must be 5 to 120 seconds" >&2; exit 1
fi
# Requests a phone may send in 2 to 3 s (OpenSIPS counts whole seconds) before its next ones are dropped (ADR 0036; the
# phones' sockets only).
: "${PHONE_DENSITY:=60}"
case "$PHONE_DENSITY" in
  '' | *[!0-9]*) echo "PHONE_DENSITY must be a number of requests" >&2; exit 1 ;;
esac
if [ "$PHONE_DENSITY" -lt 10 ] || [ "$PHONE_DENSITY" -gt 10000 ]; then
  echo "PHONE_DENSITY must be 10 to 10000" >&2; exit 1
fi
# New requests one address may send in 2 to 3 s, where OpenSIPS sees the phones' own addresses. 0: not counted, the
# value behind a proxy, where every phone comes from the proxy's address.
: "${PHONE_ADDRESS_DENSITY:=0}"
case "$PHONE_ADDRESS_DENSITY" in
  '' | *[!0-9]*) echo "PHONE_ADDRESS_DENSITY must be a number of requests" >&2; exit 1 ;;
esac
if [ "$PHONE_ADDRESS_DENSITY" -ne 0 ] && { [ "$PHONE_ADDRESS_DENSITY" -lt 60 ] || [ "$PHONE_ADDRESS_DENSITY" -gt 100000 ]; }; then
  echo "PHONE_ADDRESS_DENSITY must be 0, or 60 to 100000" >&2; exit 1
fi
# The same on the trunk socket, where one address of an operator calls every organisation: some 100 new calls a second.
: "${TRUNK_DENSITY:=600}"
case "$TRUNK_DENSITY" in
  '' | *[!0-9]*) echo "TRUNK_DENSITY must be a number of requests" >&2; exit 1 ;;
esac
if [ "$TRUNK_DENSITY" -lt 60 ] || [ "$TRUNK_DENSITY" -gt 100000 ]; then
  echo "TRUNK_DENSITY must be 60 to 100000" >&2; exit 1
fi
# The parameters of the URL follow the host: a "?" in the password (OpenSIPS ends it at the "@") is not one.
case "${OPENSIPS_DB_URL##*@}" in
  *\?options=* | *\&options=*)
    # Its own server options: kept as they are (a second options= would replace them), so they must bound the reads.
    OPENSIPS_RULES_DB_URL="$OPENSIPS_DB_URL"
    echo "OPENSIPS_DB_URL sets options: RULES_QUERY_TIMEOUT_MS is not applied, add -cstatement_timeout to them" >&2 ;;
  *\?*) OPENSIPS_RULES_DB_URL="${OPENSIPS_DB_URL}&options=-cstatement_timeout=${RULES_QUERY_TIMEOUT_MS}" ;;
  *) OPENSIPS_RULES_DB_URL="${OPENSIPS_DB_URL}?options=-cstatement_timeout=${RULES_QUERY_TIMEOUT_MS}" ;;
esac
case "$TRUNK_PORT" in
  '' | *[!0-9]*) echo "TRUNK_PORT must be a port number" >&2; exit 1 ;;
esac
if [ "$TRUNK_PORT" -lt 1 ] || [ "$TRUNK_PORT" -gt 65535 ]; then
  echo "TRUNK_PORT must be 1 to 65535" >&2; exit 1
fi
if [ "$TRUNK_LISTEN_IP" = "$UDP_LISTEN_IP" ] && [ "$TRUNK_PORT" = "$SIP_PORT" ]; then
  echo "TRUNK_PORT must differ from SIP_PORT on the same address: the trunk has a socket of its own" >&2; exit 1
fi
# A name or an IPv4 address, as the trunk socket (an IPv6 one has more than one colon).
case "$TRUNK_ADVERTISE" in
  *[!A-Za-z0-9.:-]* | *:*:* | :* | *:) echo "TRUNK_ADVERTISE must be host or host:port" >&2; exit 1 ;;
  '') TRUNK_SOCKET_AS='' ;;
  *) TRUNK_SOCKET_AS=" as $TRUNK_ADVERTISE" ;;
esac
# The phone access of Meet's rooms (step 8, ADR 0018): LiveKit SIP, at MEET_SIP (an IPv4 address and its port), sees
# no other trunk than OpenSIPS, on a UDP socket of its own (MEET_LISTEN_IP:MEET_PORT, the loopback and 5090 by
# default), which hears its address only. A call to MEET_NUMBER (8000 by default) goes to it, which asks for a room's
# PIN; a call it places for a room answers OpenSIPS's challenge with MEET_SIP_USER and MEET_SIP_PASSWORD (the same as
# the Gateway gives LiveKit's outbound trunk: only their HA1 is in the configuration), and only with the Gateway's
# grant of that very call (route[meet_source]). MEET_SIP empty (the default): Meet is off, OpenSIPS has no socket for
# it at all and MEET_NUMBER is nobody's. A call to MEET_NUMBER that LiveKit SIP answers is one try of a PIN
# (LiveKit SIP takes one per call), whatever happens in it. MEET_PIN_TRIES: the tries after which a caller is refused
# for the rest of 10 minutes, 10 by default (1 to 1000); MEET_PIN_TRIES_ALL: those of all callers together in 10
# minutes that tell the administrators, 300 by default (and the cap of those who hide their number, who share one
# count). MEET_CALLS_PER_CALLER: the calls of one caller to MEET_NUMBER at the same time, 2 by default (1 to 20);
# MEET_CALLS_ALL: those of all callers, 100 by default (MEET_CALLS_PER_CALLER to 10000), refused past it and told to
# the administrators. MEET_MAX_CALL_SEC: the longest a call with LiveKit SIP
# lasts, either way (7200 s by default, 60 to 86400, never more than TRUNK_MAX_CALL_SEC): LiveKit SIP answers any
# OPTIONS, so a LiveKit SIP gone in the middle of the call is only noticed then.
: "${MEET_SIP:=}"
: "${MEET_LISTEN_IP:=127.0.0.1}"
: "${MEET_PORT:=5090}"
: "${MEET_NUMBER:=8000}"
: "${MEET_SIP_USER:=livekit}"
: "${MEET_SIP_PASSWORD:=}"
# The settings of Meet's phone access, read only when it is on (MEET_SIP): the defaults otherwise, whatever is set.
if [ -n "$MEET_SIP" ]; then
  : "${MEET_PIN_TRIES:=10}"
  : "${MEET_PIN_TRIES_ALL:=300}"
  : "${MEET_CALLS_PER_CALLER:=2}"
  : "${MEET_CALLS_ALL:=100}"
  : "${MEET_MAX_CALL_SEC:=7200}"
  case "$MEET_PIN_TRIES" in
    '' | *[!0-9]*) echo "MEET_PIN_TRIES must be a number of tries" >&2; exit 1 ;;
  esac
  if [ "$MEET_PIN_TRIES" -lt 1 ] || [ "$MEET_PIN_TRIES" -gt 1000 ]; then
    echo "MEET_PIN_TRIES must be 1 to 1000 tries" >&2; exit 1
  fi
  case "$MEET_PIN_TRIES_ALL" in
    '' | *[!0-9]*) echo "MEET_PIN_TRIES_ALL must be a number of tries" >&2; exit 1 ;;
  esac
  if [ "$MEET_PIN_TRIES_ALL" -lt "$MEET_PIN_TRIES" ] || [ "$MEET_PIN_TRIES_ALL" -gt 100000 ]; then
    echo "MEET_PIN_TRIES_ALL must be MEET_PIN_TRIES to 100000 tries" >&2; exit 1
  fi
  case "$MEET_CALLS_PER_CALLER" in
    '' | *[!0-9]*) echo "MEET_CALLS_PER_CALLER must be a number of calls" >&2; exit 1 ;;
  esac
  if [ "$MEET_CALLS_PER_CALLER" -lt 1 ] || [ "$MEET_CALLS_PER_CALLER" -gt 20 ]; then
    echo "MEET_CALLS_PER_CALLER must be 1 to 20 calls" >&2; exit 1
  fi
  case "$MEET_CALLS_ALL" in
    '' | *[!0-9]*) echo "MEET_CALLS_ALL must be a number of calls" >&2; exit 1 ;;
  esac
  if [ "$MEET_CALLS_ALL" -lt "$MEET_CALLS_PER_CALLER" ] || [ "$MEET_CALLS_ALL" -gt 10000 ]; then
    echo "MEET_CALLS_ALL must be MEET_CALLS_PER_CALLER to 10000 calls" >&2; exit 1
  fi
  case "$MEET_MAX_CALL_SEC" in
    '' | *[!0-9]*) echo "MEET_MAX_CALL_SEC must be a number of seconds" >&2; exit 1 ;;
  esac
  if [ "$MEET_MAX_CALL_SEC" -lt 60 ] || [ "$MEET_MAX_CALL_SEC" -gt 86400 ]; then
    echo "MEET_MAX_CALL_SEC must be 60 to 86400 seconds" >&2; exit 1
  fi
else
  MEET_PIN_TRIES=10
  MEET_PIN_TRIES_ALL=300
  MEET_CALLS_PER_CALLER=2
  MEET_CALLS_ALL=100
  MEET_MAX_CALL_SEC=7200
fi
case "$MEET_PORT" in
  '' | *[!0-9]*) echo "MEET_PORT must be a port number" >&2; exit 1 ;;
esac
if [ "$MEET_PORT" -lt 1 ] || [ "$MEET_PORT" -gt 65535 ]; then
  echo "MEET_PORT must be 1 to 65535" >&2; exit 1
fi
if { [ "$MEET_LISTEN_IP" = "$UDP_LISTEN_IP" ] && [ "$MEET_PORT" = "$SIP_PORT" ]; } || { [ "$MEET_LISTEN_IP" = "$TRUNK_LISTEN_IP" ] && [ "$MEET_PORT" = "$TRUNK_PORT" ]; }; then
  echo "MEET_PORT must differ from SIP_PORT and TRUNK_PORT on the same address: LiveKit SIP has a socket of its own" >&2; exit 1
fi
# An extension's format (the Gateway's): two to six digits, not starting with 0.
case "$MEET_NUMBER" in
  [1-9][0-9] | [1-9][0-9][0-9] | [1-9][0-9][0-9][0-9] | [1-9][0-9][0-9][0-9][0-9] | [1-9][0-9][0-9][0-9][0-9][0-9]) ;;
  *) echo "MEET_NUMBER must be two to six digits, not starting with 0" >&2; exit 1 ;;
esac
case "$MEET_SIP_USER" in
  '' | *[!A-Za-z0-9._-]*) echo "MEET_SIP_USER must be letters, digits, dots, dashes or underscores" >&2; exit 1 ;;
esac
# Two rtpengine interfaces (ADR 0030): the script then tells each offer which one faces which side. Both or none.
: "${RTPENGINE_INTERFACE_INTERNAL:=}"
: "${RTPENGINE_INTERFACE_EXTERNAL:=}"
RTPENGINE_DIRECTIONS=0
if [ -n "$RTPENGINE_INTERFACE_INTERNAL$RTPENGINE_INTERFACE_EXTERNAL" ]; then
  if [ -z "$RTPENGINE_INTERFACE_INTERNAL" ] || [ -z "$RTPENGINE_INTERFACE_EXTERNAL" ]; then
    echo "RTPENGINE_INTERFACE_INTERNAL and RTPENGINE_INTERFACE_EXTERNAL go together: set both or neither" >&2
    exit 1
  fi
  RTPENGINE_DIRECTIONS=1
fi
MEET_ON=0
MEET_SIP_IP=''
MEET_SIP_HA1=''
MEET_SOCKET='# None: Meet is off (MEET_SIP empty).'
if [ -n "$MEET_SIP" ]; then
  MEET_ON=1
  MEET_SOCKET="socket=udp:$MEET_LISTEN_IP:$MEET_PORT"
  MEET_SIP_IP=${MEET_SIP%:*}
  meet_sip_port=${MEET_SIP##*:}
  case "$meet_sip_port" in
    '' | *[!0-9]*) echo "MEET_SIP must be LiveKit SIP's IPv4 address and port (192.0.2.20:5080)" >&2; exit 1 ;;
  esac
  if [ "$MEET_SIP_IP" = "$MEET_SIP" ] || [ "$meet_sip_port" -lt 1 ] || [ "$meet_sip_port" -gt 65535 ]; then
    echo "MEET_SIP must be LiveKit SIP's IPv4 address and port (192.0.2.20:5080)" >&2; exit 1
  fi
  if [ "${#MEET_SIP_PASSWORD}" -lt 12 ]; then
    echo "MEET_SIP_PASSWORD (12 characters at least) is needed with MEET_SIP: LiveKit SIP's calls must answer a challenge" >&2; exit 1
  fi
  MEET_SIP_HA1=$(printf '%s' "$MEET_SIP_USER:$SIP_DOMAIN:$MEET_SIP_PASSWORD" | md5sum | cut -c1-32)
else
  # Never reached (MEET_ON 0), still a valid URI.
  MEET_SIP=meet.invalid
fi
unset MEET_SIP_PASSWORD
# The mailboxes of Wazo (step 11a, ADR 0022): Wazo's Asterisk, at WAZO_SIP (an IPv4 address and its port), takes the
# calls nothing else takes, on a UDP socket of OpenSIPS of its own (WAZO_LISTEN_IP:WAZO_PORT, the loopback and 5095 by
# default), which hears that address only and none of whose requests places a call. WAZO_SIP empty (the default):
# Wazo is off, OpenSIPS has no socket for it and never reads `voicemail_boxes`. Where the calls reach Wazo by an address
# its own requests do not come from (a Kubernetes Service), WAZO_SIP_NETWORK (10.42.2.0/24) is the network they come from.
: "${WAZO_SIP:=}"
: "${WAZO_SIP_NETWORK:=}"
: "${WAZO_LISTEN_IP:=127.0.0.1}"
: "${WAZO_PORT:=5095}"
case "$WAZO_PORT" in
  '' | *[!0-9]*) echo "WAZO_PORT must be a port number" >&2; exit 1 ;;
esac
if [ "$WAZO_PORT" -lt 1 ] || [ "$WAZO_PORT" -gt 65535 ]; then
  echo "WAZO_PORT must be 1 to 65535" >&2; exit 1
fi
if { [ "$WAZO_LISTEN_IP" = "$UDP_LISTEN_IP" ] && [ "$WAZO_PORT" = "$SIP_PORT" ]; } || { [ "$WAZO_LISTEN_IP" = "$TRUNK_LISTEN_IP" ] && [ "$WAZO_PORT" = "$TRUNK_PORT" ]; } || { [ "$WAZO_LISTEN_IP" = "$MEET_LISTEN_IP" ] && [ "$WAZO_PORT" = "$MEET_PORT" ]; }; then
  echo "WAZO_PORT must differ from SIP_PORT, TRUNK_PORT and MEET_PORT on the same address: Wazo has a socket of its own" >&2; exit 1
fi
WAZO_ON=0
WAZO_SIP_IP=''
WAZO_SOCKET='# None: Wazo is off (WAZO_SIP empty).'
if [ -n "$WAZO_SIP" ]; then
  WAZO_ON=1
  WAZO_SOCKET="socket=udp:$WAZO_LISTEN_IP:$WAZO_PORT"
  WAZO_SIP_IP=${WAZO_SIP%:*}
  wazo_sip_port=${WAZO_SIP##*:}
  case "$wazo_sip_port" in
    '' | *[!0-9]*) echo "WAZO_SIP must be the IPv4 address and port of Wazo's Asterisk (192.0.2.30:5100)" >&2; exit 1 ;;
  esac
  if [ "$WAZO_SIP_IP" = "$WAZO_SIP" ] || [ "$wazo_sip_port" -lt 1 ] || [ "$wazo_sip_port" -gt 65535 ]; then
    echo "WAZO_SIP must be the IPv4 address and port of Wazo's Asterisk (192.0.2.30:5100)" >&2; exit 1
  fi
else
  # Never reached (WAZO_ON 0), still a valid URI.
  WAZO_SIP=wazo.invalid
fi
# The lines of Wazo (step 11c-1, ADR 0027): with WAZO_LINES=1 (and Wazo on), the extensions that have a line at Wazo
# register there through mid_registrar, and Wazo's calls to them ring their windows. A UDP socket of OpenSIPS of its own
# (WAZO_LINES_LISTEN_IP:WAZO_LINES_PORT, 127.0.0.2:5096 by default), on another address than WAZO_LISTEN_IP: Wazo's
# Asterisk takes the requests of that one as OpenSIPS's own and those of this one as a line's. The password of a line is
# a keyed print of its extension (WAZO_LINE_KEY: 32 to 128 letters, digits, dots, dashes and underscores, the Gateway's
# too). WAZO_LINES empty (the default): nothing of it, the extensions register as before.
: "${WAZO_LINES:=}"
: "${WAZO_LINES_LISTEN_IP:=127.0.0.2}"
: "${WAZO_LINES_PORT:=5096}"
: "${WAZO_LINE_KEY:=}"
WAZO_LINES_ON=0
WAZO_LINES_SOCKET='# None: the lines of Wazo are off (WAZO_LINES not 1).'
case "$WAZO_LINES" in
  '' | 0) ;;
  1)
    if [ "$WAZO_ON" != 1 ]; then
      echo "WAZO_LINES=1 needs Wazo (WAZO_SIP): its lines are Wazo's" >&2; exit 1
    fi
    case "$WAZO_LINES_PORT" in
      '' | *[!0-9]*) echo "WAZO_LINES_PORT must be a port number" >&2; exit 1 ;;
    esac
    if [ "$WAZO_LINES_PORT" -lt 1 ] || [ "$WAZO_LINES_PORT" -gt 65535 ]; then
      echo "WAZO_LINES_PORT must be 1 to 65535" >&2; exit 1
    fi
    if [ "$WAZO_LINES_LISTEN_IP" = "$WAZO_LISTEN_IP" ]; then
      echo "WAZO_LINES_LISTEN_IP must differ from WAZO_LISTEN_IP: Wazo's Asterisk tells the lines' requests from OpenSIPS's own by the address" >&2; exit 1
    fi
    if { [ "$WAZO_LINES_LISTEN_IP" = "$UDP_LISTEN_IP" ] && [ "$WAZO_LINES_PORT" = "$SIP_PORT" ]; } || { [ "$WAZO_LINES_LISTEN_IP" = "$TRUNK_LISTEN_IP" ] && [ "$WAZO_LINES_PORT" = "$TRUNK_PORT" ]; } || { [ "$WAZO_LINES_LISTEN_IP" = "$MEET_LISTEN_IP" ] && [ "$WAZO_LINES_PORT" = "$MEET_PORT" ]; }; then
      echo "WAZO_LINES_PORT must differ from SIP_PORT, TRUNK_PORT and MEET_PORT on the same address: the lines of Wazo have a socket of their own" >&2; exit 1
    fi
    case "$WAZO_LINE_KEY" in
      *[!A-Za-z0-9._-]*) echo "WAZO_LINE_KEY must be letters, digits, dots, dashes and underscores" >&2; exit 1 ;;
    esac
    if [ "${#WAZO_LINE_KEY}" -lt 32 ] || [ "${#WAZO_LINE_KEY}" -gt 128 ]; then
      echo "WAZO_LINE_KEY (32 to 128 characters, the same as the Gateway's) is needed with WAZO_LINES=1: the password of a line is a print of its extension" >&2; exit 1
    fi
    WAZO_LINES_ON=1
    WAZO_LINES_SOCKET="socket=udp:$WAZO_LINES_LISTEN_IP:$WAZO_LINES_PORT"
    ;;
  *) echo "WAZO_LINES must be 1, or empty (or 0) to leave the lines of Wazo off" >&2; exit 1 ;;
esac
# Never used with the lines off (WAZO_LINES_ON 0): a literal the script still reads.
[ "$WAZO_LINES_ON" = 1 ] || WAZO_LINE_KEY=unused
# The longest a call to a mailbox lasts: the greeting, VOICEMAIL_MAX_SEC of message, the goodbye.
: "${VOICEMAIL_MAX_CALL_SEC:=300}"
case "$VOICEMAIL_MAX_CALL_SEC" in
  '' | *[!0-9]*) echo "VOICEMAIL_MAX_CALL_SEC must be a number of seconds" >&2; exit 1 ;;
esac
if [ "$VOICEMAIL_MAX_CALL_SEC" -lt 30 ] || [ "$VOICEMAIL_MAX_CALL_SEC" -gt 3600 ]; then
  echo "VOICEMAIL_MAX_CALL_SEC must be 30 to 3600 seconds" >&2; exit 1
fi
# The calls to the mailboxes: VOICEMAIL_CALLS_PER_CALLER of one caller at
# the same time, 2 by default (1 to 20; a number the operator hides at the caller's request counts as that caller's);
# VOICEMAIL_CALLS_HIDDEN of all those with no number at all to one mailbox, together, 5 by
# default (1 to VOICEMAIL_CALLS_ALL); VOICEMAIL_CALLS_HIDDEN_ALL of those with no number to all the mailboxes, a third
# of VOICEMAIL_CALLS_ALL by default (0 to half of it: the callers with a number always keep places); VOICEMAIL_CALLS_ALL
# of all callers, 30 by default (VOICEMAIL_CALLS_PER_CALLER to 10000); VOICEMAIL_CALLS_PER_HOUR of one caller (those
# with no number, together, per mailbox) to the same mailbox in an hour, 10 by default (1 to 1000).
: "${VOICEMAIL_CALLS_PER_CALLER:=2}"
: "${VOICEMAIL_CALLS_HIDDEN:=5}"
: "${VOICEMAIL_CALLS_ALL:=30}"
: "${VOICEMAIL_CALLS_PER_HOUR:=10}"
# VOICEMAIL_CALLS_ALL first: the default of VOICEMAIL_CALLS_HIDDEN_ALL is reckoned from it.
case "$VOICEMAIL_CALLS_ALL" in
  '' | *[!0-9]*) echo "VOICEMAIL_CALLS_ALL must be a number of calls" >&2; exit 1 ;;
esac
: "${VOICEMAIL_CALLS_HIDDEN_ALL:=$((VOICEMAIL_CALLS_ALL / 3))}"
for v in VOICEMAIL_CALLS_PER_CALLER VOICEMAIL_CALLS_HIDDEN VOICEMAIL_CALLS_HIDDEN_ALL VOICEMAIL_CALLS_ALL VOICEMAIL_CALLS_PER_HOUR; do
  eval "n=\$$v"
  case "$n" in
    '' | *[!0-9]*) echo "$v must be a number of calls" >&2; exit 1 ;;
  esac
done
if [ "$VOICEMAIL_CALLS_PER_CALLER" -lt 1 ] || [ "$VOICEMAIL_CALLS_PER_CALLER" -gt 20 ]; then
  echo "VOICEMAIL_CALLS_PER_CALLER must be 1 to 20 calls" >&2; exit 1
fi
if [ "$VOICEMAIL_CALLS_ALL" -lt "$VOICEMAIL_CALLS_PER_CALLER" ] || [ "$VOICEMAIL_CALLS_ALL" -gt 10000 ]; then
  echo "VOICEMAIL_CALLS_ALL must be VOICEMAIL_CALLS_PER_CALLER to 10000 calls" >&2; exit 1
fi
if [ "$VOICEMAIL_CALLS_HIDDEN" -lt 1 ] || [ "$VOICEMAIL_CALLS_HIDDEN" -gt "$VOICEMAIL_CALLS_ALL" ]; then
  echo "VOICEMAIL_CALLS_HIDDEN must be 1 to VOICEMAIL_CALLS_ALL calls" >&2; exit 1
fi
if [ "$VOICEMAIL_CALLS_HIDDEN_ALL" -gt $((VOICEMAIL_CALLS_ALL / 2)) ]; then
  echo "VOICEMAIL_CALLS_HIDDEN_ALL must be 0 to half of VOICEMAIL_CALLS_ALL calls" >&2; exit 1
fi
if [ "$VOICEMAIL_CALLS_PER_HOUR" -lt 1 ] || [ "$VOICEMAIL_CALLS_PER_HOUR" -gt 1000 ]; then
  echo "VOICEMAIL_CALLS_PER_HOUR must be 1 to 1000 calls" >&2; exit 1
fi
# The calls to the call flows (step 11c-2, ADR 0028; route[rules_step]): FLOW_CALLS_PER_CALLER of one caller at the same time,
# 3 by default (1 to 20), FLOW_CALLS_ALL of all callers, 60 by default (FLOW_CALLS_PER_CALLER to 10000): each holds a channel
# of Wazo's Asterisk (a queue up to its waiting time) and a session of rtpengine. Past one, the caller is told busy (486).
: "${FLOW_CALLS_PER_CALLER:=3}"
: "${FLOW_CALLS_ALL:=60}"
for v in FLOW_CALLS_PER_CALLER FLOW_CALLS_ALL; do
  eval "n=\$$v"
  case "$n" in
    '' | *[!0-9]*) echo "$v must be a number of calls" >&2; exit 1 ;;
  esac
done
if [ "$FLOW_CALLS_PER_CALLER" -lt 1 ] || [ "$FLOW_CALLS_PER_CALLER" -gt 20 ]; then
  echo "FLOW_CALLS_PER_CALLER must be 1 to 20 calls" >&2; exit 1
fi
if [ "$FLOW_CALLS_ALL" -lt "$FLOW_CALLS_PER_CALLER" ] || [ "$FLOW_CALLS_ALL" -gt 10000 ]; then
  echo "FLOW_CALLS_ALL must be FLOW_CALLS_PER_CALLER to 10000 calls" >&2; exit 1
fi
# The key of the prints the caps of the mailboxes count the callers by (route[voicemail]): drawn at each start, in the
# script rendered here only. A call restored from the database after a restart still counts among all, under the
# print of before.
VOICEMAIL_CALLER_KEY=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
# The instance that registers the trunk with the operator (ADR 0037, active/standby): uac_registrant is loaded here by
# default (1). A hot standby sets 0 so it never REGISTERs the same address of record from another address; it still takes
# the operator's calls and calls out (dispatcher, dialplan, uac_auth stay). Anything else is refused rather than guessed.
: "${REGISTRANT_ENABLED:=1}"
case "$REGISTRANT_ENABLED" in
  1) REGISTRANT_MODULE='loadmodule "uac_registrant.so"
modparam("uac_registrant", "db_url", "'"$OPENSIPS_DB_URL"'")
modparam("uac_registrant", "timer_interval", 10)
modparam("uac_registrant", "failure_retry_interval", 300)' ;;
  0) REGISTRANT_MODULE='# None: this instance does not register the trunk (REGISTRANT_ENABLED=0).' ;;
  *) echo "REGISTRANT_ENABLED must be 1 or 0" >&2; exit 1 ;;
esac
# One rtpengine, or several in one set (comma or space separated): OpenSIPS spreads the calls over them and a new call
# goes to another when one is lost. Each is `udp:host:port` (or tcp:), as the module reads it.
RTPENGINE_SOCK_LIST=$(printf '%s' "$RTPENGINE_SOCK" | tr ',' ' ')
RTPENGINE_SOCK=''
set -f
for sock in $RTPENGINE_SOCK_LIST; do
  case "$sock" in
    udp:*:* | tcp:*:*) ;;
    *) echo "RTPENGINE_SOCK must be rtpengine control sockets (udp:host:port), comma or space separated" >&2; exit 1 ;;
  esac
  sock_host=${sock#*:}
  sock_port=${sock_host##*:}
  sock_host=${sock_host%:*}
  case "$sock_host$sock_port" in
    *[!A-Za-z0-9.:-]*) echo "RTPENGINE_SOCK must be rtpengine control sockets (udp:host:port), comma or space separated" >&2; exit 1 ;;
  esac
  case "$sock_host" in '' | *:*) echo "RTPENGINE_SOCK must be rtpengine control sockets (udp:host:port), comma or space separated" >&2; exit 1 ;; esac
  case "$sock_port" in '' | *[!0-9]*) echo "RTPENGINE_SOCK: the port of $sock must be a number" >&2; exit 1 ;; esac
  if [ "$sock_port" -lt 1 ] || [ "$sock_port" -gt 65535 ]; then
    echo "RTPENGINE_SOCK: the port of $sock must be 1 to 65535" >&2; exit 1
  fi
  RTPENGINE_SOCK="${RTPENGINE_SOCK:+$RTPENGINE_SOCK }$sock"
done
set +f
if [ -z "$RTPENGINE_SOCK" ]; then
  echo "RTPENGINE_SOCK must name at least one rtpengine (udp:host:port)" >&2; exit 1
fi
export REGISTRANT_MODULE METRICS_MODULES RTPENGINE_DIRECTIONS SIP_DOMAIN SIP_ADVERTISE LISTEN_IP WS_LISTEN_IP UDP_LISTEN_IP SIP_PORT WS_PORT WSS_PORT OPENSIPS_DB_URL OPENSIPS_RULES_DB_URL RULES_QUERY_TIMEOUT_MS DB_MAX_ASYNC_CONNECTIONS PUSH_WAIT_SEC RTPENGINE_SOCK OPENSIPS_LOG_LEVEL OPENSIPS_MPATH MI_FIFO MI_LISTEN_IP MI_PORT TLS_CERT TLS_KEY TRUNK_LISTEN_IP TRUNK_PORT TRUNK_SOCKET_AS TRUNK_MAX_CALL_SEC TRUNK_MIN_CALL_SEC CALL_PING_SEC CALL_PING_TIMEOUT_SEC TZ MEET_ON MEET_SIP MEET_SIP_IP MEET_LISTEN_IP MEET_PORT MEET_NUMBER MEET_SIP_USER MEET_SIP_HA1 MEET_SOCKET MEET_PIN_TRIES MEET_PIN_TRIES_ALL MEET_CALLS_PER_CALLER MEET_CALLS_ALL MEET_MAX_CALL_SEC WAZO_ON WAZO_SIP NOT_WAZO WAZO_LISTEN_IP WAZO_PORT WAZO_SOCKET WAZO_LINES_ON WAZO_LINES_LISTEN_IP WAZO_LINES_PORT WAZO_LINES_SOCKET WAZO_LINE_KEY VOICEMAIL_MAX_CALL_SEC VOICEMAIL_CALLS_PER_CALLER VOICEMAIL_CALLS_HIDDEN VOICEMAIL_CALLS_HIDDEN_ALL VOICEMAIL_CALLS_ALL VOICEMAIL_CALLS_PER_HOUR VOICEMAIL_CALLER_KEY FLOW_CALLS_PER_CALLER FLOW_CALLS_ALL PHONE_DENSITY PHONE_ADDRESS_DENSITY TRUNK_DENSITY SHM_CALLS_MAX SHM_ACCEPTED_MAX SHM_EMERGENCY_MAX

# The MI socket (mi_datagram) has no authentication: whoever reaches it can stop OpenSIPS, drop registrations, end
# calls, read who is registered and subscribe to the events (who calls whom). It listens on its own address, the
# loopback by default, never on LISTEN_IP because SIP is opened to a network: a private address (the Gateway on
# another host of an internal network) is accepted, any other one only with MI_ALLOW_PUBLIC=1.
# A dotted IPv4 address: four numbers from 0 to 255, nothing else.
is_ipv4() {
  case "$1" in
    '' | *[!0-9.]* | .* | *. | *..*) return 1 ;;
  esac
  saved_ifs=$IFS
  IFS=.
  # Split on the dots (no glob character can be left after the check above).
  # shellcheck disable=SC2086
  set -- $1
  IFS=$saved_ifs
  [ "$#" -eq 4 ] || return 1
  for octet in "$@"; do
    case "$octet" in
      ? | ?? | ???) ;;
      *) return 1 ;;
    esac
    [ "$octet" -le 255 ] || return 1
  done
}
mi_address_is_private() {
  is_ipv4 "$1" || return 1
  case "$1" in
    127.* | 10.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | 169.254.*) return 0 ;;
    *) return 1 ;;
  esac
}
# The trunk socket is a real address of the machine: OpenSIPS registers it with the operator.
if ! is_ipv4 "$TRUNK_LISTEN_IP" || [ "$TRUNK_LISTEN_IP" = "0.0.0.0" ]; then
  echo "TRUNK_LISTEN_IP=$TRUNK_LISTEN_IP must be an IPv4 address of this machine (not 0.0.0.0)" >&2; exit 1
fi
if ! is_ipv4 "$MEET_LISTEN_IP" || [ "$MEET_LISTEN_IP" = "0.0.0.0" ]; then
  echo "MEET_LISTEN_IP=$MEET_LISTEN_IP must be an IPv4 address of this machine (not 0.0.0.0)" >&2; exit 1
fi
if [ "$MEET_ON" = 1 ] && { ! is_ipv4 "$MEET_SIP_IP" || [ "$MEET_SIP_IP" = "0.0.0.0" ]; }; then
  echo "MEET_SIP must be LiveKit SIP's IPv4 address and port (192.0.2.20:5080)" >&2; exit 1
fi
if [ "$WAZO_LINES_ON" = 1 ] && { ! is_ipv4 "$WAZO_LINES_LISTEN_IP" || [ "$WAZO_LINES_LISTEN_IP" = "0.0.0.0" ]; }; then
  echo "WAZO_LINES_LISTEN_IP=$WAZO_LINES_LISTEN_IP must be an IPv4 address of this machine (not 0.0.0.0)" >&2; exit 1
fi
if ! is_ipv4 "$WAZO_LISTEN_IP" || [ "$WAZO_LISTEN_IP" = "0.0.0.0" ]; then
  echo "WAZO_LISTEN_IP=$WAZO_LISTEN_IP must be an IPv4 address of this machine (not 0.0.0.0)" >&2; exit 1
fi
if [ "$WAZO_ON" = 1 ] && { ! is_ipv4 "$WAZO_SIP_IP" || [ "$WAZO_SIP_IP" = "0.0.0.0" ]; }; then
  echo "WAZO_SIP must be the IPv4 address and port of Wazo's Asterisk (192.0.2.30:5100)" >&2; exit 1
fi
NOT_WAZO='$si != "'$WAZO_SIP_IP'"'
if [ -n "$WAZO_SIP_NETWORK" ]; then
  wazo_net=${WAZO_SIP_NETWORK%/*}
  wazo_bits=${WAZO_SIP_NETWORK#*/}
  case "$wazo_net" in 0[0-9]* | *.0[0-9]*) wazo_net='' ;; esac
  case "$wazo_bits" in [1-9] | [12][0-9] | 3[0-2]) ;; *) wazo_net='' ;; esac
  if ! is_ipv4 "$wazo_net"; then
    echo "WAZO_SIP_NETWORK must be one IPv4 network (10.42.2.0/24)" >&2; exit 1
  fi
  # The address of WAZO_SIP too: a Service's connection tracking may put it back on what Wazo sends in a call.
  NOT_WAZO="($NOT_WAZO"' && $(si{ip.matches,'$WAZO_SIP_NETWORK'}) != 1)'
  # Never this machine, in that network or not: what another service here sends (a TURN relay) would pass for Wazo's.
  own=$(hostname -I) || { echo "WAZO_SIP_NETWORK: this machine's own addresses could not be read" >&2; exit 1; }
  for address in "$LISTEN_IP" "$WAZO_LISTEN_IP" $own; do
    if is_ipv4 "$address"; then NOT_WAZO="$NOT_WAZO"' || $si == "'$address'"'; fi
  done
fi
if ! mi_address_is_private "$MI_LISTEN_IP" && [ "$MI_ALLOW_PUBLIC" != "1" ]; then
  echo "MI_LISTEN_IP=$MI_LISTEN_IP is not a loopback or private IPv4 address: the MI has no authentication." >&2
  echo "Keep it on 127.0.0.1 (or the private network the Gateway reaches it on), or set MI_ALLOW_PUBLIC=1 behind a firewall." >&2
  exit 1
fi

# The statistics for Prometheus (prod-readiness §7), off by default: OPENSIPS_METRICS_PORT opens httpd (1024 to 65535,
# which it can bind unprivileged) on OPENSIPS_METRICS_IP, the loopback by default and never a public address: the
# statistics say who is registered and how many calls run.
: "${OPENSIPS_METRICS_PORT:=}"
: "${OPENSIPS_METRICS_IP:=127.0.0.1}"
if [ -n "$OPENSIPS_METRICS_PORT" ]; then
  case "$OPENSIPS_METRICS_PORT" in
    *[!0-9]*) echo "OPENSIPS_METRICS_PORT must be a port number" >&2; exit 1 ;;
  esac
  if [ "$OPENSIPS_METRICS_PORT" -lt 1024 ] || [ "$OPENSIPS_METRICS_PORT" -gt 65535 ]; then
    echo "OPENSIPS_METRICS_PORT must be 1024 to 65535" >&2; exit 1
  fi
  if ! mi_address_is_private "$OPENSIPS_METRICS_IP"; then
    echo "OPENSIPS_METRICS_IP=$OPENSIPS_METRICS_IP must be a loopback or private IPv4 address" >&2; exit 1
  fi
  METRICS_MODULES='loadmodule "httpd.so"
modparam("httpd", "ip", "'"$OPENSIPS_METRICS_IP"'")
modparam("httpd", "port", '"$OPENSIPS_METRICS_PORT"')
loadmodule "prometheus.so"
modparam("prometheus", "statistics", "all")'
else
  METRICS_MODULES='# None: no metrics (OPENSIPS_METRICS_PORT empty).'
fi

# OpenSIPS starts without the sockets whose advertised name does not resolve, and looks healthy: refused here, once a
# DNS that is late at boot has had 30 tries. LOCALDOMAIN empty: no search list, as OpenSIPS (dns_use_search_list).
must_resolve() {
  tries=1
  until LOCALDOMAIN='' getent ahosts "$2" >/dev/null; do
    if [ "$tries" -ge 30 ]; then
      echo "$1=$2 does not resolve: OpenSIPS announces this name and cannot listen without its address" >&2; exit 1
    fi
    [ "$tries" -gt 1 ] || echo "$1=$2 does not resolve yet: trying again" >&2
    tries=$((tries + 1))
    sleep 1
  done
}
must_resolve "$sip_advertise_from" "$SIP_ADVERTISE"
if [ -n "$TRUNK_ADVERTISE" ]; then must_resolve TRUNK_ADVERTISE "${TRUNK_ADVERTISE%%:*}"; fi

if [ ! -f "$TLS_CERT" ] || [ ! -f "$TLS_KEY" ]; then
  echo "No certificate at $TLS_CERT: making a self-signed one for $SIP_DOMAIN (dev and CI only)" >&2
  mkdir -p "$(dirname "$TLS_CERT")" "$(dirname "$TLS_KEY")"
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=$SIP_DOMAIN" \
    -addext "subjectAltName=DNS:$SIP_DOMAIN,DNS:localhost,IP:127.0.0.1" \
    -keyout "$TLS_KEY" -out "$TLS_CERT" 2>/dev/null
fi

# Only the listed variables are substituted: a "$avp(...)" of the script must stay as it is.
envsubst '$REGISTRANT_MODULE $METRICS_MODULES $RTPENGINE_DIRECTIONS $SIP_DOMAIN $SIP_ADVERTISE $LISTEN_IP $WS_LISTEN_IP $UDP_LISTEN_IP $SIP_PORT $WS_PORT $WSS_PORT $OPENSIPS_DB_URL $OPENSIPS_RULES_DB_URL $RULES_QUERY_TIMEOUT_MS $DB_MAX_ASYNC_CONNECTIONS $PUSH_WAIT_SEC $RTPENGINE_SOCK $OPENSIPS_LOG_LEVEL $OPENSIPS_MPATH $MI_FIFO $MI_LISTEN_IP $MI_PORT $TLS_CERT $TLS_KEY $TRUNK_LISTEN_IP $TRUNK_PORT $TRUNK_SOCKET_AS $TRUNK_MAX_CALL_SEC $TRUNK_MIN_CALL_SEC $CALL_PING_SEC $CALL_PING_TIMEOUT_SEC $MEET_ON $MEET_SIP $MEET_SIP_IP $MEET_LISTEN_IP $MEET_PORT $MEET_NUMBER $MEET_SIP_USER $MEET_SIP_HA1 $MEET_SOCKET $MEET_PIN_TRIES $MEET_PIN_TRIES_ALL $MEET_CALLS_PER_CALLER $MEET_CALLS_ALL $MEET_MAX_CALL_SEC $WAZO_ON $WAZO_SIP $NOT_WAZO $WAZO_LISTEN_IP $WAZO_PORT $WAZO_SOCKET $WAZO_LINES_ON $WAZO_LINES_LISTEN_IP $WAZO_LINES_PORT $WAZO_LINES_SOCKET $WAZO_LINE_KEY $VOICEMAIL_MAX_CALL_SEC $VOICEMAIL_CALLS_PER_CALLER $VOICEMAIL_CALLS_HIDDEN $VOICEMAIL_CALLS_HIDDEN_ALL $VOICEMAIL_CALLS_ALL $VOICEMAIL_CALLS_PER_HOUR $VOICEMAIL_CALLER_KEY $FLOW_CALLS_PER_CALLER $FLOW_CALLS_ALL $PHONE_DENSITY $PHONE_ADDRESS_DENSITY $TRUNK_DENSITY $SHM_CALLS_MAX $SHM_ACCEPTED_MAX $SHM_EMERGENCY_MAX' \
  < "$CFG_TEMPLATE" > "$CFG_OUT"

# The tables of the trunks (step 6): dispatcher, dialplan and uac_registrant read theirs at start and OpenSIPS stops
# without them; a database created before step 6 has none. Created when missing, with the numbering plan of this
# version (trunk.sql, generated from provider-opensips), tried for a minute while the database comes up.
if [ -f "$TRUNK_SQL" ]; then
  tries=0
  until PGOPTIONS="-c client_min_messages=warning" psql "$OPENSIPS_DB_URL" -v ON_ERROR_STOP=1 -q -f "$TRUNK_SQL" >/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -ge 30 ]; then
      echo "The tables of the trunks could not be written into the database of OPENSIPS_DB_URL" >&2; exit 1
    fi
    sleep 2
  done
  # Before any call (step 6b, second review n°4 and n°10): the minutes reserved for the calls a crash lost (one that
  # was ringing then is in no row of `dialog`) are released, the emergency calls OpenSIPS restores end within 2 h at
  # most (their phone is never asked whether it is still there), and what CDRs could not count is counted. A failure
  # only leaves the reservations to their expiry: OpenSIPS starts all the same.
  PGOPTIONS="-c client_min_messages=warning" psql "$OPENSIPS_DB_URL" -v ON_ERROR_STOP=1 -qAt -c "SELECT twake_outbound_restart(7200)" \
    || echo "The calls lost at the last stop could not be cleared from the database of OPENSIPS_DB_URL" >&2
  # The connections this configuration may open (second review 8b, n°9): DB_MAX_ASYNC_CONNECTIONS for each of the
  # ten SIP processes (twelve with Wazo's socket, step 11a), about one more each, and some 20 for the rest (the other
  # processes, the Gateway's pool). Said when the database takes fewer (max_connections): past it, reads fail at the
  # busiest moments. OpenSIPS starts.
  max_connections=$(psql "$OPENSIPS_DB_URL" -qAt -c "SHOW max_connections" 2>/dev/null) || max_connections=""
  sip_processes=$((10 + 2 * WAZO_ON + 2 * WAZO_LINES_ON))
  needed=$((sip_processes * (DB_MAX_ASYNC_CONNECTIONS + 1) + 20))
  case "$max_connections" in
    '' | *[!0-9]*) ;;
    *)
      if [ "$max_connections" -lt "$needed" ]; then
        echo "WARNING: DB_MAX_ASYNC_CONNECTIONS=$DB_MAX_ASYNC_CONNECTIONS may open about $needed connections to the database, which takes $max_connections (max_connections): lower it, or raise max_connections" >&2
      fi
      ;;
  esac
fi
"$OPENSIPS_BIN" -C -f "$CFG_OUT"
exec "$OPENSIPS_BIN" -F -m "$OPENSIPS_SHM_MB" -f "$CFG_OUT" "$@"
