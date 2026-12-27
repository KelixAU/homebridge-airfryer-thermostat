# homebridge-airfryer-thermostat

Shows each basket of a Xiaomi double-stack air fryer as a HomeKit thermostat, so the top and bottom cooking temperature can be set from the Home app or Siri.

Written for the **Xiaomi Smart Double Stack Air Fryer 12L** (`xiaomi.fryer.jl12`) on a local network, using the device token that `homebridge-miot` already has. Nothing goes through Xiaomi's cloud, and the existing `homebridge-miot` setup is left alone.

## What you get

Per basket, one accessory with two controls:

| Control | What it does |
| --- | --- |
| **Thermostat** (the tile) | Shows the basket's set temperature and lets you change it. |
| **Cook valve** (inside the tile) | One control per drawer: open it to start that drawer with the settings already on the fryer, close it to cancel. The duration is chosen in the accessory's settings, and the remaining time shows on the tile while it cooks. Apple Home only offers 5 to 60 minutes there. |

The older style is still there behind `"startControl": "switch"`: a Start switch plus a brightness slider where **1% = 1 minute**.

The thermostat's *current* temperature is the same as its *set* temperature, because the fryer has no live temperature sensor. When the basket is cooking the tile reads "Heating"; when it is idle it reads "Off". The thermostat never turns the fryer on or off: power stays on the existing **Power** switch from `homebridge-miot`, and the time-left sensors there are untouched.

## What it will not do

- **Starting is a real switch.** The Start switch fires the fryer's own start action for that drawer, so a stray tap or Siri can heat it with nobody there. It is per drawer: switching the top one off cancels the top basket only. Turning a temperature or a time never starts anything.
- **It is not a safety device.** Do not rely on it to stop anything.
- **No live temperature.** The fryer does not report the heat inside either basket.

## Requirements

- Homebridge 1.6 or newer (tested against the Homebridge 2 plugin API), Node 18 or newer.
- The air fryer already added to `homebridge-miot`, with its IP and token in that platform's config. This plugin reads them from there, so the token is never copied anywhere else.

## Install

### 1. On the Mac, unzip and push to GitHub

Create an empty repository called `homebridge-airfryer-thermostat` on GitHub first (no README, no licence), then:

```
cd ~/Downloads
unzip -o homebridge-airfryer-thermostat-0.1.5.zip -d airfryer
cd airfryer/homebridge-airfryer-thermostat
git init
git add -A
git commit -m "Air fryer thermostats 0.1.5"
git branch -M main
git remote add origin https://github.com/KelixAU/homebridge-airfryer-thermostat.git
git push -u origin main
```

### 2. On the Pi, install it

Homebridge UI, Terminal:

```
rm -rf /var/lib/homebridge/node_modules/homebridge-airfryer-thermostat
npm --prefix /var/lib/homebridge install github:KelixAU/homebridge-airfryer-thermostat#main --prefer-online
```

### 3. Add the config

Homebridge UI, Config tab, inside the `platforms` array:

```json
{
  "platform": "AirFryerThermostat",
  "name": "Air Fryer Thermostats",
  "fryers": [
    {
      "name": "Air Fryer",
      "ip": "192.168.4.29",
      "allowWrites": false
    }
  ]
}
```

Then Restart. Two new tiles appear, `Air Fryer Top` and `Air Fryer Bottom`, in the default room until you move them.

## First run: look, don't touch

`allowWrites` starts at `false`, so the thermostats show the fryer's set temperatures and refuse any change from Home. Check that:

- each tile shows the temperature the Xiaomi app has for that basket;
- opening a tile shows a **time** row with the minutes the app has;
- a change in the Home app snaps back and the log says `not writing ...`.

When that all looks right, set `"allowWrites": true`, Restart, and try one change while the fryer is idle: set the top temperature in Home and watch the Homebridge log. A line like this means the fryer took it:

```
[Air Fryer] Top: setting the target temperature to 195°C.
```

If instead the fryer refuses, the log shows its error code and Home snaps back to the old value. Nothing is left half-applied.

## Config

