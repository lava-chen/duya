//! Bounded owner-side correlation for private Windows native transport.
//! This module does not authorize an operation or enable Serve.
use std::{collections::{HashMap, HashSet}, io, time::Duration};
use duya_protocol::{WireFrame, PushEvent};
use tokio::time::Instant;

const MAX_PENDING: usize = 16;
const MAX_PENDING_BYTES: usize = 8 * 1024 * 1024;
const MAX_WATCHES: usize = 16;
const MAX_EARLY: usize = 64;
const MAX_EARLY_BYTES: usize = 512 * 1024;
const MAX_IDS: usize = 65_536;
const DEADLINE: Duration = Duration::from_secs(20);

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 &&
        id.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

#[derive(Clone)]
struct Watch {
    actor: String,
    ephemeral: bool,
}
enum Request {
    Ordinary,
    Watch(Watch),
    Unwatch(String),
}
struct Pending {
    request: Request,
    bytes: usize,
    deadline: Instant,
}
struct Early {
    actor: String,
    bytes: usize,
    frame: WireFrame,
}
#[derive(Default)]
pub(crate) struct OwnerRelay {
    pending: HashMap<String, Pending>,
    seen: HashSet<String>,
    pending_bytes: usize,
    watches: HashMap<String, Watch>,
    early: Vec<Early>,
    early_bytes: usize,
}
impl OwnerRelay {
    pub(crate) fn is_idle(&self) -> bool { self.pending.is_empty() }
    pub(crate) fn next_deadline(&self) -> Option<Instant> {
        self.pending.values().map(|p| p.deadline).min()
    }

    /// Admit exact request identity once. Authentication/operation policy is
    /// still decided by the actual KernelHost, not this relay's correlation.
    pub(crate) fn admit(&mut self, frame: &WireFrame, bytes: usize) -> io::Result<()> {
        let WireFrame::Call {id, epoch:None, op, payload} = frame else {
            return Err(invalid("owner transport accepts call frames without actor epoch"));
        };
        if !valid_id(id) || self.seen.contains(id) || self.seen.len() >= MAX_IDS
            || self.pending.len() >= MAX_PENDING
            || self.pending_bytes.saturating_add(bytes) > MAX_PENDING_BYTES {
            return Err(invalid("owner call identity or admission limit"));
        }
        let request = match op.as_str() {
            "journal.watch" => {
                let req:duya_protocol::WatchJournalRequest=serde_json::from_value(payload.clone())
                    .map_err(|_| invalid("invalid owner watch request"))?;
                if !valid_id(&req.actor_id) || req.include_children
                    || self.watches.len()+self.pending.values().filter(|p| matches!(&p.request, Request::Watch(_))).count() >= MAX_WATCHES
                    || self.watches.values().any(|w|w.actor==req.actor_id)
                    || self.pending.values().any(|p|matches!(&p.request,Request::Watch(w) if w.actor==req.actor_id)) {
                    return Err(invalid("only bounded exact actor watches are admitted"));
                }
                Request::Watch(Watch {actor:req.actor_id,ephemeral:req.include_ephemeral})
            }
            "journal.unwatch" => {
                let sid=payload.get("subscription_id").and_then(|v|v.as_str())
                    .filter(|sid|self.watches.contains_key(*sid))
                    .ok_or_else(||invalid("unbound owner subscription"))?;
                if self.pending.values().any(|p|matches!(&p.request, Request::Unwatch(s) if s==sid)) {
                    return Err(invalid("duplicate owner unwatch"));
                }
                Request::Unwatch(sid.into())
            }
            _ => Request::Ordinary,
        };
        self.seen.insert(id.clone());
        // Native scope may hash/copy a bounded artifact and verify Authenticode.
        // These explicit local operations get a longer bounded deadline;
        // a lost receipt is still never retried.
        let deadline=if matches!(op.as_str(),"windows.harness.inspect"|"windows.harness.install"|"windows.session.review"|"windows.session.create"|"windows.session.resume"){Duration::from_secs(60)}else{DEADLINE};
        self.pending.insert(id.clone(), Pending {request,bytes,deadline:Instant::now()+deadline});
        self.pending_bytes += bytes;
        Ok(())
    }

    fn buffer_early(&mut self, actor:&str, frame:WireFrame, bytes:usize)->io::Result<Vec<WireFrame>> {
        if self.early.len()>=MAX_EARLY || self.early_bytes.saturating_add(bytes)>MAX_EARLY_BYTES {
            return Err(invalid("owner early watch push limit"));
        }
        self.early.push(Early {actor:actor.into(),frame,bytes});
        self.early_bytes+=bytes;
        Ok(vec![])
    }

