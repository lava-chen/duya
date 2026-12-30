#!/usr/bin/env python3
"""Read-only exact-source Duya Desktop 0.1.3 assembly. No source changes, secrets or publication."""
import argparse, base64, concurrent.futures, hashlib, importlib.util, json, os, pathlib, re, shutil, stat, subprocess, tempfile, time, zipfile

P=pathlib.Path
ROOT="lava-chen/duya"
REPO_ID=1206648197
SOURCE="3dd75dc8cc7a8760c92daa9ffa018d63067e428d"
TREE="33d405c14e1971bd030ea948a84a2ed8bdbc6f53"
DESKTOP_RUN=52775762474
SIGN_RUN=52777227415
SIGN_ART=18251711931
SIGN_DIGEST="6023062641ec33cb7f641d8d10c33c7688a73f786aa67b520b8daca8dc28f528"
PRIMARY="E3760C8F87C8FEF2F9ABD5AC2E6AA788CB9DC0A8"
SUBKEY="345807634EF3E16000655B9D6011C101E18310A3"
CERT_DIGEST="861a35c6154a5560d81cee9f12fd66978c416b66aebcc72e1a1a65096f88c2bf"
BRANCH="release/desktop-0.1.3-assembly"
VERSION="0.1.3"; TAG=f"desktop/v{VERSION}"
RPM=f"DUYA-{VERSION}-x86_64.rpm"
DEB=f"DUYA-{VERSION}-amd64.deb"
MAC={arch:{f"DUYA-{VERSION}-{arch}.{ext}" for ext in ("dmg","zip")} for arch in ("arm64","x64")}
INSTALLERS={RPM,DEB,*MAC["arm64"],*MAC["x64"]}
SIGNED_META={"DUYA-RPM-GPG-KEY.asc","SHA256SUMS.signed","SHA256SUMS.signed.asc","signing-receipt.json"}
STAGE_FILES=INSTALLERS|SIGNED_META|{"SHA256SUMS","release-manifest.json","RELEASE-NOTES.md","ASSEMBLY-SHA256SUMS"}
HEX=lambda n:re.compile(f"[0-9a-f]{{{n}}}")
BASE=P(__file__).resolve().parents[2]

def need(check, reason):
    if not check: raise RuntimeError(reason)
def run(*args, **kwargs):
    return subprocess.run([str(x) for x in args], check=True, **kwargs)
def api(path):
    return json.loads(run("gh","api",f"repos/{ROOT}/{path}",capture_output=True,text=True).stdout)
def digest(path):
    with path.open("rb") as f: return hashlib.file_digest(f,"sha256").hexdigest()
def source_check():
    commit=api(f"git/commits/{SOURCE}")
    need(commit["sha"]==SOURCE and commit["tree"]["sha"]==TREE,"source commit/tree mismatch")
    compare=api(f"compare/{SOURCE}...master")
    need(compare["behind_by"]==0 and compare["merge_base_commit"]["sha"]==SOURCE,"source not reachable from master")
    pkg=api(f"contents/apps/desktop/package.json?ref={SOURCE}")
    need(json.loads(base64.b64decode(pkg["content"]))["version"]==VERSION,"wrong source package version")
def checked_run(rid, path, sha=SOURCE, branch="master"):
    r=api(f"actions/runs/{rid}")
    need(r["id"]==rid and r["path"]==path and r["event"]=="workflow_dispatch" and r["head_sha"]==sha and r["head_branch"]==branch
         and r["status"]=="completed" and r["conclusion"]=="success" and
         all(r[k]["id"]==REPO_ID and r[k]["full_name"].lower()==ROOT for k in ("repository","head_repository")),"run ID, workflow, source, repository, event, branch or success mismatch")
    return r
def checked_jobs(r, expectations, *,exact=False):
    result=api(f"actions/runs/{r['id']}/attempts/{r['run_attempt']}/jobs?per_page=100")
    jobs={j["name"]:j for j in result["jobs"]}
    if exact: need(set(jobs)==set(expectations),"unexpected run jobs")
    for name,steps in expectations.items():
        need(name in jobs and jobs[name]["conclusion"]=="success" and steps <= {s["name"] for s in jobs[name]["steps"] if s["conclusion"]=="success"},f"missing successful gate: {name}")
    return jobs
def artifact(r,name,id_pin=None,digest_pin=None):
    items=[a for a in api(f"actions/runs/{r['id']}/artifacts?per_page=100")["artifacts"] if a["name"]==name]
    need(len(items)==1,"expected unique artifact "+name)
    a=items[0]; w=a["workflow_run"]
    need(not a["expired"] and w["id"]==r["id"] and w["head_sha"]==r["head_sha"] and w["repository_id"]==REPO_ID and w["head_repository_id"]==REPO_ID and
         (id_pin is None or a["id"]==id_pin) and (digest_pin is None or a["digest"]=="sha256:"+digest_pin) and
         re.fullmatch(r"sha256:[0-9a-f]{64}",a.get("digest","")) and 0<a["size_in_bytes"]<2**31,
         "artifact identity/size/archive digest mismatch: "+name)
    return {"runId":r["id"],"attempt":r["run_attempt"],"artifactId":a["id"],"name":name,"archiveSHA256":a["digest"][7:],"archiveBytes":a["size_in_bytes"],"sourceCommit":r["head_sha"]}
