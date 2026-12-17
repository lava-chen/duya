"use strict";
const {
  screen,
  globalShortcut,
  BrowserWindow,
  desktopCapturer,
  dialog,
  ipcMain,
  protocol,
  session,
  net,
} = require("electron");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { randomUUID } = require("node:crypto");
const { createFixture, permitMedia, validateMedia } = require("./bridge.cjs");
const assets = new Set([
  "/index.html",
  "/renderer.js",
  "/pcm-worklet.js",
  "/style.css",
  "/sample.html",
  "/sample.js",
]);
const assetDir = require("node:path").basename(__dirname) === "live" ? __dirname : join(__dirname, "live");
const base = "duya-live://workbench/";
const key = process.env.DUYA_REALTIME_GEMINI_API_KEY;
delete process.env.DUYA_REALTIME_GEMINI_API_KEY;
let owner,
  isolated,
  active,
  page,
  generation = 0;
const valid = (frame) =>
  !!owner &&
  !owner.isDestroyed() &&
  frame &&
  !frame.detached &&
  frame === owner.webContents.mainFrame &&
  frame.url === page;
function handle(name, invoke) {
  ipcMain.handle("live:" + name, (event, ...args) => {
    if (!valid(event.senderFrame) || event.sender !== owner.webContents) throw Error("Invalid Live frame");
    return invoke(...args);
  });
}
function emit(state, value) {
  if (active === state && owner && !owner.isDestroyed() && valid(owner.webContents.mainFrame))
    owner.webContents.send("live:event", state.id, value);
}
function stop(state = active, message) {
  if (!state || state !== active) return;
  if (message) emit(state, { type: "closed", message });
  active = undefined;
  layout(false);
  clearTimeout(state.timeout);
  clearTimeout(state.clockTimer);
  state.controller.abort();
  state.guidance?.close();
  if (state.sample && !state.sample.isDestroyed()) state.sample.destroy();
  if (!state.guidance) void state.model?.close?.().catch(() => {});
}
let fullBounds,
  shortcut = false;
