//! Native owned Windows Harness import receipt. This is deliberately not a
//! generic plugin installer or a capability grant. A trusted owner must show
//! a reviewed preview and explicitly approve its exact artifact digest.
//! Retained checked immutable payload bytes are revalidated on each wake.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest,Sha256};
use std::{io::{Read,Write},collections::BTreeSet};

const MANIFEST_LIMIT:u64=64*1024;
const BUNDLE_LIMIT:u64=64*1024*1024;
const MANIFEST:&str="duya-plugin.json";
const RECEIPT:&str="approval.json";
const DISABLED:&str="disabled.json";

#[derive(Clone,Debug,PartialEq,Eq,Serialize,Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub struct WindowsHarnessPreview {
    pub id:String,
    pub version:String,
    pub name:String,
    pub harness_name:String,
    pub protocol:String,
    pub entry:String,
    pub integrity:String,
    pub entry_sha256:[u8;32],
    pub manifest_sha256:[u8;32],
    /// This is the request in the artifact, not a grant. Main must obtain
    /// separate exact per-session model approval.
    pub requests_default_model:bool,
}
#[derive(Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt { schema:u32, enabled:bool, preview:WindowsHarnessPreview }
#[derive(Clone,Debug,Serialize)]
#[serde(rename_all="camelCase")]
pub struct WindowsHarnessListEntry {pub preview:WindowsHarnessPreview,pub enabled:bool}
#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Manifest {
    schema_version:u32,id:String,version:String,name:Option<String>,description:Option<String>,agent:Agent,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Agent {
    name:String,harness_name:Option<String>,version:String,description:Option<String>,trust_tier:String,
    entrypoint:Entrypoint,protocol:Protocol,requires:Option<Requirements>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entrypoint {program:String,args:Vec<String>}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Protocol {id:String}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Requirements {models:Option<Vec<String>>,resources:Option<Vec<serde_json::Value>>}

fn id_valid(s:&str)->bool {
    !s.is_empty()&&s.len()<=128&&s.as_bytes()[0].is_ascii_lowercase()&&
        s.bytes().all(|b|b.is_ascii_lowercase()||b.is_ascii_digit()||b"._-".contains(&b))&&
        !s.starts_with("duya-")&&!s.starts_with("duya.")&&!s.starts_with("builtin.")&&
        !s.ends_with('.')&&!s.ends_with(' ')
}
fn text_valid(s:&str)->bool {!s.is_empty()&&s.len()<=256&&!s.chars().any(char::is_control)}
fn hash_hex(value:&[u8])->String{value.iter().map(|v|format!("{v:02x}")).collect()}
fn dir_name(id:&str)->io::Result<String>{
    if !id_valid(id){return Err(denied("unsupported or reserved Windows Harness id"));}
    Ok(format!("h-{}",hash_hex(&Sha256::digest(id.as_bytes()))))
}
fn read_checked(file:&WindowsInstallFile<'_>,limit:u64)->io::Result<Vec<u8>>{
    let expected=file.file().metadata()?.len();
    if expected==0||expected>limit{return Err(denied("Windows Harness file outside size bound"));}
    let mut reader=file.file().try_clone()?;
    use std::io::{Seek,SeekFrom};
    reader.seek(SeekFrom::Start(0))?;
    let mut bytes=Vec::with_capacity(expected as usize);
    reader.take(limit+1).read_to_end(&mut bytes)?;
    if bytes.len() as u64!=expected{return Err(denied("Windows Harness bytes changed"));}
    Ok(bytes)
}
fn validate_manifest(bytes:&[u8])->io::Result<(Manifest,String,bool)>{
    let manifest:Manifest=serde_json::from_slice(bytes).map_err(|_|denied("unsupported Windows Harness manifest schema"))?;
    let agent=&manifest.agent;
    let name=agent.harness_name.as_deref().unwrap_or(&agent.name);
    if manifest.schema_version!=1||!id_valid(&manifest.id)||!id_valid(name)||
        !text_valid(&manifest.version)||agent.version!=manifest.version||!text_valid(&agent.name)||
        !text_valid(&agent.protocol.id)||manifest.name.as_deref().is_some_and(|s|!text_valid(s))||
        manifest.description.as_deref().is_some_and(|s|s.len()>4096||s.chars().any(char::is_control))||
        agent.description.as_deref().is_some_and(|s|s.len()>4096||s.chars().any(char::is_control))||
        agent.trust_tier!="in-process-trusted"||agent.entrypoint.program!="node"||agent.entrypoint.args.len()!=1
    {return Err(denied("unsupported Windows Harness identity, entrypoint or trust scope"));}
    let entry=agent.entrypoint.args[0].strip_prefix("./").ok_or_else(||denied("Windows Harness entry must be root-relative"))?;
    let stem=entry.strip_suffix(".mjs").ok_or_else(||denied("Windows Harness entry must be one bundled mjs file"))?;
    if !id_valid(stem)||entry==MANIFEST||entry==RECEIPT{return Err(denied("unsupported Windows Harness entry name"));}
    // Reject reserved DOS base names even when the volume path could open
    // a literal file that a later ordinary alias cannot safely identify.
    let base=stem.split('.').next().unwrap_or_default();
    if matches!(base,"con"|"prn"|"aux"|"nul"|"com1"|"com2"|"com3"|"com4"|"com5"|"com6"|"com7"|"com8"|"com9"|"lpt1"|"lpt2"|"lpt3"|"lpt4"|"lpt5"|"lpt6"|"lpt7"|"lpt8"|"lpt9") {return Err(denied("reserved DOS Harness entry"));}
    let default_model=match agent.requires.as_ref(){
        None=>false,Some(requires)=>{
            if requires.resources.as_ref().is_some_and(|r|!r.is_empty()) {return Err(denied("Windows Harness resource requirements are unsupported"));}
            match requires.models.as_deref(){None|Some([])=>false,Some([model]) if model=="default"=>true,_=>return Err(denied("only the exact default model may be requested"))}
        }
    };
    let entry=entry.to_string();
    Ok((manifest,entry,default_model))
}
fn exact_entries(root:&WindowsInstallRoot,entry:&str,installed:bool)->io::Result<()> {
    let mut names=BTreeSet::new();
    for file in std::fs::read_dir(root.path())? {
        let file=file?;
        let name=file.file_name().into_string().map_err(|_|denied("invalid Windows Harness file name"))?;
        if !names.insert(name)||names.len()>4 {return Err(denied("unexpected Windows Harness artifact entry"));}
    }
    let mut expected=BTreeSet::from([MANIFEST.to_string(),entry.to_string()]);
    if installed{
        expected.insert(RECEIPT.to_string());
        if names.contains(DISABLED){expected.insert(DISABLED.to_string());}
    }
    if names!=expected{return Err(denied("Windows Harness requires precisely its declared single bundle and manifest"));}
    Ok(())
}
fn capture(root:&WindowsInstallRoot,installed:bool)->io::Result<(WindowsHarnessPreview,Vec<u8>,Vec<u8>)>{
    let manifest_file=root.acquire_file(Path::new(MANIFEST))?;
    if installed{check_state_file(manifest_file.file(),manifest_file.path())?;}
    let manifest_bytes=read_checked(&manifest_file,MANIFEST_LIMIT)?;
    let (manifest,entry,requests_default_model)=validate_manifest(&manifest_bytes)?;
    exact_entries(root,&entry,installed)?;
    let bundle_file=root.acquire_file(Path::new(&entry))?;
    if installed{check_state_file(bundle_file.file(),bundle_file.path())?;}
    let bundle=read_checked(&bundle_file,BUNDLE_LIMIT)?;
    // Exact stable two-file subset of inspectLocalHarnessArtifact: sorted
    // relative path component JSON, NUL, then raw SHA256(content).
    let manifest_sha256:[u8;32]=Sha256::digest(&manifest_bytes).into();
    let entry_sha256:[u8;32]=Sha256::digest(&bundle).into();
    let mut digest=Sha256::new();
    let mut files=[(MANIFEST,manifest_sha256),(entry.as_str(),entry_sha256)];
    files.sort_by(|a,b|a.0.cmp(b.0));
    for (name,hash) in files{
        digest.update(serde_json::to_vec(&[name]).map_err(io::Error::other)?);
        digest.update([0]);digest.update(hash);
    }
    exact_entries(root,&entry,installed)?;
    let preview=WindowsHarnessPreview {id:manifest.id,version:manifest.version,
        name:manifest.name.unwrap_or(manifest.agent.name.clone()),
        harness_name:manifest.agent.harness_name.unwrap_or(manifest.agent.name),protocol:manifest.agent.protocol.id,
        entry,integrity:format!("sha256-{}",hash_hex(&digest.finalize())),entry_sha256,manifest_sha256,requests_default_model};
    Ok((preview,manifest_bytes,bundle))
}

fn checked_child(parent:&WindowsStateRoot,name:&str,create:bool,fresh:bool)->io::Result<WindowsStateRoot>{
    let path=parent.path.join(name);
    let dir=match open_directory(&path,AclPolicy::StateDirectory){
        Ok(_) if fresh=>return Err(io::Error::new(io::ErrorKind::AlreadyExists,"Harness already installed or incomplete import quarantined")),
        Err(e) if create&&e.kind()==io::ErrorKind::NotFound=>{
            create_private_directory(&path)?;open_directory(&path,AclPolicy::StateDirectory)?
        },
        other=>other?,
    };
    if final_volume_path(&dir)?!=path{return Err(denied("Windows Harness store path mismatch"));}
    let mut chain=parent._chain.iter().map(File::try_clone).collect::<io::Result<Vec<_>>>()?;
    chain.push(dir);
    Ok(WindowsStateRoot{path,_chain:chain})
}
fn write_new(root:&WindowsStateRoot,name:&str,bytes:&[u8])->io::Result<()> {
    let path=root.path.join(name);
    // Canonical volume-GUID path derived from the held state root, not
    // the ordinary-path settings writer. Create protected, exclusive file.
    let mut file=create_state_lock(&path)?;
    check_state_file(&file,&path)?;
    file.write_all(bytes)?;file.sync_all()?;drop(file);
    let read=open_regular_at(&path)?;
    check_state_file(&read,&path)
}
fn load_receipt(root:&WindowsInstallRoot)->io::Result<Receipt>{
    let proof=root.acquire_file(Path::new(RECEIPT))?;
    check_state_file(proof.file(),proof.path())?;
    let data=read_checked(&proof,MANIFEST_LIMIT)?;
    let receipt:Receipt=serde_json::from_slice(&data).map_err(|_|denied("invalid Windows Harness approval receipt"))?;
    if receipt.schema!=1{return Err(denied("unsupported Windows Harness receipt"));}
    Ok(receipt)
}

/// Must remain borrowed from the exclusive native Kernel state lease.
/// No renderer, ordinary provider or actor can construct this store through
/// generic RPC. A receipt is an artifact authorization only, never a grant.
pub struct WindowsHarnessStore<'a>{_lease:&'a WindowsStateLease<'a>,root:WindowsStateRoot}
impl<'a> WindowsHarnessStore<'a>{
    pub fn open(lease:&'a WindowsStateLease<'a>)->io::Result<Self>{
        Ok(Self{_lease:lease,root:checked_child(lease.root,"windows-harnesses",true,false)?})
    }
    pub fn inspect(source:&Path)->io::Result<WindowsHarnessPreview>{
        let root=WindowsInstallRoot::acquire(source)?;
        capture(&root,false).map(|(preview,_,_)|preview)
    }
    /// Enumerate only the private native receipt namespace. Unfamiliar or
    /// partially published state is an explicit error, never an enabled
    /// artifact. Identity is receipt ID, not a possibly ambiguous label.
    pub fn list(&self)->io::Result<Vec<WindowsHarnessListEntry>>{
        let mut result=Vec::new();
        let mut names=BTreeSet::new();
        for entry in std::fs::read_dir(self.root.path())?{
            if result.len()>=1024{return Err(denied("Windows Harness store entry limit"));}
            let name=entry?.file_name().into_string().map_err(|_|denied("invalid Windows Harness store name"))?;
            if name.len()!=66||!name.starts_with("h-")||!name[2..].bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f')){return Err(denied("unexpected Windows Harness store entry"));}
            let root=WindowsInstallRoot{retained:checked_child(&self.root,&name,false,false)?};
            let receipt=load_receipt(&root)?;
            if dir_name(&receipt.preview.id)?!=name{return Err(denied("Windows Harness receipt ID directory mismatch"));}
            let (_,receipt)=self.open_record(&receipt.preview.id)?;
            if !names.insert(receipt.preview.harness_name.clone()){return Err(denied("ambiguous Windows Harness name"));}
            result.push(WindowsHarnessListEntry{preview:receipt.preview,enabled:receipt.enabled});
        }
        result.sort_by(|a,b|a.preview.id.cmp(&b.preview.id));
        Ok(result)
    }
    /// Native trusted owner calls only after confirmation of the exact
    /// preview. No existing ID is overwritten. A partial failure has no
    /// approval receipt and remains quarantined, never auto-repaired.
    pub fn install(&self,source:&Path,expected:&WindowsHarnessPreview)->io::Result<WindowsHarnessPreview>{
        let source=WindowsInstallRoot::acquire(source)?;
        let (actual,manifest,bundle)=capture(&source,false)?;
        if &actual!=expected{return Err(denied("Windows Harness changed after approval"));}
        if self.list()?.iter().any(|item|item.preview.id==actual.id||item.preview.harness_name==actual.harness_name){
            return Err(io::Error::new(io::ErrorKind::AlreadyExists,"Windows Harness identity or name already registered"));
        }
        let root=checked_child(&self.root,&dir_name(&actual.id)?,true,true)?;
        write_new(&root,MANIFEST,&manifest)?;
        write_new(&root,&actual.entry,&bundle)?;
        let installed=WindowsInstallRoot{retained:root};
        if capture(&installed,false)?.0!=actual{return Err(denied("staged Windows Harness digest mismatch"));}
        // The private receipt is published last. A torn/invalid receipt is
        // rejected on load, with no unapproved artifact execution.
        let receipt=Receipt{schema:1,enabled:true,preview:actual.clone()};
        write_new(&installed.retained,RECEIPT,&serde_json::to_vec(&receipt).map_err(io::Error::other)?)?;
        Ok(self.open_approved(&actual.id)?.preview.clone())
    }
    fn open_record(&self,id:&str)->io::Result<(WindowsInstallRoot,Receipt)>{
        let root=WindowsInstallRoot{retained:checked_child(&self.root,&dir_name(id)?,false,false)?};
        let mut receipt=load_receipt(&root)?;
        if receipt.preview.id!=id||capture(&root,true)?.0!=receipt.preview{return Err(denied("Windows Harness approval or immutable payload changed"));}
        // Immutable, private revocation marker. Any marker open/read error
        // except actual nonexistence is fail-closed; no in-place replacement.
        match root.acquire_file(Path::new(DISABLED)){
            Ok(marker)=>{
                check_state_file(marker.file(),marker.path())?;
                let expected=serde_json::to_vec(&serde_json::json!({"id":id,"integrity":receipt.preview.integrity})).map_err(io::Error::other)?;
                if read_checked(&marker,MANIFEST_LIMIT)?!=expected{return Err(denied("invalid Windows Harness revocation receipt"));}
                receipt.enabled=false;
            },Err(e) if e.kind()==io::ErrorKind::NotFound=>{},Err(e)=>return Err(e),
        }
        Ok((root,receipt))
    }
    pub fn open_approved(&self,id:&str)->io::Result<WindowsApprovedHarness>{
        let (root,receipt)=self.open_record(id)?;
        if !receipt.enabled{return Err(denied("Windows Harness disabled"));}
        Ok(WindowsApprovedHarness{root,preview:receipt.preview})
    }
    /// Disable only prevents *future* admissions. A caller must additionally
    /// revoke the exact active Actor and await OS exit before claiming stop.
    /// Re-enable requires a new explicit approval/import policy (not here).
    pub fn disable(&self,id:&str)->io::Result<()> {
        let (root,receipt)=self.open_record(id)?;
        if !receipt.enabled{return Ok(());}
        // Append-only revocation marker is durable and avoids opening a
        // retained directory for delete/write sharing. A partial marker
        // disables rather than restoring an invalid approval.
        let marker=serde_json::to_vec(&serde_json::json!({"id":id,"integrity":receipt.preview.integrity})).map_err(io::Error::other)?;
        write_new(&root.retained,DISABLED,&marker)?;
        if self.open_record(id)?.1.enabled{return Err(denied("Windows Harness disable receipt not published"));}
        Ok(())
    }
}

pub struct WindowsApprovedHarness{root:WindowsInstallRoot,preview:WindowsHarnessPreview}
impl WindowsApprovedHarness{
    pub fn preview(&self)->&WindowsHarnessPreview{&self.preview}
    /// Revalidate the durable receipt and exact artifact at every admission
    /// and wake, not just when the artifact was originally imported.
    pub fn verify_enabled(&self)->io::Result<()> {
        let receipt=load_receipt(&self.root)?;
        if !receipt.enabled||receipt.preview!=self.preview||capture(&self.root,true)?.0!=self.preview {
            return Err(denied("Windows approval changed or disabled"));
        }
        match self.root.acquire_file(Path::new(DISABLED)) {
            Err(e) if e.kind()==io::ErrorKind::NotFound=>Ok(()),
            _=>Err(denied("Windows Harness revocation marker present or inaccessible")),
        }
    }
    /// Exact retained approved bytes. Stage still requires a separately
    /// approved publisher's Node image and trusted LPAC broker admission.
    pub fn entry(&self)->io::Result<WindowsInstallFile<'_>>{
        let file=self.root.acquire_file(Path::new(&self.preview.entry))?;
        check_state_file(file.file(),file.path())?;
        let actual:[u8;32]=Sha256::digest(read_checked(&file,BUNDLE_LIMIT)?).into();
        if actual!=self.preview.entry_sha256{
            return Err(denied("Windows approved Harness entry digest mismatch"));
        }
        Ok(file)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn manifest(id:&str,extra:serde_json::Value)->serde_json::Value {
        let mut value=serde_json::json!({"schemaVersion":1,"id":id,"version":"1.0.0","name":"Echo","agent":{
            "name":"Echo","harnessName":"example-echo","version":"1.0.0","trustTier":"in-process-trusted",
            "entrypoint":{"program":"node","args":["./echo.mjs"]},"protocol":{"id":"example.echo/v1"}}});
        for (key,item) in extra.as_object().unwrap(){value[key]=item.clone();}
        value
    }
    #[test]
    fn native_receipt_is_fresh_only_revalidated_and_persistent_disable(){
        let fixture=tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
        let source_path=fixture.path().join("source");
        let source=WindowsStateRoot::create_new(&source_path).unwrap();
        let state_path=fixture.path().join("state");
        let state=WindowsStateRoot::create_new(&state_path).unwrap();
        write_new(&source,MANIFEST,&serde_json::to_vec(&manifest("example.echo",serde_json::json!({}))).unwrap()).unwrap();
        write_new(&source,"echo.mjs",b"export const echo=true;").unwrap();
        let preview=WindowsHarnessStore::inspect(&source_path).unwrap();
        let lease=state.acquire_instance_lease().unwrap();
        let store=WindowsHarnessStore::open(&lease).unwrap();
        let mut wrong=preview.clone();wrong.entry_sha256[0]^=1;
        assert!(store.install(&source_path,&wrong).is_err());
        assert_eq!(store.install(&source_path,&preview).unwrap(),preview);
        assert!(store.install(&source_path,&preview).is_err());
        std::fs::write(source.path().join(MANIFEST),serde_json::to_vec(&manifest("example.other",serde_json::json!({}))).unwrap()).unwrap();
        let other=WindowsHarnessStore::inspect(&source_path).unwrap();
        assert!(store.install(&source_path,&other).is_err(),"duplicate selection name must be rejected");
        let approved=store.open_approved(&preview.id).unwrap();
        assert!(approved.entry().is_ok());
        drop(approved);
        store.disable(&preview.id).unwrap();
        assert!(store.open_approved(&preview.id).is_err());
        drop(store);drop(lease);drop(state);
        let state=WindowsStateRoot::acquire(&state_path).unwrap();
        let lease=state.acquire_instance_lease().unwrap();
        let store=WindowsHarnessStore::open(&lease).unwrap();
        assert!(store.open_approved(&preview.id).is_err());
    }
    #[test]
    fn rejects_dormant_payload_acl_regression_and_partial_disable(){
        let fixture=tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
        let source_path=fixture.path().join("source");
        let source=WindowsStateRoot::create_new(&source_path).unwrap();
        let state_path=fixture.path().join("state");
        let state=WindowsStateRoot::create_new(&state_path).unwrap();
        write_new(&source,MANIFEST,&serde_json::to_vec(&manifest("example.echo",serde_json::json!({}))).unwrap()).unwrap();
        write_new(&source,"echo.mjs",b"export const echo=true;").unwrap();
        let preview=WindowsHarnessStore::inspect(&source_path).unwrap();
        let lease=state.acquire_instance_lease().unwrap();
        let store=WindowsHarnessStore::open(&lease).unwrap();
        store.install(&source_path,&preview).unwrap();
        let root=state_path.join("windows-harnesses").join(dir_name(&preview.id).unwrap());
        // Same-account administrator changes the dormant bundle's ACL.
        // The private approval path must reject even otherwise read-only
        // public ACLs (not just other-principal write permissions).
        let output=std::process::Command::new("icacls.exe").arg(root.join(&preview.entry)).args(["/grant","*S-1-1-0:(R)"]).output().unwrap();
        assert!(output.status.success(),"fixture ACL setup failed");
        assert!(store.open_approved(&preview.id).is_err());
        let output=std::process::Command::new("icacls.exe").arg(root.join(&preview.entry)).args(["/remove:g","*S-1-1-0"]).output().unwrap();
        assert!(output.status.success());
        assert!(store.open_approved(&preview.id).is_ok());
        // Corrupt marker simulates process interruption while publishing.
        let record=checked_child(&store.root,&dir_name(&preview.id).unwrap(),false,false).unwrap();
        write_new(&record,DISABLED,b"partial marker").unwrap();
        assert!(store.open_approved(&preview.id).is_err());
    }
    #[test]
    fn rejects_workers_provider_manifest_and_nonmatching_payload(){
        let fixture=tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
        let source_path=fixture.path().join("source");
        let source=WindowsStateRoot::create_new(&source_path).unwrap();
        write_new(&source,MANIFEST,&serde_json::to_vec(&manifest("example.echo",serde_json::json!({"contributes":{"workerHarnesses":[{"name":"worker","entry":"./echo.mjs"}]}}))).unwrap()).unwrap();
        write_new(&source,"echo.mjs",b"export const echo=true;").unwrap();
        assert!(WindowsHarnessStore::inspect(&source_path).is_err());
        std::fs::write(source.path().join(MANIFEST),serde_json::to_vec(&manifest("example.echo",serde_json::json!({}))).unwrap()).unwrap();
        let preview=WindowsHarnessStore::inspect(&source_path).unwrap();
        let state=WindowsStateRoot::create_new(&fixture.path().join("state")).unwrap();
        let lease=state.acquire_instance_lease().unwrap();
        let store=WindowsHarnessStore::open(&lease).unwrap();
        store.install(&source_path,&preview).unwrap();
        let forged=store.root.path().join(dir_name(&preview.id).unwrap()).join(&preview.entry);
        std::fs::write(forged,b"changed bundle").unwrap();
        assert!(store.open_approved(&preview.id).is_err());
    }
}
