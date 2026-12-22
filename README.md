# Downbeat mix bridge

Runs on the rig Mac Mini next to Mixing Station desktop. Musicians' phones (Downbeat app) talk to this bridge; the bridge is the only thing that talks to Mixing Station, and Mixing Station is the only thing that talks to the dLive.

```
20 phones (Downbeat app) ──Wi-Fi──▶ mix bridge ──localhost──▶ Mixing Station desktop ──▶ dLive MixRack
```

Plan and decisions: Notion "Mix: iOS personal mix build plan (dLive + Wing)", section "Architecture update: Mac Mini gateway". Phone protocol: [PROTOCOL.md](PROTOCOL.md).

Requirements: Node 22+. No npm packages; nothing to install beyond Node.

## Try it without a console

```bash
cd mix-bridge
npm test                 # unit + integration tests (fake dLive, fake Mixing Station)
npm run load             # 20 simulated musicians for 15 s against a fake dLive
npm run start:fake       # bridge on :8790 with a fake dLive, for building the iOS screens
```

## Mixing Station setup (confirmed on the Green rig Mac Mini, 2026-11-07)

Checked against Mixing Station 3.2.2 with the dLive model in offline mode:

- **API port 8091**, not the default 8080: UniFi Network Server already uses 8080 on the rig Mac Minis. Global settings → API: REST / Websocket → Enable On, Port 8091.
- **Write access needs a Mixing Station login.** Global settings → Permissions → Users → Manage. The built-in `admin` user has "API: Write". Set a password there and put it in `config.json` → `mixingStation.auth`. Without a login, every write comes back "Access Denied" and the bridge refuses fader moves.
- The driver reads the mix list from the console (`/console/mixTargets`), so mix numbering follows each show file. Only monitor mixes (Mix / St Mix) are offered to phones.
- Per-send pan exists only on stereo mixes (range -37..37 on dLive). Mono mixes hide pan.
- Meters work for every input and every mix master.
- Channel colors use dLive's 8 options; Black means "no color" in the app.
- **Groups** that feed ear mixes come last (kinds `group`, `st_group`: "Grp 3", "St Grp 1"), so a horns or BGM group has a fader on phones. The driver takes every channel type named Group/Grp (the Green dLive reports one: "St Group", 6 of them) that Mixing Station says can send to mixes or, when Mixing Station doesn't say (0.6.0 missed the Green rig's groups this way), that sent a send level into a mix during the first sync; the `driver: channel types: …` line says which it found. **Not seen on a rig yet:** at rig prep, check that line lists the dLive groups and that moving a group's send on a phone moves it on the desk. If it says `groups not found` on a show that sends groups to ears, set `mixingStation.groups.type` to the group type number from that line; `groups.enabled: false` hides them.
- **FX returns** come after the inputs (phone `ch` 128 on, numbered FX 1…), so Setlists Mix Groups can hold a Verbs group. The driver finds them by channel type name and logs every Mixing Station channel type when it connects (`driver: channel types: …`). **Not seen on a rig yet:** at rig prep, check that line names the dLive FX returns and that moving an FX return send on a phone moves it on the desk. If the name match misses, set `mixingStation.fxReturns.type` to the right type number; `fxReturns.enabled: false` hides them.

### Live show read (Green rig, 2026-11-07, read-only, about 2 minutes)

Mixing Station was connected to the running dLive at 10.0.30.2 only to read; it had no login, so it could not change anything.

