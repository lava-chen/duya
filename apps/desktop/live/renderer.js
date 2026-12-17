"use strict";

const $ = (id) => document.getElementById(id);
const route = $("route");
route.value = location.search.slice(1);
const out = $("answer");
const status = $("status");
const video = $("preview");
const stage = $("capture");
const start = $("start");
const stop = $("stop");
const text = $("text");
const send = $("send");
const sendNotice = $("send-notice");
let run;
let starting = false;

const descriptions = {
  sample: "仅在本地示例中体验标注、暂停和继续时钟。无需模型，不联网。",
  fixture: "只测试本地文字收发，不使用屏幕和麦克风。",
  text: "仅将发送的文字交给 OpenAI Luna。",
  vision: "画面在本地预览。提问时将文字和最近一帧发给 OpenAI Luna。",
  gemini: "Google Gemini Live 持续接收窗口画面、文字及已开启的麦克风音频。",
  hybrid: "Gemini 持续接收共享内容。每次文字提问另将问题和最近一帧发给 Luna。",
};
function configure() {
  const mode = route.value;
  $("mode").textContent = descriptions[mode];
  text.placeholder =
    mode === "sample"
      ? "试试问「时钟在哪里？」"
      : mode === "text" || mode === "fixture"
        ? "发送一条消息…"
        : "问问当前窗口中的内容…";
  $("audio").hidden = !["gemini", "hybrid"].includes(mode);
  start.textContent =
    { fixture: "运行本地演示", sample: "打开示例", text: "开始文字对话" }[mode] || "授权共享";
  stage.textContent = mode === "sample" ? "共享示例时钟" : "选择窗口";
  $("empty").textContent = ["fixture", "text"].includes(mode) ? "仅文字会话" : "仅共享所选窗口，不控制键鼠";
}
route.onchange = configure;
configure();
function append(source, value, merge = false) {
  let line = out.lastElementChild;
  if (!merge || !line || line.className !== source) {
    line = document.createElement("div");
    line.className = source;
    if (source === "planner") line.textContent = "Luna · ";
    out.append(line);
  }
  line.textContent = (line.textContent + value).slice(-5000);
  while (out.childElementCount > 60) out.firstChild.remove();
  out.scrollTop = out.scrollHeight;
  $("caption").textContent = line.textContent.slice(-100);
}
function mark(current, x, y) {
  const layer = $("marker");
  layer.width = video.videoWidth;
  layer.height = video.videoHeight;
  if (!layer.width || !layer.height) return;
  const ctx = layer.getContext("2d");
  ctx.beginPath();
  ctx.arc(
    (x * layer.width) / 1000,
    (y * layer.height) / 1000,
    route.value === "sample" ? layer.width * 0.09 : Math.max(12, layer.width * 0.035),
    0,
    2 * Math.PI,
  );
  ctx.strokeStyle = "#ff6038";
  ctx.lineWidth = Math.max(3, layer.width * 0.005);
  ctx.stroke();
  layer.hidden = $("clear").hidden = false;
  clearTimeout(current.mark);
  current.mark = setTimeout(() => {
    layer.hidden = $("clear").hidden = true;
  }, 2200);
}
function toggleLayout() {
  if (!run?.ready) return;
  const compact = document.body.classList.toggle("compact");
  $("compact").textContent = compact ? "展开" : "悬浮";
  void window.live.layout(run.id, compact);
  if (!compact) text.focus({ preventScroll: true });
}
$("compact").onclick = toggleLayout;
$("dismiss").onclick = () => window.live.dismiss();
$("shortcut").onchange = async () => {
  const enabled = $("shortcut").checked;
  $("shortcut").checked = await window.live.shortcut(enabled);
  sendNotice.textContent =
    enabled && !$("shortcut").checked ? "快捷键不可用，请检查系统权限或快捷键冲突。" : "";
};
$("mute").onclick = async () => {
  const current = run;
  if (!current?.mic) return;
  const muted = !current.micMuted;
  current.micMuted = muted;
  for (const track of current.streams[1].getAudioTracks()) track.enabled = !muted;
  $("mute").textContent = muted ? "取消静音" : "静音";
  status.textContent = muted ? "共享中 · 已静音" : "共享中 · 麦克风已开启";
  if (!(await window.live.mute(current.id, muted)) && run === current)
    void stopCapture("音频状态异常，已停止");
};
$("clear").onclick = () => {
  $("marker").hidden = $("clear").hidden = true;
};
function readyUI(ready) {
  $("compact").hidden = !ready;
  $("mute").hidden = !ready || !run?.mic;
  document.body.classList.toggle("active", ready);
  if (!ready) {
    document.body.classList.remove("compact");
    $("compact").textContent = "悬浮";
    $("mute").textContent = "静音";
    $("caption").textContent = "";
  }
  text.disabled = send.disabled = $("interrupt").disabled = !ready;
  if (ready) text.focus({ preventScroll: true });
}

