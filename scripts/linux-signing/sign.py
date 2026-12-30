#!/usr/bin/env python3
"""Approval-triggered local release signing; no install, upload, or private-key export."""
from __future__ import annotations
import argparse, base64, datetime, hashlib, json, os, pathlib, re, shutil, stat, subprocess, sys, tempfile, zipfile

ROOT = "lava-chen/duya"
REPO_ID = 1206648197
WORKFLOW = ".github/workflows/linux-rpm-candidate.yml"
FPR = "E3760C8F87C8FEF2F9ABD5AC2E6AA788CB9DC0A8"
ACTIVE_SUBKEY_FPR = "345807634EF3E16000655B9D6011C101E18310A3"
REQUIRED_STEPS = {"Pin source and build Kernel", "Build RPM candidate", "Verify RPM payload and launch it", "Run actions/upload-artifact@v4"}
BASE = pathlib.Path.cwd() / "linux-signing-output"
HEX40 = re.compile(r"[0-9a-f]{40}")
HEX64 = re.compile(r"[0-9a-f]{64}")
VER = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")

def need(ok, reason):
    if not ok:
        raise RuntimeError(reason)

def cmd(*args, env=None, check=True):
    env = dict(os.environ) if env is None else dict(env)
    env["LC_ALL"]="C.UTF-8"
    return subprocess.run([str(a) for a in args], capture_output=True, text=True, check=check, env=env)

def api(path):
    return json.loads(cmd("gh", "api", f"repos/{ROOT}/{path}").stdout)

def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()

def validate_ci(run_id, sha, artifact_id):
    run = api(f"actions/runs/{run_id}")
    need(run["id"] == run_id and run["path"] == WORKFLOW and run["name"] == "Linux RPM candidate",
         "Wrong workflow; only Linux RPM candidate is accepted")
    need(run["head_sha"] == sha and run["event"] == "workflow_dispatch" and run["status"] == "completed" and run["conclusion"] == "success",
         "Run SHA, event, or success gate does not match approved candidate")
    need(all(run.get(k, {}).get("id") == REPO_ID and run[k]["full_name"].lower() == ROOT for k in ("repository", "head_repository")),
         "Run is not from the expected repository itself")
    compare = api(f"compare/{sha}...master")
    need(compare["behind_by"] == 0 and compare["merge_base_commit"]["sha"] == sha, "Approved source must be merged into master")
    jobs = api(f"actions/runs/{run_id}/attempts/{run['run_attempt']}/jobs?per_page=100")
    candidate = [j for j in jobs["jobs"] if j["name"] == "candidate" and j["conclusion"] == "success"]
    need(len(candidate) == 1 and REQUIRED_STEPS.issubset({s["name"] for s in candidate[0]["steps"] if s["conclusion"] == "success"}),
         "Expected candidate build, parity/smoke and artifact upload steps did not pass")
    arts = api(f"actions/runs/{run_id}/artifacts?per_page=100")
    eligible = [a for a in arts["artifacts"] if a["name"] == f"linux-rpm-candidate-{sha}"]
    need(len(eligible) == 1 and eligible[0]["id"] == artifact_id, "Artifact ID does not uniquely match the approved run and SHA")
    art = eligible[0]
    need(not art["expired"] and art["workflow_run"]["id"] == run_id and art["workflow_run"]["head_sha"] == sha
         and art["workflow_run"]["repository_id"] == REPO_ID and art["workflow_run"]["head_repository_id"] == REPO_ID,
         "Artifact expired or belongs to a different run/repository/SHA")
    artifact_sha = art["digest"]
    need(artifact_sha.startswith("sha256:") and HEX64.fullmatch(artifact_sha[7:]) and 0 < art["size_in_bytes"] < 2**31, "No valid GitHub archive digest/size")
    commit = api(f"git/commits/{sha}")
    need(commit["sha"] == sha and HEX40.fullmatch(commit["tree"]["sha"]), "Commit provenance does not match")
    package = api(f"contents/apps/desktop/package.json?ref={sha}")
    version = json.loads(base64.b64decode(package["content"]))["version"]
    need(VER.fullmatch(version), "Desktop source version is not stable semver")
    return {"runId": run_id, "jobId": candidate[0]["id"], "runAttempt": run["run_attempt"], "artifactId": artifact_id,
            "runUrl": run["html_url"], "sourceCommit": sha, "sourceTree": commit["tree"]["sha"], "repository": ROOT,
            "workflowPath": WORKFLOW, "archiveSHA256": artifact_sha[7:], "archiveBytes": art["size_in_bytes"],
            "version": version}

