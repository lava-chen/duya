//! Single-writer Group Commit (`PRAGMA synchronous = FULL`) + read-only pool
//! implementation of `KernelStorage`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
    mpsc::{self, SyncSender},
};
use std::thread::{self, JoinHandle};

use rusqlite::{Connection, OpenFlags};

use kernel_core::{
    AcceptHelloOutcome, AcceptHelloParams, AdmitMessageOutcome, AdmitMessageParams,
    AutoWorkspaceApplyApproval, BeginEffectOutcome, BeginEffectParams, BootstrapSnapshot,
    CancelAlarmParams, CancelTrapsParams, ClaimLeaseOutcome, ClaimLeaseParams, CommitOutcome,
    CommitParams, CreateActorParams, ForkActorParams, GrantRevocationOutcome, HandleCrashOutcome, HandleCrashParams,
    KernelStorage, LeaseFence, ParkOutcome, ParkParams, ReconcileEffectParams, ResolveTrapOutcome,
    ResolveTrapParams, ScheduleAlarmParams, SettleEffectKind, SettleEffectParams, SignalActorOutcome,
    SignalActorParams, compute_request_hash,
};

use duya_protocol::{
    ActorId, ActorRecord, AlarmRecord, CapabilityGrant, ChannelMessage, EffectIntentRecord,
    GrantId, GrantPolicy, GrantSpec, JournalEvent, JournalSeq, KernelError, KernelErrorCode,
    TimestampMs, TrapId,
};

use crate::schema::{db_err, migrate};
use crate::tx;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DurabilityMode {
    /// Default: `PRAGMA synchronous = FULL` + Group Commit (power-loss safe).
    #[default]
    Full,
    /// Opt-out: `PRAGMA synchronous = NORMAL` (process-crash safe only).
    Normal,
}

impl DurabilityMode {
    pub fn as_pragma_str(self) -> &'static str {
        match self {
            Self::Full => "FULL",
            Self::Normal => "NORMAL",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SqliteStorageConfig {
    pub db_path: PathBuf,
    pub durability: DurabilityMode,
    pub max_group_size: usize,
    pub read_pool_size: usize,
    pub write_queue_capacity: usize,
}

impl SqliteStorageConfig {
    pub fn new(db_path: impl AsRef<Path>) -> Self {
        Self {
            db_path: db_path.as_ref().to_path_buf(),
            durability: DurabilityMode::Full,
            max_group_size: 64,
            read_pool_size: 4,
            write_queue_capacity: 1024,
        }
    }
}

const COMMITTED_JOURNAL_CAP: usize = 4096;

#[derive(Default)]
struct CommittedJournalBuffer {
    events: HashMap<ActorId, Vec<JournalEvent>>,
    overflow: HashSet<ActorId>,
}

type WriteTask = Box<dyn FnOnce(&Connection) -> Box<dyn FnOnce() + Send> + Send>;

pub struct SqliteStorage {
    writer_tx: Option<SyncSender<WriteTask>>,
    writer_handle: Option<JoinHandle<()>>,
    readers: Vec<Mutex<Connection>>,
    rr_cursor: AtomicUsize,
    #[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
    private_apps: std::sync::atomic::AtomicBool,
    committed_journal: Arc<Mutex<CommittedJournalBuffer>>,
}

impl SqliteStorage {
    pub fn open(config: SqliteStorageConfig) -> Result<Self, KernelError> {
        if let Some(parent) = config.db_path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|e| {
                KernelError::new(
                    KernelErrorCode::InternalError,
                    format!("failed to create db parent dir: {e}"),
                )
            })?;
        }

        let writer_conn = open_writer_connection(&config.db_path, config.durability)?;
        migrate(&writer_conn)?;

        let pool_size = config.read_pool_size.max(1);
        let mut readers = Vec::with_capacity(pool_size);
        for _ in 0..pool_size {
            let ro = open_reader_connection(&config.db_path)?;
            readers.push(Mutex::new(ro));
        }

        let (tx_chan, rx_chan) =
            mpsc::sync_channel::<WriteTask>(config.write_queue_capacity.max(1));
        let max_group = config.max_group_size.max(1);
        let committed_journal = Arc::new(Mutex::new(CommittedJournalBuffer::default()));
        let writer_journal = Arc::clone(&committed_journal);

        let handle = thread::Builder::new()
            .name("duya-sqlite-writer".to_string())
            .spawn(move || writer_loop(writer_conn, rx_chan, max_group, writer_journal))
            .map_err(|e| {
                KernelError::new(
                    KernelErrorCode::InternalError,
                    format!("failed to spawn sqlite writer thread: {e}"),
                )
            })?;

        Ok(Self {
            writer_tx: Some(tx_chan),
            writer_handle: Some(handle),
            readers,
            rr_cursor: AtomicUsize::new(0),
            #[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
            private_apps: std::sync::atomic::AtomicBool::new(false),
            committed_journal,
        })
    }

