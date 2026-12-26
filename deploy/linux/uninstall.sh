#!/bin/sh
# Remove the systemd --user service. The endpoint file is left in place.
set -eu
unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/kitetab.service"
if [ -e "$unit" ]; then
  systemctl --user disable --now kitetab
  rm -f "$unit"
  systemctl --user daemon-reload
fi
echo "uninstalled"
