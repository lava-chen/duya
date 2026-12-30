"""A protected signing-key check. Only signs a fixed, non-release challenge."""
from __future__ import annotations
import argparse, datetime, json, os, pathlib, re, shutil, subprocess, sys, tempfile
import sign

def health(output, work, primary, subfpr, secret, passphrase, repo_sha, run_id, run_attempt):
    sign.need(primary==sign.FPR and sign.HEX40.fullmatch(repo_sha) and re.fullmatch(r"[0-9]+",run_id)
              and re.fullmatch(r"[0-9]+",run_attempt),"Invalid fixed challenge identity")
    sign.need(re.fullmatch(r"[0-9A-F]{40}",subfpr) and subfpr!=primary and secret and passphrase and "\n" not in passphrase,
              "Missing signing-only subkey fingerprint/key/passphrase")
    home=work/"gnupg"
    home.mkdir(mode=0o700)
    env={"PATH":os.environ.get("PATH","/usr/bin:/bin"),"HOME":str(home),
         "GNUPGHOME":str(home),"LANG":"C.UTF-8","LC_ALL":"C.UTF-8"}
    pw=home/"passphrase"
    pw.write_text(passphrase+"\n")
    try:
        imported=subprocess.run(["gpg","--batch","--import"],input=secret,text=True,capture_output=True,env=env)
        sign.need(imported.returncode==0,"Signing subkey import failed; no key output logged")
        sign.verify_primary_and_subkey(primary,subfpr,env)
        output.mkdir()
        pub=output/"DUYA-RPM-GPG-KEY.asc"
        sign.public_key(primary,pub,env)
        challenge=output/"key-health.txt"
        # This exact domain-separated fixed text is not a package, release
        # manifest, or arbitrary payload. Do not accept arbitrary challenge text.
        challenge.write_text("DUYA RPM SIGNING KEY HEALTH CHECK — NOT A RELEASE\n"
                             f"Repository: {sign.ROOT}\n"
                             f"Trusted workflow source: {repo_sha}\n"
                             f"GitHub run ID: {run_id}\nGitHub run attempt: {run_attempt}\n"
                             f"Primary key fingerprint: {primary}\n"
                             f"Signing subkey fingerprint: {subfpr}\n"
                             "This signature verifies key availability only. It authenticates no software or release.\n")
        detached=output/"key-health.txt.asc"
        sign.cmd("gpg","--batch","--yes","--pinentry-mode","loopback","--passphrase-file",pw,
                 "--local-user",subfpr+"!","--armor","--detach-sign","--output",detached,challenge,env=env)
        # Separate public-only keyring verifies the exact signed challenge.
        isolated=work/"public-only"
        isolated.mkdir(mode=0o700)
        verify_env={**env,"GNUPGHOME":str(isolated),"HOME":str(isolated)}
        sign.cmd("gpg","--batch","--import",pub,env=verify_env)
        result=sign.cmd("gpg","--batch","--status-fd","1","--verify",detached,challenge,env=verify_env)
        sign.need(any(l.startswith("[GNUPG:] VALIDSIG "+subfpr+" ") and l.split()[-1]==primary for l in result.stdout.splitlines()),
                  "Health challenge signature did not verify against pinned primary and signing subkey")
        (output/"key-health-receipt.json").write_text(json.dumps({"status":"PASS; key availability only, no package signed or published",
              "repository":sign.ROOT,"workflowCommit":repo_sha,"runId":run_id,"runAttempt":run_attempt,
              "primaryFingerprint":primary,"signingSubkeyFingerprint":subfpr,
              "challengeSHA256":sign.digest(challenge),"signatureSHA256":sign.digest(detached),
              "publicKeySHA256":sign.digest(pub),"checkedAtUTC":datetime.datetime.now(datetime.timezone.utc).isoformat()},indent=2)+"\n")
    finally:
        subprocess.run(["gpgconf","--kill","gpg-agent"],env=env,check=False,capture_output=True)
        pw.unlink(missing_ok=True)
        subprocess.run(["gpgconf","--homedir",str(work/"public-only"),"--kill","gpg-agent"],check=False,capture_output=True)

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=pathlib.Path,required=True)
    a=p.parse_args()
    os.umask(0o077)
    # Remove all signing values from the process environment before any
    # subprocess is launched; only GnuPG receives key or passphrase.
    subfpr=os.environ.pop("DUYA_RPM_SIGNING_SUBKEY_FPR","")
    secret=os.environ.pop("DUYA_RPM_SIGNING_SUBKEY","")
    pw=os.environ.pop("DUYA_RPM_SIGNING_PASSPHRASE","")
    sign.assert_trusted_checkout("linux-rpm-key-health.yml")
    sign.assert_signing_subkey_pin(subfpr)
    sign.need(not a.out.exists(),"Health output exists; refuse overwriting")
    with tempfile.TemporaryDirectory(prefix="duya-key-health-") as d:
        w=pathlib.Path(d)
        receipt=w/"receipt"
        health(receipt,w,sign.FPR,subfpr,secret,pw,
               os.environ.get("GITHUB_SHA",""),os.environ.get("GITHUB_RUN_ID",""),os.environ.get("GITHUB_RUN_ATTEMPT",""))
        shutil.copytree(receipt,a.out)
    print("Verified fixed key-health challenge. No package signing or publishing.")
if __name__=="__main__":
    try:
        main()
    except (RuntimeError,subprocess.CalledProcessError,subprocess.TimeoutExpired,OSError,ValueError) as exc:
        print(f"STOP: {type(exc).__name__}: {exc}",file=sys.stderr)
        sys.exit(1)
