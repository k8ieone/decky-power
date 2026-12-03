import asyncio
import shutil

import decky

SKIP = ("DisplayDevice", "line_power")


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
                result.append(d)
        return result

    async def _main(self):
        decky.logger.info("UPower Batteries loaded")

    async def _unload(self):
        decky.logger.info("UPower Batteries unloaded")
