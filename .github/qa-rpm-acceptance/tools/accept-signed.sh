#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C.UTF-8
[[ $(id -u) == 0 && (-e /run/.containerenv || -e /.dockerenv) && $# == 1 && ($1 == clean || $1 == upgrade) ]] || { echo 'Requires disposable Fedora container root and clean/upgrade'; exit 2; }
mode=$1; path=/accept/input/new; rpm_file="$path/DUYA-0.1.3-x86_64.rpm"
work=$(mktemp -d)
trap 'gpgconf --homedir "$work/gpg" --kill gpg-agent || true; rm -rf "$work"' EXIT
mkdir -m700 "$work/gpg" "$work/rpmdb" "$work/old-db"
export GNUPGHOME="$work/gpg"
expected_primary=E3760C8F87C8FEF2F9ABD5AC2E6AA788CB9DC0A8
expected_subkey=345807634EF3E16000655B9D6011C101E18310A3
[[ $(gpg --batch --show-keys --with-colons "$path/pinned-key.asc" | awk -F: '$1=="fpr"{print $10}' | paste -sd, -) == "$expected_primary,$expected_subkey" ]]
cmp "$path/pinned-key.asc" "$path/DUYA-RPM-GPG-KEY.asc"
gpg --batch --import "$path/pinned-key.asc"
gpg --batch --export > "$work/pinned.gpg"
gpgv --status-fd 1 --keyring "$work/pinned.gpg" "$path/SHA256SUMS.signed.asc" "$path/SHA256SUMS.signed" | grep -E "^\[GNUPG:\] VALIDSIG $expected_subkey .* $expected_primary$"
(cd "$path" && sha256sum -c SHA256SUMS.signed)
printf 'EXACT_SIGNED_RPM_SHA256=%s\n' "$(sha256sum "$rpm_file" | cut -d' ' -f1)"
printf 'SOURCE_COMMIT=%s\n' "$(node -p 'require("/accept/input/new/signing-receipt.json").sourceCommit')"
rpm --dbpath "$work/rpmdb" --import "$path/pinned-key.asc"
rpmkeys --dbpath "$work/rpmdb" --checksig --verbose "$rpm_file" | tee "$work/rpm-verification.txt"
grep -Ei 'signature.*(6011c101e18310a3|345807634ef3e16000655b9d6011c101e18310a3|e3760c8f87c8fef2f9abd5ac2e6aa788cb9dc0a8).*: OK' "$work/rpm-verification.txt"
if grep -Ei '(NOKEY|BAD|NOT OK)' "$work/rpm-verification.txt"; then echo "FAIL: invalid RPM signature status"; exit 3; fi
rpm -qp --nosignature --qf '[%{OPENPGP:pgpsig}\n]' "$rpm_file" | grep -Ei 'key id 6011c101e18310a3$'
rpm --dbpath "$work/old-db" --import /accept/input/legacy-key.asc
if rpmkeys --dbpath "$work/old-db" --checksig -v "$rpm_file" > "$work/old-verification.txt" 2>&1; then
 echo 'FAIL: old public key alone unexpectedly validated new RPM'; exit 3
fi
cat "$work/old-verification.txt"; grep -Ei '(NOKEY|NOTFOUND|not trusted|not found|key not found)' "$work/old-verification.txt"
[[ $(rpm -qp --nosignature --qf '%{NAME}\t%{VERSION}\t%{ARCH}' "$rpm_file") == $'duya-desktop-new\t0.1.3\tx86_64' ]]
if rpm -qpl "$rpm_file" | grep -E '^/opt/DUYA(/|$)|^/usr/lib/\.build-id/[0-9a-f]{2}/'; then echo 'FAIL: legacy conflict paths'; exit 4; fi
node --input-type=module - "$rpm_file" "/accept/input/smoke/apps/desktop/resources/packaging" <<'JS_SCRIPTLET'
import {execFileSync} from 'node:child_process'; import {readFileSync} from 'node:fs'; import {join} from 'node:path'; import assert from 'node:assert/strict';
function strip(buffer){let end=buffer.length;while(end>0&&buffer[end-1]===10)end--;return buffer.subarray(0,end);}
for (const [tag,file] of [['POSTIN','rpm-after-install.sh'],['POSTUN','rpm-after-remove.sh'],['POSTTRANS','rpm-posttrans.sh']]) {
 const actual=execFileSync('rpm',['-qp','--nosignature','--qf',`%{${tag}}`,process.argv[2]]);
 const expected=readFileSync(join(process.argv[3],file));
 assert.deepEqual(strip(actual),strip(expected),`RPM scriptlet mismatch: ${tag}`);
}
console.log('PASS: actual package scriptlets independently match pinned source bytes.');
JS_SCRIPTLET
rpm --import "$path/pinned-key.asc"
if [[ $mode == upgrade ]]; then
 [[ $(rpm -q --qf '%{VERSION}' duya-desktop-new) == 0.1.2 ]]
 sha256sum -c /tmp/duya-fixtures.SHA256SUMS /tmp/duya-state.SHA256SUMS
 dnf -y --setopt=localpkg_gpgcheck=1 upgrade "$rpm_file"
else
 for package in duya-desktop-new duya-desktop zcode; do if rpm -q "$package" >/dev/null 2>&1; then echo 'Refuse nonclean app state'; exit 5; fi; done
 [[ ! -e /opt/DUYA-Desktop && ! -e /opt/DUYA ]]
 dnf -y --setopt=localpkg_gpgcheck=1 install "$rpm_file"
fi
[[ $(rpm -q --qf '%{VERSION}\t%{ARCH}' duya-desktop-new) == $'0.1.3\tx86_64' ]]
rpm -qf /opt/DUYA-Desktop/duya-desktop-new
rpm -qf /opt/DUYA-Desktop/resources/bin/duya-kerneld
[[ $(rpm -q --qf '%{NAME}' -f /opt/DUYA-Desktop/duya-desktop-new) == duya-desktop-new ]]
expected_kernel=$(node -p 'require("/accept/input/new/signing-receipt.json").kernelCandidate.sha256')
printf '%s  %s\n' "$expected_kernel" /opt/DUYA-Desktop/resources/bin/duya-kerneld | sha256sum -c -
if ! rpm -V duya-desktop-new > "$work/rpm-files.txt"; then
 cat "$work/rpm-files.txt"
 # FPM's packaged postinstall chooses 0755/4755 by kernel namespace support.
 # It may intentionally change only this file's mode; no digest, owner, or other differences allowed.
 [[ $(wc -l < "$work/rpm-files.txt") == 1 ]]
 grep -E '^\.M\.\.\.\.\.\.\.[[:space:]]+/opt/DUYA-Desktop/chrome-sandbox$' "$work/rpm-files.txt"
 [[ $(stat -c %u:%g /opt/DUYA-Desktop/chrome-sandbox) == 0:0 ]]
 [[ $(stat -c %a /opt/DUYA-Desktop/chrome-sandbox) == 4755 ]]
fi
if [[ ! -L /usr/bin/duya-desktop-new || $(readlink -- /usr/bin/duya-desktop-new) != /opt/DUYA-Desktop/duya-desktop-new || ! -x /usr/bin/duya-desktop-new ]]; then
 echo "FAIL: missing/broken packaged command link after $mode; installed binary remains available."
 link_status=9
else
 echo "PASS: command link preserved after $mode"
 link_status=0
fi
grep -Fx 'Exec=/opt/DUYA-Desktop/duya-desktop-new %U' /usr/share/applications/duya-desktop-new.desktop
if [[ $mode == upgrade ]]; then
 sha256sum -c /tmp/duya-fixtures.SHA256SUMS /tmp/duya-state.SHA256SUMS
 rpm -q duya-desktop zcode
fi
printf '\nPASS: exact signed RPM independently verified; %s transaction completed with local package signature enforcement and exact embedded Kernel hash.\n' "$mode"
# Actual production-signed package reinstall is a distinct acceptance gate.
dnf -y --setopt=localpkg_gpgcheck=1 reinstall "$rpm_file"
[[ $(rpm -q --qf '%{VERSION}\t%{ARCH}' duya-desktop-new) == $'0.1.3\tx86_64' ]]
[[ -L /usr/bin/duya-desktop-new && $(readlink -- /usr/bin/duya-desktop-new) == /opt/DUYA-Desktop/duya-desktop-new && -x /usr/bin/duya-desktop-new ]]
grep -Fx 'Exec=/opt/DUYA-Desktop/duya-desktop-new %U' /usr/share/applications/duya-desktop-new.desktop
printf '%s  %s\n' "$expected_kernel" /opt/DUYA-Desktop/resources/bin/duya-kerneld | sha256sum -c -
if [[ $mode == upgrade ]]; then sha256sum -c /tmp/duya-fixtures.SHA256SUMS /tmp/duya-state.SHA256SUMS; rpm -q duya-desktop zcode; fi
printf '\nPASS: exact production-signed RPM reinstall, direct link and embedded Kernel preserved.\n'
# Package and desktop smoke have distinct results. Do not change security
# settings or run as root if nested rootless isolation blocks normal launch.
getent passwd duyaqa >/dev/null || useradd -m duyaqa
install -d -o duyaqa -g duyaqa -m700 /home/duyaqa/.accept-runtime /home/duyaqa/smoke
cp -a /accept/input/smoke/. /home/duyaqa/smoke/
chown -R duyaqa:duyaqa /home/duyaqa/smoke
# The source smoke's Playwright default injects --no-sandbox. Preserve the
# fetched source fixture unchanged; explicitly strengthen only a copied QA script.
smoke_orig=/home/duyaqa/smoke/apps/desktop/scripts/smoke-release-preflight.mjs
smoke_strict=/home/duyaqa/smoke/apps/desktop/scripts/smoke-strict-sandbox-qa.mjs
cp "$smoke_orig" "$smoke_strict"
sed -i '/executablePath: path.resolve(process.argv\[2\]),/a\    chromiumSandbox: true,' "$smoke_strict"
sed -i '/const window = await app.firstWindow();/a\  assert.equal(await app.evaluate(({ app: electronApp }) => electronApp.commandLine.hasSwitch("no-sandbox")), false, "Chromium no-sandbox switch must be absent");\n  assert.ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(window => { const prefs = window.webContents.getLastWebPreferences(); return prefs.sandbox === true \&\& prefs.contextIsolation === true \&\& prefs.nodeIntegration === false; })), "Every installed renderer must have sandbox and isolation, no Node integration");\n  console.log("OBSERVED: Chromium no-sandbox absent; installed renderer preferences sandbox/isolation enabled, Node integration disabled.");' "$smoke_strict"
[[ $(grep -Fc 'chromiumSandbox: true' "$smoke_strict") == 1 && $(grep -Fc 'commandLine.hasSwitch("no-sandbox")' "$smoke_strict") == 1 && $(grep -Fc 'getLastWebPreferences' "$smoke_strict") == 1 ]]
chown duyaqa:duyaqa "$smoke_strict"
if runuser -u duyaqa -- env HOME=/home/duyaqa XDG_RUNTIME_DIR=/home/duyaqa/.accept-runtime timeout 180s dbus-run-session -- xvfb-run -a node "$smoke_strict" /opt/DUYA-Desktop/duya-desktop-new; then
 printf '\nPASS: actual installed executable, protected embedded Kernel startup and graceful cleanup.\n'
 smoke=0
else
 smoke=$?; printf '\nBLOCKED/FAIL: actual installed startup smoke returned %s (no security bypass).\n' "$smoke"
fi
# Only remove our exact test package inside this disposable container.
if pgrep -af '^/opt/DUYA-Desktop/(duya-desktop-new|chrome_crashpad_handler|resources/bin/duya-kerneld)( |$)'; then
 echo 'FAIL: installed process remains; leave package until disposable container cleanup, do not call uninstall PASS.'; exit 10
fi
dnf -y remove duya-desktop-new
if rpm -q duya-desktop-new || [[ -e /usr/bin/duya-desktop-new || -L /usr/bin/duya-desktop-new || -e /usr/share/applications/duya-desktop-new.desktop ]]; then echo 'FAIL: package or own launcher still installed'; exit 11; fi
if [[ $mode == upgrade ]]; then
 sha256sum -c /tmp/duya-fixtures.SHA256SUMS /tmp/duya-state.SHA256SUMS
 rpm -q duya-desktop zcode
fi
printf '\nPASS: %s uninstall; preserved synthetic legacy ownership and state where applicable.\n' "$mode"
if (( link_status != 0 )); then exit "$link_status"; fi
exit "$smoke"
