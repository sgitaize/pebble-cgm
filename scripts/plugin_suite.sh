#!/usr/bin/env bash
# Emulator test: CGM plugin + a watch face reading it (source "plugin").
# Usage: plugin_suite.sh <face-repo> <face-uuid> <face-config-key> <face-config-json> <out-dir> [platform]
# Builds plugin/, installs plugin and face on a fresh emulator, Nightscout mock on 127.0.0.1:8765
# (142, FortyFiveUp, +3, 2 min old). Expect: mock hits from the plugin, value on the face.
export PATH=$HOME/.local/bin:$PATH PYTHONUNBUFFERED=1
T=/root/workspace/projects/casiocgm/test
LIB="$(cd "$(dirname "$0")/.." && pwd)"
REPO=$1 UUID=$2 SKEY=$3 CFG=$4 OUT=$5 PLAT=${6:-emery}
PLUGIN_UUID=$(python3 -c "import json;print(json.load(open('$LIB/plugin/package.json'))['pebble']['uuid'])")
mkdir -p "$OUT"
inject() { python3 - "$1" "$2" "$3" "$PLAT" <<'PY'
import dbm.dumb, json, os, sys
uuid, key, cfg, plat = sys.argv[1:5]
active = os.path.realpath(os.path.expanduser("~/.local/share/pebble-sdk/SDKs/current")).split("/")[-1]
path = os.path.expanduser(f"~/.local/share/pebble-sdk/{active}/{plat}/localstorage/{uuid}")
os.makedirs(os.path.dirname(path), exist_ok=True)
db = dbm.dumb.open(path, "c"); db.clear(); db[key] = json.dumps(json.loads(cfg)); db.close()
PY
}
(cd "$LIB/plugin" && pebble build >/dev/null) || exit 1
pkill -9 -x qemu-pebble; pkill -9 -f "[-]m pypkjs"; fuser -k 8765/tcp >/dev/null 2>&1; sleep 1
pebble wipe >/dev/null 2>&1
inject "$PLUGIN_UUID" cgm.settings.v1 '{"source":"nightscout","nsUrl":"http://127.0.0.1:8765","units":"mgdl"}'
inject "$UUID" "$SKEY" "$CFG"
python3 $T/mock_ns.py 8765 142 FortyFiveUp 3 2 > "$OUT/ns.log" 2>&1 &
( timeout 600 pebble install --emulator $PLAT "$LIB/plugin/build/plugin.pbw" > "$OUT/emu.log" 2>&1 ) & sleep 60
pebble plugins --emulator $PLAT > "$OUT/plugins.txt" 2>&1
( timeout 120 pebble logs --emulator $PLAT > "$OUT/logs.log" 2>&1 ) &
timeout 120 pebble install --emulator $PLAT "$REPO"/build/*.pbw >> "$OUT/emu.log" 2>&1
sleep 40
pebble screenshot --emulator $PLAT --no-open "$OUT/face.png" >/dev/null 2>&1
echo "plugins: $(grep -c CGM "$OUT/plugins.txt") · mock hits: $(grep -c GET "$OUT/ns.log")"
grep -i -E "plugin|cgm|glucose" "$OUT/logs.log" | head -20
fuser -k 8765/tcp >/dev/null 2>&1