function clearPlayback(current) {
  for (const source of current.playing) {
    try {
      source.stop();
    } catch {
      /* already ended */
    }
  }
  current.playing.clear();
  current.playAt = 0;
}

async function stopCapture(message = "已停止") {
  const current = run;
  run = undefined;
  if (current) {
    clearTimeout(current.timer);
    clearTimeout(current.mark);
    for (const stream of current.streams) for (const track of stream.getTracks()) track.stop();
    clearPlayback(current);
    if (current.node) current.node.port.onmessage = null;
    void current.input?.close().catch(() => {});
    void current.output?.close().catch(() => {});
  }
  $("marker").hidden = $("clear").hidden = true;
  $("empty").hidden = false;
  $("frames").textContent = "";
  text.value = "";
  $("mic").checked = false;
  route.disabled = $("mic").disabled = start.hidden = false;
  video.srcObject = null;
  video.hidden = stage.hidden = true;
  stage.disabled = false;
  readyUI(false);
  sendNotice.textContent = "";
  start.disabled = starting;
  stop.disabled = true;
  status.textContent = message;
  try {
    await window.live.stop(current?.id);
  } catch {
    /* window shutdown */
  }
}

async function transmit(current, input) {
  if (run !== current || !current.ready || current.sending.has(input.type)) return false;
  current.sending.add(input.type);
  try {
    return await window.live.send(input, current.id);
  } catch {
    if (run === current) void stopCapture("传输失败，已停止");
    return false;
  } finally {
    current.sending.delete(input.type);
  }
}

start.addEventListener("click", async () => {
  if (run || starting) return;
  starting = start.disabled = route.disabled = $("mic").disabled = true;
  out.textContent = "";
  try {
    const result = await window.live.begin(route.value, $("mic").checked);
    if (!result.started) {
      status.textContent = result.message || "已取消";
      return;
    }
    const current = (run = {
      ...result,
      count: 0,
      startedAt: performance.now(),
      streams: [],
      playing: new Set(),
      sending: new Set(),
      playAt: 0,
    });
    stop.disabled = false;
    start.hidden = true;
    if (result.capture) {
      stage.hidden = false;
      status.textContent = "已授权本次会话，尚未采集";
      return;
    }
    const connected = await window.live.ready(current.id);
    if (run !== current) return;
    if (!connected) {
      await stopCapture("无法连接，请检查 Duya 中的 OpenAI Codex 登录。");
      return;
    }
    current.ready = true;
    status.textContent = route.value === "text" ? "Luna 文字对话已就绪" : "本地演示运行中";
    readyUI(true);
  } catch {
    await stopCapture("启动失败。请确认本地构建和启动模式。");
  } finally {
    starting = false;
    start.disabled = route.disabled = $("mic").disabled = !!run;
  }
});

stage.addEventListener("click", async () => {
  const current = run;
  if (!current || stage.disabled) return;
  stage.disabled = true;
  status.textContent = "正在选择共享画面";
  // getDisplayMedia must begin within this user gesture, before any IPC await.
  try {
    const picked = navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    current.output = new AudioContext();
    void current.output.resume().catch(() => {});
    const screen = await picked;
    if (run !== current) {
      screen.getTracks().forEach((track) => track.stop());
      return;
    }
    current.streams.push(screen);
    for (const track of screen.getTracks())
      track.addEventListener("ended", () => {
        if (run === current) void stopCapture("共享画面已结束");
      });
    video.srcObject = screen;
    video.hidden = false;
    $("empty").hidden = true;
    if (current.mic) {
      status.textContent = "已获取画面，正在检查麦克风";
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
        video: false,
      });
      if (run !== current) {
        mic.getTracks().forEach((track) => track.stop());
        return;
      }
      current.streams.push(mic);
      for (const track of mic.getTracks())
        track.addEventListener("ended", () => {
          if (run === current) void stopCapture("麦克风已结束");
        });
      current.input = new AudioContext({ sampleRate: 16000 });
      if (current.input.sampleRate !== 16_000) throw Error("Unsupported input rate");
      await current.input.audioWorklet.addModule("pcm-worklet.js");
      if (run !== current) return;
      await current.input.resume();
    }
    if (run !== current) return;
    status.textContent = "正在连接，媒体尚未发送";
    const connected = await window.live.ready(current.id);
    if (run !== current) return;
    if (!connected) return stopCapture("连接失败，请检查模型权限、账户或网络。");
    current.ready = true;
    stage.hidden = true;
    status.textContent = "等待首帧";
    if (current.mic) {
      const mic = current.streams[1];
      const node = (current.node = new AudioWorkletNode(current.input, "live-pcm", {
        outputChannelCount: [1],
      }));
      const muted = current.input.createGain();
      muted.gain.value = 0;
      current.input
        .createMediaStreamSource(mic)
        .connect(node)
        .connect(muted)
        .connect(current.input.destination);
      node.port.onmessage = async (event) => {
        try {
          if (!current.micMuted) await transmit(current, { type: "audio", pcm16le: event.data });
        } finally {
          if (run === current) node.port.postMessage("more");
        }
      };
    }
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw Error("Cannot encode frame");
    let encoding = false;
    function captureFrame() {
      if (run !== current || encoding) return;
      if (performance.now() - (current.lastFrame ?? current.connectedAt) > 8000) {
        void stopCapture("长时间未获取新画面，共享已停止。");
        return;
      }
      if (!video.videoWidth) {
        current.timer = setTimeout(captureFrame, 1100);
        return;
      }
      encoding = true;
      const scale = Math.min(1, 768 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(
        async (sample) => {
          try {
            if (run === current && sample && sample.size <= 256 * 1024) {
              const sent = await transmit(current, {
                type: "frame",
                bytes: new Uint8Array(await sample.arrayBuffer()),
              });
              if (sent && run === current) {
                if (++current.count === 1) {
                  readyUI(true);
                  current.first = Math.round(performance.now() - current.startedAt);
                  status.textContent = current.mic ? "共享中 · 麦克风已开启" : "共享中 · 麦克风关闭";
                }
                current.lastFrame = performance.now();
                $("frames").textContent = current.count + " 帧 · 首帧 " + current.first + " ms";
              }
            }
          } finally {
            encoding = false;
            if (run === current) current.timer = setTimeout(captureFrame, 1100);
          }
        },
        "image/jpeg",
        0.72,
      );
    }
    current.connectedAt = performance.now();
    captureFrame();
  } catch (e) {
    if (run === current)
      await stopCapture(
        e.name === "AbortError" ? "已取消或没有可共享的窗口" : "无法获取画面或音频，请检查系统权限。",
      );
  }
});

