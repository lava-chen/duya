//! Authenticated native Windows scoped Harness control plane. Select only
//! the verified publisher and approved single-bundle artifact, never an
//! arbitrary template, command, raw grant or remote WS endpoint. Production
//! requires an approved build-time publisher pin; fixture mode is separately
//! compiled out of release and exists only for disposable CI.
use std::{collections::{HashMap,HashSet},path::{Path,PathBuf},sync::{Arc,Mutex},time::Duration};
use duya_protocol::{ActorStatus,BudgetSpec,GrantConstraints,GrantPolicy,GrantSpec,HarnessSpec,JsonValue,KernelError,KernelErrorCode,SupervisionPolicy};
use kernel_core::{CreateActorParams,KernelStorage};
use kernel_drivers::{DriverDispatcher,SandboxMode,model_service_routes::ModelServiceRoutes};
use kernel_environment::trusted_config::{PrivateConsoleProof,WindowsHarnessPreview,WindowsHarnessStore,WindowsLpacStage,WindowsOwnedStateLease,WindowsStateRoot};
use kernel_host::{KernelHost,KernelHostConfig,server::{WindowsScopedOwnerControl,run_verified_windows_scoped_owner_stream}};
use kernel_local_ipc::windows_bootstrap::AuthenticatedBridgeServer;
use kernel_storage_sqlite::{SqliteStorage,SqliteStorageConfig};
use serde::Deserialize;
use sha2::{Digest,Sha256};
use tokio_util::sync::CancellationToken;
use crate::windows_installed_package::{InstalledProviderRoot,install_verified_model};

