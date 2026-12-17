#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
cat > "$d/main.cjs" <<'JS'
const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('node:fs');
app.whenReady().then(()=>{
 const w=new BrowserWindow({title:'Duya Kernel Input QA',frame:false,width:480,height:240,x:0,y:0,webPreferences:{nodeIntegration:true,contextIsolation:false}});
 ipcMain.on('result',(_e,x)=>fs.writeFileSync(process.env.QA_RESULT,JSON.stringify(x)));
 w.loadURL('data:text/html,'+encodeURIComponent(`<title>Duya Kernel Input QA</title><input id="probe" style="position:absolute;left:100px;top:100px;width:115px;height:35px" autocomplete="off"><input id="untouched" style="position:absolute;left:100px;top:165px"><script>
 const {ipcRenderer}=require('electron');
 const a=document.querySelector('#probe'), b=document.querySelector('#untouched'), events=[];
 function publish(){ipcRenderer.send('result',{value:a.value,untouched:b.value,focused:document.activeElement.id,events});}
 for(const name of ['pointermove','pointerdown','focus','keydown','input']) a.addEventListener(name,e=>{if(!events.some(x=>x.name===name))events.push({name,trusted:e.isTrusted}); publish();});
 </script>`));
});
JS
touch "$d/server.xauth"
chmod 600 "$d/server.xauth"
env -u DISPLAY -u WAYLAND_DISPLAY -u XAUTHORITY -u DUYA_QA_X11_DISPLAY -u DUYA_QA_XVFB_PID xvfb-run -a -f "$d/server.xauth" -s "-screen 0 800x600x24 -nolisten tcp -auth $d/server.xauth" bash -euc '
 export QA_RESULT="$1/out.json" DUYA_QA_X11_DISPLAY="$DISPLAY"
 DUYA_QA_XVFB_PID=$(pgrep -P "$PPID" -x Xvfb)
 export DUYA_QA_XVFB_PID
 "$PWD/node_modules/.bin/electron" --ozone-platform=x11 --user-data-dir="$1/profile" "$1/main.cjs" >"$1/electron.log" 2>&1 &
 p=$!; trap "kill $p 2>/dev/null || true" EXIT
 w=$(timeout 12 xdotool search --sync --onlyvisible --name "^Duya Kernel Input QA$")
 case "$w" in *[!0-9]*|"") exit 2;; esac
 xdotool windowfocus --sync "$w"
 xdotool mousemove --sync 20 20
 cargo test --offline --manifest-path agents/live/native/desktop-provider/Cargo.toml -j1 --test kernel_input -- --ignored --nocapture
 python3 - "$QA_RESULT" <<'"'"'PY'"'"'
import json,sys,time
r=None
for _ in range(30):
    try:
        with open(sys.argv[1]) as f:r=json.load(f)
        if r["value"]=="Duya Live QA 27":break
    except (FileNotFoundError,json.JSONDecodeError):pass
    time.sleep(.1)
assert r["value"]=="Duya Live QA 27" and r["untouched"]=="" and r["focused"]=="probe",r
assert {e["name"] for e in r["events"] if e["trusted"]}=={"pointermove","pointerdown","focus","keydown","input"},r
print("PASS: private X11 trusted pointer, click focus, exact typed text and untouched second field.")
PY
' bash "$d"
