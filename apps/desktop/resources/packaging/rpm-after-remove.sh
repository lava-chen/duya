#!/bin/sh
# RPM passes the number of package instances remaining. On replacement or
# same-version reinstall, do NOT remove the new package's shared paths.
[ "${1:-}" = 0 ] || exit 0

target=/opt/DUYA-Desktop/duya-desktop-new
launcher=/usr/bin/duya-desktop-new
if [ -L "$launcher" ] && [ "$(readlink -- "$launcher")" = "$target" ]; then
    rm -f -- "$launcher"
fi

# Keep the upstream AppArmor uninstall behavior, but only on final erase.
APPARMOR_PROFILE_DEST='/etc/apparmor.d/duya-desktop-new'
if [ -f "$APPARMOR_PROFILE_DEST" ] && [ ! -L "$APPARMOR_PROFILE_DEST" ]; then
    if apparmor_status --enabled > /dev/null 2>&1; then
        if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && command -v apparmor_parser >/dev/null 2>&1; then
            apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
        fi
    fi
    rm -f "$APPARMOR_PROFILE_DEST"
fi
