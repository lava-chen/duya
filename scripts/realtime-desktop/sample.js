"use strict";
function tick() {
  const now = new Date();
  document.getElementById("clock").textContent = now.toTimeString().slice(0, 8);
  document.querySelector("progress").value = now.getSeconds() + now.getMilliseconds() / 1000;
}
tick();
setInterval(tick, 100);
