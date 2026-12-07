import { callable, definePlugin } from "@decky/api";
import { Focusable, PanelSection, PanelSectionRow, staticClasses } from "@decky/ui";
import { useEffect, useState } from "react";
import { FaBatteryHalf } from "react-icons/fa";

interface Battery {
  path: string;
  model: string;
  type: string;
  state?: string;
  percentage?: number;
  coarse: boolean;
  level?: string;
  serial?: string;
  event?: string | null;
}

// Steam's internal EControllerType values, used to pick the toast icon.
const TOAST_CONTROLLER_TYPE: Record<string, number> = {
  default: 32,
  "Xbox 360 Wireless Controller": 31,
  "Microsoft Xbox Controller": 32,
};

const LOW_PCT = 20;
const CRITICAL_PCT = 5;

const notified = new Map<string, number>();

function severity(b: Battery): number {
  if (b.state === "charging" || b.state === "fully-charged") return 0;
  if (b.coarse) {
    if (b.level === "critical") return 2;
    if (b.level === "low") return 1;
    return 0;
  }
  if (b.percentage === undefined) return 0;
  if (b.percentage <= CRITICAL_PCT) return 2;
  if (b.percentage < LOW_PCT) return 1;
  return 0;
}

// Steam only reports real battery levels for controllers it can match by MAC
// address (e.g. DualSense over Bluetooth); the others sit at a placeholder 100%.
function trackedBySteam(b: Battery): boolean {
  const serial = (b.serial ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");
  if (!serial) return false;
  const list: any[] = (window as any).ControllerStore?.m_controllerList ?? [];
  return list.some((c) =>
    (c.vecMacAddrs ?? []).some(
      (m: any) => String(m).toLowerCase().replace(/[^0-9a-f]/g, "") === serial
    )
  );
}

function family(b: Battery): string | null {
  const m = b.model.toLowerCase();
  if (m.includes("360")) return "45e-2a1-";
  if (m.includes("xbox")) return "45e-2d1-";
  return null;
}

const steamList = (): any[] => (window as any).ControllerStore?.m_controllerList ?? [];
const upKey = (b: Battery) => b.serial ?? b.path;

// UPower device key -> Steam controller serial, learned when a pad connects.
const pairs = new Map<string, string>();
let seenUp: Set<string> | null = null;
let seenSteam: Set<string> | null = null;
let pendingUp: Battery[] = [];
let pendingSteam: string[] = [];

// Pads that appear in UPower and in Steam around the same time are paired up.
// Anything already connected when the plugin starts keeps the ordered guess.
function learnPairs(all: Battery[]) {
  const steam = steamList();
  const steamSerials = new Set<string>(steam.map((c) => String(c.strSerialNumber)));
  const ups = all.filter((b) => family(b) !== null);
  const upKeys = new Set(ups.map(upKey));

  if (seenUp === null || seenSteam === null) {
    seenUp = upKeys;
    seenSteam = steamSerials;
    return;
  }
  for (const b of ups) {
    if (!seenUp.has(upKey(b))) pendingUp.push(b);
  }
  for (const s of steamSerials) {
    if (!seenSteam.has(s) && /^45e-2/i.test(s)) pendingSteam.push(s);
  }
  seenUp = upKeys;
  seenSteam = steamSerials;

  pendingUp = pendingUp.filter((b) => upKeys.has(upKey(b)));
  pendingSteam = pendingSteam.filter((s) => steamSerials.has(s));
  for (const k of [...pairs.keys()]) {
    if (!upKeys.has(k) || !steamSerials.has(pairs.get(k)!)) pairs.delete(k);
  }

  // Pair per family when exactly one new device is waiting on each side.
  for (const fam of ["45e-2a1-", "45e-2d1-"]) {
    const u = pendingUp.filter((b) => family(b) === fam);
    const s = pendingSteam.filter((x) => x.toLowerCase().startsWith(fam));
    if (u.length === 1 && s.length === 1) {
      pairs.set(upKey(u[0]), s[0]);
      pendingUp = pendingUp.filter((b) => b !== u[0]);
      pendingSteam = pendingSteam.filter((x) => x !== s[0]);
    }
  }
}

// DualSense: matched by MAC. Xbox pads: the pairing learned on connect, or
// otherwise the vendor/product prefix in Steam's serials, matched in order.
function steamIndexFor(b: Battery, all: Battery[]): number | null {
  const list = steamList();
  const serial = (b.serial ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");
  if (serial) {
    const byMac = list.find((c) =>
      (c.vecMacAddrs ?? []).some(
        (m: any) => String(m).toLowerCase().replace(/[^0-9a-f]/g, "") === serial
      )
    );
    if (byMac) return byMac.nControllerIndex;
  }
  const paired = pairs.get(upKey(b));
  if (paired) {
    const c = list.find((x) => String(x.strSerialNumber) === paired);
    if (c) return c.nControllerIndex;
  }
  const fam = family(b);
  if (!fam) return null;
  const taken = new Set(
    all
      .filter((o) => o.path !== b.path)
      .map((o) => pairs.get(upKey(o)))
      .filter(Boolean)
  );
  const cands = list
    .filter((c) => String(c.strSerialNumber ?? "").toLowerCase().startsWith(fam))
    .filter((c) => !taken.has(String(c.strSerialNumber)))
    .sort((x, y) => x.nControllerIndex - y.nControllerIndex);
  if (cands.length === 0) return null;
  const group = all
    .filter((o) => family(o) === fam && !pairs.has(upKey(o)))
    .sort((x, y) => x.path.localeCompare(y.path));
  const pos = Math.max(0, group.findIndex((o) => o.path === b.path));
  return (cands[pos] ?? cands[0]).nControllerIndex;
}

async function identify(b: Battery, all: Battery[]) {
  if (b.event) {
    try {
      if (await rumble(b.event)) return;
    } catch (e) {
      console.error("UPower Batteries: rumble failed", e);
    }
  }
  const idx = steamIndexFor(b, all);
  if (idx === null) return;
  try {
    (window as any).SteamClient.Input.IdentifyController(idx);
  } catch (e) {
    console.error("UPower Batteries: identify failed", e);
  }
}

// UPower's device type isn't always set for gamepads (some pads report a plain
// "battery"), so a force-feedback input node counts as a controller too.
function isController(b: Battery): boolean {
  return b.type === "gaming-input" || !!b.event;
}

function checkLowBattery(batteries: Battery[]) {
  const store = (window as any).NotificationStore;
  for (const b of batteries) {
    if (!isController(b) || trackedBySteam(b)) {
      notified.delete(b.path);
      continue;
    }
    const sev = severity(b);
    const prev = notified.get(b.path) ?? 0;
    if (sev > prev) {
      const pct = sev === 2 ? CRITICAL_PCT / 100 : LOW_PCT / 100;
      const type = TOAST_CONTROLLER_TYPE[b.model] ?? TOAST_CONTROLLER_TYPE.default;
      try {
        store?.ControllerLowBatteryNotification(type, pct);
      } catch (e) {
        console.error("UPower Batteries: toast failed", e);
      }
    }
    notified.set(b.path, sev);
  }
}

const LEVELS: Record<string, string> = {
  critical: "Critical",
  low: "Low",
  normal: "Normal",
  high: "High",
  full: "Full",
};

const getBatteries = callable<[], Battery[]>("get_batteries");
const rumble = callable<[string], boolean>("rumble");
const startListening = callable<[string[]], void>("start_listening");
const stopListening = callable<[], void>("stop_listening");
const whoPressed = callable<[], string | null>("who_pressed");
const waitForPress = callable<[string[], number], string | null>("wait_for_press");

function formatLevel(b: Battery): string {
  const state = b.state === "charging" ? " ⚡" : "";
  if (b.coarse) {
    const label = LEVELS[b.level ?? ""] ?? b.level;
    const hint = b.percentage !== undefined ? ` (~${Math.round(b.percentage)}%)` : "";
    return `${label}${hint}${state}`;
  }
  return `${b.percentage !== undefined ? `${Math.round(b.percentage)}%` : ""}${state}`;
}

// Three glow pulses, then a fade back to the normal row. Two identical copies
// let a repeat match restart the animation by switching its name.
const AURA_MS = 6000;
const AURA_CSS = `
@keyframes upower-aura-a {
  0%   { box-shadow: 0 0 6px 1px rgba(26, 159, 255, 0.45); background-color: rgba(26, 159, 255, 0.28); border-left-color: #1a9fff; }
  12.5% { box-shadow: 0 0 16px 3px rgba(26, 159, 255, 0.85); background-color: rgba(26, 159, 255, 0.4); border-left-color: #1a9fff; }
  25%  { box-shadow: 0 0 6px 1px rgba(26, 159, 255, 0.45); background-color: rgba(26, 159, 255, 0.28); border-left-color: #1a9fff; }
  37.5% { box-shadow: 0 0 16px 3px rgba(26, 159, 255, 0.85); background-color: rgba(26, 159, 255, 0.4); border-left-color: #1a9fff; }
  50%  { box-shadow: 0 0 6px 1px rgba(26, 159, 255, 0.45); background-color: rgba(26, 159, 255, 0.28); border-left-color: #1a9fff; }
  62.5% { box-shadow: 0 0 16px 3px rgba(26, 159, 255, 0.85); background-color: rgba(26, 159, 255, 0.4); border-left-color: #1a9fff; }
  75%  { box-shadow: 0 0 6px 1px rgba(26, 159, 255, 0.45); background-color: rgba(26, 159, 255, 0.28); border-left-color: #1a9fff; }
  100% { box-shadow: 0 0 0 0 rgba(26, 159, 255, 0); background-color: rgba(255, 255, 255, 0.06); border-left-color: transparent; }
}
@keyframes upower-aura-b {
  0%   { box-shadow: 0 0 6px 1px rgba(26, 159, 255, 0.45); background-color: rgba(26, 159, 255, 0.28); border-left-color: #1a9fff; }
  12.5% { box-shadow: 0 0 16px 3px rgba(26, 159, 255, 0.85); background-color: rgba(26, 159, 255, 0.4); border-left-color: #1a9fff; }
  25%  { box-shadow: 0 0 6px 1px rgba(26, 159, 255, 0.45); background-color: rgba(26, 159, 255, 0.28); border-left-color: #1a9fff; }
  37.5% { box-shadow: 0 0 16px 3px rgba(26, 159, 255, 0.85); background-color: rgba(26, 159, 255, 0.4); border-left-color: #1a9fff; }
  50%  { box-shadow: 0 0 6px 1px rgba(26, 159, 255, 0.45); background-color: rgba(26, 159, 255, 0.28); border-left-color: #1a9fff; }
  62.5% { box-shadow: 0 0 16px 3px rgba(26, 159, 255, 0.85); background-color: rgba(26, 159, 255, 0.4); border-left-color: #1a9fff; }
  75%  { box-shadow: 0 0 6px 1px rgba(26, 159, 255, 0.45); background-color: rgba(26, 159, 255, 0.28); border-left-color: #1a9fff; }
  100% { box-shadow: 0 0 0 0 rgba(26, 159, 255, 0); background-color: rgba(255, 255, 255, 0.06); border-left-color: transparent; }
}
`;

function DeviceRow({
  battery,
  matched,
  onSelect,
}: {
  battery: Battery;
  matched: number | null;
  onSelect?: () => void;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <Focusable
      onActivate={onSelect}
      onGamepadFocus={() => setFocused(true)}
      onGamepadBlur={() => setFocused(false)}
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        width: "100%",
        boxSizing: "border-box",
        padding: "8px 12px",
        marginBottom: "4px",
        borderRadius: "4px",
        background: focused ? "rgba(255, 255, 255, 0.22)" : "rgba(255, 255, 255, 0.06)",
        animation:
          matched !== null
            ? `upower-aura-${matched % 2 ? "a" : "b"} ${AURA_MS}ms ease-in-out 1 both`
            : "none",
        outline: focused ? "2px solid rgba(255, 255, 255, 0.8)" : "2px solid transparent",
        borderLeft: "4px solid transparent",
        transition: "background 0.1s, outline-color 0.1s",
      }}
    >
      <span>{battery.model}</span>
      <span
        style={{
          marginLeft: "12px",
          textAlign: "right",
          whiteSpace: "nowrap",
          flexShrink: 0,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {formatLevel(battery)}
      </span>
    </Focusable>
  );
}

function FindMyControllerButton({
  events,
  onFound,
}: {
  events: string[];
  onFound: (event: string) => void;
}) {
  const [focused, setFocused] = useState(false);
  const [waiting, setWaiting] = useState(false);

  // The listener only runs while this button has focus, so presses made to
  // navigate the rest of the list never count.
  const start = () => {
    setFocused(true);
    startListening(events).catch((e) => console.error("UPower Batteries:", e));
  };
  const stop = () => {
    setFocused(false);
    stopListening().catch((e) => console.error("UPower Batteries:", e));
  };
  useEffect(() => () => void stopListening().catch(() => {}), []);

  const activate = async () => {
    if (waiting) return;
    try {
      let found = await whoPressed();
      if (!found) {
        setWaiting(true);
        found = await waitForPress(events, 10);
      }
      if (found) onFound(found);
    } catch (e) {
      console.error("UPower Batteries:", e);
    } finally {
      setWaiting(false);
    }
  };

  return (
    <Focusable
      onActivate={activate}
      onGamepadFocus={start}
      onGamepadBlur={stop}
      style={{
        padding: "10px 12px",
        marginBottom: "8px",
        borderRadius: "4px",
        textAlign: "center",
        background: focused ? "rgba(255, 255, 255, 0.22)" : "rgba(255, 255, 255, 0.1)",
        outline: focused ? "2px solid rgba(255, 255, 255, 0.8)" : "2px solid transparent",
      }}
    >
      {waiting ? "Press any button on your controller…" : "The one I'm holding"}
    </Focusable>
  );
}

function Content() {
  const [batteries, setBatteries] = useState<Battery[] | null>(null);
  const [matched, setMatched] = useState<{ event: string; n: number } | null>(null);

  useEffect(() => {
    if (!matched) return;
    const id = setTimeout(() => setMatched(null), AURA_MS + 200);
    return () => clearTimeout(id);
  }, [matched]);

  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      try {
        const b = await getBatteries();
        if (alive) setBatteries(b);
      } catch (e) {
        console.error("UPower Batteries:", e);
      }
    };
    refresh();
    const id = setInterval(refresh, 10000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const controllers = batteries?.filter(isController) ?? [];
  const others = batteries?.filter((b) => !isController(b)) ?? [];

  return (
    <>
      <style>{AURA_CSS}</style>
      <PanelSection title="Controllers">
        {batteries === null && <PanelSectionRow>Loading…</PanelSectionRow>}
        {batteries !== null && controllers.length === 0 && (
          <PanelSectionRow>No controllers found</PanelSectionRow>
        )}
        {controllers.some((b) => b.event) && (
          <PanelSectionRow>
            <FindMyControllerButton
              events={controllers.flatMap((b) => (b.event ? [b.event] : []))}
              onFound={(event) => {
                setMatched((m) => ({ event, n: (m?.n ?? 0) + 1 }));
                const hit = controllers.find((b) => b.event === event);
                if (hit && batteries) identify(hit, batteries);
              }}
            />
          </PanelSectionRow>
        )}
        {controllers.map((b) => (
          <PanelSectionRow key={b.path}>
            <DeviceRow
              battery={b}
              matched={b.event && b.event === matched?.event ? matched.n : null}
              onSelect={() => batteries && identify(b, batteries)}
            />
          </PanelSectionRow>
        ))}
        {controllers.length > 0 && (
          <PanelSectionRow>
            <div style={{ fontSize: "12px", opacity: 0.6 }}>
              Select a controller to make it rumble briefly.
            </div>
          </PanelSectionRow>
        )}
      </PanelSection>
      {others.length > 0 && (
        <PanelSection title="Other devices">
          {others.map((b) => (
            <PanelSectionRow key={b.path}>
              <DeviceRow battery={b} matched={null} />
            </PanelSectionRow>
          ))}
        </PanelSection>
      )}
    </>
  );
}

export default definePlugin(() => {
  const poll = async () => {
    try {
      const all = await getBatteries();
      learnPairs(all);
      checkLowBattery(all);
    } catch (e) {
      console.error("UPower Batteries:", e);
    }
  };
  poll();
  const id = setInterval(poll, 5000);

  return {
    name: "UPower Batteries",
    titleView: <div className={staticClasses.Title}>UPower Batteries</div>,
    content: <Content />,
    icon: <FaBatteryHalf />,
    onDismount() {
      clearInterval(id);
    },
  };
});