def obtain_archive(p, dest, archive):
    if archive is not None:
        # A transferred/cached archive has no authority until GitHub's exact digest matches.
        shutil.copyfile(archive, dest)
    else:
        with dest.open("xb") as out:
            subprocess.run(["gh", "api", f"repos/{ROOT}/actions/artifacts/{p['artifactId']}/zip"],
                           stdout=out, check=True, timeout=1800)
    need(dest.stat().st_size == p["archiveBytes"] and digest(dest) == p["archiveSHA256"],
         "Downloaded ZIP differs from authenticated GitHub artifact digest/size")

def extract(p, archive, work):
    package = f"DUYA-{p['version']}-x86_64.rpm"
    expected = {package, "SHA256SUMS", "kernel-candidate.json"}
    with zipfile.ZipFile(archive) as z:
        infos = z.infolist()
        need({i.filename for i in infos} == expected and len(infos) == 3, "ZIP must contain exactly the three expected files")
        for i in infos:
            mode = i.external_attr >> 16
            need(stat.S_IFMT(mode) in (0, stat.S_IFREG) and not i.is_dir(), "Non-regular archive entry")
            limit = 2**31 if i.filename == package else 65536
            need(0 < i.file_size < limit, "Unexpected archive member size")
            with z.open(i) as f, (work / i.filename).open("xb") as out:
                shutil.copyfileobj(f, out)
    rpm = work / package
    sums = (work / "SHA256SUMS").read_text()
    match = re.fullmatch(r"([0-9a-f]{64}) [ *]" + re.escape(package) + r"\n?", sums)
    need(match and digest(rpm) == match[1], "CI checksum does not bind exactly the candidate RPM")
    k = json.loads((work / "kernel-candidate.json").read_text())
    need(k["schema"] == 1 and k["sourceCommit"] == p["sourceCommit"] and k["sourceTree"] == p["sourceTree"]
         and k["platform"] == "linux" and k["arch"] == "x64" and k["file"] == "duya-kerneld" and k["bytes"] > 0
         and HEX64.fullmatch(k["sha256"]), "Kernel receipt differs from approved candidate")
    return rpm, k, match[1]

def inspect_rpm(path, version):
    query_format = "%{NAME}\t%{VERSION}\t%{RELEASE}\t%{ARCH}\t%{PAYLOADSHA256}\t%{SHA256HEADER}\n"
    out = cmd("rpm", "-qp", "--nosignature", "--qf", query_format, path).stdout.strip().split("\t")
    need(len(out) == 6 and out[0] == "duya-desktop-new" and out[1] == version and out[2] and out[3] == "x86_64" and HEX64.fullmatch(out[4].lower()) and HEX64.fullmatch(out[5].lower()),
         "Unexpected RPM name/version/release/arch/payload digest")
    return out

def checksig(path, db=None):
    args = ["rpm", "-Kv", str(path)]
    if db is not None:
        args[1:1] = ["--dbpath", str(db)]
    r = cmd(*args, check=False)
    return r.returncode, r.stdout + r.stderr

def unsigned(path):
    # RPM releases differ in whether they print NOTFOUND signature entries.
    # Query all modern/legacy package-signature fields, then explicitly verify
    # digests without asking for a signature on an intentionally unsigned candidate.
    signature_fields="[%{OPENPGP:pgpsig}\n]%{RSAHEADER:pgpsig}\n%{DSAHEADER:pgpsig}\n%{SIGPGP:pgpsig}\n%{SIGGPG:pgpsig}\n"
    signatures=cmd("rpm","-qp","--nosignature","--qf",signature_fields,path).stdout.splitlines()
    need(all(item.strip()=="(none)" for item in signatures),"RPM already has an OpenPGP signature")
    r=cmd("rpm","-Kv","--nosignature",path,check=False)
    out=r.stdout+r.stderr
    need(r.returncode==0 and "Header SHA256 digest: OK" in out and
         ("Payload SHA256 digest: OK" in out or "Payload SHA256 ALT digest: OK" in out),
         f"Candidate RPM failed unsigned digest verification: {out}")
    return out

