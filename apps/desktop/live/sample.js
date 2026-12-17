"use strict";
const toggle = document.getElementById("toggle");
const clock = document.getElementById("clock");
let paused = false;
function tick() {
  if (paused) return;
  const now = new Date();
  clock.textContent = now.toTimeString().slice(0, 8);
  document.querySelector("progress").value = now.getSeconds() + now.getMilliseconds() / 1000;
}
toggle.onclick = () => {
  paused = !paused;
  toggle.textContent = paused ? "继续时钟" : "暂停时钟";
  tick();
};
tick();
setInterval(tick, 100);
window.clockDemo.onCommand((id, command) => {
  if ((command === "pause" && !paused) || (command === "resume" && paused)) toggle.click();
  const box = (command === "locate" ? clock : toggle).getBoundingClientRect();
  window.clockDemo.report(
    id,
    paused,
    Math.round(((box.x + box.width / 2) * 1000) / innerWidth),
    Math.round(((box.y + box.height / 2) * 1000) / innerHeight),
  );
});
