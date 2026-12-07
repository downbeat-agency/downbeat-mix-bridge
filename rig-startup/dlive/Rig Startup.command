#!/bin/bash
# Downbeat rig startup (Green). Runs once at login, in Terminal (which already has the
# Accessibility permission the Director clicks need). Replaces AudioRigStartup-dLive.
#
#   1. Mac Wi-Fi off              5. wait for the mixer at 10.0.30.2
#   2. Dante as sound output      6. Director: Pull Settings, Connect, Scenes (guarded clicks)
#   3. house music (HOUSE BGM)    7. Logic Pro (asks before creating a show)
#   4. dLive Director             7. SuperRack SoundGrid
#                                 8. Mixing Station (it auto-connects to the console)
#
# Nothing here can stop with a dialog: each step has a time limit, and a step that fails
# is logged and skipped. Clicks only happen while dLive Director is the front app.
LOG="$HOME/DownbeatMix/logs/rig-startup.log"
mkdir -p "$(dirname "$LOG")"
exec >>"$LOG" 2>&1
log() { echo "$(date '+%F %T') $*"; }
t() { local s=$1; shift; perl -e 'alarm shift; exec @ARGV' "$s" "$@"; }   # run with a time limit
log "=== rig startup (login $(( $(date +%s) - $(sysctl -n kern.boottime | awk -F'[ ,]' '{print $4}') ))s after boot) ==="

# 0. Restarts behave like power cuts: macOS does not reopen last session's apps at login
#    (they would pop up mid-startup and take the screen from Director).
defaults write com.apple.loginwindow TALLogoutSavesState -bool false
# A power cut kills apps mid-run; without this, the next launch stops on "X quit unexpectedly
# while reopening windows. Reopen?" and Mixing Station never starts. Apps start fresh instead.
defaults write -g ApplePersistenceIgnoreState -bool true
defaults write org.devcore.mixingstation.pc ApplePersistenceIgnoreState -bool true
rm -rf "$HOME/Library/Saved Application State/org.devcore.mixingstation.pc.savedState" 2>/dev/null

# 1. Mac Wi-Fi off (phones use the rig's own access points).
t 15 networksetup -setairportpower en1 off && log "1 Wi-Fi off"

# 2. Dante Virtual Soundcard as the Mac's sound output (wait up to 2 min for it to appear).
SAS=/opt/homebrew/bin/SwitchAudioSource
if [ -x "$SAS" ]; then
  for i in $(seq 1 24); do
    "$SAS" -a -t output 2>/dev/null | grep -q "Dante Virtual Soundcard" && break
    sleep 5
  done
  t 10 "$SAS" -s "Dante Virtual Soundcard" -t output >/dev/null 2>&1 && log "2 sound output: Dante Virtual Soundcard" \
    || log "2 SKIPPED: Dante Virtual Soundcard not available"
else
  log "2 SKIPPED: SwitchAudioSource not installed"
fi

# 3. House music: import new songs from iCloud HOUSE BGM into Music, play the playlist.
BGM="$HOME/Library/Mobile Documents/com~apple~CloudDocs/HOUSE BGM"
PLAYLIST="HOUSE BGM"
DONE="$HOME/.house_bgm_imported-$(scutil --get LocalHostName).txt"
touch "$DONE"
t 60 osascript -e "tell application \"Music\" to if not (exists user playlist \"$PLAYLIST\") then make new user playlist with properties {name:\"$PLAYLIST\"}" >/dev/null 2>&1
added=0; failed=0
if [ -d "$BGM" ]; then
  while IFS= read -r -d '' f; do
    grep -qxF "$f" "$DONE" && continue
    if t 60 osascript -e "tell application \"Music\" to duplicate (add (POSIX file \"$f\")) to user playlist \"$PLAYLIST\"" >/dev/null 2>&1; then
      echo "$f" >> "$DONE"; added=$((added+1))
    else
      failed=$((failed+1))   # usually an iCloud file not downloaded yet; tried again next boot
    fi
  done < <(find "$BGM" -maxdepth 1 -type f ! -name '.*' \( -iname '*.mp3' -o -iname '*.m4a' -o -iname '*.wav' -o -iname '*.aif*' \) -print0)
