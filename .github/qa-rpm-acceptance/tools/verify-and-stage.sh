#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd "$(dirname "$0")/.." && pwd)
[[ $# == 4 ]] || { echo 'usage: verify-and-stage.sh SIGN_RUN_ID ARTIFACT_ID SOURCE_COMMIT ZIP_SHA256'; exit 2; }
run=$1 artifact=$2 source=$3 digest=$4
[[ $run =~ ^[1-9][0-9]*$ && $artifact =~ ^[1-9][0-9]*$ && $source =~ ^[0-9a-f]{40}$ && $digest =~ ^[0-9a-f]{64}$ ]]
work=$(mktemp -d "$base/.stage.XXXXXX")
trap 'rm -rf "$work"' EXIT
repo=lava-chen/duya
gh api "repos/$repo/actions/runs/$run" > "$work/run.json"
gh api "repos/$repo/actions/artifacts/$artifact" > "$work/artifact.json"
gh api "repos/$repo/actions/artifacts/$artifact/zip" > "$work/signed.zip"
python3 - "$work" "$run" "$artifact" "$source" "$digest" <<'PY'
import hashlib,json,pathlib,stat,sys,zipfile
root=pathlib.Path(sys.argv[1]); run_id,artifact_id=map(int,sys.argv[2:4]); source,digest=sys.argv[4:]
r=json.loads((root/'run.json').read_text()); a=json.loads((root/'artifact.json').read_text())
assert r['id']==run_id and r['path']=='.github/workflows/linux-rpm-sign.yml' and r['head_branch']=='master' and r['event']=='workflow_dispatch' and r['status']=='completed' and r['conclusion']=='success'
assert all(r[k]['id']==1206648197 and r[k]['full_name'].lower()=='lava-chen/duya' for k in ('repository','head_repository'))
assert a['id']==artifact_id and a['name']==f"linux-rpm-signed-candidate-{run_id}-{r['run_attempt']}" and not a['expired'] and a['workflow_run']['id']==run_id and a['workflow_run']['head_sha']==r['head_sha'] and a['workflow_run']['repository_id']==1206648197 and a['workflow_run']['head_repository_id']==1206648197
assert a['digest']==f'sha256:{digest}'
archive=root/'signed.zip'; assert archive.stat().st_size==a['size_in_bytes']; assert hashlib.file_digest(archive.open('rb'),'sha256').hexdigest()==digest
expected={'DUYA-0.1.3-x86_64.rpm','DUYA-RPM-GPG-KEY.asc','SHA256SUMS.signed','SHA256SUMS.signed.asc','signing-receipt.json'}
folder=root/'candidate';folder.mkdir()
with zipfile.ZipFile(archive) as z:
    infos=z.infolist(); assert len(infos)==len(expected) and {x.filename for x in infos}==expected
    for x in infos:
        assert stat.S_IFMT(x.external_attr>>16) in (0,stat.S_IFREG) and not x.is_dir() and 0<x.file_size<(2**31 if x.filename.endswith('.rpm') else 2**18)
        with z.open(x) as src,(folder/x.filename).open('xb') as target:
            while data:=src.read(1<<20):target.write(data)
receipt=json.loads((folder/'signing-receipt.json').read_text())
assert receipt['sourceCommit']==source and receipt['version']=='0.1.3' and receipt['repository']=='lava-chen/duya' and receipt['workflowPath']=='.github/workflows/linux-rpm-candidate.yml'
assert receipt['signerFingerprint']=='E3760C8F87C8FEF2F9ABD5AC2E6AA788CB9DC0A8' and receipt['signingSubkeyFingerprint']=='345807634EF3E16000655B9D6011C101E18310A3'
assert receipt['kernelCandidate']['sourceCommit']==source and receipt['kernelCandidate']['sourceTree']==receipt['sourceTree'] and receipt['kernelCandidate']['platform']=='linux' and receipt['kernelCandidate']['arch']=='x64'
for key,name in [('signedRPM','DUYA-0.1.3-x86_64.rpm'),('publicKeySHA256','DUYA-RPM-GPG-KEY.asc')]:
    assert hashlib.file_digest((folder/name).open('rb'),'sha256').hexdigest()==receipt[key]
actual={}
for l in (folder/'SHA256SUMS.signed').read_text().splitlines():
    h,n=l.split('  '); assert n in {'DUYA-0.1.3-x86_64.rpm','DUYA-RPM-GPG-KEY.asc','signing-receipt.json'} and n not in actual
    assert hashlib.file_digest((folder/n).open('rb'),'sha256').hexdigest()==h; actual[n]=h
assert len(actual)==3
print('PASS: exact GitHub signed artifact ZIP, expected members, matching receipt SHA and checksums')
PY
# Obtain independently pinned source key, commit object and smoke harness.
"$base/tools/prepare-source.sh" "$source"
prepared="$base/tools/source-$source-verified"
tree=$(cat "$prepared/source-tree.txt")
[[ $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sourceTree"])' "$work/candidate/signing-receipt.json") == "$tree" ]]
cp "$prepared/resources/keys/DUYA-RPM-GPG-KEY.asc" "$work/candidate/pinned-key.asc"
mkdir -m700 "$work/gpg"
export GNUPGHOME="$work/gpg"
[[ $(gpg --batch --show-keys --with-colons "$work/candidate/pinned-key.asc" | awk -F: '$1=="fpr" {print $10}' | paste -sd, -) == 'E3760C8F87C8FEF2F9ABD5AC2E6AA788CB9DC0A8,345807634EF3E16000655B9D6011C101E18310A3' ]]
cmp "$work/candidate/pinned-key.asc" "$work/candidate/DUYA-RPM-GPG-KEY.asc"
gpg --batch --import "$work/candidate/pinned-key.asc"
gpg --batch --export > "$work/pinned.gpg"
gpgv --status-fd 1 --keyring "$work/pinned.gpg" "$work/candidate/SHA256SUMS.signed.asc" "$work/candidate/SHA256SUMS.signed" > "$work/validsig.txt"
grep -E '^\[GNUPG:\] VALIDSIG 345807634EF3E16000655B9D6011C101E18310A3 .* E3760C8F87C8FEF2F9ABD5AC2E6AA788CB9DC0A8$' "$work/validsig.txt"
# Hosted Ubuntu may have rpm4 without RPM6's OPENPGP tag. In that
# case defer RPM packet verification to the Fedora acceptance container,
# which ALWAYS verifies it using RPM6 before installing anything.
if [[ ${DUYA_ACCEPT_DEFER_RPM_VERIFY:-0} == 1 ]]; then
 echo 'Host RPM packet check deferred to Fedora acceptance (mandatory before DNF).' > "$work/rpmverify.txt"
else
mkdir "$work/rpmdb"
rpm --dbpath "$work/rpmdb" --import "$work/candidate/pinned-key.asc"
rpmkeys --dbpath "$work/rpmdb" --checksig -v "$work/candidate/DUYA-0.1.3-x86_64.rpm" > "$work/rpmverify.txt"
cat "$work/rpmverify.txt"
grep -Ei 'signature.*(6011c101e18310a3|345807634ef3e16000655b9d6011c101e18310a3|e3760c8f87c8fef2f9abd5ac2e6aa788cb9dc0a8).*: OK' "$work/rpmverify.txt"
rpm -qp --nosignature --qf '[%{OPENPGP:pgpsig}\n]' "$work/candidate/DUYA-0.1.3-x86_64.rpm" | grep -Ei 'key id 6011c101e18310a3$'
fi
# Reuse only inspected scripts from the exact source SHA and lock-matching Playwright.
cp -a "$prepared" "$work/smoke"
[[ ! -e "$base/input/new" && ! -e "$base/input/smoke" ]] || { echo 'Staged candidate already exists; refuse replacement'; exit 1; }
# container input directory is already owned by this test, explicitly read-only mount.
chmod -R a+rX "$work/candidate" "$work/smoke"
cp -r --preserve=mode,timestamps "$work/candidate" "$base/input/new"
cp -r --preserve=mode,timestamps "$work/smoke" "$base/input/smoke"
cp "$work/validsig.txt" "$work/rpmverify.txt" "$base/results/"
cp "$work/run.json" "$work/artifact.json" "$prepared/qa-playwright-integrity.json" "$base/results/"
printf '%s\n' "$source" > "$base/results/source-sha.txt"
printf '%s\n' "$digest" > "$base/results/signed-archive-sha.txt"
echo 'PASS: signed RPM and manifest independently verified against pinned source certificate, kernel receipt and exact GitHub artifact archive; staged read-only candidate.'
