#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd "$(dirname "$0")/.." && pwd)
[[ $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]]
source=$1
stage="$base/tools/source-$source"
[[ ! -e "$stage" ]] || { echo "Already prepared $stage"; exit 0; }
work=$(mktemp -d "$base/.source.XXXXXX")
trap 'rm -rf "$work"' EXIT
python3 - "$source" "$work" <<'PY'
import base64,hashlib,json,pathlib,subprocess,sys
sha=sys.argv[1];root=pathlib.Path(sys.argv[2]);repo='lava-chen/duya'
def api(path):return json.loads(subprocess.run(['gh','api',f'repos/{repo}/{path}'],check=True,capture_output=True).stdout)
commit=api(f'git/commits/{sha}');assert commit['sha']==sha
(root/'source-tree.txt').write_text(commit['tree']['sha']+'\n')
files=['resources/keys/DUYA-RPM-GPG-KEY.asc','apps/desktop/package.json','apps/desktop/scripts/smoke-release-preflight.mjs','apps/desktop/scripts/check-embedded-kernel.mjs','apps/desktop/scripts/release-smoke-teardown.mjs','sdk/typescript/packages/client-sdk/ws.mjs','sdk/typescript/packages/client-sdk/observe.mjs','sdk/typescript/packages/client-sdk/tree.mjs','package-lock.json','apps/desktop/resources/packaging/rpm-after-install.sh','apps/desktop/resources/packaging/rpm-after-remove.sh','apps/desktop/resources/packaging/rpm-posttrans.sh']
for name in files:
    f=api(f'contents/{name}?ref={sha}');assert f['type']=='file' and f['encoding']=='base64' and f['path']==name
    data=base64.b64decode(f['content']);assert hashlib.sha1(f'blob {len(data)}\0'.encode()+data).hexdigest()==f['sha']
    out=root/name;out.parent.mkdir(parents=True,exist_ok=True);out.write_bytes(data)
PY
mkdir -p "$work/node_modules/@playwright"
# Local Fedora reuses only matching installed Playwright versions. Hosted CI fetches
# exactly the three packages and authenticates the tarballs against the source lock.
localdeps="${DUYA_ACCEPT_LOCAL_DEPS:-$HOME/Projects/duya/node_modules}"
if [[ -d "$localdeps/@playwright/test" && -d "$localdeps/playwright" && -d "$localdeps/playwright-core" ]]; then
python3 - "$work/package-lock.json" "$localdeps" <<'PY_LOCAL'
import json,pathlib,sys
lock=json.load(open(sys.argv[1]))['packages']; local=pathlib.Path(sys.argv[2])
for name in ('@playwright/test','playwright','playwright-core'):
    expected=lock[f'node_modules/{name}']['version']; actual=json.loads((local/name/'package.json').read_text())['version']
    assert actual==expected,(name,actual,expected)
PY_LOCAL
cp -a "$localdeps/@playwright/test" "$work/node_modules/@playwright/"
cp -a "$localdeps/playwright" "$localdeps/playwright-core" "$work/node_modules/"
else
python3 - "$work" <<'PY_HOSTED'
import base64,hashlib,json,pathlib,subprocess,sys,tarfile,tempfile,os
work=pathlib.Path(sys.argv[1]); lock=json.load((work/'package-lock.json').open())['packages']
with tempfile.TemporaryDirectory() as temp_dir:
    temp=pathlib.Path(temp_dir)
    for name in ('@playwright/test','playwright','playwright-core'):
        entry=lock[f'node_modules/{name}']; version=entry['version']; integrity=entry['integrity']; algo,encoded=integrity.split('-',1)
        assert algo=='sha512'
        packed=json.loads(subprocess.run(['npm','pack','--ignore-scripts','--json','--pack-destination',str(temp),f'{name}@{version}'],check=True,capture_output=True).stdout)
        assert len(packed)==1 and packed[0]['name']==name and packed[0]['version']==version
        archive=temp/packed[0]['filename']; assert archive.parent==temp
        assert hashlib.file_digest(archive.open('rb'),algo).digest()==base64.b64decode(encoded)
        target=(work/'node_modules'/name);target.mkdir(parents=True,exist_ok=True)
        with tarfile.open(archive,'r:gz') as t:
            for member in t.getmembers():
                rel=pathlib.PurePosixPath(member.name)
                if member.isdir() and rel.parts==('package',):continue
                assert len(rel.parts)>=2 and rel.parts[0]=='package' and not rel.is_absolute() and '..' not in rel.parts and (member.isfile() or member.isdir())
                out=target.joinpath(*rel.parts[1:]); assert out.resolve().is_relative_to(target)
                if member.isdir():out.mkdir(exist_ok=True,parents=True)
                else:
                    out.parent.mkdir(exist_ok=True,parents=True)
                    with t.extractfile(member) as incoming,out.open('xb') as outgoing:
                        while data:=incoming.read(1<<20):outgoing.write(data)
                    os.chmod(out,member.mode&0o755)
        assert json.loads((target/'package.json').read_text())['version']==version
PY_HOSTED
fi
chmod -R a+rX "$work"
cp -r --preserve=mode,timestamps "$work" "$stage"
echo "PASS: exact source commit and Git blobs prepared with source-locked Playwright dependencies: $(cat "$stage/source-tree.txt")"