    /// Submits a single logical write operation into the single-writer Group Commit pipeline.
    /// Replies are delivered ONLY AFTER the enclosing `COMMIT` finishes.
    fn exec_write<T, F>(&self, op: F) -> Result<T, KernelError>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, KernelError> + Send + 'static,
    {
        let (reply_tx, reply_rx) = mpsc::sync_channel::<Result<T, KernelError>>(1);
        let task: WriteTask = Box::new(move |conn: &Connection| {
            let res = op(conn);
            Box::new(move || {
                let _ = reply_tx.send(res);
            })
        });

        let sender = self.writer_tx.as_ref().ok_or_else(|| {
            KernelError::new(KernelErrorCode::InternalError, "sqlite writer shut down")
        })?;
        sender.send(task).map_err(|_| {
            KernelError::new(
                KernelErrorCode::InternalError,
                "sqlite writer channel closed",
            )
        })?;

        reply_rx.recv().map_err(|_| {
            KernelError::new(
                KernelErrorCode::InternalError,
                "sqlite writer dropped reply channel",
            )
        })?
    }

    fn exec_read<T, F>(&self, op: F) -> Result<T, KernelError>
    where
        F: FnOnce(&Connection) -> Result<T, KernelError>,
    {
        let idx = self.rr_cursor.fetch_add(1, Ordering::Relaxed) % self.readers.len();
        let guard = self.readers[idx].lock().map_err(|_| {
            KernelError::new(KernelErrorCode::InternalError, "reader lock poisoned")
        })?;
        op(&guard)
    }
}

impl Drop for SqliteStorage {
    fn drop(&mut self) {
        self.writer_tx.take();
        if let Some(handle) = self.writer_handle.take() {
            let _ = handle.join();
        }
    }
}

fn open_writer_connection(
    path: &Path,
    durability: DurabilityMode,
) -> Result<Connection, KernelError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(db_err)?;

    let pragmas = format!(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = {};
         PRAGMA auto_vacuum = INCREMENTAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -16384;
         PRAGMA mmap_size = 67108864;",
        durability.as_pragma_str()
    );
    conn.execute_batch(&pragmas).map_err(db_err)?;
    Ok(conn)
}

fn open_reader_connection(path: &Path) -> Result<Connection, KernelError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(db_err)?;
    conn.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -16384;
         PRAGMA mmap_size = 67108864;",
    )
    .map_err(db_err)?;
    Ok(conn)
}

