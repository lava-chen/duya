//! Opt-in, internal Linux App receipts. Uses the existing single writer.
use super::*;
use duya_protocol::{ActorStatus, ClientControlSignal, HarnessSpec};
use rusqlite::{OptionalExtension, params};

fn denied() -> KernelError {
    KernelError::new(KernelErrorCode::Unauthorized, "private App receipt denied")
}

pub(super) fn check(
    conn: &Connection,
    actor: &str,
    name: &str,
    now: i64,
) -> Result<(), KernelError> {
    if conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM private_app_receipts
         WHERE actor_id=?1 AND template=?2 AND issued<=?3 AND expires>?3 AND revoked=0)",
            params![actor, name, now],
            |r| r.get::<_, bool>(0),
        )
        .map_err(db_err)?
    {
        Ok(())
    } else {
        Err(denied())
    }
}

impl SqliteStorage {
    pub fn enable_private_apps(&self) -> Result<(), KernelError> {
        self.exec_write(|c| {
            run_isolated(c, |c| {
                c.execute_batch(
                    "CREATE TABLE IF NOT EXISTS private_app_receipts (
             actor_id TEXT PRIMARY KEY, template TEXT NOT NULL, generation TEXT NOT NULL UNIQUE,
             binding TEXT NOT NULL, issued INTEGER NOT NULL, expires INTEGER NOT NULL,
             revoked INTEGER NOT NULL DEFAULT 0);",
                )
                .map_err(db_err)
            })
        })?;
        self.private_apps.store(true, Ordering::Release);
        Ok(())
    }

    pub fn issue_private_app(
        &self,
        actor_id: String,
        template: String,
        generation: String,
        binding: String,
        now: i64,
    ) -> Result<(), KernelError> {
        if !self.private_apps.load(Ordering::Acquire) {
            return Err(denied());
        }
        self.exec_write(move |c| run_isolated(c, |c| {
            let actor = tx::get_actor(c,&actor_id)?.ok_or_else(denied)?;
            if actor.harness_spec != (HarnessSpec::Template { name:template.clone() })
                || !actor.mounts.is_empty() || actor.environment.is_some() || !template.starts_with("duya.app.pinned.v1:")
            { return Err(denied()); }
            let expires = now.checked_add(900_000).ok_or_else(denied)?;
            c.execute("INSERT INTO private_app_receipts(actor_id,template,generation,binding,issued,expires)
                      VALUES(?1,?2,?3,?4,?5,?6)",params![actor_id,template,generation,binding,now,expires]).map_err(db_err)?;
            Ok(())
        }))
    }

    pub fn authorize_private_app(&self, actor_id: &str, now: i64) -> Result<(), KernelError> {
        if !self.private_apps.load(Ordering::Acquire) {
            return Err(denied());
        }
        self.exec_read(|c| {
            let actor = tx::get_actor(c, actor_id)?.ok_or_else(denied)?;
            let HarnessSpec::Template { name } = actor.harness_spec else {
                return Err(denied());
            };
            if actor.kill_requested || actor.status.is_terminal() {
                return Err(denied());
            }
            check(c, actor_id, &name, now)
        })
    }

    pub fn send_private_app(
        &self,
        actor_id: String,
        idempotency_key: String,
        payload: duya_protocol::JsonValue,
        now_ms: i64,
    ) -> Result<AdmitMessageOutcome, KernelError> {
        if !self.private_apps.load(Ordering::Acquire) {
            return Err(denied());
        }
        self.exec_write(move |c| {
            run_isolated(c, |c| {
                let actor = tx::get_actor(c, &actor_id)?.ok_or_else(denied)?;
                let HarnessSpec::Template { name } = actor.harness_spec else {
                    return Err(denied());
                };
                check(c, &actor_id, &name, now_ms)?;
                tx::admit_message(
                    c,
                    AdmitMessageParams {
                        actor_id,
                        idempotency_key,
                        payload,
                        now_ms,
                        priority: duya_protocol::MessagePriority::Normal,
                        sender: duya_protocol::SenderIdentity {
                            kind: duya_protocol::SenderKind::Client,
                            id: "private-app".into(),
                        },
                        correlation_id: None,
                        causation_ref: None,
                    },
                )
            })
        })
    }

    pub fn poll_private_app(
        &self,
        actor_id: String,
        after: u64,
        now: i64,
    ) -> Result<(u64, Vec<duya_protocol::JsonValue>), KernelError> {
        if !self.private_apps.load(Ordering::Acquire) {
            return Err(denied());
        }
        self.exec_write(move |c| {
            run_isolated(c, |c| {
                let actor = tx::get_actor(c, &actor_id)?.ok_or_else(denied)?;
                let HarnessSpec::Template { name } = actor.harness_spec else {
                    return Err(denied());
                };
                check(c, &actor_id, &name, now)?;
                let mut statement = c
                    .prepare(
                        "SELECT entry_seq,
                 CASE WHEN encoding='raw' AND length(data_bytes)<=4096 THEN data_bytes ELSE NULL END
                 FROM state_entries WHERE actor_id=?1 AND kind='app.event' AND entry_seq>?2
                 ORDER BY entry_seq LIMIT 16",
                    )
                    .map_err(db_err)?;
                let mut rows = statement.query(params![actor_id, after]).map_err(db_err)?;
                let mut next = after;
                let mut used = 0;
                let mut events = Vec::new();
                while let Some(row) = rows.next().map_err(db_err)? {
                    let seq = row.get::<_, u64>(0).map_err(db_err)?;
                    let raw = row.get::<_, Option<Vec<u8>>>(1).map_err(db_err)?;
                    if let Some(raw) = raw
                        && let Ok(value) = serde_json::from_slice::<duya_protocol::JsonValue>(&raw)
                        && let Some(name) = value.get("name").and_then(|v| v.as_str())
                        && name.len() <= 80
                        && let Some(data) = value.get("data")
                    {
                        if used + raw.len() > 6000 {
                            break;
                        }
                        used += raw.len();
                        events.push(serde_json::json!({"name":name,"data":data}));
                    }
                    next = seq;
                }
                Ok((next, events))
            })
        })
    }

    pub fn revoke_private_app(
        &self,
        actor_id: String,
        now: i64,
    ) -> Result<Option<u64>, KernelError> {
        if !self.private_apps.load(Ordering::Acquire) {
            return Err(denied());
        }
        self.exec_write(move |c| {
            run_isolated(c, |c| {
                let changed = c
                    .execute(
                        "UPDATE private_app_receipts SET revoked=1 WHERE actor_id=?1",
                        [&actor_id],
                    )
                    .map_err(db_err)?;
                if changed != 1 {
                    return Err(denied());
                }
                let target = c
                    .query_row(
                        "SELECT a.lease_epoch,a.status FROM actors a
                JOIN private_app_receipts r ON r.actor_id=a.actor_id
                WHERE a.actor_id=?1",
                        [&actor_id],
                        |r| Ok((r.get::<_, u64>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()
                    .map_err(db_err)?;
                let Some((epoch, status)) = target else {
                    return Ok(None);
                };
                if status == ActorStatus::Starting.as_str()
                    || status == ActorStatus::Active.as_str()
                {
                    tx::signal_actor(
                        c,
                        SignalActorParams {
                            actor_id,
                            signal: ClientControlSignal::Kill,
                            reason: Some("private App approval revoked".into()),
                            now_ms: now,
                        },
                    )?;
                    Ok(Some(epoch))
                } else {
                    Ok(None)
                }
            })
        })
    }
}
