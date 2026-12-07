#!/bin/bash
# Switch the Mini to the Downbeat rig startup (DownbeatMix/startup/Rig Startup.command).
# The old AudioRigStartup-dLive login item / launch agent is turned off (moved aside, not deleted)
# so the two never run together. Report: DownbeatMix/logs/startup-install.txt
defaults write -g ApplePersistenceIgnoreState -bool true
defaults write org.devcore.mixingstation.pc ApplePersistenceIgnoreState -bool true
REPORT="$HOME/DownbeatMix/logs/startup-install.txt"
exec > >(tee "$REPORT") 2>&1
echo "Install rig startup  $(date)"
DIR="$HOME/DownbeatMix/startup"
chmod +x "$DIR/Rig Startup.command"
AGENTS="$HOME/Library/LaunchAgents"; mkdir -p "$AGENTS" "$HOME/DownbeatMix/disabled"

# Old launch agent(s) that open AudioRigStartup-dLive.
for f in "$AGENTS"/*.plist; do
  [ -f "$f" ] || continue
  if grep -q "AudioRigStartup" "$f" || [ "$(basename "$f")" = "com.downbeat.audiorigstartup.plist" ]; then
    launchctl bootout "gui/$(id -u)" "$f" 2>/dev/null
    mv "$f" "$HOME/DownbeatMix/disabled/" && echo "  turned off launch agent $(basename "$f") (moved to DownbeatMix/disabled)"
  fi
done

# Old login items (System Settings > General > Login Items).
ITEMS=$(osascript -e 'tell application "System Events" to get the name of every login item' 2>&1)
echo "  login items before: $ITEMS"
for name in $(echo "$ITEMS" | tr ',' '\n' | sed 's/^ *//' | grep -i "AudioRigStartup" | tr ' ' '#'); do
  n=$(echo "$name" | tr '#' ' ')
  osascript -e "tell application \"System Events\" to delete login item \"$n\"" && echo "  removed login item: $n"
done
echo "  login items after: $(osascript -e 'tell application "System Events" to get the name of every login item' 2>&1)"

# New startup: open the script in Terminal at login.
cat > "$AGENTS/com.downbeat.rigstartup.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.downbeat.rigstartup</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/open</string><string>-a</string><string>Terminal</string><string>$DIR/Rig Startup.command</string>
  </array>
  <key>RunAtLoad</key><true/>
</dict></plist>
PLIST
echo "  installed launch agent com.downbeat.rigstartup (runs at next login)"
echo "  tools: cliclick $([ -x /opt/homebrew/bin/cliclick ] && echo ok || echo MISSING), SwitchAudioSource $([ -x /opt/homebrew/bin/SwitchAudioSource ] && echo ok || echo MISSING)"
echo "  dLive Director: $(ls -d "/Applications/dLive Director"*.app 2>/dev/null | sort -V | tail -n 1)"
echo "  Logic Pro: $(ls -d "/Applications/Logic Pro"*.app 2>/dev/null | head -1)"
echo "done"
