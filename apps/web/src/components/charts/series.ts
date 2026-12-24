/**
 * Series helpers shared by the admin charts.
 *
 * The income endpoints return one row per day THAT HAD ACTIVITY,
 * newest first. A chart drawn from that raw shape would compress
 * quiet days out of existence and lie about the shape of the month,
 * so every series is first normalised onto a full calendar window:
 * missing days become explicit zeros.
 */

export interface DayPoint {
  /** ISO day key, "2026-10-07" (UTC — the ledger's day boundary). */
  key: string;
  /** Short display label, "7 Oct". */
  label: string;
  value: number;
}

/** Round a max up to a 1/2/5 × 10^n ceiling so grid labels stay human. */
export function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / pow;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return nice * pow;
}

/** Catmull-Rom → cubic Bézier smoothing through the points. */
export function smoothPath(pts: { x: number; y: number }[]): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

/** The UTC day key the ledger's date_trunc('day', ...) produces. */
export function dayKey(iso: string): string {
  return iso.slice(0, 10);
}

export function dayLabel(key: string): string {
  const d = new Date(`${key}T00:00:00Z`);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

/**
 * Expand a sparse {dayKey -> value} map onto the trailing `days`
 * calendar window, oldest first, zero-filling days with no rows.
 */
export function fillWindow(values: Map<string, number>, days: number): DayPoint[] {
  const out: DayPoint[] = [];
  const today = new Date();
  const start = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(start - i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    out.push({ key, label: dayLabel(key), value: values.get(key) ?? 0 });
  }
  return out;
}

/** Roll a daily series up into calendar weeks (weeks start Monday, UTC). */
export function rollUpWeeks(points: DayPoint[]): DayPoint[] {
  const weeks = new Map<string, { label: string; value: number }>();
  for (const p of points) {
    const d = new Date(`${p.key}T00:00:00Z`);
    const dow = (d.getUTCDay() + 6) % 7; // 0 = Monday
    const monday = new Date(d.getTime() - dow * 86_400_000);
    const key = monday.toISOString().slice(0, 10);
    const cur = weeks.get(key) ?? { label: `w/c ${dayLabel(key)}`, value: 0 };
    cur.value += p.value;
    weeks.set(key, cur);
  }
  return [...weeks.entries()].map(([key, v]) => ({ key, label: v.label, value: v.value }));
}
