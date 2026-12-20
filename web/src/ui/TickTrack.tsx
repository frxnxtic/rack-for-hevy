import type { ComponentChildren } from "preact";

type Props = {
  /** 0..1 share of the 60 ticks lit in the accent. */
  progress: number;
  size?: number;
  /** Index of a single tick drawn longer, e.g. the "new weight" marker. */
  marker?: number | null;
  spinning?: boolean;
  label?: string;
  children?: ComponentChildren;
};

/** The chronograph track: 60 ticks around a dial, every fifth one longer. */
export function TickTrack({ progress, size = 220, marker = null, spinning = false, label, children }: Props) {
  const lit = Math.round(Math.max(0, Math.min(1, progress)) * 60);
  const ticks = [];
  for (let i = 0; i < 60; i++) {
    const major = i % 5 === 0;
    const isMarker = marker === i;
    const len = isMarker ? 15 : major ? 9 : 5.5;
    const angle = (i / 60) * Math.PI * 2 - Math.PI / 2;
    const r1 = 48 - len;
    const x1 = 50 + Math.cos(angle) * r1;
    const y1 = 50 + Math.sin(angle) * r1;
    const x2 = 50 + Math.cos(angle) * 48;
    const y2 = 50 + Math.sin(angle) * 48;
    const on = i < lit || isMarker;
    ticks.push(
      <line
        key={i}
        x1={x1.toFixed(2)} y1={y1.toFixed(2)} x2={x2.toFixed(2)} y2={y2.toFixed(2)}
        stroke={on ? "var(--accent)" : major ? "#4a4a48" : "#2a2a29"}
        stroke-width={isMarker ? 1.8 : major ? 1.3 : 0.9}
        stroke-linecap="round"
        style={{ transition: `stroke 260ms var(--ease) ${spinning ? 0 : i * 6}ms` }}
      />,
    );
  }
  return (
    <div class="track" style={{ width: size, height: size }} role={label ? "img" : undefined} aria-label={label}>
      <svg viewBox="0 0 100 100" width={size} height={size} class={spinning ? "track-spin" : undefined} aria-hidden="true">
        {ticks}
      </svg>
      {children && <div class="track-center">{children}</div>}
    </div>
  );
}
