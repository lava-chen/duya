#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C.UTF-8
[[ $(id -u) == 0 && (-e /run/.containerenv || -e /.dockerenv) ]] || { echo 'Requires disposable rootless Fedora container root'; exit 2; }
[[ ! -e /opt/DUYA-Desktop && ! -e /opt/DUYA ]] || { echo 'Not a fresh test container'; exit 2; }
work=$(mktemp -d)
trap 'gpgconf --homedir "$work/gpg" --kill gpg-agent || true; rm -rf "$work"' EXIT
mkdir -m 700 "$work/gpg" "$work/rpmbuild" "$work/verify-db"
export GNUPGHOME="$work/gpg"
# Generate ephemeral QA-only synthetic fixture signing key inside container.
gpg --batch --pinentry-mode loopback --passphrase '' --quick-generate-key 'DUYA disposable acceptance fixture (not a release)' rsa3072 sign 1d
fixture=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1=="fpr"{print $10;exit}')
gpg --batch --armor --export "$fixture" > "$work/fixture-key.asc"
rpm --import "$work/fixture-key.asc"
make_fixture() {
 local name=$1 version=$2 path=$3
 local spec="$work/$name.spec"
 cat > "$spec" <<SPEC
Name: $name
Version: $version
Release: 1
Summary: Disposable QA package ownership fixture
License: MIT
BuildArch: x86_64
%description
Synthetic conflict fixture, not actual application code.
%install
mkdir -p %{buildroot}$(dirname "$path")
printf 'synthetic fixture for $name\n' > %{buildroot}$path
%files
$path
SPEC
 if [[ $name == duya-desktop ]]; then
   sed -i '/^%files/i mkdir -p %{buildroot}/opt/DUYA/resources\nprintf "legacy resources\\n" > %{buildroot}/opt/DUYA/resources/app.asar\nprintf "legacy executable\\n" > %{buildroot}/opt/DUYA/duya' "$spec"
   printf '%s\n' '/opt/DUYA/resources/app.asar' '/opt/DUYA/duya' >> "$spec"
 fi
 rpmbuild -bb --define "_topdir $work/rpmbuild" "$spec"
 local pkg="$work/rpmbuild/RPMS/x86_64/$name-$version-1.x86_64.rpm"
 test -s "$pkg"
 rpmsign --define '_openpgp_sign gpg' --define "_openpgp_sign_id $fixture!" --define '_gpg_sign_cmd_extra_args --batch --pinentry-mode loopback' --addsign "$pkg" </dev/null
 rpmkeys --checksig -v "$pkg" | tee "$work/fixture-verify.txt"
 grep -Ei "signature.*($fixture|${fixture: -16}).*: OK" "$work/fixture-verify.txt"
 dnf -y --setopt=localpkg_gpgcheck=1 install "$pkg"
}
make_fixture duya-desktop 0.8.1 /opt/DUYA/libffmpeg.so
make_fixture zcode 3.17.2 /usr/lib/.build-id/aa/c9a26d3d137c8cedbe1c3f2deab3edd8f39f43
rpm -q duya-desktop zcode
rpm -qf /opt/DUYA/duya /opt/DUYA/resources/app.asar /opt/DUYA/libffmpeg.so /usr/lib/.build-id/aa/c9a26d3d137c8cedbe1c3f2deab3edd8f39f43
sha256sum /opt/DUYA/duya /opt/DUYA/resources/app.asar /opt/DUYA/libffmpeg.so /usr/lib/.build-id/aa/c9a26d3d137c8cedbe1c3f2deab3edd8f39f43 > /tmp/duya-fixtures.SHA256SUMS
# Old official 0.1.2 untouched, known historical primary key and exact SHA.
[[ $(gpg --batch --show-keys --with-colons /accept/input/legacy-key.asc | awk -F: '$1=="fpr" {print $10;exit}') == D0368A88658B1D9BAE0447DB7A318418FC72F17A ]]
(cd /accept/input; printf '%s  legacy.rpm\n' 0e659f9ec819947db6f4eb3a1342c49df954659d29d96b515c27b9105fd4da37 | sha256sum -c -)
rpm --dbpath "$work/verify-db" --import /accept/input/legacy-key.asc
rpmkeys --dbpath "$work/verify-db" --checksig --verbose /accept/input/legacy.rpm | tee "$work/legacy-verify.txt"
grep -Ei 'signature.*(7a318418fc72f17a|fc72f17a).*: OK' "$work/legacy-verify.txt"
rpm --import /accept/input/legacy-key.asc
dnf -y --setopt=localpkg_gpgcheck=1 install /accept/input/legacy.rpm
[[ $(rpm -q --qf '%{VERSION}' duya-desktop-new) == 0.1.2 ]]
if rpm -ql duya-desktop-new | grep -E "^/usr/lib/\.build-id/[0-9a-f]{2}/"; then echo "FAIL: legacy build-id path in old signed RPM"; exit 6; fi
sha256sum -c /tmp/duya-fixtures.SHA256SUMS
# The two marker directories model user state; clean/upgrade transactions must not alter them.
getent passwd duyaqa >/dev/null || useradd -m duyaqa
runuser -u duyaqa -- mkdir -p /home/duyaqa/.duya /home/duyaqa/.duya-desktop-rpm
runuser -u duyaqa -- sh -c 'printf "legacy state sentinel\n" > "$HOME/.duya/acceptance-sentinel"; printf "0.1.2 state sentinel\n" > "$HOME/.duya-desktop-rpm/acceptance-sentinel"'
sha256sum /home/duyaqa/.duya/acceptance-sentinel /home/duyaqa/.duya-desktop-rpm/acceptance-sentinel > /tmp/duya-state.SHA256SUMS
printf '\nPASS: exact old signed 0.1.2 installed normally alongside synthetic legacy conflict fixtures; legacy/state sentinel hashes recorded.\n'
