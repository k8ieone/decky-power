import asyncio
import fcntl
import os
import re
import shutil
import struct
import time

import decky

SKIP = ("DisplayDevice", "line_power")


def _has_ff(event: str) -> bool:
    try:
        with open(f"/sys/class/input/{event}/device/capabilities/ff") as f:
            return any(int(w, 16) for w in f.read().split())
    except (OSError, ValueError):
        return False


def _ff_events_under(base: str, max_depth: int) -> list[str]:
    found = []
    root_depth = base.rstrip("/").count("/")
    for dirpath, dirnames, _ in os.walk(base):
        if dirpath.count("/") - root_depth >= max_depth:
            dirnames[:] = []
        for d in dirnames:
            if re.fullmatch(r"event\d+", d) and _has_ff(d):
                found.append(f"/dev/input/{d}")
    return found


def _find_event(native_path: str) -> str | None:
    """Find the force-feedback input node belonging to a power supply.

    First look below the power supply's own parent. Some pads report their
    battery on a different USB interface than their gamepad (for example HID
    battery reports), so otherwise fall back to the enclosing USB device, but
    only when it holds exactly one such node.
    """
    base = os.path.realpath(f"/sys/class/power_supply/{native_path}/device")
    if not os.path.isdir(base):
        return None
    direct = _ff_events_under(base, 3)
    if direct:
        return direct[0]
    usb = base
    while usb != "/" and not os.path.exists(os.path.join(usb, "idVendor")):
        usb = os.path.dirname(usb)
    if usb == "/":
        return None
    nodes = _ff_events_under(usb, 6)
    return nodes[0] if len(nodes) == 1 else None


def _rumble(path: str, ms: int = 400) -> None:
    fd = os.open(path, os.O_RDWR)
    try:
        effect = bytearray(48)  # struct ff_effect, 64-bit layout
        struct.pack_into("<HhHHHHH", effect, 0, 0x50, -1, 0, 0, 0, ms, 0)
        struct.pack_into("<HH", effect, 16, 0xC000, 0x8000)
        fcntl.ioctl(fd, 0x40304580, effect, True)  # EVIOCSFF
        effect_id = struct.unpack_from("<h", effect, 2)[0]
        os.write(fd, struct.pack("llHHi", 0, 0, 0x15, effect_id, 1))
        time.sleep(ms / 1000 + 0.1)
        fcntl.ioctl(fd, 0x40044581, effect_id)  # EVIOCRMFF
    finally:
        os.close(fd)


class PressListener:
    """Watches pad event nodes for button presses and remembers the latest per pad."""

    def __init__(self) -> None:
        self.fds: dict[int, str] = {}
        self.last: dict[str, float] = {}
        self.waiters: list[asyncio.Future] = []

    @property
    def active(self) -> bool:
        return bool(self.fds)

    def start(self, events: list[str]) -> None:
        self.stop()
        loop = asyncio.get_running_loop()
        for path in events:
            if not re.fullmatch(r"/dev/input/event\d+", path):
                continue
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
            except OSError as e:
                decky.logger.error(f"cannot open {path}: {e}")
                continue
            self.fds[fd] = path
            loop.add_reader(fd, self._on_readable, fd)

    def stop(self) -> None:
        loop = asyncio.get_running_loop()
        for fd in list(self.fds):
            self._close(fd, loop)
        self.last.clear()

    def _close(self, fd: int, loop: asyncio.AbstractEventLoop) -> None:
        loop.remove_reader(fd)
        self.fds.pop(fd, None)
        try:
            os.close(fd)
        except OSError:
            pass

    def _on_readable(self, fd: int) -> None:
        path = self.fds.get(fd)
        if path is None:
            return
        try:
            data = os.read(fd, 24 * 64)
        except BlockingIOError:
            return
        except OSError:
            self._close(fd, asyncio.get_running_loop())
            return
        for off in range(0, len(data) - 23, 24):
            _, _, etype, code, value = struct.unpack_from("llHHi", data, off)
            # Button down, or the D-pad hat leaving centre. Sticks and triggers are ignored.
            if (etype == 1 and value == 1) or (etype == 3 and code in (16, 17) and value != 0):
                self.last[path] = time.monotonic()
                for w in self.waiters:
                    if not w.done():
                        w.set_result(path)
                self.waiters.clear()

    def recent(self, window: float) -> str | None:
        now = time.monotonic()
        fresh = [(t, p) for p, t in self.last.items() if now - t <= window]
        return max(fresh)[1] if fresh else None

    async def wait(self, timeout: float) -> str | None:
        fut = asyncio.get_running_loop().create_future()
        self.waiters.append(fut)
        try:
            return await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            return None
        finally:
            if fut in self.waiters:
                self.waiters.remove(fut)


