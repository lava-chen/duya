#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd "$(dirname "$0")/.." && pwd)
[[ $# == 4 ]] || { echo 'usage: verify-unsigned.sh CANDIDATE_RUN_ID ARTIFACT_ID SOURCE_SHA ZIP_SHA256'; exit 2; }
run=$1 artifact=$2 source=$3 digest=$4
[[ $run =~ ^[1-9][0-9]*$ && $artifact =~ ^[1-9][0-9]*$ && $source =~ ^[0-9a-f]{40}$ && $digest =~ ^[0-9a-f]{64}$ ]]
work=$(mktemp -d "$base/.unsigned.XXXXXX")
trap 'rm -rf "$work"' EXIT
repo=lava-chen/duya
gh api "repos/$repo/actions/runs/$run" > "$work/run.json"
gh api "repos/$repo/actions/artifacts/$artifact" > "$work/artifact.json"
gh api "repos/$repo/actions/artifacts/$artifact/zip" > "$work/unsigned.zip"
gh api "repos/$repo/git/commits/$source" > "$work/source.json"
python3 - "$work" "$run" "$artifact" "$source" "$digest" <<'PY'
import hashlib,json,pathlib,stat,sys,zipfile
root=pathlib.Path(sys.argv[1]);run_id,artifact_id=map(int,sys.argv[2:4]);source,digest=sys.argv[4:]
r=json.loads((root/'run.json').read_text());a=json.loads((root/'artifact.json').read_text());commit=json.loads((root/'source.json').read_text())
assert r['id']==run_id and r['path']=='.github/workflows/linux-rpm-candidate.yml' and r['head_sha']==source and r['event']=='workflow_dispatch' and r['status']=='completed' and r['conclusion']=='success'
assert all(r[k]['id']==1206648197 and r[k]['full_name'].lower()=='lava-chen/duya' for k in ('repository','head_repository'))
assert a['id']==artifact_id and a['name']==f'linux-rpm-candidate-{source}' and not a['expired'] and a['workflow_run']['id']==run_id and a['workflow_run']['head_sha']==source and a['workflow_run']['repository_id']==1206648197 and a['workflow_run']['head_repository_id']==1206648197
assert a['digest']==f'sha256:{digest}'
archive=root/'unsigned.zip'; assert archive.stat().st_size==a['size_in_bytes']; assert hashlib.file_digest(archive.open('rb'),'sha256').hexdigest()==digest
expected={'DUYA-0.1.3-x86_64.rpm','SHA256SUMS','kernel-candidate.json'};folder=root/'candidate';folder.mkdir()
with zipfile.ZipFile(archive) as z:
    infos=z.infolist();assert len(infos)==len(expected) and {x.filename for x in infos}==expected
    for x in infos:
        assert stat.S_IFMT(x.external_attr>>16) in (0,stat.S_IFREG) and not x.is_dir() and 0<x.file_size<(2**31 if x.filename.endswith('.rpm') else 65536)
        with z.open(x) as src,(folder/x.filename).open('xb') as target:
            while data:=src.read(1<<20):target.write(data)
k=json.loads((folder/'kernel-candidate.json').read_text())
assert commit['sha']==source and k['sourceCommit']==source and k['sourceTree']==commit['tree']['sha'] and k['arch']=='x64' and k['platform']=='linux' and k['file']=='duya-kerneld'
name='DUYA-0.1.3-x86_64.rpm';actual=hashlib.file_digest((folder/name).open('rb'),'sha256').hexdigest();assert (folder/'SHA256SUMS').read_text().split()==[actual,name]
print('PASS exact authenticated unsigned candidate artifact:',actual,'source',source,'tree',k['sourceTree'])
PY
# Obtain exact reviewed postinstall/postuninstall/posttrans scriptlets through
# immutable source API, independently of the artifact. Verify Git blob IDs.
python3 - "$work/candidate" "$source" <<'PY_SCRIPTLET'
import base64,hashlib,json,pathlib,subprocess,sys
out=pathlib.Path(sys.argv[1])/'scriptlets';out.mkdir();source=sys.argv[2]
for name in ('rpm-after-install.sh','rpm-after-remove.sh','rpm-posttrans.sh'):
    path='apps/desktop/resources/packaging/'+name
    f=json.loads(subprocess.run(['gh','api',f'repos/lava-chen/duya/contents/{path}?ref={source}'],check=True,capture_output=True).stdout)
    assert f['type']=='file' and f['path']==path and f['encoding']=='base64'
    data=base64.b64decode(f['content']);assert hashlib.sha1(f'blob {len(data)}\0'.encode()+data).hexdigest()==f['sha']
    (out/name).write_bytes(data)
PY_SCRIPTLET
[[ ! -e "$base/input/unsigned-diagnostic" ]] || { echo 'Refuse replacing staged diagnostic candidate'; exit 3; }
cp -r --preserve=mode,timestamps "$work/candidate" "$base/input/unsigned-diagnostic"
cp "$work/run.json" "$base/results/unsigned-run.json";cp "$work/artifact.json" "$base/results/unsigned-artifact.json";cp "$work/source.json" "$base/results/unsigned-source.json"
printf '%s\n' "$digest" > "$base/results/unsigned-archive-sha.txt"
echo 'Staged exact candidate only for disposable-signature diagnosis; no release signing.'
