#!/usr/bin/env bash
# Emulator test: CGM plugin + a watch face reading it (source "plugin").
# Usage: plugin_suite.sh <face-repo> <face-uuid> <face-config-key> <face-config-json> <out-dir> [platform]
# Builds plugin/, installs plugin and face on a fresh emulator, Nightscout mock on 127.0.0.1:8765
# (142, FortyFiveUp, +3, 2 min old). Expect: mock hits from the plugin, value on the face.
# MOCK=juggluco: instead test/juggluco_mock.js on 127.0.0.1:17580 (Juggluco's /pebble format,
# 142, Flat, +3, 2 min old) and the URL typed as in issue #1, without http://.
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
# Fresh emulator for $PLAT only: stop its qemu/pypkjs and drop its data. Emulators of other
# platforms (other sessions) keep running – no pkill, no `pebble wipe`.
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
rm -rf ~/.local/share/pebble-sdk/"$ACTIVE"/"$PLAT"
fuser -k 8765/tcp 17580/tcp >/dev/null 2>&1; sleep 1
if [ "$MOCK" = juggluco ]; then
  PORT=17580
  inject "$PLUGIN_UUID" cgm.settings.v1 '{"source":"nightscout","nsUrl":"127.0.0.1:17580","units":"mgdl"}'
  node "$LIB/test/juggluco_mock.js" $PORT 142 0.6 120 > "$OUT/ns.log" 2>&1 &
else
  PORT=8765
  inject "$PLUGIN_UUID" cgm.settings.v1 '{"source":"nightscout","nsUrl":"http://127.0.0.1:8765","units":"mgdl"}'
  python3 $T/mock_ns.py 8765 142 FortyFiveUp 3 2 > "$OUT/ns.log" 2>&1 &
fi
inject "$UUID" "$SKEY" "$CFG"
( timeout 600 pebble install --emulator $PLAT "$LIB/plugin/build/plugin.pbw" > "$OUT/emu.log" 2>&1 ) & sleep 60
pebble plugins --emulator $PLAT > "$OUT/plugins.txt" 2>&1
( timeout 120 pebble logs --emulator $PLAT > "$OUT/logs.log" 2>&1 ) &
timeout 120 pebble install --emulator $PLAT "$REPO"/build/*.pbw >> "$OUT/emu.log" 2>&1
sleep 40
pebble screenshot --emulator $PLAT --no-open "$OUT/face.png" >/dev/null 2>&1
echo "plugins: $(grep -c CGM "$OUT/plugins.txt") · mock hits: $(grep -c GET "$OUT/ns.log")"
grep -i -E "plugin|cgm|glucose" "$OUT/logs.log" | head -20
fuser -k $PORT/tcp >/dev/null 2>&1
