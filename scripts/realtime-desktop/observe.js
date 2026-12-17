"use strict";
const $ = id => document.getElementById(id);
const consent = $("consent"), start = $("start"), stop = $("stop"), video = $("preview");
let generation = 0;
function finish(message) {
  generation++;
  video.srcObject?.getTracks().forEach(track => track.stop());
  video.srcObject = null;
  video.hidden = true;
  consent.checked = consent.disabled = false;
  start.disabled = stop.disabled = true;
  $("status").textContent = message;
}
consent.checked = false;
consent.onchange = () => { start.disabled = !consent.checked; };
stop.onclick = () => finish("已停止");
window.addEventListener("pagehide", () => finish("已停止"));
start.onclick = async () => {
  if (!consent.checked || start.disabled) return;
  const run = ++generation;
  consent.disabled = start.disabled = true;
  stop.disabled = false;
  $("status").textContent = "正在连接测试窗口…";
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    if (run !== generation) return stream.getTracks().forEach(track => track.stop());
    video.srcObject = stream;
    const track = stream.getVideoTracks()[0];
    const lost = () => { if (run === generation) finish("测试窗口已断开，共享已停止"); };
    if (!track || track.readyState !== "live") return lost();
    track.onended = lost;
    stream.oninactive = lost;
    video.hidden = false;
    await video.play();
    if (run === generation) $("status").textContent = "正在观察 · Duya · 测试时钟";
  } catch {
    if (run === generation) finish("无法连接测试窗口，共享已停止");
  }
};
