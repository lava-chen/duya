import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const LIVE_OVERLAY_IFACE = `
<node>
  <interface name="dev.duya.LiveOverlay">
    <method name="ShowHighlight">
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="i" direction="in" name="w"/>
      <arg type="i" direction="in" name="h"/>
      <arg type="s" direction="in" name="label"/>
      <arg type="s" direction="in" name="colorHex"/>
      <arg type="u" direction="in" name="ttlMs"/>
    </method>
    <method name="ShowInkText">
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="s" direction="in" name="text"/>
      <arg type="u" direction="in" name="ttlMs"/>
    </method>
    <method name="SetStatusBadge">
      <arg type="s" direction="in" name="state"/>
      <arg type="s" direction="in" name="detail"/>
    </method>
    <method name="SetCaptureHidden">
      <arg type="b" direction="in" name="hidden"/>
    </method>
    <method name="Clear"/>
    <method name="ActivateWindow">
      <arg type="s" direction="in" name="appId"/>
      <arg type="b" direction="out" name="activated"/>
    </method>
    <method name="DrawAnnotation">
      <arg type="s" direction="in" name="annotationId"/>
      <arg type="s" direction="in" name="phase"/>
      <arg type="s" direction="in" name="shape"/>
      <arg type="s" direction="in" name="pointsJson"/>
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="i" direction="in" name="w"/>
      <arg type="i" direction="in" name="h"/>
      <arg type="s" direction="in" name="label"/>
      <arg type="s" direction="in" name="colorHex"/>
      <arg type="u" direction="in" name="ttlMs"/>
      <arg type="b" direction="in" name="dismissible"/>
    </method>
    <method name="SetVirtualCursor">
      <arg type="s" direction="in" name="state"/>
      <arg type="d" direction="in" name="x"/>
      <arg type="d" direction="in" name="y"/>
      <arg type="s" direction="in" name="trailJson"/>
      <arg type="b" direction="in" name="visible"/>
    </method>
    <method name="ShowConfirmCard">
      <arg type="s" direction="in" name="confirmId"/>
      <arg type="s" direction="in" name="title"/>
      <arg type="s" direction="in" name="summary"/>
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="s" direction="in" name="nonce"/>
    </method>
    <signal name="PreemptTriggered">
      <arg type="s" name="reason"/>
    </signal>
    <signal name="ConfirmResult">
      <arg type="s" name="confirmId"/>
      <arg type="b" name="approved"/>
      <arg type="s" name="nonce"/>
    </signal>
  </interface>
</node>
`;

const DBUS_OBJECT_PATH = '/dev/duya/LiveOverlay';
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_POINTS = 64;
const MAX_TRAIL_DOTS = 24;

const BADGE_COLORS = {
  listening: '#58a6ff',
  idle: '#8b949e',
  acting: '#3fb950',
  awaiting_trap: '#d29922',
  preempted: '#f85149',
};

const CURSOR_STATE_COLORS = {
  listening: '#58a6ff',
  thinking: '#a371f7',
  acting: '#3fb950',
  paused: '#8b949e',
  preempted: '#f85149',
  awaiting_confirm: '#d29922',
  idle: '#6e7681',
};

function validateHexColor(colorHex, fallback = '#3fb950') {
  return typeof colorHex === 'string' && HEX_COLOR_RE.test(colorHex) ? colorHex : fallback;
}

