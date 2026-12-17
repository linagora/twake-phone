# OpenSIPS 3.6 for TwakePhone: the official image plus the modules the configuration loads and the base package
# does not carry (proto_wss, tls_mgm, tls_openssl, db_postgres, auth and uac_auth, dialplan, httpd, prometheus; package names from OpenSIPS's
# packaging/debian/rules), psql, with which entrypoint.sh creates the tables of the trunks (trunk.sql) before the
# start, and the time zones (TZ, Europe/Paris by default). The configuration is rendered at start by entrypoint.sh.
FROM opensips/opensips:3.6@sha256:413c4e2fd2a8c8e596f77db09bc1d18adb7cf8af61aed84d46ea32cb9c545a6d
COPY opensips.cfg.tpl /etc/opensips/opensips.cfg.tpl
COPY trunk.sql /etc/opensips/trunk.sql
# Every module the template loads must exist in the image, or the build fails here rather than at start
# (proto_udp and proto_tcp are part of the core in 3.x: no .so, their loadmodule is accepted for compatibility). uac_registrant,
# httpd and prometheus are loaded by entrypoint.sh, not in the template: named here.
# The pinned base lags Debian's security fixes (krb5, openssl, libc, zlib...): upgrade it.
RUN apt-get -o Acquire::Retries=5 -y update -qq && apt-get -o Acquire::Retries=5 -y upgrade && apt-get -o Acquire::Retries=5 -y install --no-install-recommends \
      opensips-wss-module opensips-tlsmgm-module opensips-tls-openssl-module opensips-postgres-module opensips-auth-modules opensips-dialplan-module opensips-http-modules opensips-prometheus-module postgresql-client gettext-base openssl tzdata \
    && apt-get clean && rm -rf /var/lib/apt/lists/* \
    # The OpenSIPS TLS packages ship sample CA and user private keys; nothing here uses them (TLS_CERT and TLS_KEY, or a self-signed pair).
    && rm -rf /etc/opensips/tls/rootCA /etc/opensips/tls/user \
    && for m in $(sed -n 's/^loadmodule "\(.*\)\.so"/\1/p' /etc/opensips/opensips.cfg.tpl | grep -v '^proto_\(udp\|tcp\)$') uac_registrant httpd prometheus; do \
         test -f "/usr/lib/x86_64-linux-gnu/opensips/modules/$m.so" || { echo "module $m missing" >&2; exit 1; }; \
       done
# The schema of the tables OpenSIPS and the Gateway share, safe to replay: where PostgreSQL is not the stack's own (a
# cluster), the deployment applies it before the start (`psql -f`); the compose stacks mount it as an init script.
COPY subscriber.sql /etc/opensips/subscriber.sql
COPY entrypoint.sh /usr/local/bin/twakephone-opensips
ENTRYPOINT ["/usr/local/bin/twakephone-opensips"]
