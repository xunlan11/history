#!/usr/bin/env python3
"""问渠服务托盘：逐个或一键启停本地 4 个 systemd 用户服务。

状态一律实时读取 systemctl / 监听端口，不记忆、不落盘；停服务只 stop，不动 enable，
所以重启后自动恢复开机状态。
"""

import fcntl
import math
import os
import subprocess
import threading
import time
from pathlib import Path

import cairo

os.environ.setdefault(
    "GI_TYPELIB_PATH",
    f"{Path.home()}/.local/lib/girepository-1.0:/usr/lib/x86_64-linux-gnu/girepository-1.0",
)

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("AyatanaAppIndicator3", "0.1")
gi.require_version("PangoCairo", "1.0")
from gi.repository import AyatanaAppIndicator3 as AppIndicator
from gi.repository import GLib, Gtk, Pango, PangoCairo

LOG = Path.home() / ".local/state/history-tray.log"
ICON_DIR = Path.home() / ".cache/history-tray"
GLYPH = "问"
ICON_VER = "v2"  # 改图标样式时递增，避免 gnome-shell 的图标缓存一直用旧图
STATE_STYLE = {"full": (0.18, 0.76, 0.49), "part": (0.92, 0.66, 0.05), "off": (0.47, 0.46, 0.48)}


def make_icons(size=64):
    """把「问」字画成三种状态色的圆形徽章，返回 状态 -> png 绝对路径。"""
    ICON_DIR.mkdir(parents=True, exist_ok=True)
    paths = {}
    for key, rgb in STATE_STYLE.items():
        surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, size, size)
        cr = cairo.Context(surface)
        cr.set_source_rgb(*rgb)
        cr.arc(size / 2, size / 2, size / 2 - 1, 0, 2 * math.pi)
        cr.fill()

        layout = PangoCairo.create_layout(cr)
        layout.set_text(GLYPH, -1)
        font = Pango.FontDescription("Noto Sans CJK SC Bold")
        font.set_absolute_size(int(size * 0.7) * Pango.SCALE)
        layout.set_font_description(font)
        ink, _ = layout.get_pixel_extents()
        cr.set_source_rgb(1, 1, 1)
        cr.move_to((size - ink.width) / 2 - ink.x, (size - ink.height) / 2 - ink.y)
        PangoCairo.show_layout(cr, layout)

        path = ICON_DIR / f"wen-{key}-{ICON_VER}.png"
        surface.write_to_png(str(path))
        paths[key] = str(path)
    return paths

# 单元、菜单名、本地监听端口（隧道没有本地端口）
SERVICES = [
    ("history-llm.service", "生成模型", 11434),
    ("history-ocr.service", "识别模型", 8080),
    ("history-embedding.service", "嵌入模型", 11436),
    ("history-tunnel.service", "隧道", None),
]
DEPS = {
    "history-tunnel.service": ("history-llm.service", "history-ocr.service", "history-embedding.service"),
}
UNITS = [s[0] for s in SERVICES]
PORTS = {u: p for u, _, p in SERVICES}


def log(msg):
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with LOG.open("a") as f:
        f.write(time.strftime("%F %T ") + msg + "\n")


def read_states():
    """一次调用读取全部单元状态。"""
    out = subprocess.run(
        ["systemctl", "--user", "show", "-p", "Id", "-p", "ActiveState", *UNITS],
        capture_output=True, text=True, timeout=10, check=True,
    ).stdout
    states = {}
    for block in out.strip().split("\n\n"):
        kv = dict(line.split("=", 1) for line in block.splitlines() if "=" in line)
        if "Id" in kv:
            states[kv["Id"]] = kv.get("ActiveState", "unknown")
    return states


def read_ports():
    out = subprocess.run(["ss", "-ltnH"], capture_output=True, text=True, timeout=10).stdout
    ports = set()
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 4 and parts[3].rsplit(":", 1)[-1].isdigit():
            ports.add(int(parts[3].rsplit(":", 1)[-1]))
    return ports


