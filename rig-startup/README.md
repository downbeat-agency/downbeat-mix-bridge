# Rig startup scripts

The master copy of the script each rig Mac Mini runs at login. It lives on each rig at
`~/DownbeatMix/startup/`. **Rigs do not update these from GitHub**: the bridge's self-updater only
replaces `~/DownbeatMix/mix-bridge`, and the release bundle leaves this folder out. After a change
here, copy the script to each rig by hand (or have an agent on the rig make the same edit).

## `dlive/` (from the Green rig, 2026-12-07)

- `Rig Startup.command` runs once at every login, in Terminal (it needs Terminal's Accessibility
  permission for the dLive Director clicks):
  1. Mac Wi-Fi off
  2. Dante Virtual Soundcard as sound output
  3. house music (HOUSE BGM)
  4. newest dLive Director
  5. wait for the mixer at 10.0.30.2
  6. Director: Pull Settings, Connect, Scenes (clicks only while Director is in front)
  7. Waves SuperRack SoundGrid, then Logic Pro: today's show (a project on the Desktop starting
     with today's date) opens without asking; otherwise a dialog asks "Do you want to create a new
     session?" ("No", or no answer in 2 minutes, creates nothing and leaves Logic closed)
  8. Mixing Station, restarted until it connects to the console

  It logs to `~/DownbeatMix/logs/rig-startup.log`.
- `Install Rig Startup.command` (run once per Mac) turns off the old AudioRigStartup-dLive login
  item / launch agent and installs the `com.downbeat.rigstartup` launch agent that opens the
  script at login.

dLive-only: the Director clicks, the mixer address and HOUSE BGM. Wing rigs (e.g. Pink) need their
own version; add it as `wing/` when there is one.

Recent changes:
- 2026-12-07: ProdCom is no longer opened (we don't use it).
- 2026-12-07: Logic asks before creating a show instead of always creating "YYYY.MM.DD Show".