    /// Reply first, followed by bounded early pushes for precisely the watch
    /// just acknowledged. Unknown/duplicate reply or push is fatal.
    pub(crate) fn receive(&mut self, frame:WireFrame, bytes:usize)->io::Result<Vec<WireFrame>> {
        match &frame {
            WireFrame::Reply {id,ok,result,error} => {
                let pending=self.pending.remove(id).ok_or_else(||invalid("uncorrelated owner reply"))?;
                self.pending_bytes-=pending.bytes;
                if (*ok&&error.is_some())||(!*ok&&(error.is_none()||result.is_some())) {
                    return Err(invalid("invalid owner receipt"));
                }
                match pending.request {
                    Request::Ordinary => Ok(vec![frame]),
                    Request::Unwatch(sid) => {
                        if *ok { self.watches.remove(&sid); }
                        Ok(vec![frame])
                    }
                    Request::Watch(watch) => {
                        if !*ok {
                            if self.early.iter().any(|e|e.actor==watch.actor) {
                                return Err(invalid("watch failed after unverified early push"));
                            }
                            return Ok(vec![frame]);
                        }
                        let sid=result.as_ref().and_then(|r|r.get("subscription_id")).and_then(|v|v.as_str())
                            .filter(|s|valid_id(s)&&!self.watches.contains_key(*s))
                            .ok_or_else(||invalid("invalid owner watch receipt"))?.to_string();
                        let mut out=vec![frame];
                        let mut remaining=Vec::new();
                        for early in self.early.drain(..) {
                            if early.actor==watch.actor {
                                if let WireFrame::Push {event:PushEvent::JournalEvent {subscription_id,..}} = &early.frame {
                                    if subscription_id!=&sid {return Err(invalid("unbound early journal subscription"));}
                                }
                                self.early_bytes-=early.bytes;
                                out.push(early.frame);
                            }else{remaining.push(early);}
                        }
                        self.early=remaining;
                        self.watches.insert(sid,watch);
                        Ok(out)
                    }
                }
            }
            WireFrame::Push {event} => {
                match event {
                    PushEvent::JournalEvent {subscription_id,event} => {
                        if let Some(watch)=self.watches.get(subscription_id) {
                            if watch.actor != event.actor_id {return Err(invalid("owner journal actor mismatch"));}
                            return Ok(vec![frame]);
                        }
                        let actor = event.actor_id.clone();
                        if self.pending.values().any(|p|matches!(&p.request,Request::Watch(w) if w.actor==actor)) {
                            return self.buffer_early(&actor,frame,bytes);
                        }
                    }
                    PushEvent::Delta {actor_id,..}|PushEvent::Ephemeral {actor_id,..} => {
                        let actor=actor_id.clone();
                        if self.watches.values().any(|w|w.actor==actor&&w.ephemeral) {return Ok(vec![frame]);}
                        if self.pending.values().any(|p|matches!(&p.request,Request::Watch(w) if w.actor==actor&&w.ephemeral)) {
                            return self.buffer_early(&actor,frame,bytes);
                        }
                    }
                    PushEvent::Signal {..} => {}
                }
                Err(invalid("unbound owner push"))
            }
            _ => Err(invalid("owner relay does not accept reverse calls")),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn call(id:&str,op:&str,payload:duya_protocol::JsonValue)->WireFrame {
        WireFrame::Call{id:id.into(),epoch:None,op:op.into(),payload}
    }
    fn reply(id:&str,result:duya_protocol::JsonValue)->WireFrame{
        WireFrame::Reply{id:id.into(),ok:true,result:Some(result),error:None}
    }
    fn journal(actor:&str,sid:&str)->WireFrame {
        WireFrame::Push{event:PushEvent::JournalEvent{subscription_id:sid.into(),event:duya_protocol::JournalEvent{
            actor_id:actor.into(),seq:1,epoch:1,event_type:"fixture".into(),correlation_id:None,causation_ref:None,
            payload:json!({}),created_at_ms:1,
        }}}
    }
    #[test]
    fn owner_relay_correlates_out_of_order_and_refuses_reuse() {
        let mut relay=OwnerRelay::default();
        relay.admit(&call("a","kernel.health",json!({})),64).unwrap();
        relay.admit(&call("b","kernel.health",json!({})),64).unwrap();
        assert_eq!(relay.receive(reply("b",json!({})),64).unwrap().len(),1);
        assert_eq!(relay.receive(reply("a",json!({})),64).unwrap().len(),1);
        assert!(relay.is_idle());
        assert!(relay.admit(&call("a","kernel.health",json!({})),64).is_err());
        assert!(relay.receive(reply("a",json!({})),64).is_err());
    }
    #[test]
    fn owner_relay_buffers_early_exact_watch_and_denies_unknown() {
        let mut relay=OwnerRelay::default();
        relay.admit(&call("w","journal.watch",json!({"actor_id":"actor","from_seq":0,"include_ephemeral":true})),64).unwrap();
        assert!(relay.receive(journal("actor","sub"),64).unwrap().is_empty());
        let frames=relay.receive(reply("w",json!({"subscription_id":"sub"})),64).unwrap();
        assert_eq!(frames.len(),2);
        assert!(matches!(&frames[0],WireFrame::Reply{..}));
        assert!(matches!(&frames[1],WireFrame::Push{..}));
        assert!(relay.receive(journal("other","sub"),64).is_err());
        assert!(relay.receive(journal("actor","unknown"),64).is_err());
        relay.admit(&call("u","journal.unwatch",json!({"subscription_id":"sub"})),64).unwrap();
        relay.receive(reply("u",json!({"ok":true})),64).unwrap();
        assert!(relay.receive(journal("actor","sub"),64).is_err());
    }
    #[test]
    fn owner_relay_caps_pending_and_early_pushes() {
        let mut relay=OwnerRelay::default();
        for i in 0..MAX_PENDING {
            relay.admit(&call(&format!("c{i}"),"kernel.health",json!({})),64).unwrap();
        }
        assert!(relay.admit(&call("overflow","kernel.health",json!({})),64).is_err());
        let mut relay=OwnerRelay::default();
        relay.admit(&call("w","journal.watch",json!({"actor_id":"actor","from_seq":0})),64).unwrap();
        for _ in 0..MAX_EARLY {
            relay.receive(journal("actor","sub"),64).unwrap();
        }
        assert!(relay.receive(journal("actor","sub"),64).is_err());
        assert!(relay.receive(reply("w",json!({"subscription_id":"wrong"})),64).is_err());
    }
}
