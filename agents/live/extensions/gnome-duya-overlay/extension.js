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
    <signal name="PreemptTriggered">
      <arg type="s" name="reason"/>
    </signal>
  </interface>
</node>
`;

const DBUS_OBJECT_PATH = '/dev/duya/LiveOverlay';

const BADGE_COLORS = {
  listening: '#58a6ff',
  idle: '#8b949e',
  acting: '#3fb950',
  awaiting_trap: '#d29922',
  preempted: '#f85149',
};

export default class DuyaLiveOverlayExtension extends Extension {
  _dbus = null;
  _nameOwnerId = 0;
  _highlightBox = null;
  _highlightLabel = null;
  _inkBubble = null;
  _badge = null;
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

  ShowHighlight(x, y, w, h, label, colorHex, ttlMs) {
    this._clearHighlightTimer();
    this._destroyActor('_highlightBox');
    this._destroyActor('_highlightLabel');

    const color = colorHex && /^#[0-9a-fA-F]{6}$/.test(colorHex) ? colorHex : '#3fb950';
    this._highlightBox = new St.Widget({
      reactive: false,
      x,
      y,
      width: Math.max(4, w),
      height: Math.max(4, h),
      style: `border: 3px solid ${color}; border-radius: 10px; background-color: rgba(63, 185, 80, 0.10);`,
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

  SetCaptureHidden(hidden) {
    this._captureHidden = Boolean(hidden);
    for (const actor of [this._highlightBox, this._highlightLabel, this._inkBubble, this._badge]) {
      if (actor) actor.visible = !this._captureHidden;
    }
  }

  Clear() {
    this._clearHighlightTimer();
    this._clearInkTimer();
    this._destroyActor('_highlightBox');
    this._destroyActor('_highlightLabel');
    this._destroyActor('_inkBubble');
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
