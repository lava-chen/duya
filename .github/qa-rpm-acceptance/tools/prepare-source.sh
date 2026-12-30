#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd "$(dirname "$0")/.." && pwd)
[[ $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]]
source=$1
stage="$base/tools/source-$source-verified"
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
# The committed lock records exact versions but no integrity hashes for these
# packages. Pin the authoritative npm Registry's SHA512 metadata independently.
# Values checked 2026-12-30 with npm view --registry=https://registry.npmjs.org
# <package>@1.60.0 dist.integrity. Never resolve latest or trust an unpinned tarball.
python3 - "$work" <<'PY_HOSTED'
import base64,hashlib,json,pathlib,subprocess,sys,tarfile,tempfile,os
from urllib.parse import quote
work=pathlib.Path(sys.argv[1]); lock=json.load((work/'package-lock.json').open())['packages']
pins={
 '@playwright/test': 'sha512-O71yZIbAh/PxDMNGns37GHBIfrVkEVyn+AXyIa5dOTfb4/xNvRWV+Vv/NMbNCtODB/pO7vLlF2OTmMVLhmr7Ag==',
 'playwright': 'sha512-hheHdokM8cdqCb0lcE3s+zT4t4W+vvjpGxsZlDnikarzx8tSzMebh3UiFtgqwFwnTnjYQcsyMF8ei2mCO/tpeA==',
 'playwright-core': 'sha512-9bW6zvX/m0lEbgTKJ6YppOKx8H3VOPBMOCFh2irXFOT4BbHgrx5hPjwJYLT40Lu+4qtD36qKc/Hn56StUW57IA=='
}
provenance={}
with tempfile.TemporaryDirectory() as temp_dir:
    temp=pathlib.Path(temp_dir)
    for name,integrity in pins.items():
        entry=lock[f'node_modules/{name}']; version=entry['version']
        assert version=='1.60.0' and entry.get('integrity',integrity)==integrity
        algo,encoded=integrity.split('-',1);assert algo=='sha512'
        packed=json.loads(subprocess.run(['npm','pack','--registry=https://registry.npmjs.org','--ignore-scripts','--json','--pack-destination',str(temp),f'{name}@{version}'],check=True,capture_output=True).stdout)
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
        provenance[name]={'version':version,'sha512SRI':integrity,'metadataURL':f'https://registry.npmjs.org/{quote(name,safe="")}/{version}','metadataCheckedDate':'2026-12-30','actualTarballDigestMatched':True}
(work/'qa-playwright-integrity.json').write_text(json.dumps(provenance,indent=2)+'\n')
print('PASS: source-lock versions and independently pinned official npm registry tarball SHA512 digests')
PY_HOSTED
chmod -R a+rX "$work"
cp -r --preserve=mode,timestamps "$work" "$stage"
echo "PASS: exact source commit and Git blobs prepared with source-lock version and official npm SHA512-verified Playwright dependencies: $(cat "$stage/source-tree.txt")"
