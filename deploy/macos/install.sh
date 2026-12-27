#!/bin/sh
# Install (or "uninstall") the relay on macOS. Run as the desktop user from a cloned repo.
# A plain LaunchAgent cannot read Chrome's data (TCC), so the agent starts the relay over SSH to 127.0.0.1.
set -eu
die() { echo "$1" >&2; exit 1; }
[ "$(id -u)" -ne 0 ] || die "run as your desktop user, not root"
[ "$(uname)" = Darwin ] || die "this installer is for macOS"
dir=$(cd "$(dirname "$0")/../.." && pwd -P)
node=$(command -v node) || die "node not found on PATH"
nl='
'
chrome=${KITETAB_CHROME_DIR:-}
case "$dir$node$HOME$chrome" in *[\"\'\\\&\<\>%]*|*"$nl"*) die "unsupported character in path: $dir, $node, $HOME or $chrome" ;; esac

marker=kitetab-loopback
key="$HOME/.ssh/$marker"
config="$HOME/.config/kitetab"
label=dev.kitepon.kitetab
plist="$HOME/Library/LaunchAgents/$label.plist"
umask 077

# Replace only the marked line of authorized_keys; $1 is the new line, or empty to remove it.
rewrite_keys() {
  auth="$HOME/.ssh/authorized_keys"
  while [ -L "$auth" ]; do
    to=$(readlink "$auth")
    case $to in /*) auth=$to ;; *) auth="$(dirname "$auth")/$to" ;; esac
  done
  tmp=$(mktemp "$auth.XXXXXX")
  if [ -f "$auth" ]; then grep -v " $marker\$" "$auth" > "$tmp" || [ $? -eq 1 ] || { rm -f "$tmp"; die "cannot read $auth"; }; fi
  if [ -s "$tmp" ] && [ -n "$(tail -c 1 "$tmp")" ]; then echo >> "$tmp"; fi
  if [ -n "$1" ]; then printf '%s\n' "$1" >> "$tmp"; fi
  mv "$tmp" "$auth"
}

# Checked before the running agent is stopped; uninstall ignores the variable.
port=${KITETAB_PORT:-}
if [ "${1:-}" != uninstall ] && [ -n "$port" ]; then
  case $port in *[!0123456789]*|??????*) die "bad KITETAB_PORT: $port" ;; esac
  [ "$port" -le 65535 ] || die "bad KITETAB_PORT: $port"
fi

launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true

if [ "${1:-}" = uninstall ]; then
  if [ -e "$HOME/.ssh/authorized_keys" ]; then rewrite_keys ''; fi
  rm -f "$plist" "$key" "$key.pub" "$config/known_hosts"
  echo "uninstalled"
  exit 0
fi

mkdir -p "$HOME/.ssh" "$config" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
[ -f "$key" ] || ssh-keygen -q -t ed25519 -N '' -C "$marker" -f "$key"
pub=$(ssh-keygen -y -f "$key" | cut -d' ' -f1,2)
forced="'$dir/deploy/macos/run-relay.sh' '$node'"
if [ -n "$port" ]; then forced="$forced '$chrome' '$port'"
elif [ -n "$chrome" ]; then forced="$forced '$chrome'"; fi
rewrite_keys "from=\"127.0.0.1,::1\",restrict,command=\"$forced\" $pub $marker"

cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array>
    <string>$node</string>
    <string>$dir/deploy/macos/launch-relay-loopback.mjs</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/kitetab.log</string>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/kitetab.log</string>
</dict></plist>
EOF
# bootout finishes asynchronously, so bootstrap can be refused for a moment.
for i in 1 2 3 4 5; do
  if launchctl bootstrap "gui/$(id -u)" "$plist"; then echo "installed; log: $HOME/Library/Logs/kitetab.log"; exit 0; fi
  sleep 1
done
die "launchctl bootstrap failed"