const DEADLINE:Duration=Duration::from_secs(20);
fn fail(reason:&'static str)->KernelError{KernelError::new(KernelErrorCode::CapabilityDenied,reason)}
fn parse<T:serde::de::DeserializeOwned>(value:JsonValue)->Result<T,KernelError>{serde_json::from_value(value).map_err(|_|KernelError::new(KernelErrorCode::InvalidArgument,"invalid scoped Windows owner payload"))}
fn bounded(s:&str,max:usize)->bool{!s.is_empty()&&s.len()<=max&&!s.chars().any(char::is_control)}
fn pin(fixture:bool)->std::io::Result<[u8;32]>{
    let text=if fixture{
        #[cfg(feature="windows-runtime-fixture")]
        {std::env::var("DUYA_TEST_OWNER_SIGNED_PIN").ok()}
        #[cfg(not(feature="windows-runtime-fixture"))]
        {None}
    }else{option_env!("DUYA_WINDOWS_PUBLISHER_SHA256").map(str::to_owned)};
    let text=text.ok_or_else(||std::io::Error::other("Windows scoped runtime requires an approved publisher pin"))?;
    if text.len()!=64||!text.bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f')){return Err(std::io::Error::other("invalid Windows publisher pin"));}
    let mut result=[0_u8;32];for(i,byte) in result.iter_mut().enumerate(){*byte=u8::from_str_radix(&text[i*2..i*2+2],16).map_err(std::io::Error::other)?;}Ok(result)
}
fn commit()->std::io::Result<&'static str>{option_env!("DUYA_BUILD_SOURCE_COMMIT").ok_or_else(||std::io::Error::other("missing exact build source"))}

pub(crate) async fn run_parent(state:&Path,fixture:bool)->Result<(),Box<dyn std::error::Error>>{
    let publisher=pin(fixture)?;
    let package=InstalledProviderRoot::acquire_current()?;
    // Keep the exact publisher-verified package handles alive across the
    // authenticated child generation, not just a path check before spawn.
    let _verified=package.verify_signed(Some(commit()?),&[publisher])?;
    crate::windows_owner_stdio::run_parent_with_child(state,if fixture{"windows-scoped-owner-fixture-child"}else{"windows-scoped-owner-child"}).await
}

pub(crate) async fn run_child(state:&Path,fixture:bool)->Result<(),Box<dyn std::error::Error>>{
    // A bare child invocation cannot provision or reopen any user state.
    let proof=AuthenticatedBridgeServer::from_inherited_stdin()?.accept_owned(tokio::time::Instant::now()+DEADLINE).await?;
    let publisher=pin(fixture)?;
    let build=commit()?;
    let package=Arc::new(InstalledProviderRoot::acquire_current()?);
    package.verify_signed(Some(build),&[publisher])?;
    let state_root=WindowsStateRoot::acquire_or_create(state)?;
    let lease=Arc::new(state_root.into_instance_lease()?);
    let db=lease.borrow()?.checked_sqlite_path()?;
    let storage=Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&db))?);
    // Existing scoped records may be inspected, but never auto-woken.
    let host=KernelHost::new(KernelHostConfig::new(lease.path().join("unused.sock"),"full"),storage,
        Arc::new(DriverDispatcher::with_sandbox_mode(SandboxMode::Enforce)));
    let stage_parent=state.join("lpac-stages");
    WindowsStateRoot::acquire_or_create(&stage_parent)?;
    let broker=Arc::new(PrivateConsoleProof::create_dedicated()?);
    let owner=Arc::new(ScopedOwner{lease,host:host.clone(),package,publisher,build,broker,stage_parent,
        pending:Mutex::new(None),pending_session:Mutex::new(None),admitted:Mutex::new(HashSet::new()),model_digests:tokio::sync::Mutex::new(HashMap::new())});
    let shutdown=CancellationToken::new();let scheduler=host.spawn_owned_scheduler_loop(shutdown.clone());
    run_verified_windows_scoped_owner_stream(host.clone(),proof,shutdown.clone(),owner.clone()).await;
    host.revoke_windows_owner_generation();shutdown.cancel();
    if !matches!(tokio::time::timeout(Duration::from_secs(8),scheduler).await,Ok(Ok(()))){return Err(std::io::Error::other("Windows scoped scheduler join unconfirmed").into());}
    if !host.await_windows_owner_exit(Duration::from_secs(8)).await{
        return Err(std::io::Error::other("Windows scoped generation exit not confirmed").into());
    }
    Ok(())
}
struct Pending{token:String,source:PathBuf,preview:WindowsHarnessPreview}
struct PendingSession{token:String,target:ReviewSession,model_digest:Option<[u8;32]>}
struct ScopedOwner{
    lease:Arc<WindowsOwnedStateLease>,host:Arc<KernelHost>,package:Arc<InstalledProviderRoot>,publisher:[u8;32],build:&'static str,
    broker:Arc<PrivateConsoleProof>,stage_parent:PathBuf,pending:Mutex<Option<Pending>>,pending_session:Mutex<Option<PendingSession>>,admitted:Mutex<HashSet<String>>,
    // Exact route snapshot identity. No API key in owner responses, actor
    // env, receipts or logs. Changed profile requires a new owner generation.
    model_digests:tokio::sync::Mutex<HashMap<String,[u8;32]>>,
}
#[derive(Deserialize)]#[serde(deny_unknown_fields)]struct Inspect{directory:PathBuf}
#[derive(Deserialize)]#[serde(deny_unknown_fields)]struct Install{token:String,integrity:String}
#[derive(Deserialize)]#[serde(deny_unknown_fields)]struct Cancel{token:String}
#[derive(Deserialize)]#[serde(deny_unknown_fields)]struct ArtifactId{id:String}
#[derive(Deserialize)]#[serde(deny_unknown_fields)]struct ReviewSession{id:String,integrity:String,model_resource:Option<String>,actor_id:Option<String>}
#[derive(Deserialize)]#[serde(deny_unknown_fields)]struct ConfirmSession{token:String,request_id:String}
#[derive(Deserialize)]#[serde(deny_unknown_fields)]struct ConfirmResume{token:String}
struct NewSession{id:String,integrity:String,model_resource:Option<String>,request_id:String,review_digest:Option<[u8;32]>}
struct ResumeSession{actor_id:String,integrity:String,model_resource:Option<String>,review_digest:Option<[u8;32]>}
#[derive(Deserialize)]#[serde(deny_unknown_fields)]struct ConfigureModel{protocol:String,base_url:String,model:String,api_key:Option<String>}
#[derive(Deserialize)]#[serde(deny_unknown_fields)]struct ListSessions{limit:Option<u32>,before_created_at_ms:Option<i64>,before_actor_id:Option<String>,status:Option<ActorStatus>}