def public_key(fpr, target, env=None):
    # Public records only; never read or export secret key material.
    target.write_text(cmd("gpg", "--batch", "--armor", "--export", fpr, env=env).stdout)
    show = cmd("gpg", "--batch", "--show-keys", "--with-colons", target, env=env).stdout
    records = [l.split(":") for l in show.splitlines()]
    pubs = [r for r in records if r[0] == "pub"]
    fingerprints = [r[9] for r in records if r[0] == "fpr"]
    expiry = int(pubs[0][6] or 0) if len(pubs) == 1 else -1
    need(len(pubs) == 1 and fingerprints[0] == fpr and pubs[0][1] not in ("r","e","d") and
         (expiry == 0 or expiry > datetime.datetime.now().timestamp()), "Pinned public key mismatch, invalid or expired")

def verify_signed(path, key, db, primary, subfpr):
    db.mkdir(mode=0o700)
    cmd("rpm", "--dbpath", db, "--import", key)
    status, result = checksig(path, db)
    ok = [x.lower() for x in result.splitlines() if "signature" in x.lower() and x.rstrip().endswith(": OK")]
    keyid=subfpr[-16:].lower()
    need(status == 0 and len(ok)>=1 and all(re.search(r"(?:key id "+re.escape(keyid)+r"|key fingerprint: (?:"+primary.lower()+"|"+subfpr.lower()+r")): ok$", x) for x in ok)
         and all("NOTFOUND" in x or x.rstrip().endswith(": OK") for x in result.splitlines() if "signature" in x.lower())
         and "Header SHA256 digest: OK" in result and ("Payload SHA256 digest: OK" in result or "Payload SHA256 ALT digest: OK" in result),
         "RPM signature not positively validated by pinned key in the isolated RPM DB")
    signatures=cmd("rpm","-qp","--nosignature","--qf","[%{OPENPGP:pgpsig}\n]",path).stdout.lower().splitlines()
    need(len(signatures)==1 and re.search(r"key id "+keyid+r"$",signatures[0]),"RPM packet issuer differs from signing-only subkey")
    return result

