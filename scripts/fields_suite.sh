#!/usr/bin/env bash
# Emulator test: values of a foreign plugin (test/foreign-plugin) on a watch face.
# Usage: fields_suite.sh <face-repo> <face-uuid> <face-config-key> <face-config-json> <out-dir> [platform]
# The CGM plugin is not installed, so the CGM source "plugin" has to find glucose/reading.
# Expect: the configured values on face.png; shake.png is taken after a tap.
export PATH=$HOME/.local/bin:$PATH PYTHONUNBUFFERED=1
LIB="$(cd "$(dirname "$0")/.." && pwd)"
REPO=$1 UUID=$2 SKEY=$3 CFG=$4 OUT=$5 PLAT=${6:-emery}
mkdir -p "$OUT"
(cd "$LIB/test/foreign-plugin" && pebble build > "$OUT/plugin-build.log" 2>&1) || { tail -5 "$OUT/plugin-build.log"; exit 1; }
# Fresh emulator for $PLAT only (as in plugin_suite.sh)
python3 - "$PLAT" <<'PY'
import json, os, signal, sys, tempfile
plat, path = sys.argv[1], os.path.join(tempfile.gettempdir(), "pb-emulator.json")
try: state = json.load(open(path))
except Exception: sys.exit(0)
for ver in state.pop(plat, {}).values():
    for part in ("qemu", "pypkjs"):
        try: os.kill(int(ver[part]["pid"]), signal.SIGKILL)
        except Exception: pass
json.dump(state, open(path, "w"), indent=4)
PY
ACTIVE=$(basename "$(readlink -f ~/.local/share/pebble-sdk/SDKs/current)")
rm -rf ~/.local/share/pebble-sdk/"$ACTIVE"/"$PLAT"; sleep 1
python3 - "$UUID" "$SKEY" "$CFG" "$PLAT" <<'PY'
import dbm.dumb, json, os, sys
uuid, key, cfg, plat = sys.argv[1:5]
active = os.path.realpath(os.path.expanduser("~/.local/share/pebble-sdk/SDKs/current")).split("/")[-1]
path = os.path.expanduser(f"~/.local/share/pebble-sdk/{active}/{plat}/localstorage/{uuid}")
os.makedirs(os.path.dirname(path), exist_ok=True)
db = dbm.dumb.open(path, "c"); db.clear(); db[key] = json.dumps(json.loads(cfg)); db.close()
PY
( timeout 600 pebble install --emulator $PLAT "$LIB"/test/foreign-plugin/build/*.pbw > "$OUT/emu.log" 2>&1 ) & sleep 60
# A slow emulator start can refuse the first install
timeout 60 pebble plugins --emulator $PLAT 2>/dev/null | grep -q 'Foreign Test' ||
  timeout 120 pebble install --emulator $PLAT "$LIB"/test/foreign-plugin/build/*.pbw >> "$OUT/emu.log" 2>&1
pebble plugins --emulator $PLAT > "$OUT/plugins.txt" 2>&1
( timeout 90 pebble logs --emulator $PLAT > "$OUT/logs.log" 2>&1 ) &
timeout 120 pebble install --emulator $PLAT "$REPO"/build/*.pbw >> "$OUT/emu.log" 2>&1
sleep 30
pebble screenshot --emulator $PLAT --no-open "$OUT/face.png" >/dev/null 2>&1
pebble emu-tap --emulator $PLAT --direction x+ >/dev/null 2>&1; sleep 1
pebble screenshot --emulator $PLAT --no-open "$OUT/shake.png" >/dev/null 2>&1
echo "foreign plugin: $(grep -c 'Foreign Test' "$OUT/plugins.txt")"
grep -i -E "plugin|cgm|error" "$OUT/logs.log" | head -20