impl ScopedOwner{
    fn list_models(&self)->Result<JsonValue,KernelError>{
        let lease=self.lease.borrow().map_err(|_|fail("Windows state lease unavailable"))?;
        let routes=ModelServiceRoutes::load_verified_windows(&lease).map_err(|_|fail("Windows direct model routes invalid"))?;
        let mut models=Vec::new();
        for service in routes.status(){
            for (id,_) in service.profiles{
                let resource=format!("/models/{id}");
                if let Ok(snapshot)=routes.verified_windows_direct_snapshot(&lease,&resource){
                    models.push(serde_json::json!({"resource":snapshot.resource(),"model":snapshot.model_name(),"protocol":snapshot.protocol_name()}));
                }
            }
        }
        Ok(serde_json::json!({"models":models}))
    }
    fn configure_model(&self,request:ConfigureModel)->Result<JsonValue,KernelError>{
        if !matches!(request.protocol.as_str(),"openai"|"anthropic")||!bounded(&request.model,240)||!bounded(&request.base_url,2048)||request.base_url.chars().any(char::is_whitespace)||
            request.api_key.as_ref().is_some_and(|key|!bounded(key,8192)){return Err(fail("invalid Windows direct model configuration"));}
        let url=url::Url::parse(&request.base_url).map_err(|_|fail("invalid direct model URL"))?;
        let loopback=match url.host(){Some(url::Host::Domain(host))=>host.eq_ignore_ascii_case("localhost"),Some(url::Host::Ipv4(ip))=>ip==std::net::Ipv4Addr::LOCALHOST,Some(url::Host::Ipv6(ip))=>ip==std::net::Ipv6Addr::LOCALHOST,None=>false};
        if !(url.scheme()=="https"||(url.scheme()=="http"&&loopback))||url.host().is_none()||!url.username().is_empty()||url.password().is_some()||url.query().is_some()||url.fragment().is_some(){return Err(fail("direct model needs HTTPS or local loopback HTTP, with no URL credentials/query/fragment"));}
        let mut profile=serde_json::json!({"id":"default","protocol":request.protocol,"upstreamModel":request.model,"baseUrl":request.base_url});
        if let Some(key)=request.api_key{profile["apiKey"]=serde_json::json!(key);}
        let profiles=serde_json::to_vec(&serde_json::json!({"profiles":[profile]})).map_err(|_|fail("invalid direct profile"))?;
        let endpoint=serde_json::to_string(&request.base_url).map_err(|_|fail("invalid direct model endpoint"))?;
        let routes=format!("[providers.default]\ntype = \"openai-compatible\"\nprofiles = [\"default\"]\nmode = \"external\"\nendpoint = {endpoint}\nhealth_path = \"/v1/models\"\non_exit = \"stop\"\nstartup_timeout_ms = 15000\nload_timeout_ms = 60000\nmax_concurrency = 1\n");
        let lease=self.lease.borrow().map_err(|_|fail("Windows state lease unavailable"))?;
        lease.create_direct_model_config(&profiles,routes.as_bytes()).map_err(|_|fail("Windows direct model already configured or incomplete; no overwrite"))?;
        self.list_models()
    }
    fn record(&self,id:&str)->Option<duya_protocol::ActorRecord>{
        let actor=self.host.storage.get_actor(id).ok().flatten()?;
        (actor.parent_actor_id.is_none()&&actor.metadata.get("windows_scope_version").and_then(|v|v.as_u64())==Some(1)&&
            actor.metadata.get("windows_harness_id").and_then(|v|v.as_str()).is_some()&&
            actor.metadata.get("windows_harness_integrity").and_then(|v|v.as_str()).is_some()).then_some(actor)
    }
    fn load_approval(&self,id:&str,integrity:&str)->Result<Arc<kernel_environment::trusted_config::WindowsApprovedHarness>,KernelError>{
        let lease=self.lease.borrow().map_err(|_|fail("Windows state lease unavailable"))?;
        let store=WindowsHarnessStore::open(&lease).map_err(|_|fail("Windows Harness store unavailable"))?;
        let approved=store.open_approved(id).map_err(|_|fail("Windows Harness approval disabled or invalid"))?;
        if approved.preview().integrity!=integrity{return Err(fail("Windows Harness approved integrity changed"));}
        Ok(Arc::new(approved))
    }
    fn prepare(&self,approved:&kernel_environment::trusted_config::WindowsApprovedHarness)->Result<Arc<WindowsLpacStage>,KernelError>{
        approved.verify_enabled().map_err(|_|fail("Windows Harness receipt no longer enabled"))?;
        let verified=self.package.verify_signed(Some(self.build),&[self.publisher]).map_err(|_|fail("Windows installed publisher or payload proof failed"))?;
        let entry=approved.entry().map_err(|_|fail("Windows approved entry unavailable"))?;
        let stage=verified.prepare_lpac_stage(&self.stage_parent,&entry,approved.preview().entry_sha256).map_err(|_|fail("Windows restricted stage preparation failed"))?;
        Ok(Arc::new(stage))
    }
    fn exact_model_snapshot(&self,approved:&WindowsHarnessPreview,resource:&str)->Result<(Arc<kernel_drivers::model_service_routes::WindowsDirectModelSnapshot>,[u8;32]),KernelError>{
        if !approved.requests_default_model||!resource.starts_with("/models/")||resource.contains('*'){return Err(fail("Harness did not request the approved exact model"));}
        let lease=self.lease.borrow().map_err(|_|fail("Windows state lease unavailable"))?;
        let routes=ModelServiceRoutes::load_verified_windows(&lease).map_err(|_|fail("Windows direct model route configuration invalid"))?;
        let snapshot=Arc::new(routes.verified_windows_direct_snapshot(&lease,resource).map_err(|_|fail("Windows exact direct model is not configured"))?);
        let config=snapshot.configure_call("snapshot").map_err(|_|fail("Windows direct profile snapshot invalid"))?;
        let digest:[u8;32]=Sha256::digest(serde_json::to_vec(&config).map_err(|_|fail("Windows direct profile snapshot serialization failed"))?).into();
        Ok((snapshot,digest))
    }
    fn review_session(&self,request:ReviewSession)->Result<JsonValue,KernelError>{
        if !self.host.windows_owner_generation_live(){return Err(fail("Windows owner generation revoked"));}
        if let Some(actor_id)=&request.actor_id{
            let actor=self.record(actor_id).ok_or_else(||fail("Windows scoped session not found"))?;
            if actor.metadata["windows_harness_id"].as_str()!=Some(request.id.as_str())||actor.metadata["windows_harness_integrity"].as_str()!=Some(request.integrity.as_str())||
                actor.metadata["windows_model_resource"].as_str()!=request.model_resource.as_deref()||!matches!(actor.status,ActorStatus::Created|ActorStatus::Parked){
                return Err(fail("Windows persisted session receipt, model or recovery state changed"));
            }
        }
        let approved=self.load_approval(&request.id,&request.integrity)?;
        let (model,digest)=if let Some(resource)=request.model_resource.as_deref(){
            let (snapshot,digest)=self.exact_model_snapshot(approved.preview(),resource)?;
            (Some(serde_json::json!({"resource":snapshot.resource(),"model":snapshot.model_name(),"protocol":snapshot.protocol_name(),"endpoint":snapshot.endpoint()})),Some(digest))
        }else{(None,None)};
        let token=ulid::Ulid::new().to_string();
        *self.pending_session.lock().map_err(|_|fail("Windows session review state poisoned"))?=Some(PendingSession{token:token.clone(),target:request,model_digest:digest});
        Ok(serde_json::json!({"token":token,"artifact":approved.preview(),"model":model}))
    }
    fn consume_session_review(&self,token:&str,resume:bool)->Result<PendingSession,KernelError>{
        let review=self.pending_session.lock().map_err(|_|fail("Windows session review state poisoned"))?.take().ok_or_else(||fail("Windows session review unavailable"))?;
        if review.token!=token||review.target.actor_id.is_some()!=resume||!self.host.windows_owner_generation_live(){return Err(fail("Windows session confirmation mismatch or revoked"));}
        Ok(review)
    }
    async fn prepare_model(&self,approved:&WindowsHarnessPreview,resource:Option<&str>,expected:Option<[u8;32]>)->Result<Vec<GrantSpec>,KernelError>{
        let Some(resource)=resource else{if expected.is_some(){return Err(fail("Windows model review mismatch"));}return Ok(vec![])};
        let (snapshot,digest)=self.exact_model_snapshot(approved,resource)?;
        if expected!=Some(digest){return Err(fail("Windows model changed after exact session confirmation"));}
        let mut digests=self.model_digests.lock().await;
        match digests.get(resource){
            Some(value) if value==&digest=>{},Some(_)=>return Err(fail("Windows model profile changed; restart native owner before use")),
            None=>{
                install_verified_model(&self.host.drivers.providers,self.package.clone(),self.build,vec![self.publisher],snapshot).await?;
                digests.insert(resource.into(),digest);
            }
        }
        Ok(vec![GrantSpec{resource_pattern:resource.into(),actions:vec!["complete".into()],policy:GrantPolicy::Allow,constraints:GrantConstraints::default(),expires_at_ms:None}])
    }
    async fn create(&self,request:NewSession)->Result<JsonValue,KernelError>{
        if !bounded(&request.request_id,128){return Err(fail("invalid Windows scoped session request identity"));}
        let id=format!("win_{}",kernel_core::sha256_hex(request.request_id.as_bytes()));
        if self.host.storage.get_actor(&id)?.is_some(){return Err(fail("Windows session request already exists; refresh sessions, do not replay"));}
        let approved=self.load_approval(&request.id,&request.integrity)?;
        let grants=self.prepare_model(approved.preview(),request.model_resource.as_deref(),request.review_digest).await?;
        #[cfg(feature="windows-runtime-fixture")]
        if std::env::var("DUYA_TEST_SCOPED_PAUSE_PHASE").as_deref()==Ok("prepare"){
            if let Some(marker)=std::env::var_os("DUYA_TEST_SCOPED_PAUSE_MARKER"){
                let _=std::fs::write(marker,b"session prepare before stage");tokio::time::sleep(Duration::from_secs(30)).await;
            }
        }
        if !self.host.windows_owner_generation_live(){return Err(fail("Windows owner revoked before preparation"));}
        let stage=self.prepare(&approved)?;
        if !self.host.windows_owner_generation_live(){return Err(fail("Windows owner revoked before session admission"));}
        let p=approved.preview();
        let actor=self.host.storage.create_actor(CreateActorParams{actor_id:id.clone(),parent_actor_id:None,root_correlation_id:format!("win_{}",ulid::Ulid::new()),
            harness_spec:HarnessSpec::Template{name:p.harness_name.clone()},mounts:vec![],environment:None,grants,
            budget:BudgetSpec::default(),supervision:SupervisionPolicy::default(),metadata:serde_json::json!({"windows_scope_version":1,
                "windows_harness_id":p.id,"windows_harness_integrity":p.integrity,"windows_model_resource":request.model_resource,"protocol":p.protocol}),
            max_consecutive_failures:3,now_ms:KernelHost::now_ms()})?;
        self.host.admit_windows_scoped_actor(&id,request.model_resource,approved,stage,self.broker.clone()).await?;
        self.admitted.lock().map_err(|_|fail("Windows scoped admission state poisoned"))?.insert(id.clone());
        Ok(serde_json::json!({"actor_id":actor.actor_id,"status":actor.status,"cp_seq":actor.latest_cp_seq}))
    }
    async fn resume(&self,request:ResumeSession)->Result<JsonValue,KernelError>{
        let actor=self.record(&request.actor_id).ok_or_else(||fail("Windows scoped session not found"))?;
        let id=actor.metadata["windows_harness_id"].as_str().ok_or_else(||fail("Windows persisted receipt identity absent"))?;
        if actor.metadata["windows_harness_integrity"].as_str()!=Some(request.integrity.as_str())||
            actor.metadata["windows_model_resource"].as_str()!=request.model_resource.as_deref(){return Err(fail("Windows session receipt/model no longer matches"));}
        // A previous process/lease loss must reconcile before re-admission;
        // do not restart an Active/Starting unknown-effect generation here.
        if !matches!(actor.status,ActorStatus::Created|ActorStatus::Parked){return Err(fail("Windows session is not safely resumable; inspect recovery status"));}
        let approved=self.load_approval(id,&request.integrity)?;
        self.prepare_model(approved.preview(),request.model_resource.as_deref(),request.review_digest).await?;
        let stage=self.prepare(&approved)?;
        if !self.host.windows_owner_generation_live(){return Err(fail("Windows owner revoked before resume"));}
        self.host.admit_windows_scoped_actor(&request.actor_id,request.model_resource,approved,stage,self.broker.clone()).await?;
        self.admitted.lock().map_err(|_|fail("Windows scoped admission state poisoned"))?.insert(request.actor_id.clone());
        Ok(serde_json::json!({"actor_id":actor.actor_id,"status":actor.status,"cp_seq":actor.latest_cp_seq}))
    }
}
impl WindowsScopedOwnerControl for ScopedOwner{
    fn call<'a>(&'a self,op:&'a str,payload:JsonValue)->std::pin::Pin<Box<dyn std::future::Future<Output=Result<JsonValue,KernelError>>+Send+'a>>{
        Box::pin(async move{
            match op{
                "windows.harness.inspect"=>{
                    let p:Inspect=parse(payload)?;
                    let preview=WindowsHarnessStore::inspect(&p.directory).map_err(|_|fail("Windows Harness artifact rejected"))?;
                    let token=ulid::Ulid::new().to_string();
                    *self.pending.lock().map_err(|_|fail("Windows review state poisoned"))?=Some(Pending{token:token.clone(),source:p.directory,preview:preview.clone()});
                    Ok(serde_json::json!({"token":token,"preview":preview}))
                },
                "windows.harness.cancel"=>{
                    let p:Cancel=parse(payload)?;let mut pending=self.pending.lock().map_err(|_|fail("Windows review state poisoned"))?;
                    if pending.as_ref().is_some_and(|v|v.token==p.token){pending.take();Ok(serde_json::json!({"cancelled":true}))}else{Err(fail("Windows review identity invalid"))}
                },
                "windows.harness.install"=>{
                    let p:Install=parse(payload)?;
                    let pending=self.pending.lock().map_err(|_|fail("Windows review state poisoned"))?.take().ok_or_else(||fail("Windows reviewed artifact not available"))?;
                    if pending.token!=p.token||pending.preview.integrity!=p.integrity{return Err(fail("Windows artifact confirmation mismatch"));}
                    let lease=self.lease.borrow().map_err(|_|fail("Windows state lease unavailable"))?;
                    let store=WindowsHarnessStore::open(&lease).map_err(|_|fail("Windows Harness store unavailable"))?;
                    let receipt=store.install(&pending.source,&pending.preview).map_err(|_|fail("Windows Harness changed, duplicate or import failed"))?;
                    Ok(serde_json::json!({"installed":receipt}))
                },
                "windows.harness.list"=>{
                    if payload!=serde_json::json!({}){return Err(fail("invalid Windows Harness list payload"));}
                    let lease=self.lease.borrow().map_err(|_|fail("Windows state lease unavailable"))?;
                    let store=WindowsHarnessStore::open(&lease).map_err(|_|fail("Windows Harness store unavailable"))?;
                    Ok(serde_json::json!({"harnesses":store.list().map_err(|_|fail("Windows Harness store requires repair"))?}))
                },
                "windows.harness.disable"=>{
                    let p:ArtifactId=parse(payload)?;
                    // Reject an unknown ID before marking it revoked, then
                    // order live generation revocation before durable marker.
                    let lease=self.lease.borrow().map_err(|_|fail("Windows state lease unavailable"))?;
                    let store=WindowsHarnessStore::open(&lease).map_err(|_|fail("Windows Harness store unavailable"))?;
                    if !store.list().map_err(|_|fail("Windows Harness store requires repair"))?.iter().any(|entry|entry.preview.id==p.id){return Err(fail("unknown Windows Harness receipt"));}
                    let actors=self.host.revoke_windows_scoped_harness(&p.id).await;
                    store.disable(&p.id).map_err(|_|fail("Windows Harness generation revoked; durable disable receipt failed"))?;
                    if !self.host.await_windows_scoped_exit(&actors,Duration::from_secs(8)).await{return Err(fail("Windows Harness disabled; process exit not confirmed"));}
                    Ok(serde_json::json!({"disabled":true,"processes_stopped":true}))
                },
                "windows.models.list"=>{if payload!=serde_json::json!({}){return Err(fail("invalid model list request"));}self.list_models()},
                "windows.models.configure"=>self.configure_model(parse(payload)?),
                "windows.session.review"=>self.review_session(parse(payload)?),
                "windows.session.cancel"=>{
                    let request:Cancel=parse(payload)?;
                    let mut pending=self.pending_session.lock().map_err(|_|fail("Windows session review state poisoned"))?;
                    if pending.as_ref().is_some_and(|v|v.token==request.token){pending.take();Ok(serde_json::json!({"cancelled":true}))}else{Err(fail("Windows session review identity invalid"))}
                },
                "windows.session.create"=>{
                    let request:ConfirmSession=parse(payload)?;
                    let review=self.consume_session_review(&request.token,false)?;
                    self.create(NewSession{id:review.target.id,integrity:review.target.integrity,model_resource:review.target.model_resource,request_id:request.request_id,review_digest:review.model_digest}).await
                },
                "windows.session.resume"=>{
                    let request:ConfirmResume=parse(payload)?;
                    let review=self.consume_session_review(&request.token,true)?;
                    self.resume(ResumeSession{actor_id:review.target.actor_id.ok_or_else(||fail("missing reviewed Actor"))?,integrity:review.target.integrity,model_resource:review.target.model_resource,review_digest:review.model_digest}).await
                },
                "actors.list"=>{
                    let p:ListSessions=parse(payload)?;
                    let before=match(p.before_created_at_ms,p.before_actor_id.as_deref()){
                        (None,None)=>None,(Some(t),Some(id)) if bounded(id,128)=>Some((t,id)),_=>return Err(fail("invalid Windows session cursor")),
                    };
                    let actors=self.host.storage.list_actors(p.status,None,p.limit.unwrap_or(100).clamp(1,200),before)?;
                    Ok(serde_json::json!({"actors":actors.into_iter().filter(|a|self.record(&a.actor_id).is_some()).collect::<Vec<_>>() }))
                },
                _=>Err(fail("Windows scoped owner operation not admitted")),
            }
        })
    }
    fn allows_actor(&self,op:&str,actor_id:&str)->bool{
        if !self.host.windows_owner_generation_live(){return false;}
        let Some(actor)=self.record(actor_id) else{return false};
        if op!="channels.send"{return true;}
        if actor.status.is_terminal()||!self.admitted.lock().is_ok_and(|actors|actors.contains(actor_id)){return false;}
        let Some(id)=actor.metadata["windows_harness_id"].as_str() else{return false};
        let Some(integrity)=actor.metadata["windows_harness_integrity"].as_str() else{return false};
        self.load_approval(id,integrity).is_ok()
    }
}
