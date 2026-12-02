#!/usr/bin/env bash
# Applies the Bluetooth printer native code to the Capacitor android/ project.
# Idempotent: safe to run on every build.
set -euo pipefail

ANDROID=android/app/src/main
[ -d "$ANDROID" ] || { echo "ERROR: $ANDROID not found. Run 'npx cap add android' first."; exit 1; }

# 1) Find the existing MainActivity so we match the app's real package / folder.
EXISTING=$(find "$ANDROID/java" -name 'MainActivity.*' \( -name '*.java' -o -name '*.kt' \) | head -1 || true)
if [ -n "$EXISTING" ]; then
  DEST_DIR=$(dirname "$EXISTING")
  EXT="${EXISTING##*.}"
  PKG=$(grep -m1 -E '^\s*package\s+' "$EXISTING" | sed -E 's/^\s*package\s+([A-Za-z0-9_.]+).*/\1/')
else
  PKG="com.saltandpepperr.butil"
  DEST_DIR="$ANDROID/java/${PKG//./\/}"
  EXT="java"
  mkdir -p "$DEST_DIR"
fi
echo "Package: $PKG  |  MainActivity: ${EXISTING:-<none, will create>} ($EXT)"

# 2) Copy the plugin, rewriting the package line to match the app.
sed -E "s/^package [A-Za-z0-9_.]+;/package $PKG;/" native/BtPrinterPlugin.java > "$DEST_DIR/BtPrinterPlugin.java"

# 3) MainActivity: replace if Java (or missing); patch one line if Kotlin.
if [ "$EXT" = "java" ]; then
  sed -E "s/^package [A-Za-z0-9_.]+;/package $PKG;/" native/MainActivity.java > "$DEST_DIR/MainActivity.java"
else
  if ! grep -q 'registerPlugin(BtPrinterPlugin' "$EXISTING"; then
    python3 - "$EXISTING" <<'PY'
import re, sys
p = sys.argv[1]; s = open(p).read()
if 'super.onCreate' in s:
    s = re.sub(r'(\n[ \t]*)super\.onCreate', r'\1registerPlugin(BtPrinterPlugin::class.java)\1super.onCreate', s, count=1)
else:  # no onCreate override yet: add one
    s = re.sub(r'(class MainActivity[^{]*\{)',
        r'\1\n    override fun onCreate(savedInstanceState: android.os.Bundle?) {\n        registerPlugin(BtPrinterPlugin::class.java)\n        super.onCreate(savedInstanceState)\n    }', s, count=1)
open(p, 'w').write(s)
PY
  fi
fi

# 4) Manifest permissions (inserted before <application>, only once).
python3 - "$ANDROID/AndroidManifest.xml" <<'PY'
import re, sys
p = sys.argv[1]; s = open(p).read()
if 'android.permission.BLUETOOTH_CONNECT' in s:
    print('Manifest already has Bluetooth permissions'); sys.exit(0)
add = [l for l in open('native/AndroidManifest.additions.xml').read().splitlines()
       if l.strip() and not l.strip().startswith('<!--')]
block = '\n    '.join(l.strip() for l in add) + '\n\n    '
s, n = re.subn(r'<application', block + '<application', s, count=1)
assert n == 1, 'could not find <application> in AndroidManifest.xml'
open(p, 'w').write(s)
print('Manifest patched')
PY
echo "Native Bluetooth printer code applied."
