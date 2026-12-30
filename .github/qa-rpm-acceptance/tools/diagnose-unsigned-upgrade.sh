#!/usr/bin/env bash
set -Eeuo pipefail
trap 'echo "Diagnostic command failed at script line $LINENO" >&2' ERR
umask 077
export LC_ALL=C.UTF-8
[[ $(id -u) == 0 && (-e /run/.containerenv || -e /.dockerenv) && $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]] || exit 2
source=$1
path=/accept/input/unsigned-diagnostic
name=DUYA-0.1.3-x86_64.rpm
[[ $(rpm -q --qf '%{VERSION}' duya-desktop-new) == 0.1.2 ]]
[[ $(readlink -f /usr/bin/duya-desktop-new) == /opt/DUYA-Desktop/duya-desktop-new && -x /usr/bin/duya-desktop-new ]]
sha256sum -c /tmp/duya-fixtures.SHA256SUMS /tmp/duya-state.SHA256SUMS
(cd "$path" && sha256sum -c SHA256SUMS)
[[ $(node -p 'require("/accept/input/unsigned-diagnostic/kernel-candidate.json").sourceCommit') == "$source" ]]
rpm -Kv --nosignature "$path/$name"
node --input-type=module - "$path/$name" "$path/scriptlets" <<'JS_SCRIPTLET'
import {execFileSync} from 'node:child_process'; import {readFileSync} from 'node:fs'; import {join} from 'node:path'; import assert from 'node:assert/strict';
function strip(buffer){let end=buffer.length;while(end>0&&buffer[end-1]===10)end--;return buffer.subarray(0,end);}
for (const [tag,file] of [['POSTIN','rpm-after-install.sh'],['POSTUN','rpm-after-remove.sh'],['POSTTRANS','rpm-posttrans.sh']]) {
 const actual=execFileSync('rpm',['-qp','--nosignature','--qf',`%{${tag}}`,process.argv[2]]);
 const expected=readFileSync(join(process.argv[3],file));
 assert.deepEqual(strip(actual),strip(expected),`RPM scriptlet mismatch: ${tag}`);
}
console.log('PASS: actual package scriptlets independently match pinned source bytes.');
JS_SCRIPTLET
# RPM4-built packages can omit the OPENPGP array entirely, while
# RPM6-built unsigned packages may return (none). Require every modern
# and legacy signature field to be empty/(none), never mask a signature.
signature_fields='[%{OPENPGP:pgpsig}\n]%{RSAHEADER:pgpsig}\n%{DSAHEADER:pgpsig}\n%{SIGPGP:pgpsig}\n%{SIGGPG:pgpsig}\n'
signatures=$(rpm -qp --nosignature --qf "$signature_fields" "$path/$name")
if grep -Ev '^([[:space:]]*|\(none\)[[:space:]]*)$' <<< "$signatures"; then
 echo 'FAIL: candidate already contains an RPM signature; refusing disposable signing'; exit 3
