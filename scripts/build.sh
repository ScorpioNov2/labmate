#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════
#  LabMate — Unix Build Script (macOS .app/.dmg & Linux binary/.deb)
#
#  USAGE — run from repository root:
#      bash scripts/build.sh [version]
# ═══════════════════════════════════════════════════════════════════
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
AGENT_DIR="$ROOT_DIR/agent"
CHATBOX_DIR="$ROOT_DIR/chatbox"
ASSETS_DIR="$ROOT_DIR/assets"

# Determine version (CLI arg -> agent/pyproject.toml using POSIX [[:space:]] -> fallback 0.1.0)
if [ -n "${1:-}" ]; then
    VERSION="$1"
else
    VERSION=$(grep -E '^version[[:space:]]*=' "$AGENT_DIR/pyproject.toml" | head -n1 | sed -E 's/.*"([^"]+)".*/\1/' || echo "0.1.0")
fi

OS_NAME="$(uname -s)"
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
    x86_64|amd64) ARCH="x64" ;;
    arm64|aarch64) ARCH="arm64" ;;
    *) ARCH="$RAW_ARCH" ;;
esac

echo "=== Building LabMate v$VERSION ($OS_NAME / $ARCH) ==="

# ── [1/5] Verify required files ────────────────────────────────────
echo "[1/5] Checking directory structure..."
for f in "$AGENT_DIR/main.py" "$AGENT_DIR/tools/__init__.py" "$CHATBOX_DIR/index.html" "$ASSETS_DIR/logo-256x256.png" "$ASSETS_DIR/logo.ico"; do
    if [ ! -f "$f" ]; then
        echo "ERROR: Missing required file: $f" >&2
        exit 1
    fi
done

# ── [2/5] Sync dependencies & install PyInstaller + Pillow ─────────
echo "[2/5] Syncing Python dependencies via uv..."
cd "$AGENT_DIR"
uv sync
uv add --dev pyinstaller pillow

rm -rf build dist LabMate.spec

# ── [3/5] Build via PyInstaller ────────────────────────────────────
echo "[3/5] Packaging LabMate via PyInstaller..."
if [ "$OS_NAME" = "Darwin" ]; then
    # macOS: build .app bundle (--windowed); Pillow auto-converts logo-256x256.png to .icns
    uv run pyinstaller --noconfirm --clean --windowed --noupx --name "LabMate" \
        --icon "../assets/logo-256x256.png" \
        --add-data "../chatbox:chatbox" \
        --add-data "../assets/logo.ico:assets" \
        --add-data "../assets/logo-256x256.png:assets" \
        --collect-all webview \
        --collect-submodules tools \
        main.py
elif [ "$OS_NAME" = "Linux" ]; then
    # Linux: build single-file executable
    uv run pyinstaller --noconfirm --clean --onefile --noconsole --noupx --name "LabMate" \
        --icon "../assets/logo-256x256.png" \
        --add-data "../chatbox:chatbox" \
        --add-data "../assets/logo.ico:assets" \
        --add-data "../assets/logo-256x256.png:assets" \
        --collect-all webview \
        --collect-submodules tools \
        main.py
else
    echo "ERROR: Unsupported OS: $OS_NAME" >&2
    exit 1
fi

cd "$ROOT_DIR"

# ── [4/5] Assemble Portable & Installer packages ───────────────────
if [ "$OS_NAME" = "Darwin" ]; then
    echo "[4/5] Packaging macOS Portable (.zip) & Installer (.dmg)..."
    APP_BUNDLE="$AGENT_DIR/dist/LabMate.app"
    if [ ! -d "$APP_BUNDLE" ]; then
        echo "ERROR: dist/LabMate.app was not created." >&2
        exit 1
    fi

    ZIP_OUT="$ROOT_DIR/LabMate-v${VERSION}-macos-${ARCH}.zip"
    DMG_OUT="$ROOT_DIR/LabMate-v${VERSION}-macos-${ARCH}.dmg"
    rm -f "$ZIP_OUT" "$DMG_OUT"

    # 4a. Portable ZIP preserving macOS bundle symlinks & permissions
    ditto -c -k --sequesterRsrc --keepParent "$APP_BUNDLE" "$ZIP_OUT"

    # 4b. Drag-and-drop DMG installer with /Applications symlink
    DMG_STAGE="$ROOT_DIR/.dmg_stage"
    rm -rf "$DMG_STAGE"
    mkdir -p "$DMG_STAGE"
    cp -R "$APP_BUNDLE" "$DMG_STAGE/"
    ln -s /Applications "$DMG_STAGE/Applications"
    hdiutil create -volname "LabMate v$VERSION" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_OUT"
    rm -rf "$DMG_STAGE"

    echo "[5/5] DONE! Created:"
    echo "  - Portable ZIP : $ZIP_OUT"
    echo "  - macOS DMG    : $DMG_OUT"

