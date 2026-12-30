#!/usr/bin/env python3
"""Explicit operator-approved draft and promotion. Never signs, rebuilds or overwrites."""
import json, os, pathlib, subprocess, tempfile, time
from assemble import (
    P, ROOT, REPO_ID, SOURCE, TREE, VERSION, TAG, RPM, INSTALLERS, SIGNED_META, STAGE_FILES,
    BRANCH, HEX, need, run, api, digest, source_check, checked_run, checked_jobs, artifact, fetch, sums, verify_signed
)
PUBLIC=INSTALLERS|SIGNED_META|{"SHA256SUMS","release-manifest.json","RPM-ACCEPTANCE.json"}
REQUIRED={"signature","freshInstall","legacyUpgrade","reinstall","launch","uninstall","coexistence"}
STAGING_COMMIT="eee839922be4203eee1ca5dd05c6fe69268f406a"
STAGING_RUN=52779182652
def approved(mode):
    need(os.environ.get("GITHUB_REPOSITORY")==ROOT and os.environ.get("GITHUB_REF")=="refs/heads/"+BRANCH and
         os.environ.get("GITHUB_ACTOR")=="lava-chen" and os.environ.get("GITHUB_EVENT_NAME")=="workflow_dispatch",
         "publication not dispatched by owner from isolated branch")
    need(os.environ.get("APPROVAL")==f"approve-{mode}-{VERSION}","missing explicit publication approval")
    p=json.loads(os.environ["ACCEPTANCE_JSON"])
    need(set(p)=={"sourceCommit","signedRPMSHA256","platform","checks","reportSHA256"} and
         p["sourceCommit"]==SOURCE and p["platform"]=="Fedora 45 x86_64" and
         HEX(64).fullmatch(p["signedRPMSHA256"]) and HEX(64).fullmatch(p["reportSHA256"]) and
         set(p["checks"])==REQUIRED and all(x=="PASS" for x in p["checks"].values()),
         "native acceptance evidence incomplete")
    return p
def tag_sha(allow_missing=False):
    q=subprocess.run(["gh","api",f"repos/{ROOT}/git/ref/tags/{TAG}"],capture_output=True,text=True)
    if q.returncode:
        need(allow_missing and ("HTTP 404" in q.stderr or "Not Found" in q.stderr),f"tag lookup error: {q.stderr}")
        return None
    o=json.loads(q.stdout)["object"]
    need(o["type"]=="commit" and o["sha"]==SOURCE,"existing tag is not exact reviewed source")
    return o["sha"]
def lookup_release():
    releases=api("releases?per_page=100")
    candidates=[a for a in releases if a["tag_name"]==TAG]
    need(len(candidates)<=1,"duplicate matching releases")
    return candidates[0] if candidates else None
def remote_assets(release,directory,*,allow_missing):
    # GitHub reports digest once the upload finishes. Never silently omit an
    # asset hash; verify both size and SHA256, and never clobber.
    byname={x["name"]:x for x in api(f"releases/{release['id']}/assets?per_page=100")}
    need(set(byname)<=PUBLIC,"unexpected existing release assets")
    for name,remote in byname.items():
        for _ in range(10):
            if remote.get("digest"): break
            time.sleep(3)
            remote=api(f"releases/assets/{remote['id']}")
        local=directory/name
        need(remote["state"]=="uploaded" and remote["size"]==local.stat().st_size and remote.get("digest")=="sha256:"+digest(local),
             "uploaded asset integrity mismatch: "+name)
    missing=PUBLIC-set(byname)
    need(allow_missing or not missing,"required assets absent: "+str(missing))
    return missing
