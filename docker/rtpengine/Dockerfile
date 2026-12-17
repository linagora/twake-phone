# rtpengine (Sipwise, GPLv3) from the Ubuntu 24.04 packages, in user-space mode (--table=-1), on purpose, in production too:
# kernel forwarding (xt_RTPENGINE) is an infrastructure decision not taken (docker/README.md).
FROM ubuntu:24.04@sha256:b70dd3c4c01054b2d52f59986b17a9b070612a0a8eee1bc8a8dde885bd120e18
# The pinned base lags Ubuntu's security fixes (shadow login/passwd...): upgrade it.
RUN apt-get -o Acquire::Retries=5 -y update -qq && apt-get -o Acquire::Retries=5 -y upgrade && apt-get -o Acquire::Retries=5 -y install --no-install-recommends rtpengine \
    && apt-get clean && rm -rf /var/lib/apt/lists/*
COPY entrypoint.sh /usr/local/bin/twakephone-rtpengine
ENTRYPOINT ["/usr/local/bin/twakephone-rtpengine"]