const accelerator = "CommandOrControl+Shift+L";
function layout(compact) {
  if (!owner || owner.isDestroyed()) return;
  const { workArea: a } = screen.getDisplayMatching(owner.getBounds());
  if (compact && !fullBounds) {
    fullBounds = owner.getBounds();
    owner.setMinimumSize(380, 64);
    owner.setAlwaysOnTop(true, "floating");
    const width = Math.min(540, a.width);
    owner.setBounds({ x: a.x + Math.round((a.width - width) / 2), y: a.y + 12, width, height: 108 });
  } else if (!compact && fullBounds) {
    owner.setAlwaysOnTop(false);
    owner.setMinimumSize(420, 500);
    owner.setBounds(fullBounds);
    fullBounds = undefined;
  }
}
function registerLive() {
  protocol.registerSchemesAsPrivileged([
    { scheme: "duya-live", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
  ipcMain.on("clock:result", (event, id, paused, x, y) => {
    const s = active;
    if (
      !s?.sample ||
      s.sample.isDestroyed() ||
      event.sender !== s.sample.webContents ||
      event.senderFrame !== s.sample.webContents.mainFrame ||
      event.senderFrame.url !== base + "sample.html" ||
      !s.command ||
      id !== s.command.id ||
      typeof paused !== "boolean" ||
      ![x, y].every((v) => Number.isInteger(v) && v >= 0 && v <= 1000)
    )
      return;
    clearTimeout(s.clockTimer);
    const action = s.command.action;
    s.command = undefined;
    const text =
      action === "locate"
        ? "时钟在这里。试试输入「暂停时钟」。"
        : paused !== (action === "pause")
          ? "状态已变化，请检查示例窗口。"
          : paused
            ? "示例时钟已暂停。"
            : "示例时钟已继续。";
    emit(s, { type: "text", source: "model", text });
    emit(s, { type: "point", x, y });
    emit(s, { type: "turn-end" });
  });
  handle("begin", begin);
  handle("layout", (id, compact) => {
    if (active && id === active.id && active.ready) layout(compact === true);
  });
  handle("dismiss", () => owner.close());
  handle("shortcut", (enabled) => {
    if (enabled === true && !shortcut) {
      try {
        shortcut = globalShortcut.register(accelerator, () => {
          if (!owner) return;
          if (active?.ready) emit(active, { type: "toggle" });
          owner.show();
          owner.focus();
        });
      } catch {
        return false;
      }
    } else if (!enabled && shortcut) {
      globalShortcut.unregister(accelerator);
      shortcut = false;
    }
    return shortcut;
  });
  handle("mute", (id, muted) => {
    if (!active || id !== active.id || !active.audioApproved || typeof muted !== "boolean") return false;
    active.muted = muted;
    return true;
  });
  handle("ready", ready);
  handle("send", send);
  handle("stop", (id) => {
    if (active?.id === id) stop();
  });
  handle("interrupt", (id) => {
    if (!active || active.id !== id) return;
    active.command = undefined;
    clearTimeout(active.clockTimer);
    active.guidance?.interrupt();
  });
}
function setup() {
  isolated = session.fromPartition("duya-live-memory");
  isolated.protocol.handle("duya-live", (request) => {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.host !== "workbench" || !assets.has(url.pathname))
      return new Response(null, { status: 404 });
    return net.fetch(pathToFileURL(join(assetDir, url.pathname.slice(1))).href);
  });
  isolated.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (_, cb) => cb({ cancel: true }),
  );
  const allowed = (wc, permission, details) =>
    active &&
    wc === owner?.webContents &&
    permission === "media" &&
    details.isMainFrame &&
    details.requestingUrl === page;
  isolated.setPermissionCheckHandler((wc, p, _, d) =>
    Boolean(allowed(wc, p, d) && active.mic && active.approved && d.mediaType === "audio"),
  );
  isolated.setPermissionRequestHandler((wc, p, cb, d) => {
    const media = d.mediaTypes;
    if (!allowed(wc, p, d) || !Array.isArray(media)) return cb(false);
    // Display media has no audio/video device types in Electron 44.
    if (!media.length) return cb(active.capture);
    const yes = active.approved && active.mic && media.length === 1 && media[0] === "audio";
    if (yes) active.audioApproved = true;
    cb(yes);
  });
  isolated.setDisplayMediaRequestHandler(async (request, cb) => {
    const s = active;
    if (
      !s?.capture ||
      s.approved ||
      s.picking ||
      !valid(request.frame) ||
      !request.userGesture ||
      !request.videoRequested ||
      request.audioRequested
    )
      return cb({});
    s.picking = true;
    try {
      let video;
      if (s.sample) {
        if (s.sample.webContents.getURL() === base + "sample.html") video = s.sample.webContents.mainFrame;
      } else {
        const sources = (
          await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: 0, height: 0 } })
        ).filter((source) => source.id.startsWith("window:") && source.id !== owner?.getMediaSourceId());
        if (s !== active || !sources.length) return cb({});
        const choice = await dialog.showMessageBox(owner, {
          type: "question",
          message: "选择本次共享的窗口",
          buttons: ["取消", ...sources.map((v) => v.name.slice(0, 90))],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        video = sources[choice.response - 1];
      }
      if (!video || s !== active || !valid(request.frame)) return cb({});
      s.approved = true;
      cb({ video });
    } catch {
      cb({});
    } finally {
      s.picking = false;
    }
  });
}
function openLive(mode = "sample") {
  if (owner) {
    owner.show();
    owner.focus();
    return;
  }
  if (!isolated) setup();
  page = base + "index.html?" + mode;
  owner = new BrowserWindow({
    frame: false,
    width: 690,
    height: 740,
    minWidth: 420,
    minHeight: 500,
    autoHideMenuBar: true,
    title: "Duya Live",
    webPreferences: {
      session: isolated,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(assetDir, "preload.cjs"),
    },
  });
  owner.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  owner.webContents.on("will-navigate", (event) => event.preventDefault());
  owner.webContents.on("did-start-navigation", (event) => {
    if (event.isMainFrame) {
      if (shortcut) globalShortcut.unregister(accelerator);
      shortcut = false;
      generation++;
      stop();
    }
  });
  owner.webContents.on("render-process-gone", () => stop());
  owner.on("closed", () => {
    if (shortcut) globalShortcut.unregister(accelerator);
    shortcut = false;
    fullBounds = undefined;
    generation++;
    owner = undefined;
    stop();
  });
  void owner.loadURL(page);
}
async function begin(mode, mic) {
  if (active || !["sample", "fixture", "text", "vision", "gemini", "hybrid"].includes(mode))
    return { started: false };
  const realtime = mode === "gemini" || mode === "hybrid";
  const capture = mode !== "text" && mode !== "fixture";
  const useMic = realtime && mic === true;
  if (realtime && !key)
    return { started: false, message: "尚未配置 DUYA_REALTIME_GEMINI_API_KEY，可先体验本地示例。" };
  const epoch = generation;
  if (capture && mode !== "sample") {
    const destination = realtime
      ? "Google Gemini Live（持续画面" + (useMic ? "、麦克风" : "") + "及文字）"
      : "";
    const planner = mode === "vision" || mode === "hybrid" ? "OpenAI Luna（每次提交的文字和最新一帧）" : "";
    const choice = await dialog.showMessageBox(owner, {
      type: "question",
      message: "允许将所选窗口分享给以下服务？",
      detail: [destination, planner, "可能产生费用。请避开敏感内容。仅限本次，不授予键鼠权限。"]
        .filter(Boolean)
        .join("\n"),
      buttons: ["取消", "允许本次共享"],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice.response !== 1 || active || epoch !== generation) return { started: false };
  }
  const s = (active = {
    id: randomUUID(),
    mode,
    capture,
    realtime,
    mic: useMic,
    controller: new AbortController(),
    clocks: new Map(),
    busy: new Set(),
  });
  s.timeout = setTimeout(() => stop(s, "会话已到期，请重新授权。"), 60 * 60 * 1000);
  if (mode === "sample") {
    const win = (s.sample = new BrowserWindow({
      width: 460,
      height: 300,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        session: isolated,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        preload: join(assetDir, "sample-preload.cjs"),
      },
    }));
    win.on("closed", () => stop(s, "示例窗口已关闭"));
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    try {
      await win.loadURL(base + "sample.html");
    } catch {
      stop(s);
      return { started: false };
    }
    if (active !== s) return { started: false };
    win.webContents.on("did-start-navigation", () => stop(s, "示例窗口已切换"));
    win.showInactive();
    owner.focus();
  }
  return { started: true, id: s.id, capture, mic: useMic };
}
async function ready(id) {
  const s = active;
  if (!s || s.id !== id || s.opening || (s.capture && !s.approved) || (s.mic && !s.audioApproved))
    return false;
  s.opening = true;
  try {
    const { LiveGuidance, guidanceOptions } = await import("@duya/agent-live/guidance");
    if (s !== active) return false;
    if (["text", "vision", "hybrid"].includes(s.mode))
      s.luna = await require("./luna-text.cjs").openLunaText();
    if (s !== active) return false;
    if (s.realtime) {
      const { ModelRuntime } = await import("@duya/ai");
      const account = {
        meta: {
          accountId: "live",
          providerId: "google",
          label: "Live",
          authType: "api_key",
          status: "ready",
        },
        credential: { type: "api_key", key },
      };
      const runtime = new ModelRuntime({ read: async (id) => (id === "live" ? account : undefined) });
      const model = await runtime.openRealtimeSession(
        { id: "desktop-live", providerId: "google", modelId: "gemini-4-live", accountId: "live" },
        {
          signal: s.controller.signal,
          ...guidanceOptions,
        },
      );
      if (s !== active) {
        await model.close();
        return false;
      }
      s.model = model;
    } else if (!s.luna && !s.sample) s.model = createFixture();
    if (s.sample) {
      s.ready = true;
      return true;
    }
    s.guidance = new LiveGuidance({
      realtime: s.model,
      plan: s.luna?.send,
      emit: (event) =>
        emit(
          s,
          event.type === "planner-error"
            ? { type: "notice", message: "Luna 未能回答，请检查账户或重试。" }
            : event,
        ),
      end: (failed) => stop(s, failed ? "模型连接中断，共享已停止。" : "模型会话已结束"),
    });
    s.ready = true;
    return true;
  } catch {
    stop(s);
    return false;
  }
}
async function send(id, candidate) {
  const s = active;
  const input = validateMedia(candidate);
  if (
    !s?.ready ||
    id !== s.id ||
    !input ||
    (input.type === "frame" && !s.approved) ||
    (input.type === "audio" && (!s.audioApproved || s.muted)) ||
    s.busy.has(input.type) ||
    !permitMedia(input, s.clocks, performance.now())
  )
    return false;
  s.busy.add(input.type);
  try {
    if (input.type === "frame") s.lastFrame = performance.now();
    if (input.type === "text" && s.capture && (!s.lastFrame || performance.now() - s.lastFrame > 3500))
      return false;
    if (s.sample) {
      if (input.type !== "text") return true;
      if (s.sample.isDestroyed() || s.sample.webContents.getURL() !== base + "sample.html") return false;
      const action = /^(暂停|暂停时钟|pause)$/i.test(input.text)
        ? "pause"
        : /^(继续|继续时钟|resume)$/i.test(input.text)
          ? "resume"
          : "locate";
      clearTimeout(s.clockTimer);
      s.command = { action, id: randomUUID() };
      s.sample.webContents.send("clock:command", s.command.id, action);
      s.clockTimer = setTimeout(() => {
        s.command = undefined;
        emit(s, { type: "notice", message: "示例未确认操作，未重试。" });
      }, 2500);
      return true;
    }
    await s.guidance.send(input);
    if (active !== s) return false;

    return true;
  } catch {
    stop(s, "发送失败，共享已停止。");
    return false;
  } finally {
    s.busy.delete(input.type);
  }
}
module.exports = { registerLive, openLive };