/// Group Commit loop: coalesces up to `max_group_size` queued writes into one
/// `BEGIN IMMEDIATE ... COMMIT` transaction, isolating each op with a `SAVEPOINT`.
fn writer_loop(
    conn: Connection,
    rx: mpsc::Receiver<WriteTask>,
    max_group_size: usize,
    committed_journal: Arc<Mutex<CommittedJournalBuffer>>,
) {
    tx::set_journal_capture(true);
    while let Ok(first) = rx.recv() {
        let mut batch = Vec::with_capacity(max_group_size.min(16));
        batch.push(first);
        while batch.len() < max_group_size {
            match rx.try_recv() {
                Ok(next) => batch.push(next),
                Err(_) => break,
            }
        }

        tx::clear_pending_journal();
        if conn.execute_batch("BEGIN IMMEDIATE;").is_err() {
            // Fatal storage error; drop batch so callers get channel-closed error.
            break;
        }

        let mut notifiers: Vec<Box<dyn FnOnce() + Send>> = Vec::with_capacity(batch.len());
        if batch.len() == 1 {
            if let Some(task) = batch.into_iter().next() {
                notifiers.push(task(&conn));
            }
        } else {
            for (idx, task) in batch.into_iter().enumerate() {
                let sp = format!("sp_{idx}");
                if conn.execute_batch(&format!("SAVEPOINT {sp};")).is_err() {
                    tx::clear_pending_journal();
                    let _ = conn.execute_batch("ROLLBACK;");
                    return;
                }
                // Note: each task catches its own domain Result; if a task returns Err,
                // we still need to roll back any partial SQL it ran. We detect rollback
                // via the wrapper helper below.
                let notify = task(&conn);
                let _ = conn.execute_batch(&format!("RELEASE SAVEPOINT {sp};"));
                notifiers.push(notify);
            }
        }

        if conn.execute_batch("COMMIT;").is_err() {
            tx::clear_pending_journal();
            let _ = conn.execute_batch("ROLLBACK;");
            break;
        }

        // Publish committed journal events in memory before waking callers so
        // `publish_new_journal_events` can skip a redundant SQLite SELECT.
        let committed = tx::take_pending_journal();
        if !committed.is_empty()
            && let Ok(mut buf) = committed_journal.lock()
        {
            for ev in committed {
                if buf.overflow.contains(&ev.actor_id) {
                    continue;
                }
                let entry = buf.events.entry(ev.actor_id.clone()).or_default();
                if entry.len() >= COMMITTED_JOURNAL_CAP {
                    entry.clear();
                    buf.events.remove(&ev.actor_id);
                    buf.overflow.insert(ev.actor_id);
                } else {
                    entry.push(ev);
                }
            }
        }

        // Only deliver replies AFTER SQLite COMMIT + fsync completed.
        for notify in notifiers {
            notify();
        }
    }
}

/// Runs `op` inside a SAVEPOINT-aware wrapper so any `Err` rolls back partial SQL
/// of *this* op without rolling back sibling ops in the same Group Commit.
fn run_isolated<T, F>(conn: &Connection, op: F) -> Result<T, KernelError>
where
    F: FnOnce(&Connection) -> Result<T, KernelError>,
{
    let saved_len = tx::pending_journal_len();
    conn.execute_batch("SAVEPOINT op_iso;").map_err(db_err)?;
    match op(conn) {
        Ok(val) => {
            conn.execute_batch("RELEASE SAVEPOINT op_iso;")
                .map_err(db_err)?;
            Ok(val)
        }
        Err(err) => {
            tx::truncate_pending_journal(saved_len);
            let _ = conn.execute_batch("ROLLBACK TO SAVEPOINT op_iso; RELEASE SAVEPOINT op_iso;");
            Err(err)
        }
    }
}

