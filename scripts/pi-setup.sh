#!/bin/sh
# Run as the Pi login user, from this checkout. No sudo, downloads, or hidden updates.
set -eu
umask 077
cd "$(dirname "$0")/.."
base=$(pwd -P)
python=${PYTHON:-$(command -v python3)}
units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
state=${EMIN_HOME:-$HOME/.emin}
case "$base:$state:$python" in
    *[!a-zA-Z0-9_./:-]*) echo 'Use plain absolute paths without spaces or special characters' >&2; exit 1 ;;
esac
for item in "$base" "$state" "$python"; do
  case "$item" in /*) ;; *) echo 'Absolute paths required' >&2; exit 1 ;; esac
done
export EMIN_HOME=$state
"$python" -c 'import sqlite3, sys; assert sys.version_info >= (3,10), "Python 3.10+ required"'
"$python" -m emin init
mkdir -p "$units"
unit() {
    target="$units/$1.service"
    cat >"$target" <<EOF
[Unit]
Description=Agent Emin $2
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$base
Environment=EMIN_HOME=$state
ExecStart=$python -m emin $2
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
NoNewPrivileges=yes
UMask=0077

[Install]
WantedBy=default.target
EOF
}
unit emin serve
unit emin-whatsapp whatsapp
if [ "${1:-}" = "--render-only" ]; then exit 0; fi
systemctl --user daemon-reload
systemctl --user enable emin.service
systemctl --user restart emin.service
echo 'Run python3 -m emin chat. WhatsApp is a separate opt-in service.'