fi
echo 'PASS: all RPM signature tags absent before disposable signing.' 
work=$(mktemp -d)
trap 'gpgconf --homedir "$work/gpg" --kill gpg-agent || true; rm -rf "$work"' EXIT
mkdir -m700 "$work/gpg" "$work/rpmdb"
export GNUPGHOME="$work/gpg"
# Never use the release signing key. Copy and disposable test-only signature.
gpg --batch --pinentry-mode loopback --passphrase '' --quick-generate-key 'DUYA disposable diagnostic only, never a release' rsa3072 sign 1d
fixture=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1=="fpr"{print $10;exit}')
gpg --batch --armor --export "$fixture" > "$work/fixture-key.asc"
cp "$path/$name" "$work/$name"
raw_payload=$(rpm2cpio "$path/$name" | sha256sum | cut -d' ' -f1)
raw_metadata=$(rpm -qp --nosignature --qf '%{NAME}\t%{VERSION}\t%{RELEASE}\t%{ARCH}\t%{PAYLOADSHA256}\t%{SHA256HEADER}' "$path/$name")
rpmsign --define '_openpgp_sign gpg' --define "_openpgp_sign_id $fixture!" --define '_gpg_sign_cmd_extra_args --batch --pinentry-mode loopback' --addsign "$work/$name"
[[ $(rpm2cpio "$work/$name" | sha256sum | cut -d' ' -f1) == "$raw_payload" ]]
[[ $(rpm -qp --nosignature --qf '%{NAME}\t%{VERSION}\t%{RELEASE}\t%{ARCH}\t%{PAYLOADSHA256}\t%{SHA256HEADER}' "$work/$name") == "$raw_metadata" ]]
rpm --dbpath "$work/rpmdb" --import "$work/fixture-key.asc"
rpmkeys --dbpath "$work/rpmdb" --checksig -v "$work/$name" | tee "$work/disposable-verify.txt"
grep -Ei "signature.*($fixture|${fixture: -16}).*: OK" "$work/disposable-verify.txt"
rpm -qp --nosignature --qf '[%{OPENPGP:pgpsig}\n]' "$work/$name" | grep -Ei "key id ${fixture: -16}$"
(cd "$path" && sha256sum -c SHA256SUMS)
printf 'DIAGNOSTIC ONLY: disposable test signature, SHA256 and cpio bytes unchanged; no official signing or publication.\n'
rpm --import "$work/fixture-key.asc"
dnf -y --setopt=localpkg_gpgcheck=1 upgrade "$work/$name"
[[ $(rpm -q --qf '%{VERSION}' duya-desktop-new) == 0.1.3 ]]
sha256sum -c /tmp/duya-fixtures.SHA256SUMS /tmp/duya-state.SHA256SUMS
rpm -q duya-desktop zcode
kernel=$(node -p 'require("/accept/input/unsigned-diagnostic/kernel-candidate.json").sha256')
printf '%s  /opt/DUYA-Desktop/resources/bin/duya-kerneld\n' "$kernel" | sha256sum -c -
assert_link() {
 ls -l /usr/bin/duya-desktop-new || true
 grep -E '^Exec=' /usr/share/applications/duya-desktop-new.desktop
 [[ -L /usr/bin/duya-desktop-new && $(readlink -- /usr/bin/duya-desktop-new) == /opt/DUYA-Desktop/duya-desktop-new && -x /usr/bin/duya-desktop-new ]]
}
if assert_link; then
 echo 'DIAGNOSTIC ACTUAL CANDIDATE UPGRADE LINK=PASS'
else
 echo 'DIAGNOSTIC ACTUAL CANDIDATE UPGRADE LINK=FAIL'; exit 9
fi
# Confirm subsequent same-version reinstall cannot recreate the historical
# bug and ordinary erase removes only the package-owned exact command link.
dnf -y --setopt=localpkg_gpgcheck=1 reinstall "$work/$name"
if assert_link; then
 echo 'DIAGNOSTIC ACTUAL CANDIDATE REINSTALL LINK=PASS'
else
 echo 'DIAGNOSTIC ACTUAL CANDIDATE REINSTALL LINK=FAIL'; exit 10
fi
sha256sum -c /tmp/duya-fixtures.SHA256SUMS /tmp/duya-state.SHA256SUMS
dnf -y remove duya-desktop-new
if rpm -q duya-desktop-new || [[ -e /usr/bin/duya-desktop-new || -L /usr/bin/duya-desktop-new ]]; then
 echo 'DIAGNOSTIC ACTUAL CANDIDATE ERASE=FAIL'; exit 11
fi
rpm -q duya-desktop zcode
sha256sum -c /tmp/duya-fixtures.SHA256SUMS /tmp/duya-state.SHA256SUMS
echo 'DIAGNOSTIC ACTUAL CANDIDATE ERASE=PASS; this test certificate is NOT official signing; no artifact published.'