| Key | Default | Meaning |
| --- | --- | --- |
| `name` | `Air Fryer Thermostats` | Platform name, shown in the log. |
| `fryers` | one entry | One object per air fryer. |
| `fryers[].name` | `Air Fryer` | Used in the tile names. |
| `fryers[].ip` | from `homebridge-miot` | Optional. An ip here wins over the one in `homebridge-miot`, which is useful when the fryer has moved. |
| `fryers[].token` | from `homebridge-miot` | Only needed if you are not using `homebridge-miot`. |
| `fryers[].topName` / `bottomName` | `Air Fryer Top` / `Air Fryer Bottom` | Tile names. |
| `fryers[].minTemp` / `maxTemp` | `40` / `230` | The range the tile offers. Xiaomi lists 40-230°C for this model. |
| `fryers[].step` | `5` | Temperature steps, matching the app. |
| `fryers[].maxMinutes` | `60` | Longest time the slider can set, up to 100. |
| `fryers[].pollIntervalSeconds` | `30` | How often the fryer is read. |
| `fryers[].allowWrites` | `false` | `true` lets Home change the temperatures and times. |
| `fryers[].showTimers` | `true` | Set to `false` to leave the time row out. |
| `fryers[].showStart` | `true` | With `startControl: "switch"`, set to `false` to leave the Start switch out. |
| `fryers[].startControl` | `"valve"` | `"valve"` gives the cook valve per drawer; `"switch"` gives the Start switch plus the brightness time slider. |

## The timer control, and why it looks like that

HomeKit has no plain "set a number of minutes" control. The default is a **Valve** per drawer, because it is the only native control that carries a duration and a start/stop:

- **Open** the valve to start that drawer, **close** it to cancel. The valve's state follows the drawer's real cooking state, so it also shows a cook that was started on the fryer.
- **Duration** is set from the accessory's settings screen, not the tile. Apple Home's choices are fixed at 5, 10, 15 ... up to 60 minutes and it ignores anything longer an accessory declares, so shorter than 5 minutes or longer than an hour has to be set in the Xiaomi app.
- **Remaining time** is shown on the tile while that drawer cooks.

If you would rather have the plain switch and slider back, set `"startControl": "switch"`.

## How it talks to the fryer

Local UDP on port 54321, the same miIO/miot protocol `homebridge-miot` uses, with `get_properties` and `set_properties`:

| Reading | Service / property |
| --- | --- |
| Top set temperature | siid 6, piid 6 (read/write, 0-300°C in the spec) |
| Bottom set temperature | siid 7, piid 6 |
| Top set time | siid 6, piid 4 (minutes) |
| Bottom set time | siid 7, piid 4 (the spec says hours here, which is almost certainly a typo: it is treated as minutes) |
| Basket status | siid 6 / 7, piid 2 |
| Start / cancel a drawer | actions siid 6 aiid 1 (start) and aiid 2 (cancel); siid 7 for the lower drawer |
| Time left | siid 6 / 7, piid 5 (minutes) |
| Overall status | siid 2, piid 26 |

Spec: <https://miot-spec.org/miot-spec-v2/instance?type=urn:miot-spec-v2:device:air-fryer:0000A0A4:xiaomi-jl12:1:0000D043>

## If the fryer does not answer

The fryer can come back on a different address after a router restart or a DHCP shuffle. The device is matched by name or model, so an `ip` in the plugin config that no longer matches `homebridge-miot` is used as the address, not treated as an error. The plugin notices a run of failed polls and broadcasts the miIO hello packet, matching the reply by device id, so it keeps working even when the address in the config is stale. When that happens it logs the address it found:

```
[Air Fryer] found at 192.168.4.44, not 192.168.4.29. Using it until the next restart; update the ip in the config and give the fryer a fixed address in the router.
```

To see exactly what the network is doing, run this on the Homebridge machine:

```
node /var/lib/homebridge/node_modules/homebridge-airfryer-thermostat/scripts/diagnose.js
```

It prints the address from the config, whether that address answers a hello, which miIO devices answer a broadcast, and whether an authenticated read works. It never prints the token.

## Troubleshooting

**"no answer from 192.168.4.x"** in the log. Xiaomi fryers drop off Wi-Fi when they sit idle, so the plugin warns once and keeps trying. The values stay at the last reading. If it happens constantly, give the fryer a fixed IP in the router, or raise `pollIntervalSeconds`.

**A change snaps straight back.** Either `allowWrites` is still `false`, or the fryer refused the write. The log line says which, and a refusal comes with the fryer's own error code.

**The temperature or time shown is not what the app has.** The plugin reads on its poll interval (30 seconds by default). Wait for the next poll, or restart.

**The tile shows 10°C.** That is the HomeKit default before the first successful read. If it stays, the plugin has never reached the fryer; check the log.

## Licence

MIT.
