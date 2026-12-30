#!/bin/sh
# RPM-specific, transaction-final installation. The 0.1.2 RPM's unconditional
# postun removes its own update-alternatives link even on upgrade/reinstall.
# Own only this exact direct launcher; never replace somebody else's path.
target=/opt/DUYA-Desktop/duya-desktop-new
launcher=/usr/bin/duya-desktop-new
if [ ! -f "$target" ] || [ ! -x "$target" ] || [ -L "$target" ] ||
   [ "$(realpath -e -- "$target" 2>/dev/null)" != "$target" ] ||
   [ "$(stat -c '%u' -- "$target" 2>/dev/null)" != 0 ]; then
    echo "DUYA RPM: missing or invalid installed executable: $target" >&2
    exit 1
fi
if [ -L "$launcher" ] && [ "$(readlink -- "$launcher")" = "$target" ]; then
    : # Already our exact direct link.
elif [ -e "$launcher" ] || [ -L "$launcher" ]; then
    echo "DUYA RPM: preserving existing launcher path: $launcher" >&2
else
    # GNU ln -T prevents treating a concurrently created directory as a
    # destination directory; no -f, so a pre-existing path is never replaced.
    ln -sT -- "$target" "$launcher" || exit 1
fi

# Preserve electron-builder's default namespace/sandbox permissions and
# desktop cache updates, now also after the old package's postun.
if ! { [ -L /proc/self/ns/user ] && unshare --user true; }; then
    chmod 4755 '/opt/DUYA-Desktop/chrome-sandbox' || true
else
    chmod 0755 '/opt/DUYA-Desktop/chrome-sandbox' || true
fi
if command -v update-mime-database >/dev/null 2>&1; then
    update-mime-database /usr/share/mime || true
fi
if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database /usr/share/applications || true
fi

# Preserve the default optional AppArmor behavior. The old postun also
# deleted this profile on upgrade, so install it at transaction completion.
if apparmor_status --enabled > /dev/null 2>&1; then
    APPARMOR_PROFILE_SOURCE='/opt/DUYA-Desktop/resources/apparmor-profile'
    APPARMOR_PROFILE_TARGET='/etc/apparmor.d/duya-desktop-new'
    if apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
        cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"
        if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && command -v apparmor_parser >/dev/null 2>&1; then
            apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET"
        fi
    else
        echo "DUYA RPM: skipping unsupported AppArmor profile"
    fi
fi