listener = PressListener()


async def _run(*args: str) -> str:
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    out, _ = await proc.communicate()
    return out.decode(errors="replace")


def _parse(path: str, text: str) -> dict | None:
    info: dict = {"path": path, "type": "battery"}
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if not raw.startswith("    ") and ":" not in line:
            # device-type header, e.g. "mouse" / "gaming-input"
            info["type"] = line
            continue
        if ":" not in line:
            continue
        key, _, val = line.partition(":")
        key, val = key.strip(), val.strip()
        if key == "model":
            info["model"] = val
        elif key == "power supply":
            info["power_supply"] = val == "yes"
        elif key == "native-path":
            info["native_path"] = val
        elif key == "serial":
            info["serial"] = val
        elif key == "state":
            info["state"] = val
        elif key == "battery-level":
            info["level"] = val
        elif key == "percentage":
            info["percentage_ignored"] = "should be ignored" in val
            try:
                info["percentage"] = float(val.split("%")[0])
            except ValueError:
                pass
        elif key == "present":
            info["present"] = val == "yes"
    level = info.get("level", "none")
    coarse = info.pop("percentage_ignored", False) or (
        level not in ("none", "unknown") and "percentage" not in info
    )
    if coarse and level in ("none", "unknown"):
        return None
    info["coarse"] = coarse
    if info.get("power_supply") or (not coarse and "percentage" not in info):
        return None
    if info.get("present") is False:
        return None
    info.setdefault("model", path.rsplit("/", 1)[-1])
    return info


class Plugin:
    async def start_listening(self, events: list[str]) -> None:
        listener.start(events)

    async def stop_listening(self) -> None:
        listener.stop()

    async def who_pressed(self) -> str | None:
        return listener.recent(1.0)

    async def wait_for_press(self, events: list[str], timeout: int) -> str | None:
        started = not listener.active
        if started:
            listener.start(events)
        try:
            return await listener.wait(float(timeout))
        finally:
            if started:
                listener.stop()

    async def rumble(self, event: str) -> bool:
        if not re.fullmatch(r"/dev/input/event\d+", event):
            return False
        try:
            await asyncio.get_running_loop().run_in_executor(None, _rumble, event)
            return True
        except Exception as e:
            decky.logger.error(f"rumble failed on {event}: {e}")
            return False

    async def get_batteries(self) -> list[dict]:
        upower = shutil.which("upower") or "/usr/bin/upower"
        try:
            listing = await _run(upower, "-e")
            paths = [p.strip() for p in listing.splitlines()
                     if p.strip() and not any(s in p for s in SKIP)]
            texts = await asyncio.gather(*(_run(upower, "-i", p) for p in paths))
        except Exception as e:
            decky.logger.error(f"upower failed: {e}")
            return []
        result = []
        for p, t in zip(paths, texts):
            d = _parse(p, t)
            if d:
                native = d.pop("native_path", None)
                d["event"] = _find_event(native) if native else None
                result.append(d)
        return result

    async def _main(self):
        decky.logger.info("UPower Batteries loaded")

    async def _unload(self):
        listener.stop()
        decky.logger.info("UPower Batteries unloaded")