def sha_file_contents(path):
    # Compare the actual cpio payload, without extracting or executing candidate content.
    h = hashlib.sha256()
    with subprocess.Popen(["rpm2cpio", str(path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        for data in iter(lambda: proc.stdout.read(1024*1024), b""):
            h.update(data)
        err = proc.stderr.read()
        need(proc.wait() == 0, f"RPM payload read failed: {err!r}")
    return h.hexdigest()

def sign_copy(source, out, public, db, version, fingerprint, passphrase_file, env=None):
    before = inspect_rpm(source, version)
    before_payload = sha_file_contents(source)
    unsigned(source)
    shutil.copyfile(source, out)
    # Exact signing subkey only; use the ephemeral 0600 passphrase file on this runner, never passphrase argv or log.
    subprocess.run(["rpmsign", "--define", "_openpgp_sign gpg", "--define",
                    f"_openpgp_sign_id {fingerprint}!", "--define",
                    f"_gpg_sign_cmd_extra_args --batch --pinentry-mode loopback --passphrase-file {passphrase_file}",
                    "--addsign", str(out)],
                   env=env, check=True, timeout=180)
    result = verify_signed(out, public, db, FPR, fingerprint)
    need(inspect_rpm(out, version) == before and sha_file_contents(out) == before_payload,
         "Signed RPM payload/metadata unexpectedly changed")
    return result, before_payload

def existing_release(version):
    # Existing tags anywhere in the repository must never be replaced by this signer.
    pages = json.loads(cmd("gh","api","--paginate","--slurp",f"repos/{ROOT}/releases?per_page=100").stdout)
    return any(a["name"] == f"DUYA-{version}-x86_64.rpm" for page in pages for r in page for a in r.get("assets", []))

def verify_primary_and_subkey(fpr, subfpr, env):
    # Only inspect metadata, not key material. Ensure the primary is an unavailable stub.
    listing = cmd("gpg", "--batch", "--with-colons", "--list-secret-keys", env=env).stdout
    entries = [r.split(":") for r in listing.splitlines()]
    primaries = [r for r in entries if r[0] == "sec"]
    need(len(primaries) == 1 and primaries[0][14] == "#", "CI key must not include primary secret material")
    records = [(entries[i], entries[i+1]) for i in range(len(entries)-1) if entries[i][0] == "ssb" and entries[i+1][0] == "fpr"]
    need(len(records) == 1 and records[0][1][9] == subfpr and records[0][0][14] == "+"
         and records[0][0][1] not in ("r","e","d") and records[0][0][11] == "s"
         and int(records[0][0][6] or 0) > datetime.datetime.now().timestamp(),
         "Only the explicitly pinned, active, expiring signing-only subkey may be present")
    need([r[9] for r in entries if r[0] == "fpr"][0] == fpr, "Wrong primary key")

def safe_sign(p, src, output, home, secret, passphrase, subfpr):
    env = {"PATH": os.environ.get("PATH","/usr/bin:/bin"), "HOME": str(home),
           "GNUPGHOME": str(home), "LANG":"C.UTF-8", "LC_ALL":"C.UTF-8"}
    home.mkdir(mode=0o700)
    pw = home / "passphrase"
    # Unique ephemeral runner only, permissions 0600, deleted on all exits.
    pw.write_text(passphrase+"\n")
    # Explicit subprocess input; never echo or put key/passphrase in process arguments.
    imported=subprocess.run(["gpg","--batch","--import"],input=secret,text=True,capture_output=True,env=env)
    need(imported.returncode == 0,"Signing subkey import failed; no key output logged")
    verify_primary_and_subkey(FPR,subfpr,env)
    output.mkdir()
    pub = output / "DUYA-RPM-GPG-KEY.asc"
    public_key(FPR, pub, env)
    target = output/src.name
    result, cpio = sign_copy(src,target,pub,home/"isolated-rpmdb",p["version"],subfpr,pw,env)
    receipt = {**p, "unsignedRPM": digest(src), "signedRPM": digest(target), "signerFingerprint": FPR, "signingSubkeyFingerprint": subfpr,
               "cpioSHA256BeforeAndAfter": cpio, "publicKeySHA256": digest(pub),
               "signedAtUTC": datetime.datetime.now(datetime.timezone.utc).isoformat(),
               "signatureVerification": result.replace(str(target), target.name), "status": "candidate only; not published"}
    receipt_path=output/"signing-receipt.json"
    receipt_path.write_text(json.dumps(receipt,indent=2)+"\n")
    sums = output/"SHA256SUMS.signed"
    sums.write_text(f"{digest(target)}  {target.name}\n{digest(pub)}  {pub.name}\n{digest(receipt_path)}  {receipt_path.name}\n")
    detached = output/"SHA256SUMS.signed.asc"
    # OpenPGP-sign the release manifest with the same signing subkey.
    cmd("gpg","--batch","--yes","--pinentry-mode","loopback","--passphrase-file",pw,
        "--local-user",subfpr+"!","--armor","--detach-sign","--output",detached,sums,env=env)
    gverify=cmd("gpg","--batch","--status-fd","1","--verify",detached,sums,env=env)
    need(any(line.startswith("[GNUPG:] VALIDSIG "+subfpr+" ") and line.split()[-1]==FPR for line in gverify.stdout.splitlines()),
         "Detached checksum signature does not bind expected signing subkey and primary fingerprint")
    subprocess.run(["gpgconf","--kill","gpg-agent"],env=env,check=False,capture_output=True)
    pw.unlink()

def assert_signing_subkey_pin(subfpr):
    need(subfpr == ACTIVE_SUBKEY_FPR and re.fullmatch("[0-9A-F]{40}",subfpr) and subfpr != FPR,
         "Environment signing fingerprint differs from the independently reviewed active subkey pin")

def assert_trusted_checkout(workflow_name):
    sha=os.environ.get("GITHUB_SHA","")
    workspace=os.environ.get("GITHUB_WORKSPACE","")
    need(os.environ.get("GITHUB_REPOSITORY")==ROOT and os.environ.get("GITHUB_REF")=="refs/heads/master"
         and os.environ.get("GITHUB_REPOSITORY_ID")==str(REPO_ID)
         and os.environ.get("GITHUB_EVENT_NAME")=="workflow_dispatch"
         and os.environ.get("GITHUB_WORKFLOW_REF")==ROOT+"/.github/workflows/"+workflow_name+"@refs/heads/master"
         and HEX40.fullmatch(sha) and workspace and pathlib.Path(workspace).resolve()==pathlib.Path.cwd().resolve(),
         "Allowed only in the exact trusted master workspace of the manually dispatched workflow")
    # Container checkout is owned by the hosted runner user; only allow this
    # verified workspace path, not global wildcard ownership bypass.
    result=cmd("git","-c",f"safe.directory={pathlib.Path(workspace).resolve()}",
               "rev-parse","--verify","HEAD^{commit}")
    need(result.stdout.strip()==sha,"Trusted workflow checkout source SHA does not match")

def main():
    parser = argparse.ArgumentParser(description="CI RPM signing candidate, never publishes.")
    parser.add_argument("mode", choices=("preflight","sign"))
    parser.add_argument("run", type=int, help="approved Linux RPM candidate workflow run ID")
    parser.add_argument("sha", help="approved full source SHA already on master")
    parser.add_argument("artifact", type=int, help="approved exact candidate artifact ID")
    parser.add_argument("digest", help="approved GitHub ZIP SHA256 without sha256: prefix")
    parser.add_argument("--archive", type=pathlib.Path, help="cached ZIP; digest is rechecked against GitHub and approved ID")
    parser.add_argument("--out",type=pathlib.Path,required=True)
    args = parser.parse_args()
    # Remove secrets from the process environment before launching any GH/RPM subprocess.
    subfpr=os.environ.pop("DUYA_RPM_SIGNING_SUBKEY_FPR","")
    secret=os.environ.pop("DUYA_RPM_SIGNING_SUBKEY","")
    passphrase=os.environ.pop("DUYA_RPM_SIGNING_PASSPHRASE","")
    need(HEX40.fullmatch(args.sha) and HEX64.fullmatch(args.digest) and args.run>0 and args.artifact>0, "Exact source/archive digests and numeric IDs required")
    assert_trusted_checkout("linux-rpm-sign.yml")
    os.umask(0o077)
    p = validate_ci(args.run,args.sha,args.artifact)
    need(p["archiveSHA256"]==args.digest,"GitHub ZIP digest differs from approved digest")
    print(json.dumps(p,indent=2),flush=True)
    args.out.parent.mkdir(parents=True,exist_ok=True)
    need(not args.out.exists(),"Output already exists")
    with tempfile.TemporaryDirectory(prefix="duya-sign-") as temp:
        work=pathlib.Path(temp)
        z=work/"candidate.zip"
        obtain_archive(p,z,args.archive)
        src,k,sha=extract(p,z,work)
        inspect_rpm(src,p["version"])
        unsigned(src)
        p["kernelCandidate"]=k
        # The user may rerun verification on historic versions but signing a published RPM is prohibited.
        if args.mode=="preflight":
            args.out.mkdir()
            shutil.copyfile(z,args.out/"candidate.zip")
            (args.out/"provenance.json").write_text(json.dumps({**p,"unsignedRPM":sha},indent=2)+"\n")
            print("Verified exact unsigned CI artifact, no signing or publication")
            return
        need(args.archive is not None, "Signer must use preflight's verified ZIP")
        need(not existing_release(p["version"]), "Version already has RPM attached to a release; refuse signing/replacement")
        assert_signing_subkey_pin(subfpr)
        need(secret and passphrase and "\n" not in passphrase, "Missing signing-only subkey or passphrase")
        stage=work/"signed"
        try:
            safe_sign(p,src,stage,work/"gnupg",secret,passphrase,subfpr)
            shutil.copytree(stage,args.out)
        finally:
            subprocess.run(["gpgconf","--homedir",str(work/"gnupg"),"--kill","gpg-agent"],check=False,capture_output=True)
        print(f"Verified signed candidate ready for separate acceptance: {args.out}")
if __name__=="__main__":
    try:
        main()
    except (RuntimeError,subprocess.CalledProcessError,subprocess.TimeoutExpired,OSError,KeyError,ValueError,zipfile.BadZipFile) as exc:
        # Avoid printing subprocess input, environment or captured stderr from key import.
        print(f"STOP: {type(exc).__name__}: {exc}",file=sys.stderr)
        sys.exit(1)
