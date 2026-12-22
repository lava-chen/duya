//! Private, transport-agnostic lifecycle checker; this does not define a wire
//! format or enable streaming in any existing bridge.
//!
//! An adapter must use a duplex transport owned exclusively by one invocation,
//! bound its reads before buffering to its current frame_budget(), and serialize
//! frame delivery and revocation in the same owner. The validator holds no
//! payload, queue, decoder, credential, or transport policy.

/// Issued by the trusted caller; never construct the expected value from a reply.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct StreamCorrelation<'a> {
    pub call_id: &'a str,
    pub actor_id: &'a str,
    pub actor_epoch: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct StreamLimits {
    pub frame_bytes: usize,
    pub total_bytes: usize,
}

#[derive(Debug, Eq, PartialEq)]
pub struct StreamFrame<'a, D, R> {
    pub correlation: StreamCorrelation<'a>,
    /// Zero-based and contiguous for deltas; the receipt uses the next index.
    pub sequence: u64,
    pub message: StreamMessage<D, R>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum StreamMessage<D, R> {
    Delta(D),
    /// The authenticated adapter must decode a complete success or rejection
    /// receipt here. EOF, progress, and transport errors are not receipts.
    Final(R),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Termination {
    Receipt,
    Cancelled,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StreamError {
    InvalidLimits,
    EmptyCorrelation,
    DuplicateDispatch,
    UnexpectedReply,
    EmptyFrame,
    FrameLimit,
    TotalLimit,
    MalformedFrame,
    WrongCorrelation,
    WrongSequence,
    SequenceOverflow,
    MissingReceipt,
    Closed(Termination),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Delivery {
    /// Trustworthy only before dispatch and before any response bytes.
    NotSent,
    /// Never replay automatically. The worker may already have executed.
    ReceiptUnknown,
    /// A final receipt (success or explicit rejection) was accepted; do not replay.
    ReceiptReceived,
}

pub struct CorrelatedStream<'a, T> {
    expected: StreamCorrelation<'a>,
    limits: StreamLimits,
    transport: Option<T>,
    dispatch_started: bool,
    response_observed: bool,
    used_bytes: usize,
    next_sequence: u64,
    termination: Option<Termination>,
}

impl<'a, T> CorrelatedStream<'a, T> {
    pub fn new(
        expected: StreamCorrelation<'a>,
        limits: StreamLimits,
        transport: T,
    ) -> Result<Self, StreamError> {
        if expected.call_id.is_empty() || expected.actor_id.is_empty() {
            return Err(StreamError::EmptyCorrelation);
        }
        if limits.frame_bytes == 0 || limits.frame_bytes > limits.total_bytes {
            return Err(StreamError::InvalidLimits);
        }
        Ok(Self {
            expected,
            limits,
            transport: Some(transport),
            dispatch_started: false,
            response_observed: false,
            used_bytes: 0,
            next_sequence: 0,
            termination: None,
        })
    }

    /// Call immediately before the first request write, not while preparing or
    /// connecting. A write that fails, is partial, or is interrupted is unknown.
    /// No second dispatch is allowed in this owner.
    pub fn begin_write(&mut self) -> Result<&mut T, StreamError> {
        self.ensure_open()?;
        if self.dispatch_started {
            return self.fail(StreamError::DuplicateDispatch);
        }
        self.dispatch_started = true;
        Ok(self.transport.as_mut().expect("open stream owns transport"))
    }

    /// Borrow for bounded reads only. The adapter must not use this to write or
    /// clone the transport. Release the borrow before routing cancellation.
    pub fn reader(&mut self) -> Result<&mut T, StreamError> {
        self.ensure_open()?;
        if !self.dispatch_started {
            return Err(StreamError::UnexpectedReply);
        }
        Ok(self.transport.as_mut().expect("open stream owns transport"))
    }

    /// Maximum next raw-frame length, including framing bytes. Zero means the
    /// adapter must not allocate or read another frame.
    pub fn frame_budget(&self) -> usize {
        if self.termination.is_some() || !self.dispatch_started {
            return 0;
        }
        self.limits
            .frame_bytes
            .min(self.limits.total_bytes - self.used_bytes)
    }

    /// Pass the exact raw frame, including delimiters/header. Bounds are applied
    /// before decoding; even a rejected frame containing bytes fences replay.
    /// The closure is never invoked on a cancelled/failed/finished stream.
    pub fn receive<'b, D, R>(
        &mut self,
        raw: &'b [u8],
        decode: impl FnOnce(&'b [u8]) -> Option<StreamFrame<'b, D, R>>,
    ) -> Result<StreamMessage<D, R>, StreamError> {
        self.ensure_open()?;
        self.response_observed |= !raw.is_empty();
        if !self.dispatch_started {
            return self.fail(StreamError::UnexpectedReply);
        }
        if raw.is_empty() {
            return self.fail(StreamError::EmptyFrame);
        }
        if raw.len() > self.limits.frame_bytes {
            return self.fail(StreamError::FrameLimit);
        }
        if raw.len() > self.limits.total_bytes - self.used_bytes {
            return self.fail(StreamError::TotalLimit);
        }
        let Some(frame) = decode(raw) else {
            return self.fail(StreamError::MalformedFrame);
        };
        if frame.correlation != self.expected {
            return self.fail(StreamError::WrongCorrelation);
        }
        if frame.sequence != self.next_sequence {
            return self.fail(StreamError::WrongSequence);
        }

        match &frame.message {
            StreamMessage::Delta(_) => {
                let Some(next) = self.next_sequence.checked_add(1) else {
                    return self.fail(StreamError::SequenceOverflow);
                };
                self.next_sequence = next;
                self.used_bytes += raw.len();
            }
            StreamMessage::Final(_) => {
                self.used_bytes += raw.len();
                self.close(Termination::Receipt);
            }
        }
        Ok(frame.message)
    }

    /// The receive owner must call this on EOF, timeout or decode/framing I/O
    /// failure. Include any bytes observed before the incomplete frame was lost.
    pub fn transport_ended(&mut self, observed_partial_bytes: bool) -> Result<(), StreamError> {
        if self.termination == Some(Termination::Receipt) {
            return Ok(());
        }
        self.ensure_open()?;
        self.response_observed |= observed_partial_bytes;
        self.fail(StreamError::MissingReceipt)
    }

    /// Revocation/cancel wins iff observed before the final receipt. Already
    /// returned frames are not recalled; the owner must fence pending delivery
    /// when cancelling. No later bytes are decoded or delivered by this owner.
    pub fn cancel(&mut self) -> Termination {
        if let Some(termination) = self.termination {
            return termination;
        }
        self.close(Termination::Cancelled);
        Termination::Cancelled
    }

    pub fn delivery(&self) -> Delivery {
        if self.termination == Some(Termination::Receipt) {
            Delivery::ReceiptReceived
        } else if self.dispatch_started || self.response_observed {
            Delivery::ReceiptUnknown
        } else {
            Delivery::NotSent
        }
    }

    fn ensure_open(&self) -> Result<(), StreamError> {
        match self.termination {
            Some(termination) => Err(StreamError::Closed(termination)),
            None => Ok(()),
        }
    }

    fn close(&mut self, termination: Termination) {
        self.termination = Some(termination);
        drop(self.transport.take());
    }

    fn fail<U>(&mut self, error: StreamError) -> Result<U, StreamError> {
        self.close(Termination::Failed);
        Err(error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, rc::Rc};

    const EXPECTED: StreamCorrelation<'static> = StreamCorrelation {
        call_id: "r",
        actor_id: "a",
        actor_epoch: 7,
    };

    #[derive(Debug)]
    struct MemoryTransport {
        closes: Rc<Cell<usize>>,
        queued: Vec<&'static [u8]>,
    }

    impl Drop for MemoryTransport {
        fn drop(&mut self) {
            self.queued.clear();
            self.closes.set(self.closes.get() + 1);
        }
    }

    fn fixture(
        frame_bytes: usize,
        total_bytes: usize,
    ) -> (CorrelatedStream<'static, MemoryTransport>, Rc<Cell<usize>>) {
        let closes = Rc::new(Cell::new(0));
        let transport = MemoryTransport {
            closes: closes.clone(),
            queued: vec![b"r/a/7/1/f/late"],
        };
        let stream = CorrelatedStream::new(
            EXPECTED,
            StreamLimits {
                frame_bytes,
                total_bytes,
            },
            transport,
        )
        .unwrap();
        (stream, closes)
    }

    // Deliberately small, borrowing in-memory test codec; not a wire schema.
    fn decode(raw: &[u8]) -> Option<StreamFrame<'_, &str, &str>> {
        let mut fields = std::str::from_utf8(raw).ok()?.splitn(6, '/');
        let correlation = StreamCorrelation {
            call_id: fields.next()?,
            actor_id: fields.next()?,
            actor_epoch: fields.next()?.parse().ok()?,
        };
        let sequence = fields.next()?.parse().ok()?;
        let kind = fields.next()?;
        let payload = fields.next()?;
        let message = match kind {
            "d" => StreamMessage::Delta(payload),
            "f" if !payload.is_empty() => StreamMessage::Final(payload),
            _ => return None,
        };
        Some(StreamFrame {
            correlation,
            sequence,
            message,
        })
    }

    #[test]
    fn ordered_deltas_one_receipt_including_exact_budget_then_close() {
        let delta_0 = b"r/a/7/0/d/hello";
        let delta_1 = b"r/a/7/1/d/world";
        let final_2 = b"r/a/7/2/f/ok";
        let limit = delta_0.len() + delta_1.len() + final_2.len();
        let (mut stream, closes) = fixture(delta_0.len(), limit);
        assert_eq!(stream.frame_budget(), 0);
        stream.begin_write().unwrap();
        assert_eq!(stream.frame_budget(), delta_0.len());
        assert_eq!(
            stream.receive(delta_0, decode),
            Ok(StreamMessage::Delta("hello"))
        );
        assert_eq!(
            stream.receive(delta_1, decode),
            Ok(StreamMessage::Delta("world"))
        );
        assert_eq!(stream.frame_budget(), final_2.len());
        assert_eq!(
            stream.receive(final_2, decode),
            Ok(StreamMessage::Final("ok"))
        );
        assert_eq!(stream.delivery(), Delivery::ReceiptReceived);
        assert_eq!(stream.frame_budget(), 0);
        assert_eq!(closes.get(), 1);
        assert_eq!(
            stream.receive(final_2, |_| -> Option<StreamFrame<'_, (), ()>> {
                panic!("duplicate final must not decode");
            }),
            Err(StreamError::Closed(Termination::Receipt))
        );
        assert_eq!(stream.cancel(), Termination::Receipt);
        assert_eq!(stream.transport_ended(false), Ok(()));
        drop(stream);
        assert_eq!(closes.get(), 1);
    }

    #[test]
    fn correlation_and_order_are_checked_for_both_frame_kinds() {
        for (raw, expected) in [
            (&b"x/a/7/1/f/ok"[..], StreamError::WrongCorrelation),
            (&b"r/x/7/1/f/ok"[..], StreamError::WrongCorrelation),
            (&b"r/a/8/1/f/ok"[..], StreamError::WrongCorrelation),
            (&b"r/x/7/1/d/data"[..], StreamError::WrongCorrelation),
            (&b"r/a/7/0/f/ok"[..], StreamError::WrongSequence),
            (&b"r/a/7/2/d/gap"[..], StreamError::WrongSequence),
            (&b"r/a/7/0/d/again"[..], StreamError::WrongSequence),
            (&b"r/a/7/2/f/gap"[..], StreamError::WrongSequence),
            (&b"r/a/7/1/f/"[..], StreamError::MalformedFrame),
        ] {
            let (mut stream, closes) = fixture(32, 64);
            stream.begin_write().unwrap();
            stream.receive(b"r/a/7/0/d/data", decode).unwrap();
            assert_eq!(stream.receive(raw, decode), Err(expected));
            assert_eq!(stream.delivery(), Delivery::ReceiptUnknown);
            assert_eq!(closes.get(), 1);
            assert!(matches!(
                stream.begin_write(),
                Err(StreamError::Closed(Termination::Failed))
            ));
        }
    }

    #[test]
    fn oversized_frame_and_exhausted_budget_never_enter_decoder() {
        fn never(_: &[u8]) -> Option<StreamFrame<'_, (), ()>> {
            panic!("must check budgets before decoding");
        }
        let (mut stream, closes) = fixture(12, 32);
        stream.begin_write().unwrap();
        assert_eq!(
            stream.receive(b"r/a/7/0/d/123", never),
            Err(StreamError::FrameLimit)
        );
        assert_eq!(closes.get(), 1);

        let (mut stream, closes) = fixture(18, 20);
        stream.begin_write().unwrap();
        stream.receive(b"r/a/7/0/d/hello", decode).unwrap();
        assert_eq!(stream.frame_budget(), 20 - b"r/a/7/0/d/hello".len());
        assert_eq!(
            stream.receive(b"r/a/7/1/f/ok", never),
            Err(StreamError::TotalLimit)
        );
        assert_eq!(closes.get(), 1);

        let (mut stream, _) = fixture(usize::MAX, usize::MAX);
        stream.begin_write().unwrap();
        // Near-limit simulation without any allocation proportional to the limit.
        stream.used_bytes = usize::MAX - 1;
        assert_eq!(stream.frame_budget(), 1);
        assert_eq!(stream.receive(b"xx", never), Err(StreamError::TotalLimit));
    }

    #[test]
    fn cancel_discards_late_frames_and_drops_queued_transport_once() {
        let (mut stream, closes) = fixture(32, 64);
        stream.begin_write().unwrap();
        stream.receive(b"r/a/7/0/d/data", decode).unwrap();
        assert_eq!(stream.reader().unwrap().queued.len(), 1);
        assert_eq!(stream.cancel(), Termination::Cancelled);
        assert_eq!(closes.get(), 1);
        assert_eq!(
            stream.receive(b"r/a/7/1/f/late", |_| -> Option<StreamFrame<'_, (), ()>> {
                panic!("late frame must not reach decoder");
            }),
            Err(StreamError::Closed(Termination::Cancelled))
        );
        assert!(matches!(
            stream.reader(),
            Err(StreamError::Closed(Termination::Cancelled))
        ));
        assert_eq!(stream.delivery(), Delivery::ReceiptUnknown);
        assert_eq!(stream.cancel(), Termination::Cancelled);
        assert_eq!(closes.get(), 1);
    }

    #[test]
    fn no_replay_after_attempted_write_partial_bytes_or_duplicate_dispatch() {
        let (mut pre_dispatch, closes) = fixture(32, 64);
        assert_eq!(pre_dispatch.cancel(), Termination::Cancelled);
        assert_eq!(pre_dispatch.delivery(), Delivery::NotSent);
        assert!(matches!(
            pre_dispatch.begin_write(),
            Err(StreamError::Closed(Termination::Cancelled))
        ));
        assert_eq!(closes.get(), 1);

        let (mut connect_failed, _) = fixture(32, 64);
        assert_eq!(
            connect_failed.transport_ended(false),
            Err(StreamError::MissingReceipt)
        );
        assert_eq!(connect_failed.delivery(), Delivery::NotSent);

        let (mut write_failed, closes) = fixture(32, 64);
        write_failed.begin_write().unwrap();
        assert_eq!(
            write_failed.transport_ended(false),
            Err(StreamError::MissingReceipt)
        );
        assert_eq!(write_failed.delivery(), Delivery::ReceiptUnknown);
        assert_eq!(closes.get(), 1);

        let (mut incomplete, _) = fixture(32, 64);
        assert_eq!(
            incomplete.transport_ended(true),
            Err(StreamError::MissingReceipt)
        );
        assert_eq!(incomplete.delivery(), Delivery::ReceiptUnknown);

        let (mut unsolicited, _) = fixture(32, 64);
        assert_eq!(
            unsolicited.receive(b"junk", decode),
            Err(StreamError::UnexpectedReply)
        );
        assert_eq!(unsolicited.delivery(), Delivery::ReceiptUnknown);

        let (mut duplicate, closes) = fixture(32, 64);
        duplicate.begin_write().unwrap();
        assert!(matches!(
            duplicate.begin_write(),
            Err(StreamError::DuplicateDispatch)
        ));
        assert_eq!(duplicate.delivery(), Delivery::ReceiptUnknown);
        assert_eq!(closes.get(), 1);
    }

    #[test]
    fn partial_output_is_not_a_final_receipt_and_empty_frames_are_rejected() {
        let (mut stream, closes) = fixture(32, 64);
        stream.begin_write().unwrap();
        stream.receive(b"r/a/7/0/d/data", decode).unwrap();
        assert_eq!(
            stream.transport_ended(false),
            Err(StreamError::MissingReceipt)
        );
        assert_eq!(stream.delivery(), Delivery::ReceiptUnknown);
        assert_eq!(closes.get(), 1);

        let (mut stream, _) = fixture(32, 64);
        stream.begin_write().unwrap();
        assert_eq!(stream.receive(b"", decode), Err(StreamError::EmptyFrame));
        assert_eq!(stream.delivery(), Delivery::ReceiptUnknown);
    }

    #[test]
    fn receipt_can_close_no_delta_stream_and_overflow_is_fail_closed() {
        let (mut stream, closes) = fixture(32, 64);
        stream.begin_write().unwrap();
        assert_eq!(
            stream.receive(b"r/a/7/0/f/rejected", decode),
            Ok(StreamMessage::Final("rejected"))
        );
        assert_eq!(stream.delivery(), Delivery::ReceiptReceived);
        assert_eq!(closes.get(), 1);

        let (mut stream, closes) = fixture(32, 64);
        stream.begin_write().unwrap();
        stream.next_sequence = u64::MAX;
        assert_eq!(
            stream.receive(b"r/a/7/18446744073709551615/d/x", decode),
            Err(StreamError::SequenceOverflow)
        );
        assert_eq!(stream.delivery(), Delivery::ReceiptUnknown);
        assert_eq!(closes.get(), 1);
    }

    #[test]
    fn invalid_configuration_drops_the_transport_without_writing() {
        for (correlation, limits, fault) in [
            (
                EXPECTED,
                StreamLimits {
                    frame_bytes: 0,
                    total_bytes: 1,
                },
                StreamError::InvalidLimits,
            ),
            (
                EXPECTED,
                StreamLimits {
                    frame_bytes: 2,
                    total_bytes: 1,
                },
                StreamError::InvalidLimits,
            ),
            (
                StreamCorrelation {
                    actor_id: "",
                    ..EXPECTED
                },
                StreamLimits {
                    frame_bytes: 1,
                    total_bytes: 1,
                },
                StreamError::EmptyCorrelation,
            ),
        ] {
            let closes = Rc::new(Cell::new(0));
            let transport = MemoryTransport {
                closes: closes.clone(),
                queued: Vec::new(),
            };
            assert!(
                matches!(CorrelatedStream::new(correlation, limits, transport), Err(e) if e == fault)
            );
            assert_eq!(closes.get(), 1);
        }
    }
}
