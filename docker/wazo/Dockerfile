# The files the official images of Wazo need for TwakePhone, for a deployment that cannot mount this directory
# (Kubernetes): run before them with a volume on /twake, it writes the files there with the passwords of the deployment
# (init.sh). db-init.sh, among them, is then run in the image of Wazo's database.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
COPY asterisk /wazo/asterisk
COPY config /wazo/config
COPY bootstrap.py sysconfd.py healthcheck.py init.sh db-init.sh /wazo/
ENTRYPOINT ["/wazo/init.sh"]
CMD ["/twake"]
