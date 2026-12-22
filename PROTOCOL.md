# Mix bridge protocol (v1)

How the Downbeat iOS app talks to the rig bridge. One WebSocket per phone, JSON text messages.

- Endpoint: `ws://<mac-mini>:8790/v1/mix`
- Discovery on macOS rigs: Bonjour service `_downbeatmix._tcp` (TXT `rig=<name>`, `addrs=<ipv4>,<ipv4>`). `addrs` lists the rig Mac's IPv4 addresses (0.6.2+). When several rigs answer (the office, where every rack is also on the office network), a phone connects to the rig with an address on its own Wi-Fi subnet, at that address.
- Health: `GET http://<mac-mini>:8790/health`

Indices are zero-based: `ch: 0` is channel 1, `bus: 0` is Stereo Mix 1. Levels are dB; `null` means off (-inf); max +10. Pan is -1 (L) to 1 (R). `ch: null` means the bus master.

## Phone → bridge

| type | fields | notes |
| --- | --- | --- |
| `hello` | `personId` (required), `name`, `token`, `bus`, `meters` | Must be first. `token` is the rig token if the rig sets one. Passing `bus` selects it right away. |
| `select` | `bus` | Switch mix. Any allowed bus; taking over someone else's mix is allowed. |
| `set` | `bus`, `ch` (int or null), `field` (`level`/`mute`/`pan`/`gain`/`phantom`), `value`, `seq` | Only after a `snapshot` for that bus. `seq` is echoed on errors. `gain` and `phantom` are channel-wide: see [Gain and phantom power](#gain-and-phantom-power). |
| `meters` | `on` | Turn meter frames on while the Mix screen is visible, off when it isn't. |

## Bridge → phone

| type | fields | notes |
| --- | --- | --- |
| `welcome` | `protocol`, `session`, `rig`, `console`, `buses` | `session` is this phone's id; use it to recognise your own moves in `changed.origin`. `buses` lists the mixes this phone may use (empty while the console is offline), so the app can open on the person's own mix by name. |
| `snapshot` | `bus`, `console`, `capabilities`, `buses`, `channels`, `master`, `sends`, `preamps` | Full state of one mix. Sent on select and again after every console reconnect. Replace local state with it. |
| `changed` | `bus`, `ch`, `field`, `value`, `origin` | `bus` is `null` for `gain`/`phantom` (sent to every phone, whatever mix it is on). `origin` is a session id (another phone) or `console` (desk/A1). Ignore your own session's echo while a finger is on that fader. |
| `layout` | `channels`, `buses` | Names/colors changed on the desk. Merge by `ch` / `bus`. |
| `meters` | `ch` (dB per channel, rounded, null = no signal), `master` | About 10 per second, only if requested. Frames are skipped for phones on slow Wi-Fi. On dLive the scale tops out around +18 (0 dBFS); draw meters from about -60 to +18. |
| `presence` | `bus`, `people` (`[{ session, personId, name }]`) | Everyone currently on this mix, you included. Sent whenever someone joins, switches away or disconnects. Drives "Diego is also on this mix". |
| `console` | `connected`, `name`, `model`, `buses` | Console link up or down. While down, show reconnecting and block faders; a fresh `snapshot` follows reconnect. |
| `error` | `code`, `message`, `seq` | Codes below. |

`capabilities` tells the app what to show: `sendLevel`, `sendMute`, `sendPan`, `busMaster`, `meters`, `names`, `colors`, `gain`, `phantom`. Hide anything that is `false` (for example pan or meters if the console path doesn't support them).

`console.model` (in `welcome`, `snapshot` and `console`) is the console model, `dlive` or `wing`, or `null`. The app uses it to pick the standard Mix groups from Setlists.

`buses[i]` is `{ bus, name, stereo, number, self }`. `bus` is the bridge index used in every other message (it changes when a rig's list changes). `number` is the console's own number for that mix (dLive "Mix 5", Wing "Bus 7"): a stereo mix is one number on both consoles, and if Mixing Station lists stereo mixes as their own group they count from 1 there. Phones show it before the name ("5 MC") so people know which desk mix they are on. Older bridges send no `number`; `self` is in [Buses as sources](#buses-as-sources-wing).

`channels[i]` is `{ ch, kind, number, name, color, link }`. `ch` is the bridge index used in every other message (inputs first, then FX returns). `kind` is `input`, `fx_return` or `ufx_return` (dLive UFX returns, where most show reverbs come back) `aux` (Wing aux inputs, Aux 1–8: usually reverb and playback returns) `bus` (a Wing bus feeding other buses, Bus 1–16, e.g. 13 HALL V: Wing shows put reverbs and delays on buses), or `group` / `st_group` (a dLive group sent to ear mixes, e.g. a horns group; `st_group` only when the console numbers stereo groups separately); `number` is the one-based number people see on the console for that kind, so input 5 and FX return 5 are different channels. Groups are saved by `kind` and `number`, never by `ch`. Older bridges send no `kind`/`number`: treat that as `input` and `ch + 1`. `link` is the `ch` of the other half of a linked stereo input pair ("Keys L"/"Keys R"), else `null`; both halves point at each other, and phones show the pair as one strip that moves both sends together. Older bridges send no `link`. A `layout` message carries `link` for every channel whose pairing changed (a rename can make or break a pair). `meters.ch` follows the same `ch` order.

`channels[i].color` is one of `red, green, yellow, blue, purple, lightblue, white, orange, pink` or `null` (no color assigned yet: show neutral rows, never invent a color).

## Error codes

`not_signed_in`, `unauthorized`, `bad_json`, `bad_message`, `bus_not_allowed`, `not_ready` (no snapshot yet for that bus), `console_offline`, `bad_field`, `bad_channel`, `bad_value`, `unsupported`, `write_failed`.

## Guarantees

- Phones change monitor-mix parameters: per-input sends (level, mute, pan) and the bus master. The one exception is a channel's gain and phantom power (below), which the app keeps locked until someone unlocks that one channel. No EQ, dynamics, FX, routing, scenes or main LR.
- Writes are refused until the phone has a snapshot taken while the console was connected (read before write).
- Rapid fader moves are merged per parameter (latest value wins, at most ~25 updates/s per fader) and the console never receives more than `maxWritesPerSecond`.
- If the console drops, queued writes are thrown away, never replayed after reconnect.
- Every write that reaches the console is logged to `logs/mix-changes.jsonl` with who made it.

### Buses as sources (Wing)

On a Wing every bus can also feed other buses, so each bus is listed twice: as a mix in `buses` and as a source channel of kind `bus` in `channels`. A bus entry carries `self`: the `ch` of its own source channel. Phones hide that channel while that mix is selected; the bridge refuses a send from a mix into itself. dLive rigs have no `bus` channels and no `self`.

### Groups as sources (dLive)

Some shows feed the ears from a console group (horns, BGVs, BGM) instead of from the channels. From 0.6.0 the bridge lists every group that feeds mixes (Mixing Station says so, or the console sent the group's send levels) as a channel of kind `group` ("Grp 3"), or `st_group` ("St Grp 1") when stereo groups are their own type. They come after every other channel, have no gain, and their send into a mix works like any other channel's. Older bridges send none, so a show that used groups had sound in the ears with no fader on the phone.

### Gain and phantom power

Gain belongs to the channel, not to one mix: changing it changes that input in every ear mix, front of house and the recording. Phones therefore never show it by default. In the app it sits in the channel sheet behind an "Adjust gain" switch that unlocks only that channel and locks again when the sheet closes. Phantom power needs a 5-second press and hold.

- `channels[i].preamp` is `null` (no gain for this channel) or `{ source, min, max, step, phantom }`. `source` is `headamp` (the input's preamp gain) or `trim` (channel trim, for channels fed from a card or network with no headamp, e.g. Pink's vocals on card C). `min`/`max` are dB; `step` is the slider step. `phantom` says whether this channel has 48V to switch. A `layout` message carries `preamp` when it changes (the A1 repatched the source).
- `snapshot.preamps` is `[{ ch, gain, phantom }]` for every channel with a `preamp`: `gain` in dB, `phantom` true/false, or `null` when the channel has no 48V.
- Set with `{ type: 'set', ch, field: 'gain', value: <dB> }` or `{ ..., field: 'phantom', value: true|false }`. `bus` is ignored, but the phone must have a snapshot. Gain is clamped to `min`..`max`. Phantom on a channel without it is refused with `unsupported`. Linked stereo pairs: the app sets both halves.
- Every phone gets the `changed` (`bus: null`), and every write is logged like any other.
- Older bridges send no `preamp`/`preamps` and `capabilities.gain` is missing: hide the gain section.
- Mixing Station paths: `ch.N.headamp.gain`, `ch.N.headamp.+48v`, `ch.N.preamp.trim` (confirmed on the Pink Wing). dLive is expected to use the same paths; until confirmed on Green, a dLive channel without them simply shows no gain.

## Comms (talkback written out live)

A second endpoint on the same bridge: `ws://<mac-mini>:8790/v1/comms`. Same discovery, same rig token. It carries a running log of what is said on the console inputs the rig is transcribing (mainly the MD's talkback), for production people. Bridges before 0.7.0 refuse the path (HTTP 400): the app then says Comms is not reachable on that rig. Mix is unaffected either way.

The words come from a speech engine on the rig's Mac ([Coms Log](https://github.com/connorduckett/coms-log), local Whisper, no cloud). The bridge never touches audio: it tells the engine which Dante inputs to listen to and relays its lines. A channel is always picked by its console number and named and colored by the console. Which Dante Virtual Soundcard input carries it comes from the console's own Dante output patch where the bridge can read it (dLive, 0.8.1+), and then from how this Mac's Dante Virtual Soundcard is subscribed in Dante Controller (0.8.3+); where either can't be read, channel N is taken to arrive as N.

### Device → bridge

| type | fields | notes |
| --- | --- | --- |
| `hello` | `personId` (required), `name`, `token`, and for Users (0.10.0+) `ids`, `event`, `banner`, `bannerRev` | Must be first. `ids`: other ids the same person goes by. `event`: the event on screen. `banner`: whether this device's Comms banner is on; a device that leaves it out can't be switched. `bannerRev`: the `rev` of the last `banner` it applied for this event. |
| `channels.set` | `inputs` (console input numbers) | The whole selection, for everyone on the rig. Anyone may send it. Unknown numbers are ignored; more than `maxChannels` is refused (`too_many`); refused with `console_offline` while the console is not connected. Saved on the rig (`comms.json` next to `config.json`). |
| `note` | `text` | A typed line (up to 280 characters). Everyone gets it as a `line` of kind `note`. |
| `megaphone.set` | `on`, `input` (console input number, with `on: true`) | The megaphone (0.8.0+): push one input and the sender's typed notes to every device. One at a time: refused with `megaphone_taken` while someone else holds it. `on: false` turns it off, from anyone. An input that is not being written out is switched on (`too_many` if there is no room). |
| `banner.set` | `on` | The person used their own banner switch (0.10.0+). It wins over an earlier `users.set`. |
| `users.watch` | `event` | Get `users` for this event now and whenever it changes (0.10.0+). |
| `users.set` | `event`, `people` + `on`, `mics` (channel ids) | Turn people's banners on or off, and/or choose the mics those banners show, for one event (0.10.0+). Anyone may send it. People who aren't connected get it when they join. |

### Bridge → device

| type | fields | notes |
| --- | --- | --- |
| `welcome` | `protocol`, `bridgeVersion`, `session`, `rig`, `engine`, `maxChannels`, `inputs`, `channels`, `groups`, `lines` | `lines` is the recent log (up to 200). Replace local state with it; a reconnect gets a fresh one. |
| `channels` | `inputs`, `channels`, `groups` | The selection changed, a channel was renamed on the desk, or the console came or went. |
| `line` | `line`, `session` | One new line. `session` is the sender's session for a typed note (so a device can skip alerting on its own note). |
| `talking` | `channels` (channel ids) | Inputs with someone talking right now; the line follows when they stop. |
| `engine` | `engine` | The speech engine's state changed. |
| `megaphone` | `megaphone` | The megaphone was turned on or off. `{ session, by, input }` or `null`. |
| `banner` | `event`, `on`, `mics`, `rev` | This person's banner was set for this event (0.10.0+). Sent on a change and after `hello`. |
| `users` | `event`, `mics`, `users` | `users[i]` is `{ ids, name, connected, canSwitch, on }` (0.10.0+). |
| `error` | `code`, `message` | `not_signed_in`, `unauthorized`, `bad_json`, `bad_message`, `too_many`, `console_offline`, `megaphone_taken`. |

- `inputs[i]` is `{ ch, name, color }`: a console input a device may switch on. `ch` is the one-based console input number (not the zero-based Mix index). Only inputs 1 to 64 are offered (Dante Virtual Soundcard carries 64 at 48 kHz). Empty while the console is offline.
- `channels[i]` is `{ id, name, color, error }`: an input being transcribed. `id` is the console input number as a string. `error` is the engine's problem with that input (for example `no audio yet`) or `null`.
- `groups` is reserved (always `[]` today).
- `welcome.features` lists what this bridge supports beyond 0.7.0 (`megaphone`, `watch`, `users`); `welcome.megaphone` is the current one or `null`.
- The megaphone: while it is on, `line`s from its `input` and typed notes from its holder carry `push: true`. A device shows a pushed line whatever the person chose to see (the app shows it over the chart reader even with the banner off). It ends when its holder's connection closes, when anyone sends `megaphone.set` with `on: false`, or when its input is switched off.
- Users: settings are per event (the last 12 are kept in `comms.json`). Ids are compared without dashes and in lower case. On `hello`, if `bannerRev` is the current `rev` but `banner` differs, the person changed it while away and their choice is kept; otherwise the rig's setting is sent.
- `line` is `{ id, ch, ts, dur, text, kind, author }`. `id` counts up on the bridge. `ch` is a channel `id`, or `note` for a typed line. `ts` is Unix seconds. `kind` is `voice` or `note`; `author` is set on notes.
- `engine` is `{ state, message }` with `state` `ready`, `starting` (loading the speech model) or `failed` (`message` says why: Coms Log is not running, Dante Virtual Soundcard was not found, …).

Lines appear when the person stops talking (the engine transcribes a whole utterance, up to 20 seconds). A line from an input that has been switched off is dropped. The log is kept in memory on the bridge (500 lines) and by Coms Log on the Mac (30 days, per day).

### The Apple Watch (plain HTTP, from 0.9.0)

watchOS does not let an ordinary app hold a WebSocket open, so the watch uses two plain HTTP requests on the same port. The welcome's `features` lists `watch` on bridges that have them. Send the rig token in the `x-rig-token` header when the rig has one (otherwise 401).

- `GET /v1/comms/feed?after=<line id>&wait=<seconds>` returns `{ rig, engine, channels: [{ id, name, color }], megaphone, lines, latest }`. Without `after` it returns the last 30 lines. With `after`, only newer lines (up to 50); when there are none, the request is held up to `wait` seconds (at most 25) and answered as soon as a line arrives, or empty when the wait runs out. Ask again with `after=latest`.
- `POST /v1/comms/note` with `{ personId, name, text }` adds a typed note to the log, the same as a device's `note` (text trimmed, at most 280 characters). Every device gets it as a `line` with `kind: "note"`, `author` and `from: "watch"`. Answers `{ ok: true, line }`, or 400 when there is no person or no text.