stop.addEventListener("click", () => void stopCapture());
$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const current = run;
  if (!current?.ready || !text.value.trim() || current.sending.has("text")) return;
  const submitted = text.value;
  if (/^(停止|stop)$/i.test(submitted.trim())) return stopCapture();
  if (/^(清除标注|clear ink)$/i.test(submitted.trim())) {
    $("clear").click();
    text.value = "";
    return;
  }
  clearPlayback(current);
  current.merge = false;
  current.muted = false;
  current.questionAt = performance.now();
  sendNotice.textContent = "正在发送…";
  append("user", submitted);
  const sent = await transmit(current, { type: "text", text: submitted });
  if (run !== current) return;
  if (sent) {
    if (text.value === submitted) text.value = "";
    if (current.questionAt) sendNotice.textContent = "等待回答…";
  } else if (run === current) sendNotice.textContent = "这条还没发出，稍等一下再试。";
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && run) void stopCapture();
});
$("interrupt").onclick = () => {
  if (!run) return;
  clearPlayback(run);
  run.muted = true;
  $("marker").hidden = $("clear").hidden = true;
  sendNotice.textContent = "已停止本地播放和规划，可继续提问";
  void window.live.interrupt(run.id);
};
window.live.onEvent((event, id) => {
  const current = run;
  if (!current || current.id !== id) return;
  if (event.type === "clear") return $("clear").click();
  if (event.type === "toggle") return toggleLayout();
  if (event.type === "point") {
    if (!current.muted) mark(current, event.x, event.y);
    return;
  }
  if (event.type === "notice") {
    sendNotice.textContent = event.message;
    return;
  }
  if (event.type === "text" && event.source === "input-transcript") current.muted = false;
  if (event.type === "turn-end") {
    current.merge = current.muted = false;
    return;
  }
  if (current.questionAt && (event.type === "audio" || event.type === "text")) {
    sendNotice.textContent = "首响应 " + Math.round(performance.now() - current.questionAt) + " ms";
    current.questionAt = undefined;
  }
  if (event.type === "closed" || event.type === "go-away") {
    void stopCapture(event.message ?? "模型要求结束连接");
  } else if (event.type === "text") {
    if (!current.muted || event.source === "input-transcript")
      append(event.source === "input-transcript" ? "user" : event.source, event.text, current.merge);
    current.merge = true;
  } else if (event.type === "interrupted") {
    current.merge = false;
    $("marker").hidden = $("clear").hidden = true;
    clearPlayback(current);
  } else if (event.type === "audio" && !current.muted && current.output && event.sampleRate === 24_000) {
    const bytes = event.pcm16le;
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 64_000 || bytes.length % 2) return;
    const output = current.output;
    if (current.playAt > output.currentTime + 10) {
      void stopCapture("语音播放积压过多，已停止共享。");
      return;
    }
    const buffer = output.createBuffer(1, bytes.length / 2, event.sampleRate);
    const samples = buffer.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    for (let i = 0; i < samples.length; ++i) samples[i] = view.getInt16(i * 2, true) / 32768;
    const source = output.createBufferSource();
    source.buffer = buffer;
    source.connect(output.destination);
    current.playing.add(source);
    source.onended = () => {
      current.playing.delete(source);
      source.disconnect();
    };
    const when = Math.max(output.currentTime + 0.02, current.playAt);
    source.start(when);
    current.playAt = when + buffer.duration;
  }
});