fi
t 30 osascript -e "tell application \"Music\" to play user playlist \"$PLAYLIST\"" >/dev/null 2>&1 \
  && log "3 house music playing ($added new, $failed not ready)" || log "3 SKIPPED: could not play $PLAYLIST"
t 10 osascript -e 'tell application "Music" to close every window' >/dev/null 2>&1

# 4. Newest dLive Director.
DIRECTOR=$(ls -d "/Applications/dLive Director"*.app 2>/dev/null | sort -V | tail -n 1)
if [ -n "$DIRECTOR" ]; then open -a "$DIRECTOR" && log "4 opened $(basename "$DIRECTOR")"; else log "4 SKIPPED: dLive Director not found"; fi

# 5. Wait for the mixer (up to 2 min; a dLive takes a while to boot).
MIXER=no
for i in $(seq 1 24); do ping -c 1 -t 1 10.0.30.2 >/dev/null 2>&1 && { MIXER=yes; break; }; sleep 5; done
[ $MIXER = yes ] && log "5 mixer online at 10.0.30.2" || log "5 mixer NOT answering at 10.0.30.2 after 2 min"

# 6. Director clicks (same positions as dLiveClickSequence.sh), only while Director is in front.
CLICK=/opt/homebrew/bin/cliclick
front() { lsappinfo info -only name "$(lsappinfo front)" 2>/dev/null | sed 's/.*="\(.*\)"/\1/'; }
click() { # name x y: bring Director forward and click, up to 5 tries; never click another app
  local try
  for try in 1 2 3 4 5; do
    open -a "$DIRECTOR"; sleep 1.5
    case "$(front)" in
      *dLive*) "$CLICK" m:$2,$3; sleep 1; "$CLICK" c:$2,$3; sleep 1; return 0 ;;
    esac
    log "6 waiting: '$(front)' is in front before '$1' (try $try)"; sleep 3
  done
  log "6 STOPPED before '$1': Director would not stay in front"; return 1
}
director_sequence() {
  click Main 388 765 && click System 257 79 && click Mixer 179 519 && click "Pull Settings" 234 742 && click Connect 122 803 \
  && { sleep 15; click Main 388 765; } && click Scenes 1385 528 \
  && { open -a "$DIRECTOR"; sleep 1.5; case "$(front)" in *dLive*) "$CLICK" kp:return; return 0 ;; *) return 1 ;; esac; }
}
if [ $MIXER = yes ] && [ -n "$DIRECTOR" ] && [ -x "$CLICK" ]; then
  sleep 10   # let Director finish drawing
  if director_sequence; then log "6 Director: pulled settings, connected, Scenes"
  else log "6 retrying the whole Director sequence in 20 s"; sleep 20
       director_sequence && log "6 Director: pulled settings, connected, Scenes (second try)" || log "6 FAILED: Director sequence did not complete"
  fi
else
  log "6 SKIPPED: Director clicks (mixer=$MIXER, director=${DIRECTOR:+yes}, cliclick=$([ -x "$CLICK" ] && echo yes || echo no))"
fi

# 7a. Audio apps macOS used to reopen only by luck (not after a power cut): Waves SuperRack
#     SoundGrid. Opened after the clicks so they cannot take the screen mid-sequence.
for b in com.WavesAudio.SuperRack-SoundGrid; do
  open -g -b "$b" 2>/dev/null && log "7 opened $b" || log "7 SKIPPED: $b not installed"
done
sleep 5

# 7. Logic Pro for recording (after Dante is up and the clicks are done).
# If today's show is already on the Desktop (anything starting with today's date, e.g.
# "YYYY.MM.DD Band Name", loose or inside a folder), Logic opens it without asking: a restart or
# power cut during the gig reopens the same project. Otherwise nothing is created on its own: a
# dialog asks "Do you want to create a new session?". "Create Session" copies the
# "Downbeat Master Show 2026" template to "YYYY.MM.DD Show" on the Desktop and opens it (the
# template itself is never opened, so recordings never land in it). "No", or no answer within
# 2 minutes, creates nothing and leaves Logic closed. The question runs in the background, so
# Mixing Station (step 8) starts without waiting for it.
TEMPLATE="$HOME/Music/Audio Music Apps/Project Templates/Downbeat Master Show 2026.logicx"
DAY="$(date +%Y.%m.%d)"
TODAY="$(find "$HOME/Desktop" -maxdepth 2 -name "$DAY*.logicx" 2>/dev/null | head -1)"
if [ -n "$TODAY" ]; then
  open -b com.apple.logic10 "$TODAY" && log "7 opened Logic Pro: today's show ($(basename "$TODAY"))"
