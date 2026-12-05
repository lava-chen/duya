import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@duya/ui/primitives";
import { jobRequest, requestJobAction, type Jobs } from "../../workbench/runtime/process-job-actions";
import styles from "./inbox.module.css";

const LOG_LIMIT = 65_536;
const READ_INTERVAL = 750;
const CHUNKS_PER_PAGE = 16;

type LogState = {
  text: string;
  detached?: boolean;
  status?: string;
  truncated?: boolean;
  jobError?: string;
};

function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (!output || typeof output !== "object") return "";
  return ["stdout", "stderr"].map(key => Reflect.get(output, key))
    .filter((text): text is string => typeof text === "string" && text.length > 0).join("\n");
}

export function LiveJob({ jobs, jobId, initiallyDetached, durableStatus, historicOutput, zh }: {
  jobs: Jobs; jobId: string; initiallyDetached?: boolean; durableStatus: string; historicOutput?: string; zh: boolean;
}) {
  const [log, setLog] = useState<LogState>({ text: "" });
  const [pollError, setPollError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [pending, setPending] = useState<"cancel" | "detach">();
  const [acknowledged, setAcknowledged] = useState<"cancel" | "detach">();
  const [refresh, setRefresh] = useState(0);
  const cursor = useRef<number | undefined>(undefined);
  const generation = useRef(0);
  const operation = useRef(false);
  const status = durableStatus === "running" ? log.status : durableStatus;
  const terminal = status !== undefined && status !== "running";
  const logRef = useRef<HTMLPreElement>(null);
  const pinnedToEnd = useRef(true);
  useLayoutEffect(() => {
    const node = logRef.current;
    if (node && pinnedToEnd.current) node.scrollTop = node.scrollHeight;
  }, [log.text]);

  useEffect(() => {
    const current = ++generation.current;
    return () => { if (generation.current === current) generation.current++; };
  }, [jobs, jobId]);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const after = cursor.current;
        const snapshot = await jobRequest(() => jobs.read(jobId, after), zh);
        if (disposed) return;
        let addition = "";
        let truncated = Boolean(snapshot.truncated);
        let last = after ?? -1;
        for (const chunk of snapshot.chunks) {
          if (chunk.seq <= last) continue;
          last = chunk.seq;
          const combined = addition + chunk.text;
          truncated ||= combined.length > LOG_LIMIT;
          addition = combined.slice(-LOG_LIMIT);
        }
        cursor.current = Math.max(last, snapshot.next_seq);
        const pageAdvanced = snapshot.chunks.length > 0 && cursor.current > (after ?? 0);
        const fallback = !pageAdvanced && outputText(snapshot.output);
        setLog(previous => {
          const combined = previous.text + addition || fallback || "";
          return {
            text: combined.slice(-LOG_LIMIT),
            truncated: previous.truncated || truncated || combined.length > LOG_LIMIT,
            status: snapshot.status, detached: snapshot.detached, jobError: snapshot.error,
          };
        });
        setPollError(undefined);
        const hasMore = pageAdvanced && (snapshot.status !== "running" || snapshot.chunks.length === CHUNKS_PER_PAGE);
        if (hasMore || snapshot.status === "running") timer = setTimeout(() => void read(), hasMore ? 0 : READ_INTERVAL);
      } catch (error) {
        if (!disposed) setPollError(error instanceof Error ? error.message : String(error));
      }
    };
    void read();
    return () => { disposed = true; clearTimeout(timer); };
  }, [jobId, jobs, refresh, zh]);

  const act = async (action: "cancel" | "detach") => {
    if (operation.current || terminal) return;
    operation.current = true;
    const current = generation.current;
    setPending(action);
    setActionError(undefined);
    try {
      await requestJobAction(jobs, jobId, action, zh);
      if (generation.current !== current) return;
      setAcknowledged(action);
      setRefresh(value => value + 1);
    } catch (error) {
      if (generation.current === current) setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      if (generation.current === current) {
        operation.current = false;
        setPending(undefined);
      }
    }
  };

  const detached = log.detached ?? initiallyDetached;
  const visibleLog = log.text || ((pollError || (terminal && log.status !== undefined)) ? historicOutput?.slice(-LOG_LIMIT) : undefined);
  return <div className={styles.liveJob}>
    <div className={styles.jobActions}>
      <span>{zh ? "进程输出" : "Process output"}</span>
      {!terminal && log.status === "running" && !pollError && <>
        {detached === false && <Button className={styles.jobButton} aria-keyshortcuts="Control+B" disabled={!!pending || acknowledged === "detach"}
          onClick={() => void act("detach")}>{zh ? "转入后台" : "Send to background"}</Button>}
        <Button className={styles.jobButton} disabled={!!pending || acknowledged === "cancel"}
          onClick={() => void act("cancel")}>{zh ? "停止" : "Stop"}</Button>
      </>}
    </div>
    {pending && <p role="status">{zh ? "正在等待内核确认…" : "Waiting for Kernel confirmation…"}</p>}
    {!pending && !terminal && acknowledged === "cancel" && <p role="status">{zh ? "内核已接受停止请求。" : "Kernel accepted the stop request."}</p>}
    {terminal && <p role="status">{zh
      ? ({ cancelled: "已停止", succeeded: "已完成", failed: "失败", timed_out: "已超时" }[status ?? ""] ?? "进程已结束")
      : ({ cancelled: "Stopped", succeeded: "Finished", failed: "Failed", timed_out: "Timed out" }[status ?? ""] ?? "Process ended")}</p>}
    {actionError && <p className={styles.jobError} role="alert">{actionError}</p>}
    {log.jobError && <p className={styles.jobError}>{log.jobError}</p>}
    {pollError && <div className={styles.jobActions}>
      <p role="status">{zh ? "无法读取进程日志：" : "Process log unavailable: "}{pollError}</p>
      <Button className={styles.jobButton} onClick={() => { setPollError(undefined); setRefresh(value => value + 1); }}>{zh ? "重试读取" : "Retry reading"}</Button>
    </div>}
    {log.truncated && <p>{zh ? "仅显示最近的输出。" : "Showing the latest output only."}</p>}
    {visibleLog
      ? <pre className={styles.liveLog} ref={logRef} tabIndex={0} onScroll={event => {
        const node = event.currentTarget;
        pinnedToEnd.current = node.scrollHeight - node.scrollTop - node.clientHeight < 16;
      }}>{visibleLog}</pre>
      : !pollError && <p>{zh ? "暂无输出。" : "No output yet."}</p>}
  </div>;
}