impl KernelStorage for SqliteStorage {
    fn create_actor(&self, params: CreateActorParams) -> Result<ActorRecord, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::create_actor(c, params)))
    }

    fn spawn_child(
        &self,
        params: kernel_core::SpawnChildParams,
    ) -> Result<duya_protocol::SyscallSpawnReply, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::spawn_child(c, params)))
    }

    fn child_spawn_reply(
        &self,
        fence: &LeaseFence,
        key: &str,
        hash: &str,
    ) -> Result<Option<duya_protocol::SyscallSpawnReply>, KernelError> {
        self.exec_read(|c| tx::child_spawn_reply(c, fence, key, hash))
    }

    fn fork_actor(&self, params: ForkActorParams) -> Result<ActorRecord, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::fork_actor(c, params)))
    }

    fn rewind_actor(
        &self,
        params: kernel_core::RewindActorParams,
    ) -> Result<kernel_core::RewindActorOutcome, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::rewind_actor(c, params)))
    }

    fn get_actor(&self, actor_id: &str) -> Result<Option<ActorRecord>, KernelError> {
        self.exec_read(|c| tx::get_actor(c, actor_id))
    }

    fn claim_lease(&self, params: ClaimLeaseParams) -> Result<ClaimLeaseOutcome, KernelError> {
        #[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
        if self.private_apps.load(Ordering::Acquire) {
            return self.exec_write(move |c| run_isolated(c, |c| {
                if let Some(actor) = tx::get_actor(c, &params.actor_id)?
                    && let duya_protocol::HarnessSpec::Template { name } = actor.harness_spec
                    && name.starts_with("duya.app.pinned.v1:")
                {
                    private_apps::check(c, &params.actor_id, &name, params.now_ms)?;
                }
                tx::claim_lease(c, params)
            }));
        }
        self.exec_write(move |c| run_isolated(c, |c| tx::claim_lease(c, params)))
    }

    fn accept_hello(&self, params: AcceptHelloParams) -> Result<AcceptHelloOutcome, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::accept_hello(c, params)))
    }

    fn heartbeat(&self, fence: &LeaseFence, ttl_ms: i64) -> Result<TimestampMs, KernelError> {
        let f = fence.clone();
        self.exec_write(move |c| run_isolated(c, |c| tx::heartbeat(c, &f, ttl_ms)))
    }

    fn handle_crash(&self, params: HandleCrashParams) -> Result<HandleCrashOutcome, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::handle_crash(c, params)))
    }

    fn bootstrap(&self, fence: &LeaseFence) -> Result<BootstrapSnapshot, KernelError> {
        self.exec_read(|c| tx::bootstrap(c, fence))
    }

    fn actor_grants(&self, fence: &LeaseFence) -> Result<Vec<CapabilityGrant>, KernelError> {
        self.exec_read(|c| tx::actor_grants(c, fence))
    }

    fn send_actor_message(
        &self,
        fence: &LeaseFence,
        request: duya_protocol::SyscallSendRequest,
    ) -> Result<AdmitMessageOutcome, KernelError> {
        let fence = fence.clone();
        self.exec_write(move |c| run_isolated(c, |c| tx::send_actor_message(c, &fence, request)))
    }

    fn admit_message(
        &self,
        params: AdmitMessageParams,
    ) -> Result<AdmitMessageOutcome, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::admit_message(c, params)))
    }

    fn start_process_job(
        &self,
        job_id: String,
        detached: bool,
        launch: SettleEffectParams,
    ) -> Result<(), KernelError> {
        self.exec_write(move |c| {
            run_isolated(c, |c| tx::start_process_job(c, &job_id, detached, launch))
        })
    }

    fn process_job(
        &self,
        actor_id: &str,
        job_id: &str,
    ) -> Result<Option<kernel_core::ProcessJobState>, KernelError> {
        self.exec_read(|c| tx::process_job(c, actor_id, job_id))
    }

    fn detach_process_job(
        &self,
        actor_id: &str,
        job_id: &str,
    ) -> Result<Option<kernel_core::ProcessJobState>, KernelError> {
        let actor_id = actor_id.to_owned();
        let job_id = job_id.to_owned();
        self.exec_write(move |c| run_isolated(c, |c| tx::detach_process_job(c, &actor_id, &job_id)))
    }

    fn finish_process_job(
        &self,
        job_id: &str,
        outcome: duya_protocol::JsonValue,
        now_ms: TimestampMs,
    ) -> Result<Option<(String, AdmitMessageOutcome)>, KernelError> {
        let job_id = job_id.to_owned();
        self.exec_write(move |c| {
            run_isolated(c, |c| tx::finish_process_job(c, &job_id, outcome, now_ms))
        })
    }

    fn recover_process_jobs(&self, now_ms: TimestampMs) -> Result<(), KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::recover_process_jobs(c, now_ms)))
    }

    fn deliver_next_message(
        &self,
        fence: &LeaseFence,
    ) -> Result<Option<ChannelMessage>, KernelError> {
        if !self.exec_read(|c| tx::has_pending_deliverable_message(c, fence))? {
            return Ok(None);
        }
        let f = fence.clone();
        self.exec_write(move |c| run_isolated(c, |c| tx::deliver_next_message(c, &f)))
    }

    fn poll_steer(
        &self,
        fence: &LeaseFence,
        limit: u32,
    ) -> Result<Vec<ChannelMessage>, KernelError> {
        if !self.exec_read(|c| tx::has_pending_steer_messages(c, fence, limit))? {
            return Ok(Vec::new());
        }
        let f = fence.clone();
        self.exec_write(move |c| run_isolated(c, |c| tx::poll_steer(c, &f, limit)))
    }

    fn charge_read_bytes(&self, fence: &LeaseFence, bytes: u64) -> Result<bool, KernelError> {
        let fence = fence.clone();
        self.exec_write(move |c| run_isolated(c, |c| tx::charge_read_bytes(c, &fence, bytes)))
    }

    fn begin_effect(&self, params: BeginEffectParams) -> Result<BeginEffectOutcome, KernelError> {
        let req_hash = compute_request_hash(&params.resource, &params.action, &params.args);
        self.exec_write(move |c| {
            run_isolated(c, |c| tx::begin_effect_with_hash(c, params, &req_hash))
        })
    }

    fn settle_effect(&self, params: SettleEffectParams) -> Result<EffectIntentRecord, KernelError> {
        let pre_encoded = match &params.outcome {
            SettleEffectKind::Settled { result } => Some(crate::codec::encode_json_blob(result)?),
            _ => None,
        };
        self.exec_write(move |c| {
            run_isolated(c, |c| tx::settle_effect_with_encoded(c, params, pre_encoded))
        })
    }

    fn reconcile_effect(
        &self,
        params: ReconcileEffectParams,
    ) -> Result<EffectIntentRecord, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::reconcile_effect(c, params)))
    }

    fn prepare_auto_workspace_apply(
        &self,
        actor_id: ActorId,
        approval: AutoWorkspaceApplyApproval,
    ) -> Result<TrapId, KernelError> {
        self.exec_write(move |c| {
            run_isolated(c, |c| {
                tx::prepare_auto_workspace_apply(c, &actor_id, approval)
            })
        })
    }

    fn consume_auto_workspace_apply(
        &self,
        trap_id: TrapId,
        approval: AutoWorkspaceApplyApproval,
    ) -> Result<ActorId, KernelError> {
        self.exec_write(move |c| {
            run_isolated(c, |c| {
                tx::consume_auto_workspace_apply(c, &trap_id, approval)
            })
        })
    }

    fn resolve_trap(&self, params: ResolveTrapParams) -> Result<ResolveTrapOutcome, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::resolve_trap(c, params)))
    }

    fn cancel_traps(&self, params: CancelTrapsParams) -> Result<Vec<TrapId>, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::cancel_traps(c, params)))
    }

    fn schedule_alarm(&self, params: ScheduleAlarmParams) -> Result<AlarmRecord, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::schedule_alarm(c, params)))
    }

    fn cancel_alarm(&self, params: CancelAlarmParams) -> Result<bool, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::cancel_alarm(c, params)))
    }

    fn list_alarms(&self, fence: &LeaseFence) -> Result<Vec<AlarmRecord>, KernelError> {
        self.exec_read(|c| tx::list_alarms(c, fence))
    }

    fn has_due_alarms(&self, now_ms: TimestampMs) -> Result<bool, KernelError> {
        self.exec_read(|c| tx::has_due_alarms(c, now_ms))
    }

    fn fire_due_alarms(&self, now_ms: TimestampMs) -> Result<Vec<String>, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::fire_due_alarms(c, now_ms)))
    }

    fn actor_spawn_depth(&self, actor_id: &str) -> Result<u32, KernelError> {
        self.exec_read(|c| tx::actor_spawn_depth(c, actor_id))
    }

    fn commit(&self, params: CommitParams) -> Result<CommitOutcome, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::commit(c, params)))
    }

    fn exit_actor(
        &self,
        fence: LeaseFence,
        request: duya_protocol::ActorExitRequest,
        flush_read_bytes: u64,
    ) -> Result<CommitOutcome, KernelError> {
        self.exec_write(move |c| {
            run_isolated(c, |c| tx::exit_actor(c, fence, request, flush_read_bytes))
        })
    }

    fn try_park(&self, params: ParkParams) -> Result<ParkOutcome, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::try_park(c, params)))
    }

    fn signal_child(
        &self,
        fence: &LeaseFence,
        child_id: ActorId,
        reason: Option<String>,
        force: bool,
    ) -> Result<SignalActorOutcome, KernelError> {
        let fence = fence.clone();
        self.exec_write(move |c| {
            run_isolated(c, |c| tx::signal_child(c, &fence, child_id, reason, force))
        })
    }

    fn signal_actor(&self, params: SignalActorParams) -> Result<SignalActorOutcome, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::signal_actor(c, params)))
    }

    fn add_grant(
        &self,
        actor_id: &str,
        grant: GrantSpec,
        now_ms: TimestampMs,
    ) -> Result<CapabilityGrant, KernelError> {
        let aid = actor_id.to_string();
        self.exec_write(move |c| run_isolated(c, |c| tx::add_grant(c, &aid, grant, now_ms)))
    }

    fn revoke_grant(
        &self,
        actor_id: &str,
        grant_id: &GrantId,
        now_ms: TimestampMs,
    ) -> Result<GrantRevocationOutcome, KernelError> {
        let aid = actor_id.to_string();
        let gid = grant_id.clone();
        self.exec_write(move |c| run_isolated(c, |c| tx::revoke_grant(c, &aid, &gid, now_ms)))
    }

    fn list_grants(&self, actor_id: &str) -> Result<Vec<CapabilityGrant>, KernelError> {
        self.exec_read(|c| tx::list_grants(c, actor_id))
    }

    fn set_grant_policies(
        &self,
        actor_id: &str,
        policies: BTreeMap<GrantId, GrantPolicy>,
        now_ms: TimestampMs,
    ) -> Result<Vec<CapabilityGrant>, KernelError> {
        let aid = actor_id.to_string();
        self.exec_write(move |c| {
            run_isolated(c, |c| tx::set_grant_policies(c, &aid, policies, now_ms))
        })
    }

    fn drain_committed_journal(&self, actor_id: &str) -> Option<Vec<JournalEvent>> {
        let mut buf = self.committed_journal.lock().ok()?;
        if buf.overflow.remove(actor_id) {
            buf.events.remove(actor_id);
            return None;
        }
        Some(buf.events.remove(actor_id).unwrap_or_default())
    }

    fn read_journal(
        &self,
        actor_id: &str,
        from_seq: JournalSeq,
        include_children: bool,
    ) -> Result<Vec<JournalEvent>, KernelError> {
        self.exec_read(|c| tx::read_journal(c, actor_id, from_seq, include_children))
    }

    fn list_actors(
        &self,
        status: Option<duya_protocol::ActorStatus>,
        parent_actor_id: Option<&str>,
        limit: u32,
        before: Option<(i64, &str)>,
    ) -> Result<Vec<ActorRecord>, KernelError> {
        self.exec_read(|c| tx::list_actors(c, status, parent_actor_id, limit, before))
    }

    fn list_actor_entries(
        &self,
        req: &duya_protocol::ClientListActorEntriesRequest,
    ) -> Result<duya_protocol::ClientListActorEntriesReply, KernelError> {
        self.exec_read(|c| tx::list_actor_entries(c, req))
    }

    fn list_child_entries(
        &self,
        fence: &LeaseFence,
        req: &duya_protocol::ClientListActorEntriesRequest,
    ) -> Result<duya_protocol::ClientListActorEntriesReply, KernelError> {
        self.exec_read(|c| tx::list_child_entries(c, fence, req))
    }

    fn list_effects(
        &self,
        actor_id: &str,
        status: Option<duya_protocol::EffectStatus>,
    ) -> Result<Vec<EffectIntentRecord>, KernelError> {
        self.exec_read(|c| tx::list_effects(c, actor_id, status))
    }

    fn list_traps(
        &self,
        actor_id: Option<&str>,
        status: Option<duya_protocol::TrapStatus>,
    ) -> Result<Vec<duya_protocol::TrapRecord>, KernelError> {
        self.exec_read(|c| tx::list_traps(c, actor_id, status))
    }

    fn has_reapable_actors(&self, now_ms: TimestampMs) -> Result<bool, KernelError> {
        self.exec_read(|c| tx::has_reapable_actors(c, now_ms))
    }

    fn reap_actors(&self, now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError> {
        self.exec_write(move |c| run_isolated(c, |c| tx::reap_actors(c, now_ms)))
    }

    fn complete_actor_cleanup(&self, actor_id: &str) -> Result<(), KernelError> {
        let actor_id = actor_id.to_owned();
        self.exec_write(move |c| tx::complete_actor_cleanup(c, &actor_id))
    }

    fn find_due_wake_actors(&self, now_ms: TimestampMs) -> Result<Vec<String>, KernelError> {
        self.exec_read(|c| tx::find_due_wake_actors(c, now_ms))
    }

    fn find_expired_lease_actors(
        &self,
        now_ms: TimestampMs,
    ) -> Result<Vec<(String, duya_protocol::LeaseEpoch)>, KernelError> {
        self.exec_read(|c| tx::find_expired_lease_actors(c, now_ms))
    }
}

#[cfg(test)]
#[path = "receipt_lease_conformance.rs"]
mod receipt_lease_conformance;

#[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
#[path = "private_apps.rs"]
mod private_apps;