else
  (
    trap '' HUP   # keep asking after this script ends and its Terminal window closes
    ANSWER="$(t 150 osascript -e 'display dialog "Do you want to create a new session?" & return & return & "This makes today'"'"'s show (" & (do shell script "date +%Y.%m.%d") & " Show) from the Downbeat Master Show template and opens it in Logic." with title "Downbeat rig startup" buttons {"No", "Create Session"} default button "No" giving up after 120' 2>/dev/null)"
    if echo "$ANSWER" | grep -q "button returned:Create Session"; then
      NEW="$HOME/Desktop/$DAY Show.logicx"
      if [ ! -e "$TEMPLATE" ]; then
        log "7 Create Session chosen, but the template is not at $TEMPLATE; nothing created"
      elif [ -e "$NEW" ] || cp -R "$TEMPLATE" "$NEW"; then
        open -b com.apple.logic10 "$NEW" && log "7 Create Session: opened Logic Pro with new show ($DAY Show)"
      else
        log "7 Create Session chosen, but copying the template failed; nothing created"
      fi
    elif echo "$ANSWER" | grep -q "gave up:true"; then
      log "7 no answer to 'create a new session?' in 2 min: no show created, Logic not opened"
    elif echo "$ANSWER" | grep -q "button returned:No"; then
      log "7 'create a new session?' answered No: no show created, Logic not opened"
    else
      log "7 the 'create a new session?' dialog did not appear ($ANSWER); no show created, Logic not opened"
    fi
  ) &
  log "7 no show for today on the Desktop: asking whether to create a new session"
fi

# 8. Mixing Station (also a login item). It auto-connects to the console. If its API is not
#    answering after 60 s, or not connected to the console, force-quit it and open it again;
#    up to 3 starts. After a power cut it always sticks on "Connection lost" (it started before
#    the console finished booting), so the first start only gets 20 s: Director is connected by
#    now, so the console is up and a fresh start connects in about 10 s. Later starts get 2 min.
#    The phone bridge reconnects on its own once the API answers.
ms_state() { curl -s -m 2 http://127.0.0.1:8091/app/state; }
for start in 1 2 3; do
  open -g -a "Mixing Station" && log "8 Mixing Station open (start $start)"
  answered=0; connected=0
  tries=24; [ "$start" = 1 ] && tries=4   # 5 s each: 20 s on the first start, 2 min after
  for i in $(seq 1 $tries); do
    st="$(ms_state)"
    [ -n "$st" ] && answered=1
    echo "$st" | grep -q '"topState": *"connected"' && { connected=1; break; }
    [ "$answered" = 0 ] && [ "$i" -ge 12 ] && break   # 60 s with no API: restart it
    sleep 5
  done
  if [ "$connected" = 1 ]; then log "8 Mixing Station connected to the console"; break; fi
  # Running but stuck (e.g. it tried while the console was still booting after a power cut):
  # a fresh start connects. On the last start, leave it running; it keeps retrying.
  if [ "$answered" = 1 ] && [ "$start" = 3 ]; then log "8 Mixing Station is running but not connected to the console yet (it keeps retrying)"; break; fi
  if [ "$answered" = 1 ]; then log "8 Mixing Station running but not connected to the console; force-quitting and starting again"
  else log "8 Mixing Station not answering; force-quitting and starting again"; fi
  pkill -9 -f "/Mixing Station[^/]*\.app/" 2>/dev/null
  # Its quit prompt runs as a separate process that can keep holding the API port (8091);
  # the next Mixing Station then cannot open the API. Clear anything still on the port.
  lsof -t -nP -iTCP:8091 -sTCP:LISTEN 2>/dev/null | xargs kill -9 2>/dev/null
  # No "Are you sure you want to exit?" prompt (written while Mixing Station is closed).
  sed -i '' 's/"closeConfirm": *true/"closeConfirm": false/' "$HOME/MixingStation/globalSettings.dson" 2>/dev/null
  rm -rf "$HOME/Library/Saved Application State/org.devcore.mixingstation.pc.savedState" 2>/dev/null
  sleep 3
done
log "=== done ==="
exit 0
