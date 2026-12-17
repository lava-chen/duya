import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import type { HostAttachmentPort } from "@duya/ui";
import "@duya/ui/styles.css";
import "../../../agents/coding/src/ui/workbench/workbench.css";
import { CODING_PROTOCOL_ID, CODING_TRAITS } from "../../../agents/coding/src/protocol";
import { createInitialProjection } from "../../../agents/coding/src/presentation/projection";
import { activateUi, UiShellHost } from "../../../agents/coding/src/ui/workbench/runtime/activation";
import { CodingComposer } from "../../../agents/coding/src/ui/views/workbench/coding-composer";
import { appendAttachments, CodingAttachments, DraftAttachments, uploadCodingAttachments } from "../../../agents/coding/src/ui/coding-attachments";

const config = (window as unknown as { fixture: { wsUrl: string; token: string; actorId: string; pdf: number[]; scan: number[] } }).fixture;

async function start() {
  document.documentElement.dataset.theme = new URLSearchParams(location.search).get("theme") === "dark" ? "dark" : "light";
  const client = await connectWsClient(config.wsUrl, { token: config.token });
  const port: HostAttachmentPort = {
    put: (actorId, mimeType, base64) => client.call("config.attachments.put", { actorId, mimeType, base64 }),
    get: (actorId, id) => client.call("config.attachments.get", { actorId, id }),
  };
  const files = [
    new File([Uint8Array.from(config.pdf)], "report.pdf", { type: "application/pdf" }),
    new File(["name,value\n\"two, cells\",5"], "values.csv", { type: "text/csv" }),
    new File(["# Appendix\n\n![remote](https://fixture.invalid/unsafe.png)"], "notes.md", { type: "text/plain" }),
  ];
  const drafts = appendAttachments([], files, false);
  const image = new File([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP8sAAAAASUVORK5CYII="), c => c.charCodeAt(0))], "image.png", { type: "image/png" });
  const previewDrafts = appendAttachments(drafts, [image], false);
  const activated = activateUi({});
  function App() {
    const [entry, setEntry] = useState<Awaited<ReturnType<typeof uploadCodingAttachments>>>();
    const [failure, setFailure] = useState("");
    const [draftText, setDraftText] = useState("");
    const [pendingDrafts, setPendingDrafts] = useState(previewDrafts);
    const projection = createInitialProjection(config.actorId, CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
    if (entry) projection.entries = [{
      actor_id: config.actorId, entry_id: "fixture", entry_seq: 1, parent_id: null, created_at_ms: 1,
      kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [{type:"text",text:"Review these files"}, ...entry] },
    }];
    return <CodingAttachments.Provider value={port}>
      {!entry && <CodingComposer label="Attachment fixture input" submitLabel="Send fixture" value={draftText} onSubmit={() => {}} onChange={setDraftText}
        leading={<button type="button">Add fixture attachments</button>} expanded={location.search.includes("expanded")}
        hasAttachments={pendingDrafts.length > 0} attachments={<DraftAttachments drafts={pendingDrafts}
          remove={key => setPendingDrafts(current => current.filter(draft => draft.key !== key))} />} />}
      <button type="button" onClick={() => void uploadCodingAttachments(port, config.actorId, previewDrafts).then(blocks => {
        Object.assign(window, { storedBlocks: blocks });
        setEntry(blocks);
      }, error => setFailure(error.message))}>Save attachments</button>
      <button type="button" onClick={() => {
        const scan = appendAttachments([], [new File([Uint8Array.from(config.scan)], "scan.pdf", {type:"application/pdf"})], false);
        void uploadCodingAttachments(port, config.actorId, scan).catch(error => setFailure(error.message));
      }}>Try scan</button>
      {failure && <p role="alert">{failure}</p>}
      <UiShellHost projection={projection} activated={activated} onSend={() => {}} />
    </CodingAttachments.Provider>;
  }
  createRoot(document.querySelector("#root")!).render(<App />);
}
void start();