def fetch(a,out,expected,large):
    out.mkdir()
    zpath=out.parent/(str(a["artifactId"])+".zip")
    with zpath.open("xb") as f:
        run("gh","api",f"repos/{ROOT}/actions/artifacts/{a['artifactId']}/zip",stdout=f,timeout=900)
    need(zpath.stat().st_size==a["archiveBytes"] and digest(zpath)==a["archiveSHA256"],"GitHub archive hash/size mismatch")
    with zipfile.ZipFile(zpath) as z:
        members=z.infolist()
        need(len(members)==len(expected) and {m.filename for m in members}==expected,"unexpected/duplicate/non-flat ZIP members")
        for m in members:
            need(stat.S_IFMT(m.external_attr>>16) in (0,stat.S_IFREG) and not m.is_dir() and 0<m.file_size<(2**31 if m.filename in large else 1024*1024),"unsafe ZIP entry "+m.filename)
            with z.open(m) as inp,(out/m.filename).open("xb") as dst: shutil.copyfileobj(inp,dst)
    zpath.unlink()
def sums(directory, filename, expected):
    records={}
    for line in (directory/filename).read_text().splitlines():
        match=re.fullmatch(r"([0-9a-f]{64}) [ *]([^/\\]+)",line)
        need(match and match[2] not in records,f"invalid or duplicate checksum in {filename}")
        records[match[2]]=match[1]
    need(set(records)==expected and all(digest(directory/name)==sha for name,sha in records.items()),"checksum set or bytes mismatch: "+filename)
    return records
def write_sums(directory, filename, files):
    (directory/filename).write_text("".join(f"{digest(directory/name)}  {name}\n" for name in sorted(files)))
def receipt(directory,platform,arch):
    k=json.loads((directory/"kernel-candidate.json").read_text())
    need(k["schema"]==1 and k["sourceCommit"]==SOURCE and k["sourceTree"]==TREE and k["platform"]==platform and k["arch"]==arch and
         k["file"]=="duya-kerneld" and isinstance(k["bytes"],int) and k["bytes"]>0 and HEX(64).fullmatch(k["sha256"]), "candidate Kernel receipt mismatch")
    return k
def verify_signed(directory,temp,*,verify_original=True):
    s=json.loads((directory/"signing-receipt.json").read_text())
    rd=sums(directory,"SHA256SUMS.signed",{RPM,"DUYA-RPM-GPG-KEY.asc","signing-receipt.json"})
    need(s["repository"]==ROOT and s["sourceCommit"]==SOURCE and s["sourceTree"]==TREE and s["version"]==VERSION and
         s["signedRPM"]==rd[RPM] and s["publicKeySHA256"]==rd["DUYA-RPM-GPG-KEY.asc"]==CERT_DIGEST and
         s["signerFingerprint"]==PRIMARY and s["signingSubkeyFingerprint"]==SUBKEY and HEX(64).fullmatch(s["cpioSHA256BeforeAndAfter"]) and
         HEX(64).fullmatch(s["unsignedRPM"]) and s["status"]=="candidate only; not published","signed receipt does not match pinned source/key/bytes")
    if verify_original:
        old=checked_run(s["runId"],".github/workflows/linux-rpm-candidate.yml")
        a=artifact(old,f"linux-rpm-candidate-{SOURCE}",s["artifactId"],s["archiveSHA256"])
        need(old["run_attempt"]==s["runAttempt"] and a["archiveBytes"]==s["archiveBytes"] and s["workflowPath"]==".github/workflows/linux-rpm-candidate.yml","receipt source artifact mismatch")
    key=directory/"DUYA-RPM-GPG-KEY.asc"
    home=temp/"gnupg"; home.mkdir(mode=0o700)
    env=dict(os.environ,GNUPGHOME=str(home),LC_ALL="C.UTF-8")
    rr=run("gpg","--batch","--show-keys","--with-colons",key,capture_output=True,text=True,env=env)
    fingerprints=[l.split(":")[9] for l in rr.stdout.splitlines() if l.startswith("fpr:")]
    need(fingerprints==[PRIMARY,SUBKEY],"public certificate fingerprints differ")
    run("gpg","--batch","--import",key,env=env,capture_output=True)
    status=run("gpg","--batch","--status-fd","1","--verify",directory/"SHA256SUMS.signed.asc",directory/"SHA256SUMS.signed",env=env,capture_output=True,text=True).stdout
    need(any(l.startswith("[GNUPG:] VALIDSIG "+SUBKEY+" ") and l.split()[-1]==PRIMARY for l in status.splitlines()),"signed manifest issuer mismatch")
    # Reuse the already reviewed source verifier with RPM 6 in the same pinned Fedora base.
    spec=importlib.util.spec_from_file_location("reviewed_rpm_verifier",BASE/"scripts/linux-signing/sign.py")
    module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    need(module.inspect_rpm(directory/RPM,VERSION)[0]=="duya-desktop-new","signed RPM metadata mismatch")
    module.verify_signed(directory/RPM,key,temp/"rpmdb",PRIMARY,SUBKEY)
    need(module.sha_file_contents(directory/RPM)==s["cpioSHA256BeforeAndAfter"],"signed RPM cpio digest mismatch")
    return s