- Real layout: 128 inputs; 4 mono mixes (BandSUB, MON 1-3), then 19 stereo mixes: MC, VOX 2, VOX 3, VOX 4, GUITAR, SAX, TRUMPET, TROMBONE, DRUMS, BASS, KEYS, PERC, and unnamed spares Mix 13-19. Phones get every mix by default: the sub, the wedges, the 12 named IEMs and the spares (23 on the Green rig). A rig can narrow that with `busFilter` in its config (`stereoOnly`, `hideUnnamed`, `includeNames`, `excludeNames`).
- Channel names and colors are set by the A1 and grouped by color (drums blue, band green/red, horns yellow, vocals cyan), matching the locked Edit group design.
- Connecting and syncing took about 4 s. A full subscription delivers ~17,900 values (2.4 MB) over ~5.4 s, so the driver waits for the stream to go quiet before phones get a snapshot.
- Live traffic: ~15 updates/s while someone drags a send (a musician on Mixing Station was mixing during the read). Meters for 128 inputs + 23 mixes at 100 ms are ~19 KB/s into the bridge.
- Meter values run from about -110 (silence) to +5 on this scale (console dbfsOffset 18).
- The Mac Mini reaches the dLive on 10.0.30.10 (vlan0). Mixing Station's own search looked on the wrong interface; connecting by IP worked.

### Live write test (Green rig, 2026-11-07, spare Mix 19 only)

Mix 19 was checked first (named "Mix 19", master at -90 dB), only its input sends were changed, and every value was put back and read back afterwards. Mix 19's master never moved.

- 60 send moves at 25/s (a fast thumb drag): all 60 reached the dLive and came back; final value correct.
- Mute and pan writes on Mix 19 landed and came back.
- A successful write gets no reply from Mixing Station, only the value update; a refused one replies with an error. The driver now treats writes that way (it used to wait for a reply and would have reported every fader move as failed).
- Write access used Mixing Station's built-in `admin` user (no password set yet), signed in by Diego on the Mac Mini.

Still to check: 20 phones through the bridge on a real console (rehearsal).

## Running it for shows (every rig: dLive or Wing)

One bundle for all rigs. Each rig Mac Mini runs Mixing Station desktop (API on port 8091) next to the bridge.

1. Build the bundle: `deploy/make-rig-bundle.sh` → `DownbeatMixBridge.tar.gz`.
2. Copy it to the rig Mac Mini (AirDrop, USB, or Claude), open it in Finder, double-click `install.command`.
3. The installer puts Node 22 in `~/DownbeatMix/node` (no admin password; checksum verified), the bridge in `~/DownbeatMix/mix-bridge`, and a login item (`~/Library/LaunchAgents/com.downbeat.mixbridge.plist`) that starts the bridge and restarts it if it stops. It prints `/health` and the log at the end (also saved to `~/Documents/DownbeatMix-install.log`).
4. First install only: it writes `~/DownbeatMix/config.json` with the Mac's computer name as the rig name and `consoleModel: "auto"` (the bridge reads dLive or Wing from Mixing Station). Edit it for `allowedBuses`, a `sharedToken` (rig code) or the Mixing Station password. Re-running the installer updates the bridge and keeps the config.

Also on each rig:
- Mixing Station must start at login and connect to the console by itself, with the API on 8091 (8080 clashes with UniFi).
- Energy settings → never sleep; turn off automatic macOS updates.
- Phones reach the bridge at `ws://<mac>:8790/v1/mix`. The bridge advertises `_downbeatmix._tcp` over Bonjour with its rig name and its IPv4 addresses (`addrs=`), renewed when they change, so a phone that hears several rigs (the office) picks the one on its own Wi-Fi.
- Health: `curl http://localhost:8790/health` shows rig, console model, connected phones and write counters.

**Updates (no one touches the Mac Minis):** the bridge checks this repo's latest GitHub release every 12 hours (first check 2 minutes after start). If it is newer, and no phone has been connected for 10 minutes, it downloads `DownbeatMixBridge.tar.gz`, checks it against `SHA256SUMS`, swaps it in (the old version stays as `mix-bridge.previous`) and restarts. At gigs there is no internet, so the check just fails quietly; rigs update during the week at the warehouse. `deploy/launcher.js` (what the LaunchAgent runs) restarts the bridge after an update and, if the new version crashes three times within a minute of starting, puts the previous one back; that release is then skipped until a newer one comes out. Turn it off per rig with `"update": { "enabled": false }` in `config.json`.