class Tray:
    def __init__(self):
        self.states = {}
        self.ports = set()
        self.pending = {}  # unit -> 期望的开关
        self.guard = False
        self.items = {}
        self.icons = make_icons()
        self.icon_key = "full"

        self.ind = AppIndicator.Indicator.new(
            "history-tray",
            self.icons["full"],
            AppIndicator.IndicatorCategory.SYSTEM_SERVICES,
        )
        self.ind.set_status(AppIndicator.IndicatorStatus.ACTIVE)

        self.menu = Gtk.Menu()
        head = Gtk.MenuItem(label="问渠服务")
        head.set_sensitive(False)
        self.menu.append(head)
        self.menu.append(Gtk.SeparatorMenuItem())

        for unit, name, _ in SERVICES:
            item = Gtk.CheckMenuItem(label=name)
            item.connect("toggled", self.on_toggle, unit)
            self.menu.append(item)
            self.items[unit] = item

        self.menu.append(Gtk.SeparatorMenuItem())
        self.master = Gtk.MenuItem(label="全部开启")
        self.master.connect("activate", self.on_master)
        self.menu.append(self.master)

        self.menu.append(Gtk.SeparatorMenuItem())
        quit_item = Gtk.MenuItem(label="退出")
        quit_item.connect("activate", lambda *_: Gtk.main_quit())
        self.menu.append(quit_item)

        self.menu.connect("show", lambda *_: self.refresh())
        self.menu.show_all()
        self.ind.set_menu(self.menu)

    def status_text(self, unit):
        if unit in self.pending:
            return "启动中…" if self.pending[unit] else "停止中…"
        state = self.states.get(unit, "unknown")
        if state == "activating":
            return "启动中…"
        if state == "deactivating":
            return "停止中…"
        if state == "failed":
            return "失败"
        if state != "active":
            return "已停止"
        port = PORTS[unit]
        if port and port not in self.ports:
            return "启动中（端口未就绪）"
        if unit in DEPS and any(self.states.get(d) != "active" for d in DEPS[unit]):
            return "运行中（后端已停）"
        return "运行中"

    def refresh(self):
        try:
            self.states = read_states()
            self.ports = read_ports()
        except Exception as e:  # systemd 短暂不可用时不崩，下一轮再试
            log(f"refresh 失败: {e}")
            return False

        for unit, want_on in list(self.pending.items()):
            if (self.states.get(unit) in ("active", "activating")) == want_on:
                self.pending.pop(unit)

        self.guard = True
        for unit, name, _ in SERVICES:
            item = self.items[unit]
            item.set_label(f"{name}：{self.status_text(unit)}")
            item.set_active(self.states.get(unit) in ("active", "activating"))
        self.guard = False

        running = [u for u in UNITS if self.states.get(u) in ("active", "activating")]
        total = len(UNITS)
        if not running:
            self.master.set_label("全部开启")
        elif len(running) == total:
            self.master.set_label("全部关闭")
        else:
            self.master.set_label(f"全部关闭（{len(running)}/{total} 运行）")

        key = "full" if len(running) == total else ("part" if running else "off")
        if key != self.icon_key:
            self.icon_key = key
            self.ind.set_icon_full(self.icons[key], f"问渠服务 {len(running)}/{total} 运行")
        else:
            self.ind.set_title(f"问渠服务 {len(running)}/{total} 运行")
        return False

    def tick(self):
        self.refresh()
        return True

    def on_toggle(self, item, unit):
        if self.guard:
            return
        want_on = item.get_active()
        self.pending[unit] = want_on
        self.run_commands([("start" if want_on else "stop", unit)])

    def on_master(self, _item):
        running = [u for u in UNITS if self.states.get(u) in ("active", "activating")]
        for unit in UNITS:
            self.pending[unit] = not running
        if running:
            tunnels = [u for u in UNITS if u in DEPS]
            self.run_commands([("stop", *tunnels), ("stop", *[u for u in UNITS if u not in DEPS])])
        else:
            self.run_commands([("start", *UNITS)])

    def run_commands(self, commands):
        def run():
            for cmd in commands:
                log("systemctl --user " + " ".join(cmd))
                try:
                    r = subprocess.run(["systemctl", "--user", *cmd], capture_output=True, text=True, timeout=180)
                    if r.returncode != 0:
                        log(f"  rc={r.returncode} {r.stderr.strip()[:300]}")
                except Exception as e:
                    log(f"  异常 {e}")
            GLib.idle_add(self.refresh)

        threading.Thread(target=run, daemon=True).start()


def main():
    runtime = os.environ.get("XDG_RUNTIME_DIR") or "/tmp"
    lock = open(f"{runtime}/history-tray-{os.getuid()}.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return  # 已有实例
    tray = Tray()
    tray.refresh()
    GLib.timeout_add_seconds(3, tray.tick)
    Gtk.main()


if __name__ == "__main__":
    main()