def stage(output):
    source_check()
    d=checked_run(DESKTOP_RUN,".github/workflows/release-desktop.yml")
    common={"Pin source and build native Kernel","Build and stage candidate","Record exact candidate receipts and checksums","Run actions/upload-artifact@v4"}
    checked_jobs(d,{"Candidate linux-x64":common|{"Install and run exact native DEB; verify clean exit and removal"},
                    **{f"Candidate darwin-{arch}":common|{"Mount native DMG; verify ZIP contains same native build"} for arch in MAC}},exact=True)
    s=checked_run(SIGN_RUN,".github/workflows/linux-rpm-sign.yml")
    checked_jobs(s,{"preflight":{"Verify exact CI input prior to signing approval"},
                    "sign":{"Recheck original immutable artifact without key access","Sign and verify copied RPM and SHA256SUMS","Store signed candidate and provenance (never publishes a release)"}})
    inputs={
        "linux-x64":artifact(d,f"desktop-candidate-linux-x64-{SOURCE}",18250254722,"41e18f191aba62c22b2a17f9541cf7e5bcc6364b785c19dc81c0945d8a636c7e"),
        "darwin-arm64":artifact(d,f"desktop-candidate-darwin-arm64-{SOURCE}",18250998469,"68185dce2c796864a3c162f4ec4182900f9804a681f0c84997c660135f6f7c28"),
        "darwin-x64":artifact(d,f"desktop-candidate-darwin-x64-{SOURCE}"),
        "rpm":artifact(s,f"linux-rpm-signed-candidate-{SIGN_RUN}-1",SIGN_ART,SIGN_DIGEST)
    }
    output.mkdir()
    with tempfile.TemporaryDirectory(prefix="desktop-013-assembly-") as tmp:
        temp=P(tmp)
        matrix={"linux-x64":{DEB},"darwin-arm64":MAC["arm64"],"darwin-x64":MAC["x64"],"rpm":{RPM}}
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
            futures=[executor.submit(fetch,inputs[t],temp/t,matrix[t]|(SIGNED_META if t=="rpm" else {"SHA256SUMS","kernel-candidate.json"}),matrix[t]) for t in inputs]
            for f in futures: f.result()
        for t in ("linux-x64","darwin-arm64","darwin-x64"):
            platform,arch=t.split("-")
            inputs[t]["kernelReceipt"]=receipt(temp/t,platform,arch)
            inputs[t]["checksums"]=sums(temp/t,"SHA256SUMS",matrix[t])
            for name in matrix[t]: shutil.copyfile(temp/t/name,output/name)
        signed=verify_signed(temp/"rpm",temp)
        inputs["rpm"]["signingReceipt"]=signed
        for name in {RPM}|SIGNED_META: shutil.copyfile(temp/"rpm"/name,output/name)
    write_sums(output,"SHA256SUMS",INSTALLERS)
    assets={name:{"sha256":digest(output/name),"bytes":(output/name).stat().st_size} for name in sorted(INSTALLERS|SIGNED_META|{"SHA256SUMS"})}
    manifest={"schema":1,"repository":ROOT,"tag":TAG,"version":VERSION,"sourceCommit":SOURCE,"sourceTree":TREE,"assemblyCommit":os.environ.get("GITHUB_SHA"),"assemblyRunId":int(os.environ.get("GITHUB_RUN_ID","0")),"inputs":inputs,"assets":assets,
              "checks":{"desktopNativeGates":"PASS","rpmSignatureAndManifest":"PASS","rpmNativeAcceptance":"SEPARATE_REQUIRED"},
              "platformLimits":{"windows":"not available","macos":"no Developer ID signing or notarization asserted","deb":"not signed APT repository"}}
    (output/"release-manifest.json").write_text(json.dumps(manifest,indent=2)+"\n")
    shutil.copyfile(BASE/"scripts/release-013/RELEASE-NOTES.md",output/"RELEASE-NOTES.md")
    write_sums(output,"ASSEMBLY-SHA256SUMS",STAGE_FILES-{"ASSEMBLY-SHA256SUMS"})
    print(json.dumps({"status":"STAGED_ONLY","source":SOURCE,"tree":TREE,"assets":assets,"releaseManifestSHA256":digest(output/"release-manifest.json"),"assemblyChecksumsSHA256":digest(output/"ASSEMBLY-SHA256SUMS")},indent=2))

if __name__=="__main__":
    p=argparse.ArgumentParser(); p.add_argument("out",type=P); stage(p.parse_args().out.resolve())