elif [ "$OS_NAME" = "Linux" ]; then
    echo "[4/5] Packaging Linux Portable (.tar.gz) & Debian Installer (.deb)..."
    BIN_FILE="$AGENT_DIR/dist/LabMate"
    if [ ! -f "$BIN_FILE" ]; then
        echo "ERROR: dist/LabMate binary was not created." >&2
        exit 1
    fi
    chmod +x "$BIN_FILE"

    # 4a. Portable tar.gz
    PORTABLE_DIR="$ROOT_DIR/LabMate-Portable"
    TAR_OUT="$ROOT_DIR/LabMate-v${VERSION}-linux-${ARCH}.tar.gz"
    rm -rf "$PORTABLE_DIR" "$TAR_OUT"
    mkdir -p "$PORTABLE_DIR/data"
    cp "$BIN_FILE" "$PORTABLE_DIR/LabMate"
    tar -czf "$TAR_OUT" -C "$PORTABLE_DIR" .

    # 4b. Debian/Ubuntu .deb package (user data stored safely in ~/.local/share/LabMate)
    DEB_ARCH="amd64"
    [ "$ARCH" = "arm64" ] && DEB_ARCH="arm64"
    DEB_STAGE="$ROOT_DIR/.deb_stage"
    DEB_OUT="$ROOT_DIR/LabMate-v${VERSION}-linux-${ARCH}.deb"
    rm -rf "$DEB_STAGE" "$DEB_OUT"

    mkdir -p "$DEB_STAGE/DEBIAN"
    mkdir -p "$DEB_STAGE/opt/labmate"
    mkdir -p "$DEB_STAGE/usr/local/bin"
    mkdir -p "$DEB_STAGE/usr/share/applications"
    mkdir -p "$DEB_STAGE/usr/share/icons/hicolor/256x256/apps"

    cp "$BIN_FILE" "$DEB_STAGE/opt/labmate/LabMate"
    chmod 755 "$DEB_STAGE/opt/labmate/LabMate"
    ln -s /opt/labmate/LabMate "$DEB_STAGE/usr/local/bin/labmate"
    cp "$ASSETS_DIR/logo-256x256.png" "$DEB_STAGE/usr/share/icons/hicolor/256x256/apps/labmate.png"

    DEB_VER=$(echo "$VERSION" | sed -E 's/^[^0-9]*//')
    [ -z "$DEB_VER" ] && DEB_VER="0.1.0"

    cat > "$DEB_STAGE/DEBIAN/control" <<EOF
Package: labmate
Version: $DEB_VER
Section: utils
Priority: optional
Architecture: $DEB_ARCH
Depends: libwebkit2gtk-4.1-0 | libwebkit2gtk-4.0-37, libgtk-3-0
Maintainer: ScorpioNov2 <https://github.com>
Description: Local AI Partner for Remote SSH Servers
 Desktop AI agent for managing remote UNIX/Linux/BSD servers over SSH/SFTP.
EOF

    cat > "$DEB_STAGE/usr/share/applications/labmate.desktop" <<EOF
[Desktop Entry]
Name=LabMate
Comment=Local AI Partner for Remote SSH Servers
Exec=/opt/labmate/LabMate
Icon=labmate
Terminal=false
Type=Application
Categories=Development;Utility;
EOF

    dpkg-deb --build --root-owner-group "$DEB_STAGE" "$DEB_OUT"
    rm -rf "$DEB_STAGE"

    echo "[5/5] DONE! Created:"
    echo "  - Portable TAR : $TAR_OUT"
    echo "  - Debian DEB   : $DEB_OUT"
fi