function hexToRgba(hex, alpha) {
  const safe = validateHexColor(hex, '#3fb950');
  const r = Number.parseInt(safe.slice(1, 3), 16);
  const g = Number.parseInt(safe.slice(3, 5), 16);
  const b = Number.parseInt(safe.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function parsePointsJson(pointsJson, limit = MAX_POINTS) {
  if (typeof pointsJson !== 'string' || pointsJson.length === 0) return [];
  try {
    const parsed = JSON.parse(pointsJson);
    if (!Array.isArray(parsed)) return [];
    const points = [];
    for (const entry of parsed) {
      if (points.length >= limit) break;
      if (
        Array.isArray(entry) &&
        entry.length >= 2 &&
        typeof entry[0] === 'number' &&
        typeof entry[1] === 'number' &&
        Number.isFinite(entry[0]) &&
        Number.isFinite(entry[1])
      ) {
        points.push([entry[0], entry[1]]);
      }
    }
    return points;
  } catch (_err) {
    return [];
  }
}

export default class DuyaLiveOverlayExtension extends Extension {
  _dbus = null;
  _nameOwnerId = 0;
  _highlightBox = null;
  _highlightLabel = null;
  _inkBubble = null;
  _badge = null;
  _annotations = new Map();
  _virtualCursor = null;
  _cursorTrail = [];
  _cursorVisible = false;
  _confirmCard = null;
  _highlightTimerId = 0;
  _inkTimerId = 0;
  _captureHidden = false;
  _keyPressSignalId = 0;
  _lastEscUs = 0;

  enable() {
    this._dbus = Gio.DBusExportedObject.wrapJSObject(LIVE_OVERLAY_IFACE, this);
    this._dbus.export(Gio.Bus.session, DBUS_OBJECT_PATH);
    this._nameOwnerId = Gio.bus_own_name(
      Gio.BusType.SESSION,
      'dev.duya.LiveOverlay',
      Gio.BusNameOwnerFlags.REPLACE,
      null,
      null,
      null,
    );

    // Fallback Escape listener via stage captured-event when evdev is unavailable.
    this._keyPressSignalId = global.stage.connect('captured-event', (_actor, event) => {
      if (event.type() === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
        const nowUs = GLib.get_monotonic_time();
        if (this._lastEscUs > 0 && nowUs - this._lastEscUs <= 1000000) {
          this._lastEscUs = 0;
          this._dbus?.emit_signal('PreemptTriggered', new GLib.Variant('(s)', ['double_esc']));
        } else {
          this._lastEscUs = nowUs;
        }
      }
      return Clutter.EVENT_PROPAGATE;
    });
  }

  disable() {
    if (this._keyPressSignalId) {
      global.stage.disconnect(this._keyPressSignalId);
      this._keyPressSignalId = 0;
    }
    this.Clear();
    if (this._badge) {
      Main.layoutManager.uiGroup.remove_child(this._badge);
      this._badge.destroy();
      this._badge = null;
    }
    if (this._nameOwnerId) {
      Gio.bus_unown_name(this._nameOwnerId);
      this._nameOwnerId = 0;
    }
    if (this._dbus) {
      this._dbus.unexport();
      this._dbus = null;
    }
  }

  _clearHighlightTimer() {
    if (this._highlightTimerId) {
      GLib.Source.remove(this._highlightTimerId);
      this._highlightTimerId = 0;
    }
  }

  _clearInkTimer() {
    if (this._inkTimerId) {
      GLib.Source.remove(this._inkTimerId);
      this._inkTimerId = 0;
    }
  }

  _destroyActor(prop) {
    if (this[prop]) {
      Main.layoutManager.uiGroup.remove_child(this[prop]);
      this[prop].destroy();
      this[prop] = null;
    }
  }

  _removeChildSafe(actor) {
    if (!actor) return;
    if (actor.get_parent() === Main.layoutManager.uiGroup) {
      Main.layoutManager.uiGroup.remove_child(actor);
    }
    actor.destroy();
  }

  _removeAnnotation(annotationId) {
    const entry = this._annotations.get(annotationId);
    if (!entry) return;
    if (entry.timerId) {
      GLib.Source.remove(entry.timerId);
      entry.timerId = 0;
    }
    for (const actor of entry.actors) {
      this._removeChildSafe(actor);
    }
    this._annotations.delete(annotationId);
  }

  _clearAllAnnotations() {
    for (const annotationId of Array.from(this._annotations.keys())) {
      this._removeAnnotation(annotationId);
    }
  }

  _clearCursorTrail() {
    for (const dot of this._cursorTrail) {
      this._removeChildSafe(dot);
    }
    this._cursorTrail = [];
  }

  _destroyVirtualCursor() {
    this._clearCursorTrail();
    this._destroyActor('_virtualCursor');
    this._cursorVisible = false;
  }

  _clampToPrimaryMonitor(x, y, approxW, approxH) {
    const monitor = Main.layoutManager.primaryMonitor;
    if (!monitor) {
      return [Math.max(8, Math.round(x)), Math.max(8, Math.round(y))];
    }
    const cx = Math.max(
      monitor.x + 8,
      Math.min(Math.round(x), monitor.x + Math.max(8, monitor.width - approxW - 8)),
    );
    const cy = Math.max(
      monitor.y + 8,
      Math.min(Math.round(y), monitor.y + Math.max(8, monitor.height - approxH - 8)),
    );
    return [cx, cy];
  }

  _createDismissButton(annotationId, px, py, color) {
    const btn = new St.Button({
      label: '×',
      reactive: true,
      can_focus: false,
      style: `background-color: rgba(15, 17, 23, 0.94); color: #f0f6fc; border: 1px solid ${color}; border-radius: 999px; width: 22px; height: 22px; font-size: 13px; font-weight: 700; padding: 0;`,
      visible: !this._captureHidden,
    });
    btn.connect('clicked', () => {
      this._removeAnnotation(annotationId);
    });
    Main.layoutManager.uiGroup.add_child(btn);
    btn.set_position(Math.max(4, Math.round(px)), Math.max(4, Math.round(py)));
    return btn;
  }

  ShowHighlight(x, y, w, h, label, colorHex, ttlMs) {
    this._clearHighlightTimer();
    this._destroyActor('_highlightBox');
    this._destroyActor('_highlightLabel');

    const color = validateHexColor(colorHex, '#3fb950');
    this._highlightBox = new St.Widget({
      reactive: false,
      x,
      y,
      width: Math.max(4, w),
      height: Math.max(4, h),
      style: `border: 3px solid ${color}; border-radius: 10px; background-color: ${hexToRgba(color, 0.10)};`,
      visible: !this._captureHidden,
    });
    Main.layoutManager.uiGroup.add_child(this._highlightBox);

    if (label && label.length > 0) {
      this._highlightLabel = new St.Label({
        text: label,
        reactive: false,
        style: `background-color: rgba(15, 17, 23, 0.92); color: #f0f6fc; border: 1px solid ${color}; border-radius: 8px; padding: 4px 10px; font-size: 12px; font-weight: 600;`,
        visible: !this._captureHidden,
      });
      Main.layoutManager.uiGroup.add_child(this._highlightLabel);
      this._highlightLabel.set_position(Math.max(8, x), Math.max(8, y - 30));
    }

    if (ttlMs > 0) {
      this._highlightTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ttlMs, () => {
        this._highlightTimerId = 0;
        this._destroyActor('_highlightBox');
        this._destroyActor('_highlightLabel');
        return GLib.SOURCE_REMOVE;
      });
    }
  }

  ShowInkText(x, y, text, ttlMs) {
    this._clearInkTimer();
    this._destroyActor('_inkBubble');
    if (!text || text.length === 0) return;

    const monitor = Main.layoutManager.primaryMonitor;
    const maxW = monitor ? Math.min(460, Math.floor(monitor.width * 0.4)) : 420;
    const clampedX = monitor
      ? Math.max(monitor.x + 16, Math.min(x, monitor.x + monitor.width - maxW - 16))
      : Math.max(16, x);
    const clampedY = monitor
      ? Math.max(monitor.y + 44, Math.min(y, monitor.y + monitor.height - 120))
      : Math.max(44, y);

    this._inkBubble = new St.Label({
      text,
      reactive: false,
      style: `background-color: rgba(15, 17, 23, 0.90); color: #e6edf3; border: 1px solid rgba(88, 166, 255, 0.55); border-radius: 12px; padding: 10px 14px; font-size: 14px; max-width: ${maxW}px;`,
      visible: !this._captureHidden,
    });
    this._inkBubble.clutter_text.set_line_wrap(true);
    Main.layoutManager.uiGroup.add_child(this._inkBubble);
    this._inkBubble.set_position(clampedX, clampedY);

    if (ttlMs > 0) {
      this._inkTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ttlMs, () => {
        this._inkTimerId = 0;
        this._destroyActor('_inkBubble');
        return GLib.SOURCE_REMOVE;
      });
    }
  }

  SetStatusBadge(state, detail) {
    const color = BADGE_COLORS[state] ?? '#58a6ff';
    const text = detail && detail.length > 0 ? `Duya Live · ${state}: ${detail}` : `Duya Live · ${state}`;
    if (!this._badge) {
      this._badge = new St.Label({
        text,
        reactive: false,
        visible: !this._captureHidden,
      });
      Main.layoutManager.uiGroup.add_child(this._badge);
    } else {
      this._badge.set_text(text);
    }
    this._badge.set_style(
      `background-color: rgba(15, 17, 23, 0.88); color: #f0f6fc; border: 1px solid ${color}; border-radius: 999px; padding: 4px 12px; font-size: 12px; font-weight: 600;`
    );
    const monitor = Main.layoutManager.primaryMonitor;
    if (monitor) {
      const bx = monitor.x + Math.floor((monitor.width - this._badge.width) / 2);
      const by = monitor.y + 10;
      this._badge.set_position(Math.max(monitor.x + 8, bx), by);
    }
  }

  DrawAnnotation(annotationId, phase, shape, pointsJson, x, y, w, h, label, colorHex, ttlMs, dismissible) {
    if (!annotationId || typeof annotationId !== 'string') return;
    // Rebuild the annotation entry cleanly for begin/delta/ready updates.
    this._removeAnnotation(annotationId);

    const color = validateHexColor(colorHex, '#58a6ff');
    const points = parsePointsJson(pointsJson);
    const actors = [];
    const phaseOpacity = phase === 'begin' ? 195 : phase === 'delta' ? 225 : 255;
    const isVisible = !this._captureHidden;
    let dismissAnchor = [x + Math.max(0, w) - 10, y - 10];

    const addActor = (actor) => {
      actor.opacity = Math.min(actor.opacity, phaseOpacity);
      actor.visible = isVisible;
      Main.layoutManager.uiGroup.add_child(actor);
      actors.push(actor);
      return actor;
    };

    if (shape === 'rect') {
      const bw = Math.max(4, w);
      const bh = Math.max(4, h);
      const borderStyle = phase === 'begin' ? 'dashed' : 'solid';
      addActor(new St.Widget({
        reactive: false,
        x,
        y,
        width: bw,
        height: bh,
        style: `border: 3px ${borderStyle} ${color}; border-radius: 8px; background-color: ${hexToRgba(color, 0.12)};`,
      }));
      if (label && label.length > 0) {
        const lbl = addActor(new St.Label({
          text: label,
          reactive: false,
          style: `background-color: rgba(15, 17, 23, 0.92); color: #f0f6fc; border: 1px solid ${color}; border-radius: 6px; padding: 3px 8px; font-size: 12px; font-weight: 600;`,
        }));
        lbl.set_position(Math.max(8, x), Math.max(8, y - 28));
      }
      dismissAnchor = [x + bw - 10, y - 10];
    } else if (shape === 'ring') {
      const rw = Math.max(16, w || 48);
      const rh = Math.max(16, h || 48);
      const rx = w > 0 ? x : x - Math.floor(rw / 2);
      const ry = h > 0 ? y : y - Math.floor(rh / 2);
      addActor(new St.Widget({
        reactive: false,
        x: rx,
        y: ry,
        width: rw,
        height: rh,
        style: `border: 3px solid ${color}; border-radius: 9999px; background-color: ${hexToRgba(color, 0.10)};`,
      }));
      if (label && label.length > 0) {
        const lbl = addActor(new St.Label({
          text: label,
          reactive: false,
          style: `background-color: rgba(15, 17, 23, 0.92); color: #f0f6fc; border: 1px solid ${color}; border-radius: 6px; padding: 3px 8px; font-size: 12px; font-weight: 600;`,
        }));
        lbl.set_position(Math.max(8, rx), Math.max(8, ry - 28));
      }
      dismissAnchor = [rx + rw - 8, ry - 8];
    } else if (shape === 'arrow') {
      const start = points.length >= 2 ? points[0] : [x, y];
      const end = points.length >= 2 ? points[points.length - 1] : [x + w, y + h];
      const dx = end[0] - start[0];
      const dy = end[1] - start[1];
      const len = Math.hypot(dx, dy);
      if (len >= 4) {
        const shaft = addActor(new St.Widget({
          reactive: false,
          x: Math.round(start[0]),
          y: Math.round(start[1] - 2),
          width: Math.max(4, Math.round(len)),
          height: 4,
          style: `background-color: ${color}; border-radius: 2px;`,
        }));
        shaft.set_pivot_point(0, 0.5);
        shaft.rotation_angle_z = (Math.atan2(dy, dx) * 180) / Math.PI;
      }
      addActor(new St.Widget({
        reactive: false,
        x: Math.round(end[0] - 6),
        y: Math.round(end[1] - 6),
        width: 12,
        height: 12,
        style: `background-color: ${color}; border: 2px solid #0d1117; border-radius: 9999px;`,
      }));
      if (label && label.length > 0) {
        const midX = (start[0] + end[0]) / 2;
        const midY = (start[1] + end[1]) / 2;
        const lbl = addActor(new St.Label({
          text: label,
          reactive: false,
          style: `background-color: rgba(15, 17, 23, 0.92); color: #f0f6fc; border: 1px solid ${color}; border-radius: 6px; padding: 2px 8px; font-size: 12px; font-weight: 600;`,
        }));
        lbl.set_position(Math.max(8, Math.round(midX)), Math.max(8, Math.round(midY - 24)));
      }
      dismissAnchor = [end[0] + 10, end[1] - 16];
    } else if (shape === 'trail') {
      const pts = points.length > 0 ? points : [[x, y]];
      const count = pts.length;
      for (let i = 0; i < count; i += 1) {
        const frac = count > 1 ? (i + 1) / count : 1;
        const size = Math.max(4, Math.round(4 + frac * 6));
        const dot = new St.Widget({
          reactive: false,
          x: Math.round(pts[i][0] - size / 2),
          y: Math.round(pts[i][1] - size / 2),
          width: size,
          height: size,
          style: `background-color: ${hexToRgba(color, (0.25 + frac * 0.7).toFixed(2))}; border-radius: 9999px;`,
        });
        addActor(dot);
      }
      const last = pts[pts.length - 1];
      dismissAnchor = [last[0] + 10, last[1] - 16];
    } else if (shape === 'guide_callout') {
      if (points.length > 0) {
        const anchor = points[0];
        addActor(new St.Widget({
          reactive: false,
          x: Math.round(anchor[0] - 5),
          y: Math.round(anchor[1] - 5),
          width: 10,
          height: 10,
          style: `background-color: ${color}; border: 2px solid #f0f6fc; border-radius: 9999px;`,
        }));
      }
      const maxW = Math.max(160, Math.min(380, w > 0 ? w : 300));
      const [cx, cy] = this._clampToPrimaryMonitor(x, y, maxW, 80);
      const callout = new St.Label({
        text: label || '',
        reactive: false,
        style: `background-color: rgba(15, 17, 23, 0.94); color: #f0f6fc; border: 1px solid ${color}; border-left: 4px solid ${color}; border-radius: 10px; padding: 8px 12px; font-size: 13px; max-width: ${maxW}px;`,
      });
      callout.clutter_text.set_line_wrap(true);
      addActor(callout);
      callout.set_position(cx, cy);
      dismissAnchor = [cx + maxW - 14, cy - 10];
    } else {
      // Default / 'label' shape
      const [lx, ly] = this._clampToPrimaryMonitor(x, y, 220, 32);
      const lbl = addActor(new St.Label({
        text: label || '',
        reactive: false,
        style: `background-color: rgba(15, 17, 23, 0.92); color: #f0f6fc; border: 1px solid ${color}; border-radius: 8px; padding: 4px 10px; font-size: 12px; font-weight: 600;`,
      }));
      lbl.set_position(lx, ly);
      dismissAnchor = [lx + Math.max(40, lbl.width) - 8, ly - 10];
    }

    if (dismissible === true) {
      actors.push(this._createDismissButton(annotationId, dismissAnchor[0], dismissAnchor[1], color));
    }

    const entry = { actors, timerId: 0 };
    if (ttlMs > 0) {
      entry.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ttlMs, () => {
        const current = this._annotations.get(annotationId);
        if (current) {
          current.timerId = 0;
          this._removeAnnotation(annotationId);
        }
        return GLib.SOURCE_REMOVE;
      });
    }
    this._annotations.set(annotationId, entry);
  }

  SetVirtualCursor(state, x, y, trailJson, visible) {
    this._clearCursorTrail();
    const shouldShow = Boolean(visible);
    this._cursorVisible = shouldShow;

    if (!shouldShow) {
      if (this._virtualCursor) {
        this._virtualCursor.visible = false;
      }
      return;
    }

    const color = CURSOR_STATE_COLORS[state] ?? CURSOR_STATE_COLORS.idle;
    const trail = parsePointsJson(trailJson, MAX_TRAIL_DOTS);
    for (let i = 0; i < trail.length; i += 1) {
      const frac = trail.length > 1 ? (i + 1) / trail.length : 1;
      const size = Math.max(4, Math.round(4 + frac * 6));
      const dot = new St.Widget({
        reactive: false,
        x: Math.round(trail[i][0] - size / 2),
        y: Math.round(trail[i][1] - size / 2),
        width: size,
        height: size,
        style: `background-color: ${hexToRgba(color, (0.18 + frac * 0.52).toFixed(2))}; border-radius: 9999px;`,
        visible: !this._captureHidden,
      });
      Main.layoutManager.uiGroup.add_child(dot);
      this._cursorTrail.push(dot);
    }

    // "The Drop" teardrop indicator (click-through, non-activating).
    const dropSize = 18;
    const dropStyle = `background-color: ${hexToRgba(color, 0.88)}; border: 2px solid #f0f6fc; border-radius: 0px 9999px 9999px 9999px; width: ${dropSize}px; height: ${dropSize}px;`;
    if (!this._virtualCursor) {
      this._virtualCursor = new St.Widget({
        reactive: false,
        width: dropSize,
        height: dropSize,
        style: dropStyle,
        visible: !this._captureHidden,
      });
      Main.layoutManager.uiGroup.add_child(this._virtualCursor);
    } else {
      this._virtualCursor.set_style(dropStyle);
      this._virtualCursor.visible = !this._captureHidden;
    }
    this._virtualCursor.set_position(Math.round(x), Math.round(y));
  }

  ShowConfirmCard(confirmId, title, summary, x, y, nonce) {
    this._destroyActor('_confirmCard');
    if (!confirmId || !nonce) return;

    let settled = false;
    const finish = (approved) => {
      if (settled) return;
      settled = true;
      this._destroyActor('_confirmCard');
      this._dbus?.emit_signal(
        'ConfirmResult',
        new GLib.Variant('(sbs)', [confirmId, Boolean(approved), nonce]),
      );
    };

    // Container and text stay click-through; ONLY Approve and Deny are reactive.
    const card = new St.BoxLayout({
      vertical: true,
      reactive: false,
      style: 'background-color: rgba(15, 17, 23, 0.96); border: 1px solid #d29922; border-radius: 12px; padding: 12px 14px; spacing: 8px; min-width: 260px; max-width: 340px;',
      visible: !this._captureHidden,
    });

    const titleLabel = new St.Label({
      text: title || 'Confirm action',
      reactive: false,
      style: 'color: #f0f6fc; font-size: 13px; font-weight: 700;',
    });
    card.add_child(titleLabel);

    if (summary && summary.length > 0) {
      const summaryLabel = new St.Label({
        text: summary,
        reactive: false,
        style: 'color: #c9d1d9; font-size: 12px;',
      });
      summaryLabel.clutter_text.set_line_wrap(true);
      card.add_child(summaryLabel);
    }

    const row = new St.BoxLayout({
      vertical: false,
      reactive: false,
      style: 'spacing: 8px; margin-top: 4px;',
    });

    const denyBtn = new St.Button({
      label: 'Deny',
      reactive: true,
      can_focus: true,
      style: 'background-color: rgba(248, 81, 73, 0.18); color: #f85149; border: 1px solid #f85149; border-radius: 8px; padding: 5px 14px; font-size: 12px; font-weight: 600;',
    });
    denyBtn.connect('clicked', () => finish(false));

    const approveBtn = new St.Button({
      label: 'Approve',
      reactive: true,
      can_focus: true,
      style: 'background-color: #238636; color: #ffffff; border: 1px solid #3fb950; border-radius: 8px; padding: 5px 14px; font-size: 12px; font-weight: 600;',
    });
    approveBtn.connect('clicked', () => finish(true));

    row.add_child(denyBtn);
    row.add_child(approveBtn);
    card.add_child(row);

    const [cx, cy] = this._clampToPrimaryMonitor(x, y, 320, 140);
    Main.layoutManager.uiGroup.add_child(card);
    card.set_position(cx, cy);
    this._confirmCard = card;
  }

  SetCaptureHidden(hidden) {
    this._captureHidden = Boolean(hidden);
    const show = !this._captureHidden;
    for (const actor of [this._highlightBox, this._highlightLabel, this._inkBubble, this._badge, this._confirmCard]) {
      if (actor) actor.visible = show;
    }
    for (const entry of this._annotations.values()) {
      for (const actor of entry.actors) {
        if (actor) actor.visible = show;
      }
    }
    const cursorShow = show && this._cursorVisible;
    if (this._virtualCursor) {
      this._virtualCursor.visible = cursorShow;
    }
    for (const dot of this._cursorTrail) {
      if (dot) dot.visible = cursorShow;
    }
  }

  Clear() {
    this._clearHighlightTimer();
    this._clearInkTimer();
    this._destroyActor('_highlightBox');
    this._destroyActor('_highlightLabel');
    this._destroyActor('_inkBubble');
    this._clearAllAnnotations();
    this._destroyVirtualCursor();
    this._destroyActor('_confirmCard');
  }

  ActivateWindow(appId) {
    if (!appId) return false;
    const needle = appId.toLowerCase();
    for (const actor of global.get_window_actors()) {
      const meta = actor.get_meta_window();
      if (!meta) continue;
      const wmClass = (meta.get_wm_class() ?? '').toLowerCase();
      const gtkApp = (meta.get_gtk_application_id() ?? '').toLowerCase();
      if (wmClass.includes(needle) || gtkApp.includes(needle)) {
        Main.activateWindow(meta);
        return true;
      }
    }
    return false;
  }
}
