import { callable, definePlugin } from "@decky/api";
import { PanelSection, PanelSectionRow, staticClasses } from "@decky/ui";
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

function checkLowBattery(batteries: Battery[]) {
  const store = (window as any).NotificationStore;
  for (const b of batteries) {
    if (b.type !== "gaming-input" || trackedBySteam(b)) {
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

function Content() {
  const [batteries, setBatteries] = useState<Battery[] | null>(null);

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

  return (
    <PanelSection title="Devices">
      {batteries === null && <PanelSectionRow>Loading…</PanelSectionRow>}
      {batteries?.length === 0 && (
        <PanelSectionRow>No device batteries found</PanelSectionRow>
      )}
      {batteries?.map((b) => (
        <PanelSectionRow key={b.path}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              width: "100%",
              boxSizing: "border-box",
              padding: "8px 12px",
              marginBottom: "4px",
              borderRadius: "4px",
              background: "rgba(255, 255, 255, 0.06)",
            }}
          >
            <span>{b.model}</span>
            <span
              style={{
                marginLeft: "12px",
                textAlign: "right",
                whiteSpace: "nowrap",
                flexShrink: 0,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {b.coarse
                ? `${LEVELS[b.level ?? ""] ?? b.level}${
                    b.percentage !== undefined ? ` (~${Math.round(b.percentage)}%)` : ""
                  }`
                : b.percentage !== undefined
                  ? `${Math.round(b.percentage)}%`
                  : ""}
              {b.state === "charging" ? " ⚡" : ""}
            </span>
          </div>
        </PanelSectionRow>
      ))}
    </PanelSection>
  );
}

export default definePlugin(() => {
  const poll = async () => {
    try {
      checkLowBattery(await getBatteries());
    } catch (e) {
      console.error("UPower Batteries:", e);
    }
  };
  poll();
  const id = setInterval(poll, 30000);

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