**Rig status (which rigs run the newest bridge, from anywhere):** after every update check the bridge posts a small check-in to the rig check-in service on Railway: its version, the latest release it saw, the result (up to date, updated, waiting for phones, failed, rolled back, check failed), the console, how many phones were on, and Comms (is the speech engine up, and which channels it writes out). When Comms changes (the engine comes up, channels are chosen) it checks in again about 45 seconds later, at most 6 times an hour. The service writes `rigs/<rig>.json` in the private repo [downbeat-agency/downbeat-rig-status](https://github.com/downbeat-agency/downbeat-rig-status), and a GitHub Action there turns the files into a table on the repo's front page that flags rigs that are behind or haven't checked in for a day. Nothing to set up on a rig and no secret on it; the GitHub token lives only on the Railway service. To turn it off on one rig, set `"status": { "url": null }` in `config.json`.

To publish: bump `version` in `package.json` and merge to main; `.github/workflows/release.yml` runs the tests, builds the bundle and creates release `vX.Y.Z` (skipped if that version is already released). `/health` and the phone's welcome message report the running version.

**Wing:** the Mixing Station API is the same across consoles, but the Wing channel and send layout has not been tested yet. Before a Wing show, check the bridge log's `console:` and `channel types:` lines and move a spare mix from a phone.

Green rig Mac Mini, 2026-11-08: installed, updated itself 0.2.0 → 0.2.1 → 0.2.2 from GitHub, connected to the dLive through Mixing Station. Read check from the Mac: 12 named stereo mixes (MC … PERC), 128 inputs (113 named) and 16 FX returns (FX 1 "W Vx Vrb", FX 2 "WVx Vrb2"); Mixing Station reports FX returns as channel type 3 "FX Return" at index 128. Mixing Station 3.2 sends no console model text, so the model comes from the channel layout.

## Comms (talkback written out live)

From 0.7.0 the bridge also answers on `/v1/comms`: the Downbeat app's Comms screen shows what is said on the talkback channels (mainly the MD), as text. Protocol: [PROTOCOL.md](PROTOCOL.md) → Comms.

```
talkback mics → console → Dante → Dante Virtual Soundcard (this Mac) → Coms Log → mix bridge → phones and iPads
```

The bridge does not listen to audio. [Coms Log](https://github.com/connorduckett/coms-log) (free, MIT, runs Whisper on the Mac, nothing goes to the internet) does, and the bridge drives it over its local web page on `127.0.0.1:8770`: it sets which Dante inputs Coms Log listens to and reads the lines it writes.

From 0.7.1 the bridge installs and runs Coms Log by itself (`src/commsRunner.js`): it downloads our fork's build ([downbeat-agency/coms-log](https://github.com/downbeat-agency/coms-log), release `v0.2.2-downbeat.1`), unpacks it under `~/DownbeatMix/comslog/` only if its SHA-256 matches the one pinned in the bridge, starts it in the background and starts it again if it stops. The first start also downloads the speech model (about 145 MB), so a rig needs internet once (the warehouse). A new engine version ships as a bridge release that changes the pin.

One-time on each rig Mac Mini:

1. **Click Allow when macOS asks for the microphone.** That permission is what lets the engine hear Dante Virtual Soundcard, and only a person at the Mac can give it. (Not seen on a rig yet: the prompt may name "node" or "Coms Log".)
2. In the Downbeat app: an event → Comms → the gear → **Channels**, and switch on the talkback channels (for example MD TB). Anyone can do this, and it applies to everyone on the rig.

From 0.10.0, **Users** (same page) turns each musician's Comms banner on or off for that event and picks the mics it shows, so nobody has to set up their own. It needs an app that has Users; settings are kept on the rig per event.

A copy of Coms Log that someone opened by hand is left alone and used as is. `"comms": { "installEngine": false }` in `config.json` stops the bridge installing its own.

Things to know:

- **Which Dante input carries a channel comes from the console's own patch.** On a dLive the bridge reads the Dante card's output patch (I/O 1) from Mixing Station, so a channel is listed by its console number and name and heard on whatever Dante input it is really sent to (Green sends production talkback, channel 36, on Dante 61). Channels that are not sent to this Mac's 64 Dante inputs are not offered. On a console whose patch the bridge cannot read (Wing today), console input N is taken to be Dante input N. A different Dante card slot: `mixingStation.dante.port` in `config.json` (zero-based output port, default 3 = I/O 1).
- **Which of this Mac's Dante inputs it lands on comes from Dante Controller's routing** (0.8.3+). Dante Controller can move a card channel to a different receive channel on the Mac (Green receives the card's 36, Prod TB, on the Mac's 61). The bridge reads the Mac's Dante Virtual Soundcard subscriptions over the Dante network, read only, at start and every 5 minutes, trying each of the Mac's network interfaces, and listens where each channel really arrives. If it can't read them, it assumes card channel N arrives on the Mac's input N and the status page says so. `comms.danteRouting: false` in `config.json` turns this off. `node scripts/dante-probe.js` prints what it reads.
- The bridge owns Coms Log's channel list. Channels added by hand in Coms Log are replaced by what was chosen in the app; a gate level tuned in Coms Log for an input is kept.
- From 0.10.1 the bridge moves each channel's gate up over steady noise in the mic (and back when it stops), so a line is written when the person stops instead of after 20 seconds. The bridge log says when it does. A gate set by hand in Coms Log is that channel's lowest. `comms.followNoise: false` in `config.json` turns it off.
- If the transcript falls behind or misses quiet talkers, open Coms Log on the Mac and adjust that channel's **Gate**, or pick another speech model there (or set `comms.model` in `config.json`).
- `curl http://localhost:8790/health` shows `comms.runner` (`installing`, `running`, `external` for a hand-run copy, or why it is waiting) and `comms.engine` (`ready`, or why not: "Coms Log is not running on the rig's Mac", "Dante Virtual Soundcard was not found…") and any per-input problem such as `no audio yet`.
- `config.json` → `"comms": { "enabled": false }` turns the endpoint off on a rig. Other keys: `engineUrl`, `device` (text matched against the audio device name), `maxChannels` (8), `maxInput` (64), `gateDb` (-45).
- **Not seen on a rig yet:** everything above is tested against a pretend Coms Log and a pretend console. At the first rig, check `/health`, that macOS asked for the microphone, and that a spoken line on the MD talkback shows up in the app.

`npm run start:fake` also runs a pretend speech engine, so the app's Comms screen can be tried against this bridge with no rig.

## Layout

| Path | What |
| --- | --- |
| `src/bridge.js` | Sessions, bus scope, read-before-write, write merging and pacing, meters fan-out |
| `src/wsServer.js` | Zero-dependency WebSocket server |
| `src/comms.js` | Comms: devices on `/v1/comms`, the chosen inputs, the running log |
| `src/commsEngine.js` | Drives Coms Log on this Mac (which Dante inputs to hear) and reads its lines; also a pretend engine |
| `src/commsRunner.js` | Installs the pinned Coms Log build and keeps it running |
| `src/drivers/mixingStation.js` | Talks to Mixing Station's local API (paths confirmed on the Green rig) |
| `src/drivers/fakeDlive.js` | Pretend dLive for development, tests and load tests |
| `scripts/ms-probe.js` | Dumps Mixing Station API state (`--port 8091`) |
| `scripts/load-test.js` | 20-phone load test |
| `scripts/mix-logger.js` | Read-only show logger: records every IEM send change and flags drops to -inf, mutes, and scene-recall-like bursts |
| `deploy/` | macOS LaunchAgent |

## Not done yet

- Downbeat sign-in check (today: per-rig shared token; next: verify the Downbeat login token).
- Assigning each musician's bus from Event Hub (today: the phone sends the bus).
- Load test against the real console (Mixing Station paths are confirmed; see above).
- iOS Mix screens: built (downbeat-official PR #701). Standard groups come from Setlists → Mix Groups per console model (`mixingStation.consoleModel`, default `dlive`).
