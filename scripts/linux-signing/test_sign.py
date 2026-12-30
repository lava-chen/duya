"""Disposable RPM/subkey tests; no real project key or remote writes."""
import hashlib, json, os, pathlib, secrets, shutil, subprocess, tempfile, unittest, zipfile
from unittest.mock import patch
import sign
import key_health

class SignerTests(unittest.TestCase):
    def test_reviewed_pin_only(self):
        sign.assert_signing_subkey_pin(sign.ACTIVE_SUBKEY_FPR)
        for wrong in (sign.FPR,"0"*40,"",sign.ACTIVE_SUBKEY_FPR.lower()):
            with self.assertRaises(RuntimeError):
                sign.assert_signing_subkey_pin(wrong)

    def test_trusted_workflow_checkout(self):
        with tempfile.TemporaryDirectory(prefix="duya-fixture-checkout-") as path:
            original=pathlib.Path.cwd()
            try:
                os.chdir(path)
                sign.cmd("git","init","-q")
                sign.cmd("git","-c","user.name=fixture","-c","user.email=fixture@example.invalid","commit","--allow-empty","-qm","fixture")
                sha=sign.cmd("git","rev-parse","HEAD").stdout.strip()
                values={"GITHUB_REPOSITORY":sign.ROOT,"GITHUB_REPOSITORY_ID":str(sign.REPO_ID),
                        "GITHUB_REF":"refs/heads/master","GITHUB_EVENT_NAME":"workflow_dispatch",
                        "GITHUB_WORKFLOW_REF":sign.ROOT+"/.github/workflows/linux-rpm-sign.yml@refs/heads/master",
                        "GITHUB_WORKSPACE":path,"GITHUB_SHA":sha}
                with patch.dict(os.environ,values):
                    sign.assert_trusted_checkout("linux-rpm-sign.yml")
                    for key,value in (("GITHUB_REF","refs/heads/feature"),("GITHUB_SHA","0"*40),("GITHUB_WORKSPACE",str(original)),
                                      ("GITHUB_WORKFLOW_REF","attacker/workflow"),("GITHUB_EVENT_NAME","push")):
                        with patch.dict(os.environ,{key:value}):
                            with self.assertRaises(RuntimeError):
                                sign.assert_trusted_checkout("linux-rpm-sign.yml")
            finally:
                os.chdir(original)

    def test_actual_signed_rpm_and_checksum(self):
        with tempfile.TemporaryDirectory(prefix="duya-test-signer-") as path:
            w=pathlib.Path(path)
            for d in ("BUILD","RPMS","SOURCES","SPECS","SRPMS","keyhome"):
                (w/d).mkdir(mode=0o700)
            spec=w/"SPECS/test.spec"
            spec.write_text("""Name: duya-desktop-new
Version: 0.0.999
Release: 1
Summary: Disposable signing fixture
License: MIT
BuildArch: x86_64
%description
Signing fixture, never install.
%install
mkdir -p %{buildroot}/usr/share/duya-sign-test
echo empty > %{buildroot}/usr/share/duya-sign-test/marker
%files
/usr/share/duya-sign-test/marker
""")
            sign.cmd("rpmbuild","--define",f"_topdir {w}","-bb",spec)
            rpm=next((w/"RPMS/x86_64").glob("*.rpm"))
            original=sign.digest(rpm)
            sign.unsigned(rpm)
            version="0.0.999"
            p={"version":version,"sourceCommit":"a"*40,"sourceTree":"b"*40}
            kern={"schema":1,"sourceCommit":p["sourceCommit"],"sourceTree":p["sourceTree"],"platform":"linux","arch":"x64","file":"duya-kerneld","bytes":1,"sha256":"c"*64}
            archive=w/"candidate.zip"
            with zipfile.ZipFile(archive,"w",compression=zipfile.ZIP_STORED) as z:
                z.write(rpm,f"DUYA-{version}-x86_64.rpm")
                z.writestr("SHA256SUMS",f"{original}  DUYA-{version}-x86_64.rpm\n")
                z.writestr("kernel-candidate.json",json.dumps(kern))
            p.update(archiveSHA256=sign.digest(archive),archiveBytes=archive.stat().st_size)
            copied=w/"verified.zip";sign.obtain_archive(p,copied,archive)
            extracted=w/"extracted";extracted.mkdir()
            candidate,k,sha=sign.extract(p,copied,extracted)
            self.assertEqual(sha,original);self.assertEqual(k,kern)
            with self.assertRaises(RuntimeError):
                sign.obtain_archive({**p,"archiveSHA256":"0"*64},w/"wrong-archive.zip",archive)
            with self.assertRaises(RuntimeError):
                d=w/"wrong-tree";d.mkdir()
                sign.extract({**p,"sourceTree":"0"*40},archive,d)
            unsafe=w/"unsafe.zip"
            with zipfile.ZipFile(unsafe,"w") as z:
                z.writestr("../escape",b"x")
            with self.assertRaises(RuntimeError):
                d=w/"unsafe";d.mkdir()
                sign.extract(p,unsafe,d)
            env={"PATH":os.environ["PATH"],"GNUPGHOME":str(w/"keyhome"),"HOME":str(w)}
            pw=w/"fixture-password";pw.write_text(secrets.token_hex(20)+"\n")
            args=("gpg","--batch","--pinentry-mode","loopback","--passphrase-file",pw)
            try:
                sign.cmd(*args,"--quick-generate-key","Disposable CI test fixture","rsa2048","cert","1d",env=env)
                result=sign.cmd("gpg","--batch","--with-colons","--list-keys",env=env).stdout
                fpr=[l.split(":")[9] for l in result.splitlines() if l.startswith("fpr:")][0]
                sign.cmd(*args,"--quick-add-key",fpr,"rsa2048","sign","1d",env=env)
                result=sign.cmd("gpg","--batch","--with-colons","--list-keys",env=env).stdout
                sub=[l.split(":")[9] for l in result.splitlines() if l.startswith("fpr:")][1]
                subkey=sign.cmd(*args,"--armor","--export-secret-subkeys",sub+"!",env=env).stdout
                with patch.object(sign,"FPR",fpr):
                    sign.safe_sign(p,candidate,w/"signed",w/"signer-home",subkey,pw.read_text().rstrip("\n"),sub)
                    out=w/"signed"
                    self.assertEqual(sign.digest(rpm),original)
                    self.assertNotEqual(sign.digest(out/candidate.name),original)
                    self.assertEqual(sign.inspect_rpm(out/candidate.name,version),sign.inspect_rpm(candidate,version))
                    # signed input and wrong pinned subkey must be refused
                    with self.assertRaises(RuntimeError):
                        sign.unsigned(out/candidate.name)
                    with self.assertRaises(RuntimeError):
                        sign.safe_sign(p,candidate,w/"wrong-subkey",w/"wrong-home",subkey,pw.read_text().rstrip("\n"),"0"*40)
                    # Verify that a full primary secret is absolutely not accepted.
                    primary=sign.cmd(*args,"--armor","--export-secret-keys",fpr,env=env).stdout
                    with self.assertRaises(RuntimeError):
                        sign.safe_sign(p,candidate,w/"wrong-primary",w/"wrong-primary-home",primary,pw.read_text().rstrip("\n"),sub)
                    self.assertEqual(set(x.name for x in out.iterdir()),{candidate.name,"SHA256SUMS.signed","SHA256SUMS.signed.asc","DUYA-RPM-GPG-KEY.asc","signing-receipt.json"})
                    subprocess.run(["sha256sum","-c","SHA256SUMS.signed"],cwd=out,check=True)
                    healthwork=w/"healthwork";healthwork.mkdir()
                    healthout=w/"healthout"
                    key_health.health(healthout,healthwork,fpr,sub,subkey,pw.read_text().rstrip("\n"),"a"*40,"123","1")
                    self.assertEqual(set(x.name for x in healthout.iterdir()),{"key-health.txt","key-health.txt.asc","DUYA-RPM-GPG-KEY.asc","key-health-receipt.json"})
                    self.assertIn("NOT A RELEASE",(healthout/"key-health.txt").read_text())
                    receipt=json.loads((healthout/"key-health-receipt.json").read_text())
                    self.assertEqual(receipt["primaryFingerprint"],fpr)
                    self.assertEqual(receipt["signingSubkeyFingerprint"],sub)
                    self.assertEqual(receipt["challengeSHA256"],sign.digest(healthout/"key-health.txt"))
            finally:
                for gd in ("keyhome","signer-home","wrong-home","wrong-primary-home"):
                    subprocess.run(["gpgconf","--homedir",str(w/gd),"--kill","gpg-agent"],check=False,capture_output=True)

if __name__=="__main__":
    unittest.main()
