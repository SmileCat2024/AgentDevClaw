import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  LIMITS,
  type InputNode,
  type Scalar,
  type SelectNode,
} from "../../core/schema";

const NUMBER_LIMIT = "1,000,000,000,000";

/** Same chevron as ClawSelect, so the two controls read as one family. */
function SelectChevron() {
  return (
    <svg
      className="claw-select-chevron"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

/**
 * Claw's select (ClawSelect), rebuilt in React under the same class names.
 * The trigger lives in the shadow tree and takes the recipe copied into
 * claw-theme.css; the panel is portalled to document.body so it takes Claw's
 * own `.claw-select-panel` rules, including scroll and colour variants.
 */
export function SelectField({
  node,
  value,
  onCommit,
}: {
  node: SelectNode;
  value: Scalar | undefined;
  onCommit: (value: Scalar) => void;
}) {
  const labelId = useId();
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<{
    left: number;
    top: number;
    minWidth: number;
  } | null>(null);
  const selectedIndex = node.options.findIndex(
    (option) => option.value === value,
  );
  const selectedLabel = node.options[selectedIndex]?.label ?? "";

  // Position before paint, deciding the direction the way ClawSelect does.
  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const panelHeight = panelRef.current?.offsetHeight ?? 0;
    const spaceBelow = window.innerHeight - rect.bottom;
    setPlacement({
      left: rect.left,
      minWidth: Math.max(rect.width, 180),
      top:
        panelHeight > spaceBelow && rect.top > spaceBelow
          ? rect.top - panelHeight - 4
          : rect.bottom + 4,
    });
  }, [open]);

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onDocumentClick = (event: MouseEvent) => {
      // Clicks inside the shadow tree are retargeted to the host, so only
      // the composed path can tell "inside" from "outside".
      const path = event.composedPath();
      if (
        path.includes(triggerRef.current as EventTarget) ||
        path.includes(panelRef.current as EventTarget)
      ) {
        return;
      }
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      close();
      triggerRef.current?.focus();
    };
    const onScroll = (event: Event) => {
      if (panelRef.current?.contains(event.target as Node)) return;
      close();
    };
    // Registered after the opening click, which must not close the panel.
    const timer = window.setTimeout(() => {
      document.addEventListener("click", onDocumentClick);
      document.addEventListener("keydown", onKeyDown);
      document.addEventListener("scroll", onScroll, true);
      window.addEventListener("resize", close);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("click", onDocumentClick);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open, close]);

  const choose = (option: Scalar) => {
    onCommit(option);
    close();
    triggerRef.current?.focus();
  };

  return (
    <div className="ru-field">
      <span id={labelId}>{node.label}</span>
      <div className={`claw-select${open ? " open" : ""}`}>
        <button
          ref={triggerRef}
          type="button"
          className="claw-select-trigger"
          aria-labelledby={`${labelId} ${labelId}-value`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={() => setOpen((current) => !current)}
        >
          <span className="claw-select-label" id={`${labelId}-value`}>
            {selectedLabel}
          </span>
          <SelectChevron />
        </button>
      </div>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            id={listId}
            className="claw-select-panel visible"
            role="listbox"
            aria-labelledby={labelId}
            style={{
              left: placement?.left,
              top: placement?.top,
              minWidth: placement?.minWidth,
            }}
          >
            <div className="claw-select-panel-inner">
              {node.options.map((option, index) => (
                <div
                  key={index}
                  role="option"
                  aria-selected={index === selectedIndex}
                  className={`claw-select-item${
                    index === selectedIndex ? " active" : ""
                  }`}
                  onClick={() => choose(option.value)}
                >
                  {option.label}
                </div>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

/**
 * A text, number or date field backed by one state key. Numbers are validated
 * before they reach shared state: the evaluator refuses salaries/limits beyond
 * ±1e12 and strings longer than the document budget, so a field that accepted
 * them would break every neighbouring block instead of itself.
 */
export function InputField({
  node,
  value,
  onCommit,
}: {
  node: InputNode;
  value: Scalar | undefined;
  onCommit: (value: Scalar) => void;
}) {
  const errorId = useId();
  const inputType = node.inputType ?? "text";
  const [draft, setDraft] = useState(() => String(value ?? ""));
  const [error, setError] = useState("");
  const focused = useRef(false);

  // Another control, an action or a reset may change the key while this field
  // is idle. Do not overwrite what the reader is still typing.
  useEffect(() => {
    if (!focused.current) setDraft(String(value ?? ""));
  }, [value]);

  if (inputType !== "number") {
    return (
      <label className="ru-field">
        <span>{node.label}</span>
        <input
          aria-label={node.label ?? node.stateKey}
          type={inputType}
          value={String(value ?? "")}
          placeholder={node.placeholder}
          maxLength={inputType === "text" ? LIMITS.string : undefined}
          onChange={(event) =>
            onCommit(
              inputType === "text"
                ? event.target.value.slice(0, LIMITS.string)
                : event.target.value,
            )
          }
        />
      </label>
    );
  }

  const commit = (raw: string) => {
    // type="number" gives an empty string for partial input such as "-".
    if (raw === "" || raw === "-") {
      setDraft(raw);
      setError("");
      onCommit(0);
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || Math.abs(parsed) > 1e12) {
      setDraft(raw);
      setError(`Enter a number between -${NUMBER_LIMIT} and ${NUMBER_LIMIT}.`);
      return;
    }
    setDraft(raw);
    setError("");
    onCommit(parsed);
  };

  return (
    <label className="ru-field">
      <span>{node.label}</span>
      <input
        aria-label={node.label ?? node.stateKey}
        type="number"
        value={draft}
        placeholder={node.placeholder}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onFocus={() => {
          focused.current = true;
        }}
        onBlur={() => {
          focused.current = false;
        }}
        onChange={(event) => commit(event.target.value)}
      />
      {error && (
        <small id={errorId} className="ru-field-error" role="alert">
          {error}
        </small>
      )}
    </label>
  );
}
