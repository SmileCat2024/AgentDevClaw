import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Search } from "lucide-react";
import type { Scalar, TableColumn, TableNode, Tone } from "../../core/schema";
import { evaluate } from "../../core/evaluator";
import { formatNumber } from "./Metrics";

type CellTone = Exclude<Tone, "default">;
type Cell = { value: Scalar; text: string; tone?: CellTone };

function percentOf(column: TableColumn, value: Scalar): number {
  const max = column.max ?? 100;
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.round((Math.min(max, Math.max(0, numeric)) / max) * 100);
}

function display(column: TableColumn, value: Scalar): Cell {
  if (value === null || value === "")
    return { value, text: "—", tone: column.tones?.[""] };
  if (column.format === "progress")
    return { value, text: `${percentOf(column, value)}%` };
  const text =
    typeof value === "number" && column.format !== "status"
      ? formatNumber(value)
      : String(value);
  return { value, text, tone: column.tones?.[String(value)] };
}

function compare(left: Scalar, right: Scalar): number {
  const emptyLeft = left === null || left === "";
  const emptyRight = right === null || right === "";
  if (emptyLeft && emptyRight) return 0;
  if (emptyLeft) return 1;
  if (emptyRight) return -1;
  if (typeof left === "number" && typeof right === "number")
    return left - right;
  if (typeof left === "boolean" || typeof right === "boolean")
    return Number(left) - Number(right);
  return String(left).localeCompare(String(right), "en", { numeric: true });
}

/** Horizontal scroll frame. The hint is a visual affordance only: it appears
 * when content continues to the right and disappears at the end, so the last
 * column is never permanently dimmed. The scroller stays keyboard reachable. */
function TableFrame({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => {
      const overflow = element.scrollWidth - element.clientWidth > 1;
      const atEnd =
        element.scrollLeft + element.clientWidth >= element.scrollWidth - 1;
      setMore(overflow && !atEnd);
    };
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    const table = element.firstElementChild;
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    if (observer) {
      observer.observe(element);
      if (table) observer.observe(table);
    }
    return () => {
      element.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, []);
  return (
    <div className="ru-table-frame">
      <div
        className="ru-table-wrap"
        ref={scroller}
        tabIndex={0}
        aria-label={label}
      >
        {children}
      </div>
      {more && (
        <span className="ru-table-more" aria-hidden="true">
          Scroll →
        </span>
      )}
    </div>
  );
}

export function SortableTable({
  node,
  state,
}: {
  node: TableNode;
  state: Record<string, Scalar>;
}) {
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const [query, setQuery] = useState("");
  const rows = useMemo<Cell[][]>(
    () =>
      node.rows.map((row) =>
        node.columns.map((column) => {
          const expr = row[column.key];
          if (expr === undefined) return { value: null, text: "—" };
          try {
            return display(column, evaluate(expr, state));
          } catch {
            return { value: null, text: "—" };
          }
        }),
      ),
    [node, state],
  );
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase("en");
    const filtered = needle
      ? rows.filter((row) =>
          row.some((cell) =>
            cell.text.toLocaleLowerCase("en").includes(needle),
          ),
        )
      : rows;
    if (!sort) return filtered;
    const index = node.columns.findIndex((column) => column.key === sort.key);
    if (index < 0) return filtered;
    return [...filtered].sort(
      (left, right) =>
        compare(left[index]!.value, right[index]!.value) * sort.dir,
    );
  }, [rows, sort, query, node.columns]);
  const numeric = node.columns.map((column, index) =>
    column.format === "number"
      ? true
      : rows.every(
          (row) =>
            row[index] === undefined ||
            row[index]!.value === null ||
            typeof row[index]!.value === "number",
        ),
  );
  if (rows.length === 0)
    return <p className="ru-empty">{node.empty ?? "No data"}</p>;
  const caption = node.caption;
  const table = (
    <TableFrame label={caption ?? "Table"}>
      {/* The caption is rendered above the card (see title below) rather than as a
          <caption> inside the border; aria-label keeps the table's accessible name. */}
      <table aria-label={caption}>
        <thead>
          <tr>
            {node.columns.map((column, index) => {
              const active = sort?.key === column.key;
              const align =
                column.align ??
                (column.format === "status" || column.format === "progress"
                  ? "left"
                  : numeric[index]
                    ? "right"
                    : "left");
              return (
                <th
                  key={column.key}
                  scope="col"
                  data-align={align}
                  data-format={column.format ?? "text"}
                  aria-sort={
                    active
                      ? sort.dir === 1
                        ? "ascending"
                        : "descending"
                      : node.sortable
                        ? "none"
                        : undefined
                  }
                >
                  {node.sortable ? (
                    <button
                      type="button"
                      className="ru-th-button"
                      onClick={() =>
                        setSort((current) => {
                          if (current?.key !== column.key)
                            return { key: column.key, dir: 1 };
                          return current.dir === 1
                            ? { key: column.key, dir: -1 }
                            : null;
                        })
                      }
                    >
                      <span className="ru-th-label">{column.label}</span>
                      {active ? (
                        sort.dir === 1 ? (
                          <ArrowUp size={13} aria-hidden="true" />
                        ) : (
                          <ArrowDown size={13} aria-hidden="true" />
                        )
                      ) : (
                        <ArrowUpDown size={13} aria-hidden="true" />
                      )}
                    </button>
                  ) : (
                    column.label
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {visible.map((row, index) => (
            <tr key={index}>
              {node.columns.map((column, cell) => {
                const value = row[cell]!;
                const align =
                  column.align ??
                  (column.format === "status" || column.format === "progress"
                    ? "left"
                    : numeric[cell]
                      ? "right"
                      : "left");
                return (
                  <td
                    key={column.key}
                    data-align={align}
                    data-format={column.format ?? "text"}
                  >
                    {column.format === "status" ? (
                      <span
                        className="ru-status-pill"
                        data-tone={value.tone ?? "muted"}
                      >
                        <i aria-hidden="true" />
                        {value.text}
                      </span>
                    ) : column.format === "progress" ? (
                      <span
                        className="ru-table-progress"
                        data-tone={column.tone ?? "accent"}
                      >
                        <span
                          className="ru-table-bar"
                          role="progressbar"
                          aria-label={column.label}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={percentOf(column, value.value)}
                        >
                          <i
                            style={{
                              width: `${percentOf(column, value.value)}%`,
                            }}
                          />
                        </span>
                        <output>{value.text}</output>
                      </span>
                    ) : (
                      value.text
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
          {visible.length === 0 && (
            <tr>
              <td
                colSpan={node.columns.length}
                className="ru-table-none"
                role="status"
              >
                Nothing found
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </TableFrame>
  );
  const title = caption && <div className="ru-table-title">{caption}</div>;
  if (!node.filterable)
    return title ? (
      <div className="ru-table-block">
        {title}
        {table}
      </div>
    ) : (
      table
    );
  return (
    <div className="ru-table-block">
      {title}
      <div className="ru-table-toolbar">
        <label className="ru-table-filter">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            value={query}
            aria-label="Filter the table"
            placeholder={node.filterPlaceholder ?? "Filter…"}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        {query.trim() !== "" && (
          <span className="ru-table-count" role="status">
            {visible.length} of {rows.length}
          </span>
        )}
      </div>
      {table}
    </div>
  );
}
