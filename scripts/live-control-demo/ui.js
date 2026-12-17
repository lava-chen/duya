"use strict";
const $=id=>document.getElementById(id);
const status=$("status"), image=$("preview"), prompt=$("prompt"), go=$("go");
let stopped=false;
const show=jpeg=>{if(!stopped&&jpeg){image.src="data:image/jpeg;base64,"+jpeg;image.hidden=false}};
qa.preview(show);
qa.ready().then(jpeg=>{if(stopped)return;if(!jpeg){status.textContent="测试桌面启动失败。";return}
show(jpeg);prompt.disabled=go.disabled=false;status.textContent="输入「在搜索框输入 hello」，然后授权本次操作。只将输入与这张测试截图发送给模型。";prompt.focus()}).catch(()=>{status.textContent="测试桌面启动失败。"});
document.querySelector("form").addEventListener("submit",async e=>{
 e.preventDefault();if(stopped||!prompt.value.trim())return;
 if(!/^(?:在搜索框输入|在搜索框里输入|搜索框输入)\s+[a-z0-9][a-z0-9 _.\-]{0,39}$/i.test(prompt.value.trim())){status.textContent="请试「在搜索框输入 hello」。";return}
 go.disabled=prompt.disabled=true;status.textContent="正在看图并确认目标…";
 const result=await qa.run(prompt.value);if(!stopped)status.textContent=result;
});
function stop(){if(stopped)return;stopped=true;prompt.disabled=go.disabled=true;status.textContent="已停止。重新打开窗口才能再次测试。";void qa.stop();}
$("stop").addEventListener("click",stop);
window.addEventListener("keydown",e=>{if(e.key==="Escape")stop()});
