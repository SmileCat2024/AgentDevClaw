import React, { useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowRight } from "lucide-react";
import type {
  DiagramNode,
  ProgressNode,
  StatNode,
  StatusNode,
  Scalar,
} from "../../core/schema";
import { resolveIcon } from "../icons";

/** Grouping starts at five digits so a year (2014) never becomes "2 014".
 * Small values keep significant digits: rounding 0.001 to 0 turns a real
 * metric into a fake zero. */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  if (magnitude > 0 && magnitude < 1e-4) return value.toExponential(2);
  if (magnitude > 0 && magnitude < 0.01)
    return value.toLocaleString("en-US", {
      maximumSignificantDigits: 3,
    });
  return value.toLocaleString("en-US", {
    maximumFractionDigits: 2,
    useGrouping: magnitude >= 10000,
  });
}

export function formatValue(value: Scalar): string {
  if (typeof value === "number") return formatNumber(value);
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value ?? "");
}

/** One number the reader should remember, with an optional change. */
export function Stat({
  node,
  value,
  delta,
}: {
  node: StatNode;
  value: Scalar;
  delta?: Scalar;
}) {
  const Icon = node.icon ? resolveIcon(node.icon) : undefined;
  const numeric = typeof delta === "number" ? delta : undefined;
  const tone =
    node.tone ??
    (numeric === undefined
      ? "accent"
      : numeric > 0
        ? "success"
        : numeric < 0
          ? "danger"
          : "muted");
  const deltaText =
    numeric === undefined
      ? delta === null || delta === undefined || delta === ""
        ? ""
        : String(delta)
      : `${numeric > 0 ? "+" : numeric < 0 ? "−" : ""}${Math.abs(numeric).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
  return (
    <article className="ru-stat" data-tone={tone}>
      <header>
        {Icon && (
          <span className="ru-stat-icon" aria-hidden="true">
            <Icon size={16} strokeWidth={1.8} />
          </span>
        )}
        <span className="ru-stat-label">{node.label}</span>
      </header>
      <p className="ru-stat-value">{formatValue(value)}</p>
      {(deltaText || node.deltaLabel) && (
        <p className="ru-stat-delta">
          {deltaText && <span data-tone={tone}>{deltaText}</span>}
          {node.deltaLabel && <span>{node.deltaLabel}</span>}
        </p>
      )}
      {node.hint && <p className="ru-stat-hint">{node.hint}</p>}
    </article>
  );
}

export function Progress({
  node,
  value,
}: {
  node: ProgressNode;
  value: Scalar;
}) {
  const max = node.max ?? 100;
  const raw = typeof value === "number" && Number.isFinite(value) ? value : 0;
  const clamped = Math.min(max, Math.max(0, raw));
  const percent = Math.round((clamped / max) * 100);
  return (
    <div className="ru-progress" data-tone={node.tone ?? "accent"}>
      {(node.label || node.showValue !== false) && (
        <p className="ru-progress-head">
          <span>{node.label}</span>
          {node.showValue !== false && <output>{percent}%</output>}
        </p>
      )}
      <div
        className="ru-progress-track"
        role="progressbar"
        aria-label={node.label ?? "Progress"}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={clamped}
        aria-valuetext={`${percent}%`}
      >
        <span style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

export function Status({ node }: { node: StatusNode }) {
  return (
    <span className="ru-status-pill" data-tone={node.tone ?? "muted"}>
      <i aria-hidden="true" />
      {node.label}
    </span>
  );
}

/** Ordered flow. A real graph editor is out of scope; this covers processes and architectures.
 * Horizontal renders cards joined by labelled arrows; vertical is a step sequence and
 * renders as a timeline. In both, a step's connector is the transition that leads to it,
 * so it is drawn before the step it names. */
type MeasuredStep = { index: number; card: number; full: number };
type RowPlan = {
  steps: MeasuredStep[];
  /** Space before the first card, so the row starts under the row above. */
  inset: number;
  reverse: boolean;
  /** Centre of the last card in the row above: where the turn lands. */
  turnFrom: number | null;
};

/** Splits the steps into lines the way a wrapping flex line would, then offsets
 *  each line so its first card sits under the previous line's last card. That
 *  makes the turn between lines one straight vertical connector. */
function planRows(steps: MeasuredStep[], width: number): RowPlan[] {
  const lines: MeasuredStep[][] = [];
  let line: MeasuredStep[] = [];
  let used = 0;
  for (const step of steps) {
    const need = line.length ? step.full : step.card;
    if (line.length && used + need > width + 0.5) {
      lines.push(line);
      line = [];
      used = 0;
    }
    used += line.length ? step.full : step.card;
    line.push(step);
  }
  if (line.length) lines.push(line);

  let turnFrom: number | null = null;
  let reverse = false;
  return lines.map((stepsInLine) => {
    const first = stepsInLine[0].card;
    const last = stepsInLine[stepsInLine.length - 1].card;
    const lineWidth = stepsInLine.reduce(
      (sum, step, position) => sum + (position ? step.full : step.card),
      0,
    );
    const inset =
      turnFrom === null
        ? 0
        : Math.max(
            0,
            reverse ? width - (turnFrom + first / 2) : turnFrom - first / 2,
          );
    const start = reverse ? width - inset : inset;
    const end = reverse ? start - lineWidth : start + lineWidth;
    const plan = { steps: stepsInLine, inset, reverse, turnFrom };
    turnFrom = reverse ? end + last / 2 : end - last / 2;
    reverse = !reverse;
    return plan;
  });
}

function FlowCard({ step, index }: { step: DiagramNode["steps"][number]; index: number }) {
  return (
    <div className="ru-diagram-card">
      <span className="ru-diagram-index">{index + 1}</span>
      <strong>{step.label}</strong>
      {step.detail && <span>{step.detail}</span>}
    </div>
  );
}

/** Horizontal flow. Card widths follow their text, so line membership comes
 *  from measuring a hidden copy the browser wraps at the real width; the
 *  visible copy is then laid out as a serpentine: odd lines run right to left,
 *  and the turn drops from the end of one line onto the start of the next. */
function HorizontalFlow({ node }: { node: DiagramNode }) {
  const measureRef = useRef<HTMLDivElement>(null);
  const [plan, setPlan] = useState<{ rows: RowPlan[]; width: number } | null>(
    null,
  );

  useLayoutEffect(() => {
    const container = measureRef.current;
    if (!container) return;
    const measure = () => {
      // Claw scales the chat body with CSS zoom. Rect values come back zoomed,
      // while computed margins and the padding set from this plan are in
      // layout pixels, so every rect is divided by the zoom factor first.
      const scale = container.clientWidth
        ? container.getBoundingClientRect().width / container.clientWidth
        : 1;
      const width = container.clientWidth;
      const steps: MeasuredStep[] = Array.from(
        container.querySelectorAll<HTMLElement>(":scope > .ru-diagram-item"),
      ).map((item, index) => {
        // A depth indent takes horizontal room too, so it counts as width.
        const indent = parseFloat(getComputedStyle(item).marginLeft);
        const card =
          item
            .querySelector(".ru-diagram-card")
            ?.getBoundingClientRect().width ?? 0;
        return {
          index,
          full: item.getBoundingClientRect().width / scale + indent,
          card: card / scale + indent,
        };
      });
      setPlan({ rows: planRows(steps, width), width });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [node]);

  const stepAt = (item: MeasuredStep) => node.steps[item.index];
  return (
    <>
      <div className="ru-diagram-measure" ref={measureRef} aria-hidden="true">
        {node.steps.map((step, index) => (
          <div
            key={step.id}
            className="ru-diagram-item"
            data-depth={step.depth ?? 0}
            data-tone={step.tone ?? "default"}
          >
            {index > 0 && (
              <span className="ru-diagram-link">
                {step.connector && <em>{step.connector}</em>}
                <ArrowRight size={15} aria-hidden="true" />
              </span>
            )}
            <FlowCard step={step} index={index} />
          </div>
        ))}
      </div>
      {plan && (
        <div className="ru-diagram-rows" role="list">
          {plan.rows.map((row, position) => (
            <React.Fragment key={position}>
              {position > 0 && row.turnFrom !== null && (
                <div
                  className="ru-diagram-turn"
                  role="presentation"
                  data-side={
                    row.turnFrom > plan.width / 2 ? "left" : "right"
                  }
                  style={
                    { "--ru-turn-x": `${row.turnFrom}px` } as React.CSSProperties
                  }
                >
                  <ArrowDown size={15} aria-hidden="true" />
                  {stepAt(row.steps[0]).connector && (
                    <em>{stepAt(row.steps[0]).connector}</em>
                  )}
                </div>
              )}
              <div
                className="ru-diagram-row"
                role="presentation"
                data-reverse={row.reverse ? "true" : undefined}
                style={
                  row.reverse
                    ? { paddingRight: row.inset }
                    : { paddingLeft: row.inset }
                }
              >
                {row.steps.map((item, column) => {
                  const step = stepAt(item);
                  return (
                    <div
                      key={step.id}
                      className="ru-diagram-item"
                      role="listitem"
                      data-depth={step.depth ?? 0}
                      data-tone={step.tone ?? "default"}
                    >
                      {column > 0 && (
                        <span className="ru-diagram-link">
                          {row.reverse ? (
                            <>
                              <ArrowLeft size={15} aria-hidden="true" />
                              {step.connector && <em>{step.connector}</em>}
                            </>
                          ) : (
                            <>
                              {step.connector && <em>{step.connector}</em>}
                              <ArrowRight size={15} aria-hidden="true" />
                            </>
                          )}
                        </span>
                      )}
                      <FlowCard step={step} index={item.index} />
                    </div>
                  );
                })}
              </div>
            </React.Fragment>
          ))}
        </div>
      )}
    </>
  );
}

export function Diagram({
  node,
  caption,
}: {
  node: DiagramNode;
  caption?: string;
}) {
  const direction = node.direction ?? "horizontal";
  const vertical = direction === "vertical";
  return (
    <figure className="ru-diagram" data-direction={direction}>
      {vertical ? (
        <ol>
          {node.steps.map((step, index) => (
            <li
              key={step.id}
              data-depth={step.depth ?? 0}
              data-tone={step.tone ?? "default"}
            >
              {index > 0 && (
                <div className="ru-step-edge">
                  {step.connector && <em>{step.connector}</em>}
                  <ArrowDown size={12} aria-hidden="true" />
                </div>
              )}
              <div className="ru-step-row">
                <span className="ru-step-index">{index + 1}</span>
                <div className="ru-step-body">
                  <strong>{step.label}</strong>
                  {step.detail && (
                    <span className="ru-step-detail">{step.detail}</span>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <HorizontalFlow node={node} />
      )}
      {(caption ?? node.caption) && (
        <figcaption>{caption ?? node.caption}</figcaption>
      )}
    </figure>
  );
}