def load_stage(directory, temp, proof):
    rid=int(os.environ["STAGE_RUN"]); aid=int(os.environ["STAGE_ARTIFACT"])
    sha=os.environ["STAGE_COMMIT"]; zip_digest=os.environ["STAGE_DIGEST"]
    need(sha==STAGING_COMMIT and rid==STAGING_RUN and HEX(64).fullmatch(zip_digest),"staging input must pin the reviewed assembly run and commit")
    r=checked_run(rid,".github/workflows/release-desktop.yml",sha=sha,branch=BRANCH)
    checked_jobs(r,{"assemble":{"Assemble and verify exact reviewed six installers","Store ready release bytes without publication"}})
    a=artifact(r,f"desktop-0.1.3-verified-release-{rid}-{r['run_attempt']}",aid,zip_digest)
    fetch(a,directory,STAGE_FILES,INSTALLERS)
    sums(directory,"ASSEMBLY-SHA256SUMS",STAGE_FILES-{"ASSEMBLY-SHA256SUMS"})
    sums(directory,"SHA256SUMS",INSTALLERS)
    m=json.loads((directory/"release-manifest.json").read_text())
    need(m["repository"]==ROOT and m["sourceCommit"]==SOURCE and m["sourceTree"]==TREE and m["tag"]==TAG and m["version"]==VERSION and
         m["assemblyCommit"]==sha and m["assemblyRunId"]==rid and set(m["assets"])==INSTALLERS|SIGNED_META|{"SHA256SUMS"},
         "stage manifest provenance mismatch")
    for name,claimed in m["assets"].items():
        p=directory/name
        need(claimed=={"sha256":digest(p),"bytes":p.stat().st_size},"stage asset mismatch "+name)
    verify_signed(directory,temp,verify_original=False)
    need(proof["signedRPMSHA256"]==digest(directory/RPM),"reviewed signed RPM differs from staged bytes")
    acceptance={**proof,"schema":1,"status":"PASS","stagingArtifactId":aid,"stagingArchiveSHA256":zip_digest,
                "scope":{"launch":"nonroot Xvfb installed Desktop Coding, protected embedded Kernel, graceful exit; not GNOME Software/full desktop",
                         "coexistence":"synthetic packages occupying the exact legacy Duya and zcode conflict paths, with state sentinels; not a real old-app migration"}}
    (directory/"RPM-ACCEPTANCE.json").write_text(json.dumps(acceptance,sort_keys=True,indent=2)+"\n")
    notes=(directory/"RELEASE-NOTES.md").read_text()
    marker="<!-- RPM_ACCEPTANCE_REQUIRED -->"
    need(notes.count(marker)==1,"release notes lack explicit acceptance placeholder")
    notes=notes.replace(marker,"The exact signed RPM also passed independent Fedora 45 x86-64 installation, 0.1.2 upgrade, same-version reinstall and final uninstall checks. The launch check exercised nonroot Desktop Coding with the protected embedded Kernel under Xvfb and confirmed graceful exit; it was not a GNOME Software or full-desktop acceptance. Coexistence checks used packages occupying the exact legacy Duya/zcode conflict paths with state sentinels, not a full migration from real legacy applications. See `RPM-ACCEPTANCE.json` for the exact tested RPM SHA256, scope and acceptance report digest.\n\nRPM 已通过 Fedora 45 同版签名制品验收：安装、0.1.2 升级、重装、卸载；非 root 的 Xvfb 环境验证实际 Coding 界面、受保护内嵌 Kernel 及正常退出，旧 Duya/zcode 冲突路径由测试包占位验证。不代表 GNOME Software 或真实旧应用数据迁移验收。")
    (directory/"RELEASE-NOTES.md").write_text(notes)

def execute(mode):
    proof=approved(mode)
    source_check()
    with tempfile.TemporaryDirectory(prefix="desktop013-publish-") as td:
        temp=P(td); files=temp/"files"
        load_stage(files,temp,proof)
        release=lookup_release()
        if mode=="draft":
            need(not release or release["draft"],"refusing to modify a public release")
            if tag_sha(allow_missing=True) is None:
                run("gh","api","-X","POST",f"repos/{ROOT}/git/refs","-f","ref=refs/tags/"+TAG,"-f","sha="+SOURCE,capture_output=True)
            need(tag_sha()==SOURCE,"tag verification failed")
            if not release:
                run("gh","release","create",TAG,"--repo",ROOT,"--verify-tag","--draft","--title",f"Duya Desktop {VERSION}","--notes-file",files/"RELEASE-NOTES.md")
                release=lookup_release()
            need(release and release["draft"] and release["tag_name"]==TAG,"draft release verification failed")
            need(release["body"].rstrip()==(files/"RELEASE-NOTES.md").read_text().rstrip(),"draft body mismatch")
            missing=remote_assets(release,files,allow_missing=True)
            if missing:
                run("gh","release","upload",TAG,"--repo",ROOT,*[files/x for x in sorted(missing)])
            remote_assets(release,files,allow_missing=False)
            need(lookup_release()["draft"],"draft inadvertently published")
            print(f"DRAFT VERIFIED (not public): {release['html_url']}")
        else:
            need(release and release["draft"] and tag_sha()==SOURCE,"only an exact validated draft can be published")
            remote_assets(release,files,allow_missing=False)
            need(release["body"].rstrip()==(files/"RELEASE-NOTES.md").read_text().rstrip(),"draft release notes changed after acceptance")
            run("gh","release","edit",TAG,"--repo",ROOT,"--draft=false","--prerelease=false","--latest")
            release=lookup_release()
            need(release and not release["draft"] and not release["prerelease"] and tag_sha()==SOURCE,"release state or tag mismatch")
            remote_assets(release,files,allow_missing=False)
            print(f"PUBLISHED VERIFIED: {release['html_url']}")
if __name__=="__main__":
    mode=os.environ["MODE"]
    need(mode in ("draft","publish"),"invalid mode")
    execute(mode)
