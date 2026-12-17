/*!
MIT License

Copyright (c) 2026 kyoukisu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

// public/src/react-panels/rich-ui/index.tsx
import React14 from "../shared/react.js?v=^19.3.1";
import { createRoot } from "../shared/react-dom-client.js?v=^19.3.1";
import { flushSync } from "../shared/react-dom.js?v=^19.3.1";

// public/src/react-panels/rich-ui/core/schema.ts
var DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
function isCalendarDate(value) {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(2e3, month - 1, day));
  date.setUTCFullYear(year);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
function scalarKey(value) {
  return `${typeof value}:${JSON.stringify(value)}`;
}
function optionSet(values) {
  return [...new Set(values.map(scalarKey))].sort();
}
function sameStateDomain(left, right) {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case "boolean":
      return true;
    case "date":
      return true;
    case "number": {
      const other = right;
      return left.min === other.min && left.max === other.max && left.step === other.step;
    }
    case "option": {
      const a = optionSet(left.values);
      const b = optionSet(right.values);
      return a.length === b.length && a.every((value, i) => value === b[i]);
    }
    case "string": {
      const other = right;
      const a = left.ids ? [...left.ids].sort() : void 0;
      const b = other.ids ? [...other.ids].sort() : void 0;
      if (!a || !b) return a === b;
      return a.length === b.length && a.every((id, i) => id === b[i]);
    }
  }
}
function stateValueFits(domain, value) {
  switch (domain.kind) {
    case "boolean":
      return typeof value === "boolean";
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return false;
      if (Math.abs(value) > 1e12) return false;
      if (domain.min !== void 0 && value < domain.min) return false;
      if (domain.max !== void 0 && value > domain.max) return false;
      if (domain.step) {
        const steps = (value - (domain.min ?? 0)) / domain.step;
        if (!Number.isFinite(steps) || Math.abs(steps - Math.round(steps)) > 1e-7)
          return false;
      }
      return true;
    }
    case "option":
      return domain.values.some((option) => option === value);
    case "string":
      if (typeof value !== "string" || value.length > LIMITS.string)
        return false;
      return !domain.ids || domain.ids.includes(value);
    case "date":
      return typeof value === "string" && (value === "" || isCalendarDate(value));
  }
}
function domainOfControl(control) {
  switch (control.kind) {
    case "boolean":
      return { kind: "boolean" };
    case "option":
      return { kind: "option", values: control.values ?? [] };
    case "number":
      return {
        kind: "number",
        min: control.min,
        max: control.max,
        step: control.step
      };
    case "string":
      return control.inputType === "date" ? { kind: "date" } : { kind: "string", ids: control.ids };
  }
}
function collectStateDomains(spec) {
  const domains = /* @__PURE__ */ new Map();
  const add = (key2, domain) => {
    const previous = domains.get(key2);
    if (!previous) domains.set(key2, domain);
    else if (!sameStateDomain(previous, domain))
      throw new Error(`State key "${key2}" has conflicting control constraints`);
  };
  const walk = (nodes) => {
    for (const node of nodes) {
      switch (node.type) {
        case "input":
          add(
            node.stateKey,
            domainOfControl({
              kind: node.inputType === "number" ? "number" : "string",
              inputType: node.inputType ?? "text"
            })
          );
          break;
        case "checkbox":
        case "switch":
          add(node.stateKey, { kind: "boolean" });
          break;
        case "radio":
        case "segmented":
        case "select":
          add(node.stateKey, {
            kind: "option",
            values: node.options.map((option) => option.value)
          });
          break;
        case "slider":
          add(node.stateKey, {
            kind: "number",
            min: node.min,
            max: node.max,
            step: node.step ?? 1
          });
          break;
        case "tabs":
          add(node.stateKey, {
            kind: "string",
            ids: node.tabs.map((tab) => tab.id)
          });
          for (const tab of node.tabs) walk(tab.children);
          break;
        case "conditional":
          walk(node.children);
          if (node.elseChildren) walk(node.elseChildren);
          break;
      }
      if ("children" in node && node.type !== "conditional")
        walk(node.children);
    }
  };
  walk(spec.nodes);
  return domains;
}
var LIMITS = Object.freeze({
  depth: 48,
  values: 2e4,
  nodes: 1e3,
  expressionDepth: 24,
  expressionNodes: 256,
  string: 16384,
  array: 1e3,
  stateKeys: 128,
  evaluationSteps: 2048
});
var RichValidationError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "RichValidationError";
  }
};
var fail = (message) => {
  throw new RichValidationError(message);
};
var forbidden = /* @__PURE__ */ new Set(["__proto__", "prototype", "constructor"]);
var TONES = [
  "default",
  "muted",
  "success",
  "warning",
  "danger",
  "info",
  "accent"
];
var BRIGHT_TONES = [
  "muted",
  "success",
  "warning",
  "danger",
  "info",
  "accent"
];
var sensitive = /^(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|recovery[_-]?code)$/i;
function assertSafeKey(key2) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(key2) || forbidden.has(key2) || sensitive.test(key2))
    fail(`Unsafe key: ${key2}`);
}
function assertSafeUrl(value) {
  if (value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value))
    fail("Invalid URL");
  let url2;
  try {
    url2 = new URL(value);
  } catch {
    return fail("Invalid URL");
  }
  if (!["https:", "http:"].includes(url2.protocol) || url2.username || url2.password)
    fail("URL protocol or credentials forbidden");
}
function jsonClone(input) {
  let count = 0;
  let characters = 0;
  const seen = /* @__PURE__ */ new WeakSet();
  function visit(value, depth) {
    if (++count > LIMITS.values || depth > LIMITS.depth)
      fail("Document budget exceeded");
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) fail("Non-finite number");
      return value;
    }
    if (typeof value === "string") {
      characters += value.length;
      if (value.length > LIMITS.string || characters > 1e6)
        fail("String budget exceeded");
      return value;
    }
    if (typeof value !== "object") return fail("Only JSON values allowed");
    if (seen.has(value)) fail("Cycles or shared objects forbidden");
    seen.add(value);
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length)
        fail("Invalid array prototype or symbols");
      if (value.length > LIMITS.array) fail("Array too long");
      const descriptors = Object.getOwnPropertyDescriptors(value);
      if (Object.keys(descriptors).length !== value.length + 1)
        fail("Invalid array properties");
      return Array.from({ length: value.length }, (_, i) => {
        const d = descriptors[String(i)];
        if (!d || !("value" in d))
          return fail("Sparse arrays or accessors forbidden");
        return visit(d.value, depth + 1);
      });
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) fail("Non-plain object");
    if (Object.getOwnPropertySymbols(value).length) fail("Symbols forbidden");
    const out = /* @__PURE__ */ Object.create(null);
    for (const [key2, d] of Object.entries(
      Object.getOwnPropertyDescriptors(value)
    )) {
      if (forbidden.has(key2) || sensitive.test(key2))
        fail("Forbidden object key");
      if (!("value" in d) || !d.enumerable)
        fail("Accessors or hidden fields forbidden");
      out[key2] = visit(d.value, depth + 1);
    }
    return out;
  }
  return visit(input, 0);
}
function obj(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) fail("Expected object");
  return v;
}
function fields(v, required, optional = []) {
  for (const k of required) if (!Object.hasOwn(v, k)) fail(`Missing ${k}`);
  for (const k of Object.keys(v))
    if (![...required, ...optional].includes(k)) fail(`Unknown field: ${k}`);
}
function str(v) {
  if (typeof v !== "string") fail("Expected string");
}
function num(v, min = -1e12, max = 1e12) {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max)
    fail("Number out of bounds");
}
function scalar(v) {
  if (v !== null && !["string", "number", "boolean"].includes(typeof v))
    fail("Expected scalar");
  if (typeof v === "number") num(v);
}
function arr(v, fn) {
  if (!Array.isArray(v)) fail("Expected array");
  v.forEach(fn);
}
function choice(v, options) {
  if (typeof v !== "string" || !options.includes(v)) fail("Invalid enum value");
}
function key(v) {
  str(v);
  assertSafeKey(v);
}
function url(v) {
  str(v);
  assertSafeUrl(v);
}
function galleryImage(v) {
  if (typeof v === "string") {
    url(v);
    return;
  }
  const item = obj(v);
  fields(item, ["src", "alt"], ["caption"]);
  url(item.src);
  str(item.alt);
  if (item.caption !== void 0) str(item.caption);
}
function captionedImage(v) {
  const item = obj(v);
  fields(item, ["src", "alt"], ["caption"]);
  url(item.src);
  str(item.alt);
  if (item.caption !== void 0) str(item.caption);
}
var OP_ARITY = Object.freeze({
  add: [2, 32],
  sub: [2, 2],
  mul: [2, 32],
  div: [2, 2],
  mod: [2, 2],
  pow: [2, 2],
  min: [1, 32],
  max: [1, 32],
  abs: [1, 1],
  round: [1, 2],
  floor: [1, 1],
  ceil: [1, 1],
  eq: [2, 2],
  ne: [2, 2],
  gt: [2, 2],
  gte: [2, 2],
  lt: [2, 2],
  lte: [2, 2],
  and: [2, 32],
  or: [2, 32],
  not: [1, 1],
  concat: [1, 32],
  format: [1, 32]
});
function validateExpr(input) {
  let count = 0;
  function visit(v, depth) {
    if (++count > LIMITS.expressionNodes || depth > LIMITS.expressionDepth)
      fail("Expression budget exceeded");
    if (v === null || typeof v !== "object") {
      scalar(v);
      if (typeof v === "number") num(v);
      if (typeof v === "string" && v.length > LIMITS.string)
        fail("String too long");
      return;
    }
    const o = obj(v);
    if (Object.hasOwn(o, "state")) {
      fields(o, ["state"]);
      key(o.state);
      return;
    }
    fields(o, ["op", "args"]);
    if (typeof o.op !== "string" || !Object.hasOwn(OP_ARITY, o.op))
      fail("Unknown expression operation");
    const [min, max] = OP_ARITY[o.op];
    if (!Array.isArray(o.args) || o.args.length < min || o.args.length > max)
      fail("Wrong operation arity");
    o.args.forEach((x) => visit(x, depth + 1));
  }
  visit(jsonClone(input), 0);
}
function action(v) {
  const o = obj(v);
  switch (o.type) {
    case "set":
      fields(o, ["type", "key", "value"]);
      key(o.key);
      validateExpr(o.value);
      break;
    case "toggle":
      fields(o, ["type", "key"]);
      key(o.key);
      break;
    case "reset":
    case "close-entity":
      fields(o, ["type"]);
      break;
    case "open-entity":
      fields(o, ["type", "entityId"]);
      key(o.entityId);
      break;
    case "copy":
    case "send-message":
      fields(o, ["type", "text"]);
      validateExpr(o.text);
      break;
    case "open-url":
      fields(o, ["type", "url"]);
      url(o.url);
      break;
    default:
      fail("Unknown action");
  }
}
function parseRichSpec(input) {
  const root = obj(jsonClone(input));
  fields(root, ["version", "nodes"], ["title", "entities", "initialState"]);
  if (root.version !== 1) fail("Unsupported spec version");
  if (root.title !== void 0) str(root.title);
  const entityIds = /* @__PURE__ */ new Set();
  const refs = [];
  const nodeIds = /* @__PURE__ */ new Set();
  const stateKeys = /* @__PURE__ */ new Map();
  const controls = [];
  let nodeCount = 0;
  if (root.entities !== void 0)
    arr(root.entities, (v) => {
      const e = obj(v);
      fields(
        e,
        ["id", "kind", "title"],
        [
          "subtitle",
          "description",
          "image",
          "images",
          "facts",
          "cast",
          "sources",
          "related",
          "badge",
          "thumbShape",
          "galleryLayout"
        ]
      );
      key(e.id);
      str(e.kind);
      str(e.title);
      if (entityIds.has(e.id)) fail("Duplicate entity id");
      entityIds.add(e.id);
      for (const k of ["subtitle", "description"])
        if (e[k] !== void 0) str(e[k]);
      if (e.image !== void 0) url(e.image);
      if (e.images !== void 0) arr(e.images, galleryImage);
      if (e.facts !== void 0)
        arr(e.facts, (f) => {
          const x = obj(f);
          fields(x, ["label", "value"]);
          str(x.label);
          scalar(x.value);
        });
      if (e.cast !== void 0)
        arr(e.cast, (member) => {
          const x = obj(member);
          fields(x, ["name"], ["role", "image"]);
          str(x.name);
          if (x.role !== void 0) str(x.role);
          if (x.image !== void 0) url(x.image);
        });
      if (e.sources !== void 0)
        arr(e.sources, (f) => {
          const x = obj(f);
          fields(x, ["title", "url"]);
          str(x.title);
          url(x.url);
        });
      if (e.badge !== void 0) {
        const badge = obj(e.badge);
        fields(badge, ["label"], ["tone"]);
        str(badge.label);
        if (badge.tone !== void 0)
          choice(badge.tone, [
            "success",
            "info",
            "warning",
            "danger",
            "accent"
          ]);
      }
      if (e.thumbShape !== void 0)
        choice(e.thumbShape, ["poster", "square", "landscape"]);
      if (e.galleryLayout !== void 0)
        choice(e.galleryLayout, ["paired", "single"]);
      if (e.related !== void 0)
        arr(e.related, (r) => {
          key(r);
          refs.push(r);
        });
    });
  if (root.initialState !== void 0) {
    const state = obj(root.initialState);
    if (Object.keys(state).length > LIMITS.stateKeys)
      fail("Too many state keys");
    for (const [k, v] of Object.entries(state)) {
      assertSafeKey(k);
      scalar(v);
      stateKeys.set(k, "initial");
    }
  }
  function stateKey(v, kind) {
    key(v);
    const name = v;
    const previous = stateKeys.get(name);
    if (previous && previous !== kind && previous !== "initial")
      fail(`State key "${name}" has conflicting control types`);
    if (!previous && stateKeys.size >= LIMITS.stateKeys)
      fail("Too many state keys");
    stateKeys.set(name, kind);
  }
  function node(value) {
    if (++nodeCount > LIMITS.nodes) fail("Node budget exceeded");
    const o = obj(value);
    const optional = ["id"];
    const check = (required, extra = []) => fields(o, ["type", ...required], [...optional, ...extra]);
    if (o.id !== void 0) {
      key(o.id);
      if (nodeIds.has(o.id)) fail("Duplicate node id");
      nodeIds.add(o.id);
    }
    switch (o.type) {
      case "text":
        check(["content"], ["variant"]);
        validateExpr(o.content);
        if (o.variant !== void 0)
          choice(o.variant, ["body", "title", "subtitle", "caption"]);
        break;
      case "stack":
      case "row":
      case "grid":
      case "card":
        check(["children"], ["gap", "columns", "title"]);
        arr(o.children, node);
        if (o.gap !== void 0) num(o.gap, 0, 128);
        if (o.columns !== void 0) {
          if (o.type !== "grid" && o.type !== "row")
            fail("columns is only valid on grid and row");
          num(o.columns, 1, 12);
          if (!Number.isInteger(o.columns)) fail("Columns must be integer");
        }
        if (o.title !== void 0) str(o.title);
        break;
      case "popover":
        check(["label", "children"]);
        str(o.label);
        arr(o.children, node);
        break;
      case "tooltip":
        check(["label", "text"]);
        str(o.label);
        str(o.text);
        break;
      case "video": {
        check(["src"], ["poster", "title", "caption"]);
        url(o.src);
        if (o.poster !== void 0) url(o.poster);
        if (o.title !== void 0) str(o.title);
        if (o.caption !== void 0) str(o.caption);
        break;
      }
      case "audio": {
        check(["src"], ["title", "caption"]);
        url(o.src);
        if (o.title !== void 0) str(o.title);
        if (o.caption !== void 0) str(o.caption);
        break;
      }
      case "image-group": {
        check([], ["src", "alt", "items", "label", "presentation"]);
        str(o.alt);
        const hasSrc = o.src !== void 0;
        const hasItems = o.items !== void 0;
        if (hasSrc === hasItems)
          fail("Image group needs exactly one of src or items");
        if (hasSrc) {
          if (!Array.isArray(o.src) || o.src.length === 0)
            fail("Image group cannot be empty");
          arr(o.src, url);
        } else {
          if (!Array.isArray(o.items) || o.items.length === 0)
            fail("Image group cannot be empty");
          arr(o.items, captionedImage);
        }
        if (o.label !== void 0) str(o.label);
        if (o.presentation !== void 0)
          choice(o.presentation, ["button", "gallery"]);
        break;
      }
      case "carousel":
        check(["children"]);
        arr(o.children, node);
        break;
      case "icon":
        check(["name"], ["size", "tone"]);
        str(o.name);
        if (!/^[a-zA-Z][a-zA-Z0-9-]{0,63}$/.test(o.name)) fail("Invalid icon");
        if (o.size !== void 0) num(o.size, 8, 128);
        if (o.tone !== void 0) choice(o.tone, TONES);
        break;
      case "stat":
        check(
          ["label", "value"],
          ["delta", "deltaLabel", "hint", "tone", "icon"]
        );
        str(o.label);
        validateExpr(o.value);
        if (o.delta !== void 0) validateExpr(o.delta);
        for (const k of ["deltaLabel", "hint"])
          if (o[k] !== void 0) str(o[k]);
        if (o.tone !== void 0)
          choice(o.tone, ["success", "warning", "danger", "accent"]);
        if (o.icon !== void 0) {
          str(o.icon);
          if (!/^[a-zA-Z][a-zA-Z0-9-]{0,63}$/.test(o.icon))
            fail("Invalid stat icon");
        }
        break;
      case "progress":
        check(["value"], ["max", "label", "tone", "showValue"]);
        validateExpr(o.value);
        if (o.max !== void 0) num(o.max, Number.MIN_VALUE);
        if (o.label !== void 0) str(o.label);
        if (o.tone !== void 0)
          choice(o.tone, ["success", "warning", "danger", "info", "accent"]);
        if (o.showValue !== void 0 && typeof o.showValue !== "boolean")
          fail("Expected boolean");
        break;
      case "status":
        check(["label"], ["tone"]);
        str(o.label);
        if (o.tone !== void 0)
          choice(o.tone, [
            "muted",
            "success",
            "warning",
            "danger",
            "info",
            "accent"
          ]);
        break;
      case "diagram": {
        check(["steps"], ["direction", "caption"]);
        if (o.direction !== void 0)
          choice(o.direction, ["horizontal", "vertical"]);
        if (o.caption !== void 0) str(o.caption);
        if (!Array.isArray(o.steps) || o.steps.length === 0)
          fail("Diagram needs steps");
        if (o.steps.length > 12) fail("Too many diagram steps");
        const ids = /* @__PURE__ */ new Set();
        arr(o.steps, (value2) => {
          const step = obj(value2);
          fields(
            step,
            ["id", "label"],
            ["detail", "tone", "connector", "depth"]
          );
          key(step.id);
          str(step.label);
          if (ids.has(step.id)) fail("Duplicate diagram step");
          ids.add(step.id);
          if (step.detail !== void 0) str(step.detail);
          if (step.tone !== void 0) choice(step.tone, BRIGHT_TONES);
          if (step.connector !== void 0) str(step.connector);
          if (step.depth !== void 0) {
            num(step.depth, 0, 2);
            if (!Number.isInteger(step.depth)) fail("Depth must be integer");
          }
        });
        break;
      }
      case "layers": {
        check(["layers"], ["caption"]);
        if (o.caption !== void 0) str(o.caption);
        const walk = (value2, depth) => {
          if (!Array.isArray(value2) || value2.length === 0)
            fail("Layers need entries");
          const entries = value2;
          if (entries.length > 6) fail("Too many layers");
          arr(entries, (entry) => {
            const layer = obj(entry);
            fields(
              layer,
              ["title"],
              ["detail", "icon", "tone", "items", "layers"]
            );
            str(layer.title);
            if (layer.detail !== void 0) str(layer.detail);
            if (layer.icon !== void 0) str(layer.icon);
            if (layer.tone !== void 0) choice(layer.tone, BRIGHT_TONES);
            if (layer.items !== void 0) {
              if (!Array.isArray(layer.items) || layer.items.length === 0)
                fail("Layer items cannot be empty");
              const members = layer.items;
              if (members.length > 6) fail("Too many layer items");
              arr(members, (member) => {
                const item = obj(member);
                fields(item, ["label"], ["detail", "icon", "tone"]);
                str(item.label);
                if (item.detail !== void 0) str(item.detail);
                if (item.icon !== void 0) str(item.icon);
                if (item.tone !== void 0) choice(item.tone, BRIGHT_TONES);
              });
            }
            if (layer.layers !== void 0) {
              if (depth >= 2) fail("Layers nest too deep");
              walk(layer.layers, depth + 1);
            }
            if (layer.items !== void 0 && layer.layers !== void 0)
              fail("A layer cannot hold items and nested layers together");
          });
        };
        walk(o.layers, 0);
        break;
      }
      case "meta": {
        check(["items"]);
        if (!Array.isArray(o.items) || o.items.length === 0)
          fail("Meta strip cannot be empty");
        arr(o.items, (value2) => {
          const item = obj(value2);
          fields(item, ["text"], ["icon"]);
          str(item.text);
          if (item.icon !== void 0) {
            str(item.icon);
            if (!/^[a-zA-Z][a-zA-Z0-9-]{0,63}$/.test(item.icon))
              fail("Invalid meta icon");
          }
        });
        break;
      }
      case "entity-list": {
        check(["entityIds"], ["layout"]);
        if (!Array.isArray(o.entityIds) || o.entityIds.length === 0)
          fail("Entity list cannot be empty");
        arr(o.entityIds, (value2) => {
          key(value2);
          refs.push(value2);
        });
        if (o.layout !== void 0) choice(o.layout, ["compact", "feature"]);
        break;
      }
      case "image":
        check(["src", "alt"], ["caption"]);
        url(o.src);
        str(o.alt);
        if (o.caption !== void 0) str(o.caption);
        break;
      case "entity-ref":
        check(["entityId"]);
        key(o.entityId);
        refs.push(o.entityId);
        break;
      case "button":
        check(["label", "action"], ["variant", "disabled"]);
        str(o.label);
        action(o.action);
        if (o.action.type === "open-entity")
          refs.push(o.action.entityId);
        if (o.variant !== void 0)
          choice(o.variant, ["primary", "secondary", "ghost"]);
        if (o.disabled !== void 0) validateExpr(o.disabled);
        break;
      case "input": {
        check(["stateKey"], ["label", "placeholder", "inputType"]);
        const kind = o.inputType === "number" ? "number" : "string";
        stateKey(o.stateKey, kind);
        controls.push({
          key: o.stateKey,
          kind,
          inputType: o.inputType ?? "text"
        });
        if (o.label !== void 0) str(o.label);
        if (o.placeholder !== void 0) str(o.placeholder);
        if (o.inputType !== void 0)
          choice(o.inputType, ["text", "number", "date"]);
        break;
      }
      case "checkbox":
        check(["stateKey", "label"]);
        stateKey(o.stateKey, "boolean");
        controls.push({ key: o.stateKey, kind: "boolean" });
        str(o.label);
        break;
      case "radio":
      case "segmented":
      case "select": {
        check(["stateKey", "options"], ["label", "layout"]);
        stateKey(o.stateKey, "option");
        if (o.label !== void 0) str(o.label);
        if (o.layout !== void 0) {
          if (o.type !== "radio") fail("layout is only valid on radio");
          choice(o.layout, ["row", "column"]);
        }
        if (!Array.isArray(o.options) || o.options.length === 0)
          fail("Options cannot be empty");
        arr(o.options, (x) => {
          const p = obj(x);
          fields(p, ["label", "value"]);
          str(p.label);
          scalar(p.value);
          if (p.value === null) fail("Option value cannot be null");
        });
        controls.push({
          key: o.stateKey,
          kind: "option",
          values: o.options.map((x) => x.value)
        });
        break;
      }
      case "slider":
        check(["stateKey", "min", "max"], ["label", "step"]);
        stateKey(o.stateKey, "number");
        num(o.min);
        num(o.max);
        if (o.min >= o.max)
          fail("Invalid slider range");
        if (o.step !== void 0) num(o.step, Number.MIN_VALUE);
        controls.push({
          key: o.stateKey,
          kind: "number",
          min: o.min,
          max: o.max,
          step: o.step ?? 1
        });
        if (o.label !== void 0) str(o.label);
        break;
      case "switch":
        check(["stateKey"], ["label"]);
        stateKey(o.stateKey, "boolean");
        controls.push({ key: o.stateKey, kind: "boolean" });
        if (o.label !== void 0) str(o.label);
        break;
      case "computed":
        check(["expr"], ["label"]);
        validateExpr(o.expr);
        if (o.label !== void 0) str(o.label);
        break;
      case "conditional":
        check(["when", "children"], ["elseChildren"]);
        validateExpr(o.when);
        arr(o.children, node);
        if (o.elseChildren !== void 0) arr(o.elseChildren, node);
        break;
      case "tabs": {
        check(["stateKey", "tabs"]);
        stateKey(o.stateKey, "string");
        if (!Array.isArray(o.tabs) || o.tabs.length === 0)
          fail("Tabs cannot be empty");
        const ids = /* @__PURE__ */ new Set();
        arr(o.tabs, (t) => {
          const p = obj(t);
          fields(p, ["id", "label", "children"], ["icon"]);
          key(p.id);
          str(p.label);
          if (p.icon !== void 0) {
            str(p.icon);
            if (!/^[a-zA-Z][a-zA-Z0-9-]{0,63}$/.test(p.icon))
              fail("Invalid tab icon");
          }
          if (ids.has(p.id)) fail("Duplicate tab id");
          ids.add(p.id);
          arr(p.children, node);
        });
        controls.push({
          key: o.stateKey,
          kind: "string",
          ids: [...ids]
        });
        break;
      }
      case "table": {
        check(
          ["columns", "rows"],
          ["sortable", "filterable", "filterPlaceholder", "caption", "empty"]
        );
        const keys = /* @__PURE__ */ new Set();
        arr(o.columns, (c) => {
          const p = obj(c);
          fields(
            p,
            ["key", "label"],
            ["align", "format", "tones", "max", "tone"]
          );
          key(p.key);
          str(p.label);
          if (p.align !== void 0)
            choice(p.align, ["left", "right", "center"]);
          if (p.format !== void 0)
            choice(p.format, ["text", "number", "status", "progress"]);
          if (p.max !== void 0) {
            num(p.max, Number.MIN_VALUE);
            if (p.format !== "progress") fail("max requires format: progress");
          }
          if (p.tone !== void 0) {
            choice(p.tone, ["accent", "success", "warning", "danger", "info"]);
            if (p.format !== "progress") fail("tone requires format: progress");
          }
          if (p.tones !== void 0) {
            if (p.format !== void 0 && p.format !== "status")
              fail("tones require format: status");
            const tones = obj(p.tones);
            const entries = Object.entries(tones);
            if (entries.length === 0 || entries.length > 32)
              fail("Invalid tone map size");
            for (const [label, tone] of entries) {
              if (label.length === 0 || label.length > 64)
                fail("Invalid tone label");
              choice(tone, BRIGHT_TONES);
            }
          }
          if (keys.has(p.key)) fail("Duplicate column");
          keys.add(p.key);
        });
        arr(o.rows, (r) => {
          for (const [k, v] of Object.entries(obj(r))) {
            if (!keys.has(k)) fail("Unknown table column");
            validateExpr(v);
          }
        });
        for (const k of ["sortable", "filterable"])
          if (o[k] !== void 0 && typeof o[k] !== "boolean")
            fail("Expected boolean");
        if (o.filterPlaceholder !== void 0) {
          str(o.filterPlaceholder);
          if (o.filterable !== true) fail("filterPlaceholder needs filterable");
        }
        if (o.caption !== void 0) str(o.caption);
        if (o.empty !== void 0) str(o.empty);
        break;
      }
      case "chart": {
        check(
          ["kind"],
          [
            "data",
            "categories",
            "series",
            "points",
            "unit",
            "xUnit",
            "caption"
          ]
        );
        choice(o.kind, ["bar", "line", "area", "donut", "scatter"]);
        if (o.kind === "scatter") {
          if (o.data !== void 0 || o.series !== void 0 || o.categories !== void 0)
            fail("Scatter uses points only");
          if (!Array.isArray(o.points) || o.points.length === 0)
            fail("Scatter needs points");
          if (o.points.length > 200)
            fail("Too many scatter points");
          arr(o.points, (point) => {
            const p = obj(point);
            fields(p, ["x", "y"], ["label"]);
            num(p.x);
            num(p.y);
            if (p.label !== void 0) str(p.label);
          });
          if (o.xUnit !== void 0) str(o.xUnit);
          if (o.unit !== void 0) str(o.unit);
          if (o.caption !== void 0) str(o.caption);
          break;
        }
        if (o.points !== void 0) fail("points require kind: scatter");
        if (o.xUnit !== void 0) fail("xUnit requires kind: scatter");
        if (o.data !== void 0 && o.series !== void 0)
          fail("Chart uses data or series, not both");
        if (o.data === void 0 && o.series === void 0)
          fail("Chart needs data or series");
        if (o.categories !== void 0 && o.series === void 0)
          fail("categories require series");
        if (o.data !== void 0) {
          if (!Array.isArray(o.data) || o.data.length === 0)
            fail("Chart data cannot be empty");
          arr(o.data, (d) => {
            const p = obj(d);
            fields(p, ["label", "value"]);
            str(p.label);
            validateExpr(p.value);
          });
        }
        if (o.series !== void 0) {
          if (o.kind === "donut") fail("Donut uses data only");
          if (!Array.isArray(o.categories) || o.categories.length === 0)
            fail("Series needs categories");
          arr(o.categories, str);
          const length = o.categories.length;
          if (!Array.isArray(o.series) || o.series.length === 0)
            fail("Series cannot be empty");
          if (o.series.length > 6) fail("Too many chart series");
          arr(o.series, (s) => {
            const p = obj(s);
            fields(p, ["label", "values"]);
            str(p.label);
            if (!Array.isArray(p.values) || p.values.length !== length)
              fail("Series length must match categories");
            p.values.forEach(validateExpr);
          });
        }
        if (o.unit !== void 0) str(o.unit);
        if (o.caption !== void 0) str(o.caption);
        break;
      }
      case "callout":
        check(["content"], ["tone", "title"]);
        if (o.title !== void 0) str(o.title);
        validateExpr(o.content);
        if (o.tone !== void 0)
          choice(o.tone, ["info", "success", "warning", "error"]);
        break;
      case "divider":
        check([], ["label"]);
        if (o.label !== void 0) str(o.label);
        break;
      case "code":
        check(["code"], ["language", "title", "lineNumbers"]);
        str(o.code);
        if (o.language !== void 0) str(o.language);
        if (o.title !== void 0) str(o.title);
        if (o.lineNumbers !== void 0 && typeof o.lineNumbers !== "boolean")
          fail("Expected boolean");
        break;
      default:
        fail("Unknown node type");
    }
  }
  arr(root.nodes, node);
  const sharedDomains = /* @__PURE__ */ new Map();
  for (const control of controls) {
    const domain = domainOfControl(control);
    const previous = sharedDomains.get(control.key);
    if (!previous) sharedDomains.set(control.key, domain);
    else if (!sameStateDomain(previous, domain))
      fail(`State key "${control.key}" has conflicting control constraints`);
  }
  if (root.initialState !== void 0) {
    const state = root.initialState;
    for (const control of controls) {
      if (!Object.hasOwn(state, control.key)) continue;
      if (!stateValueFits(domainOfControl(control), state[control.key]))
        fail(`Invalid initial value for "${control.key}"`);
    }
  }
  for (const id of refs) if (!entityIds.has(id)) fail(`Unknown entity: ${id}`);
  return root;
}

// public/src/react-panels/rich-ui/ui/RichResponse.tsx
import React13, { useId as useId5, useRef as useRef7, useState as useState11 } from "../shared/react.js?v=^19.3.1";

// node_modules/lucide-react/dist/esm/createLucideIcon.mjs
import { forwardRef as forwardRef2, createElement as createElement3 } from "../shared/react.js?v=^19.3.1";

// node_modules/lucide-react/dist/esm/shared/src/utils/toKebabCase.mjs
var toKebabCase = (string) => string?.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

// node_modules/lucide-react/dist/esm/shared/src/utils/toLucideIconData.mjs
function toLucideIconData(iconName, iconNode, aliases = []) {
  if (iconNode == null) {
    throw new Error("[lucide]: iconNode is required when icon name is used");
  }
  return {
    name: toKebabCase(iconName),
    size: 24,
    node: iconNode,
    ...aliases.length > 0 ? { aliases } : {}
  };
}

// node_modules/lucide-react/dist/esm/shared/src/utils/toCamelCase.mjs
var toCamelCase = (string) => {
  let out = "";
  let upperNext = false;
  for (const ch of string) {
    if (ch === "-" || ch === "_" || ch <= " ") {
      upperNext = out.length > 0;
      continue;
    }
    if (out.length === 0) {
      out += ch.toLowerCase();
    } else {
      out += upperNext ? ch.toUpperCase() : ch;
    }
    upperNext = false;
  }
  return out;
};

// node_modules/lucide-react/dist/esm/shared/src/utils/toPascalCase.mjs
var toPascalCase = (string) => {
  const camelCase = toCamelCase(string);
  return camelCase.charAt(0).toUpperCase() + camelCase.slice(1);
};

// node_modules/lucide-react/dist/esm/Icon.mjs
import { forwardRef, createElement as createElement2 } from "../shared/react.js?v=^19.3.1";

// node_modules/lucide-react/dist/esm/shared/src/utils/mergeClasses.mjs
var mergeClasses = (...classes) => classes.filter((className, index, array) => {
  return Boolean(className) && className.trim() !== "" && array.indexOf(className) === index;
}).join(" ").trim();

// node_modules/lucide-react/dist/esm/shared/src/build/defaultAttributes.mjs
var defaultAttributes = {
  xmlns: "http://www.w3.org/2000/svg",
  width: 24,
  height: 24,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": 2,
  "stroke-linecap": "round",
  "stroke-linejoin": "round"
};

// node_modules/lucide-react/dist/esm/shared/src/build/buildLucideIconNode.mjs
function isDefined(value) {
  return value !== null && value !== void 0;
}
function buildLucideIconNode(icon, params = {}) {
  const attributeNames = params.attributeNames ?? {};
  const getAttributeName = (attributeName) => attributeNames[attributeName] ?? attributeName;
  const viewBoxWidth = icon.size ?? icon.width ?? defaultAttributes["width"];
  const viewBoxHeight = icon.size ?? icon.height ?? defaultAttributes["height"];
  const aliasClassNames = icon.aliases?.filter((alias) => typeof alias === "string" && alias.trim() !== "").map((alias) => `lucide-${alias}`) ?? [];
  const iconClassNames = [...icon.name ? [`lucide-${icon.name}`] : [], ...aliasClassNames];
  const classNamesFromClassName = params.className?.split(" ").filter(Boolean) ?? [];
  const className = params.includeDefaultClasses === false ? mergeClasses(...classNamesFromClassName) : mergeClasses("lucide", ...iconClassNames, ...classNamesFromClassName);
  const calculatedStrokeWidth = params.absoluteStrokeWidth ? Number(params.strokeWidth ?? defaultAttributes["stroke-width"]) * Number(icon.size ?? icon.width ?? defaultAttributes["width"]) / Number(params.size ?? params.width ?? defaultAttributes["width"]) : params.strokeWidth ?? defaultAttributes["stroke-width"];
  const attributes = {
    ...Object.entries(defaultAttributes).reduce((attrs, [attrName, value]) => {
      attrs[getAttributeName(attrName)] = value;
      return attrs;
    }, {}),
    ..."color" in params && params.color && {
      [getAttributeName("stroke")]: params.color
    },
    ..."size" in params && isDefined(params.size) && {
      [getAttributeName("width")]: params.size,
      [getAttributeName("height")]: params.size
    },
    ..."width" in params && isDefined(params.width) && {
      [getAttributeName("width")]: params.width
    },
    ..."height" in params && isDefined(params.height) && {
      [getAttributeName("height")]: params.height
    },
    [getAttributeName("stroke-width")]: calculatedStrokeWidth,
    ...className && {
      [getAttributeName("class")]: className
    },
    [getAttributeName("viewBox")]: `0 0 ${viewBoxWidth} ${viewBoxHeight}`,
    ...params.hasA11yProp === false ? {
      [getAttributeName("aria-hidden")]: "true"
    } : {},
    ..."attributes" in params && params.attributes
  };
  return [
    "svg",
    attributes,
    icon.node.map((child) => {
      const [name, attrs, children] = child;
      const nextAttrs = params.nonScalingStroke ? { [getAttributeName("vector-effect")]: "non-scaling-stroke", ...attrs } : attrs;
      return children ? [name, nextAttrs, children] : [name, nextAttrs];
    })
  ];
}

// node_modules/lucide-react/dist/esm/shared/src/build/buildLucideIconForReact.mjs
function buildLucideIconForReact(icon, params = {}) {
  return buildLucideIconNode(icon, {
    ...params,
    attributeNames: {
      ...params.attributeNames,
      class: "className",
      "stroke-width": "strokeWidth",
      "stroke-linecap": "strokeLinecap",
      "stroke-linejoin": "strokeLinejoin",
      "vector-effect": "vectorEffect"
    }
  });
}

// node_modules/lucide-react/dist/esm/shared/src/utils/hasA11yProp.mjs
var hasA11yProp = (props) => {
  for (const prop in props) {
    if (prop.startsWith("aria-") || prop === "role" || prop === "title") {
      return true;
    }
  }
  return false;
};

// node_modules/lucide-react/dist/esm/context.mjs
import { createContext, useContext, useMemo, createElement } from "../shared/react.js?v=^19.3.1";
var LucideContext = createContext({});
var useLucideContext = () => useContext(LucideContext);

// node_modules/lucide-react/dist/esm/Icon.mjs
var Icon = forwardRef(
  ({
    color,
    size,
    width,
    height,
    strokeWidth,
    absoluteStrokeWidth,
    nonScalingStroke,
    className = "",
    children,
    iconNode = [],
    icon = {
      node: iconNode,
      aliases: [],
      size: 24
    },
    ...rest
  }, ref) => {
    const {
      size: contextSize = 24,
      strokeWidth: contextStrokeWidth = 2,
      absoluteStrokeWidth: contextAbsoluteStrokeWidth = false,
      nonScalingStroke: contextNonScalingStroke = false,
      color: contextColor = "currentColor",
      className: contextClass = ""
    } = useLucideContext() ?? {};
    const hasAccessibleProp = Boolean(children) || hasA11yProp(rest);
    const [name, svgAttributes, builtIconNode = []] = buildLucideIconForReact(icon, {
      color: color ?? contextColor,
      width: width ?? size ?? contextSize,
      height: height ?? size ?? contextSize,
      strokeWidth: strokeWidth ?? contextStrokeWidth,
      absoluteStrokeWidth: absoluteStrokeWidth ?? contextAbsoluteStrokeWidth,
      nonScalingStroke: nonScalingStroke ?? contextNonScalingStroke,
      className: mergeClasses(contextClass, className),
      hasA11yProp: hasAccessibleProp,
      attributes: rest
    });
    return createElement2(
      name,
      {
        ref,
        ...svgAttributes
      },
      [
        ...builtIconNode.map(([tag2, attrs]) => createElement2(tag2, attrs)),
        ...Array.isArray(children) ? children : [children]
      ]
    );
  }
);

// node_modules/lucide-react/dist/esm/createLucideIcon.mjs
function createLucideIcon(iconDataOrName, iconNode = [], aliases = []) {
  const iconData = typeof iconDataOrName === "string" ? toLucideIconData(iconDataOrName, iconNode, aliases) : iconDataOrName;
  const Component = forwardRef2(
    ({ className, ...props }, ref) => createElement3(Icon, {
      ref,
      icon: iconData,
      className,
      ...props
    })
  );
  if (iconData.name) {
    Component.displayName = toPascalCase(iconData.name);
  }
  return Component;
}

// node_modules/lucide-react/dist/esm/icons/activity.mjs
var __iconData = {
  name: "activity",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2",
        key: "169zse"
      }
    ]
  ]
};
__iconData.node;
var Activity = createLucideIcon(__iconData);

// node_modules/lucide-react/dist/esm/icons/alarm-clock.mjs
var __iconData2 = {
  name: "alarm-clock",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "13", r: "8", key: "3y4lt7" }],
    ["path", { d: "M12 9v4l2 2", key: "1c63tq" }],
    ["path", { d: "M5 3 2 6", key: "18tl5t" }],
    ["path", { d: "m22 6-3-3", key: "1opdir" }],
    ["path", { d: "M6.38 18.7 4 21", key: "17xu3x" }],
    ["path", { d: "M17.64 18.67 20 21", key: "kv2oe2" }]
  ]
};
__iconData2.node;
var AlarmClock = createLucideIcon(__iconData2);

// node_modules/lucide-react/dist/esm/icons/archive.mjs
var __iconData3 = {
  name: "archive",
  size: 24,
  node: [
    ["rect", { width: "20", height: "5", x: "2", y: "3", rx: "1", key: "1wp1u1" }],
    ["path", { d: "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8", key: "1s80jp" }],
    ["path", { d: "M10 12h4", key: "a56b0p" }]
  ]
};
__iconData3.node;
var Archive = createLucideIcon(__iconData3);

// node_modules/lucide-react/dist/esm/icons/arrow-down.mjs
var __iconData4 = {
  name: "arrow-down",
  size: 24,
  node: [
    ["path", { d: "M12 5v14", key: "s699le" }],
    ["path", { d: "m19 12-7 7-7-7", key: "1idqje" }]
  ]
};
__iconData4.node;
var ArrowDown = createLucideIcon(__iconData4);

// node_modules/lucide-react/dist/esm/icons/arrow-left.mjs
var __iconData5 = {
  name: "arrow-left",
  size: 24,
  node: [
    ["path", { d: "m12 19-7-7 7-7", key: "1l729n" }],
    ["path", { d: "M19 12H5", key: "x3x0zl" }]
  ]
};
__iconData5.node;
var ArrowLeft = createLucideIcon(__iconData5);

// node_modules/lucide-react/dist/esm/icons/arrow-right.mjs
var __iconData6 = {
  name: "arrow-right",
  size: 24,
  node: [
    ["path", { d: "M5 12h14", key: "1ays0h" }],
    ["path", { d: "m12 5 7 7-7 7", key: "xquz4c" }]
  ]
};
__iconData6.node;
var ArrowRight = createLucideIcon(__iconData6);

// node_modules/lucide-react/dist/esm/icons/arrow-up-down.mjs
var __iconData7 = {
  name: "arrow-up-down",
  size: 24,
  node: [
    ["path", { d: "m21 16-4 4-4-4", key: "f6ql7i" }],
    ["path", { d: "M17 20V4", key: "1ejh1v" }],
    ["path", { d: "m3 8 4-4 4 4", key: "11wl7u" }],
    ["path", { d: "M7 4v16", key: "1glfcx" }]
  ]
};
__iconData7.node;
var ArrowUpDown = createLucideIcon(__iconData7);

// node_modules/lucide-react/dist/esm/icons/arrow-up-right.mjs
var __iconData8 = {
  name: "arrow-up-right",
  size: 24,
  node: [
    ["path", { d: "M7 7h10v10", key: "1tivn9" }],
    ["path", { d: "M7 17 17 7", key: "1vkiza" }]
  ]
};
__iconData8.node;
var ArrowUpRight = createLucideIcon(__iconData8);

// node_modules/lucide-react/dist/esm/icons/arrow-up.mjs
var __iconData9 = {
  name: "arrow-up",
  size: 24,
  node: [
    ["path", { d: "m5 12 7-7 7 7", key: "hav0vg" }],
    ["path", { d: "M12 19V5", key: "x0mq9r" }]
  ]
};
__iconData9.node;
var ArrowUp = createLucideIcon(__iconData9);

// node_modules/lucide-react/dist/esm/icons/award.mjs
var __iconData10 = {
  name: "award",
  size: 24,
  node: [
    [
      "path",
      {
        d: "m15.477 12.89 1.515 8.526a.5.5 0 0 1-.81.47l-3.58-2.687a1 1 0 0 0-1.197 0l-3.586 2.686a.5.5 0 0 1-.81-.469l1.514-8.526",
        key: "1yiouv"
      }
    ],
    ["circle", { cx: "12", cy: "8", r: "6", key: "1vp47v" }]
  ]
};
__iconData10.node;
var Award = createLucideIcon(__iconData10);

// node_modules/lucide-react/dist/esm/icons/banknote.mjs
var __iconData11 = {
  name: "banknote",
  size: 24,
  node: [
    ["rect", { width: "20", height: "12", x: "2", y: "6", rx: "2", key: "9lu3g6" }],
    ["circle", { cx: "12", cy: "12", r: "2", key: "1c9p78" }],
    ["path", { d: "M6 12h.01M18 12h.01", key: "113zkx" }]
  ]
};
__iconData11.node;
var Banknote = createLucideIcon(__iconData11);

// node_modules/lucide-react/dist/esm/icons/battery.mjs
var __iconData12 = {
  name: "battery",
  size: 24,
  node: [
    ["path", { d: "M 22 14 L 22 10", key: "nqc4tb" }],
    ["rect", { x: "2", y: "6", width: "16", height: "12", rx: "2", key: "13zb55" }]
  ]
};
__iconData12.node;
var Battery = createLucideIcon(__iconData12);

// node_modules/lucide-react/dist/esm/icons/bell.mjs
var __iconData13 = {
  name: "bell",
  size: 24,
  node: [
    ["path", { d: "M10.268 21a2 2 0 0 0 3.464 0", key: "vwvbt9" }],
    [
      "path",
      {
        d: "M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326",
        key: "11g9vi"
      }
    ]
  ]
};
__iconData13.node;
var Bell = createLucideIcon(__iconData13);

// node_modules/lucide-react/dist/esm/icons/bike.mjs
var __iconData14 = {
  name: "bike",
  size: 24,
  node: [
    ["circle", { cx: "18.5", cy: "17.5", r: "3.5", key: "15x4ox" }],
    ["circle", { cx: "5.5", cy: "17.5", r: "3.5", key: "1noe27" }],
    ["circle", { cx: "15", cy: "5", r: "1", key: "19l28e" }],
    ["path", { d: "M12 17.5V14l-3-3 4-3 2 3h2", key: "1npguv" }]
  ]
};
__iconData14.node;
var Bike = createLucideIcon(__iconData14);

// node_modules/lucide-react/dist/esm/icons/book-open.mjs
var __iconData15 = {
  name: "book-open",
  size: 24,
  node: [
    ["path", { d: "M12 5v16", key: "1f6ucr" }],
    [
      "path",
      {
        d: "M20.001 19A2 2 0 0022 17V5a2 2 0 00-1.999-2L16 3.002A5 5 0 0012 5a5 5 0 00-4-2H4a2 2 0 00-2 2v12a2 2 0 001.999 2H8a5 5 0 014 2 5 5 0 014-2z",
        key: "1fyvmf"
      }
    ]
  ]
};
__iconData15.node;
var BookOpen = createLucideIcon(__iconData15);

// node_modules/lucide-react/dist/esm/icons/box.mjs
var __iconData16 = {
  name: "box",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z",
        key: "hh9hay"
      }
    ],
    ["path", { d: "m3.3 7 8.7 5 8.7-5", key: "g66t2b" }],
    ["path", { d: "M12 22V12", key: "d0xqtd" }]
  ]
};
__iconData16.node;
var Box = createLucideIcon(__iconData16);

// node_modules/lucide-react/dist/esm/icons/briefcase.mjs
var __iconData17 = {
  name: "briefcase",
  size: 24,
  node: [
    ["path", { d: "M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16", key: "jecpp" }],
    ["rect", { width: "20", height: "14", x: "2", y: "6", rx: "2", key: "i6l2r4" }]
  ]
};
__iconData17.node;
var Briefcase = createLucideIcon(__iconData17);

// node_modules/lucide-react/dist/esm/icons/building-complex.mjs
var __iconData18 = {
  name: "building-complex",
  size: 24,
  node: [
    ["path", { d: "M10 12h4", key: "a56b0p" }],
    ["path", { d: "M10 8h4", key: "1sr2af" }],
    ["path", { d: "M14 21v-3a2 2 0 0 0-4 0v3", key: "1rgiei" }],
    [
      "path",
      {
        d: "M6 10H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-2",
        key: "secmi2"
      }
    ],
    ["path", { d: "M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16", key: "16ra0t" }]
  ],
  aliases: ["building-2"]
};
__iconData18.node;
var BuildingComplex = createLucideIcon(__iconData18);

// node_modules/lucide-react/dist/esm/icons/building.mjs
var __iconData19 = {
  name: "building",
  size: 24,
  node: [
    ["path", { d: "M12 10h.01", key: "1nrarc" }],
    ["path", { d: "M12 14h.01", key: "1etili" }],
    ["path", { d: "M12 6h.01", key: "1vi96p" }],
    ["path", { d: "M16 10h.01", key: "1m94wz" }],
    ["path", { d: "M16 14h.01", key: "1gbofw" }],
    ["path", { d: "M16 6h.01", key: "1x0f13" }],
    ["path", { d: "M8 10h.01", key: "19clt8" }],
    ["path", { d: "M8 14h.01", key: "6423bh" }],
    ["path", { d: "M8 6h.01", key: "1dz90k" }],
    ["path", { d: "M9 22v-3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3", key: "cabbwy" }],
    ["rect", { x: "4", y: "2", width: "16", height: "20", rx: "2", key: "1uxh74" }]
  ]
};
__iconData19.node;
var Building = createLucideIcon(__iconData19);

// node_modules/lucide-react/dist/esm/icons/cake.mjs
var __iconData20 = {
  name: "cake",
  size: 24,
  node: [
    ["path", { d: "M20 21v-8a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8", key: "1w3rig" }],
    ["path", { d: "M4 16s.5-1 2-1 2.5 2 4 2 2.5-2 4-2 2.5 2 4 2 2-1 2-1", key: "n2jgmb" }],
    ["path", { d: "M2 21h20", key: "1nyx9w" }],
    ["path", { d: "M7 8v3", key: "1qtyvj" }],
    ["path", { d: "M12 8v3", key: "hwp4zt" }],
    ["path", { d: "M17 8v3", key: "1i6e5u" }],
    ["path", { d: "M7 4h.01", key: "1bh4kh" }],
    ["path", { d: "M12 4h.01", key: "1ujb9j" }],
    ["path", { d: "M17 4h.01", key: "1upcoc" }]
  ]
};
__iconData20.node;
var Cake = createLucideIcon(__iconData20);

// node_modules/lucide-react/dist/esm/icons/calculator.mjs
var __iconData21 = {
  name: "calculator",
  size: 24,
  node: [
    ["rect", { width: "16", height: "20", x: "4", y: "2", rx: "2", key: "1nb95v" }],
    ["line", { x1: "8", x2: "16", y1: "6", y2: "6", key: "x4nwl0" }],
    ["line", { x1: "16", x2: "16", y1: "14", y2: "18", key: "wjye3r" }],
    ["path", { d: "M16 10h.01", key: "1m94wz" }],
    ["path", { d: "M12 10h.01", key: "1nrarc" }],
    ["path", { d: "M8 10h.01", key: "19clt8" }],
    ["path", { d: "M12 14h.01", key: "1etili" }],
    ["path", { d: "M8 14h.01", key: "6423bh" }],
    ["path", { d: "M12 18h.01", key: "mhygvu" }],
    ["path", { d: "M8 18h.01", key: "lrp35t" }]
  ]
};
__iconData21.node;
var Calculator = createLucideIcon(__iconData21);

// node_modules/lucide-react/dist/esm/icons/calendar-days.mjs
var __iconData22 = {
  name: "calendar-days",
  size: 24,
  node: [
    ["path", { d: "M8 2v3", key: "1ioesn" }],
    ["path", { d: "M16 2v3", key: "otl347" }],
    ["rect", { x: "3", y: "3", width: "18", height: "18", rx: "2", key: "h1oib" }],
    ["path", { d: "M3 9h18", key: "1pudct" }],
    ["path", { d: "M8 13h.01", key: "1sbv64" }],
    ["path", { d: "M12 13h.01", key: "y0uutt" }],
    ["path", { d: "M16 13h.01", key: "wip0gl" }],
    ["path", { d: "M8 17h.01", key: "p3bg7i" }],
    ["path", { d: "M12 17h.01", key: "p32p05" }],
    ["path", { d: "M16 17h.01", key: "ql8jdd" }]
  ]
};
__iconData22.node;
var CalendarDays = createLucideIcon(__iconData22);

// node_modules/lucide-react/dist/esm/icons/calendar.mjs
var __iconData23 = {
  name: "calendar",
  size: 24,
  node: [
    ["path", { d: "M8 2v3", key: "1ioesn" }],
    ["path", { d: "M16 2v3", key: "otl347" }],
    ["rect", { x: "3", y: "3", width: "18", height: "18", rx: "2", key: "h1oib" }],
    ["path", { d: "M3 9h18", key: "1pudct" }]
  ]
};
__iconData23.node;
var Calendar = createLucideIcon(__iconData23);

// node_modules/lucide-react/dist/esm/icons/camera.mjs
var __iconData24 = {
  name: "camera",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M13.997 4a2 2 0 0 1 1.76 1.05l.486.9A2 2 0 0 0 18.003 7H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h1.997a2 2 0 0 0 1.759-1.048l.489-.904A2 2 0 0 1 10.004 4z",
        key: "18u6gg"
      }
    ],
    ["circle", { cx: "12", cy: "13", r: "3", key: "1vg3eu" }]
  ]
};
__iconData24.node;
var Camera = createLucideIcon(__iconData24);

// node_modules/lucide-react/dist/esm/icons/car.mjs
var __iconData25 = {
  name: "car",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2",
        key: "5owen"
      }
    ],
    ["circle", { cx: "7", cy: "17", r: "2", key: "u2ysq9" }],
    ["path", { d: "M9 17h6", key: "r8uit2" }],
    ["circle", { cx: "17", cy: "17", r: "2", key: "axvx0g" }]
  ]
};
__iconData25.node;
var Car = createLucideIcon(__iconData25);

// node_modules/lucide-react/dist/esm/icons/chart-pie.mjs
var __iconData26 = {
  name: "chart-pie",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M21 12c.552 0 1.005-.449.95-.998a10 10 0 0 0-8.953-8.951c-.55-.055-.998.398-.998.95v8a1 1 0 0 0 1 1z",
        key: "pzmjnu"
      }
    ],
    ["path", { d: "M21.21 15.89A10 10 0 1 1 8 2.83", key: "k2fpak" }]
  ],
  aliases: ["pie-chart"]
};
__iconData26.node;
var ChartPie = createLucideIcon(__iconData26);

// node_modules/lucide-react/dist/esm/icons/check.mjs
var __iconData27 = {
  name: "check",
  size: 24,
  node: [["path", { d: "M20 6 9 17l-5-5", key: "1gmf2c" }]]
};
__iconData27.node;
var Check = createLucideIcon(__iconData27);

// node_modules/lucide-react/dist/esm/icons/chevron-down.mjs
var __iconData28 = {
  name: "chevron-down",
  size: 24,
  node: [["path", { d: "m6 9 6 6 6-6", key: "qrunsl" }]]
};
__iconData28.node;
var ChevronDown = createLucideIcon(__iconData28);

// node_modules/lucide-react/dist/esm/icons/chevron-left.mjs
var __iconData29 = {
  name: "chevron-left",
  size: 24,
  node: [["path", { d: "m15 18-6-6 6-6", key: "1wnfg3" }]]
};
__iconData29.node;
var ChevronLeft = createLucideIcon(__iconData29);

// node_modules/lucide-react/dist/esm/icons/chevron-right.mjs
var __iconData30 = {
  name: "chevron-right",
  size: 24,
  node: [["path", { d: "m9 18 6-6-6-6", key: "mthhwq" }]]
};
__iconData30.node;
var ChevronRight = createLucideIcon(__iconData30);

// node_modules/lucide-react/dist/esm/icons/chevron-up.mjs
var __iconData31 = {
  name: "chevron-up",
  size: 24,
  node: [["path", { d: "m18 15-6-6-6 6", key: "153udz" }]]
};
__iconData31.node;
var ChevronUp = createLucideIcon(__iconData31);

// node_modules/lucide-react/dist/esm/icons/circle-check.mjs
var __iconData32 = {
  name: "circle-check",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
    ["path", { d: "m16 9-5.5 5.5L8 12", key: "xofnsj" }]
  ],
  aliases: ["check-circle-2"]
};
__iconData32.node;
var CircleCheck = createLucideIcon(__iconData32);

// node_modules/lucide-react/dist/esm/icons/circle-exclamation-point.mjs
var __iconData33 = {
  name: "circle-exclamation-point",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
    ["line", { x1: "12", x2: "12", y1: "8", y2: "12", key: "1pkeuh" }],
    ["line", { x1: "12", x2: "12.01", y1: "16", y2: "16", key: "4dfq90" }]
  ],
  aliases: ["alert-circle", "circle-alert"]
};
__iconData33.node;
var CircleExclamationPoint = createLucideIcon(__iconData33);

// node_modules/lucide-react/dist/esm/icons/circle-x.mjs
var __iconData34 = {
  name: "circle-x",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
    ["path", { d: "m15 9-6 6", key: "1uzhvr" }],
    ["path", { d: "m9 9 6 6", key: "z0biqf" }]
  ],
  aliases: ["x-circle"]
};
__iconData34.node;
var CircleX = createLucideIcon(__iconData34);

// node_modules/lucide-react/dist/esm/icons/circle.mjs
var __iconData35 = {
  name: "circle",
  size: 24,
  node: [["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }]]
};
__iconData35.node;
var Circle = createLucideIcon(__iconData35);

// node_modules/lucide-react/dist/esm/icons/clipboard-check.mjs
var __iconData36 = {
  name: "clipboard-check",
  size: 24,
  node: [
    ["rect", { width: "8", height: "4", x: "8", y: "2", rx: "1", ry: "1", key: "tgr4d6" }],
    [
      "path",
      {
        d: "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2",
        key: "116196"
      }
    ],
    ["path", { d: "m9 14 2 2 4-4", key: "df797q" }]
  ]
};
__iconData36.node;
var ClipboardCheck = createLucideIcon(__iconData36);

// node_modules/lucide-react/dist/esm/icons/clipboard-list.mjs
var __iconData37 = {
  name: "clipboard-list",
  size: 24,
  node: [
    ["rect", { width: "8", height: "4", x: "8", y: "2", rx: "1", ry: "1", key: "tgr4d6" }],
    [
      "path",
      {
        d: "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2",
        key: "116196"
      }
    ],
    ["path", { d: "M12 11h4", key: "1jrz19" }],
    ["path", { d: "M12 16h4", key: "n85exb" }],
    ["path", { d: "M8 11h.01", key: "1dfujw" }],
    ["path", { d: "M8 16h.01", key: "18s6g9" }]
  ]
};
__iconData37.node;
var ClipboardList = createLucideIcon(__iconData37);

// node_modules/lucide-react/dist/esm/icons/clock.mjs
var __iconData38 = {
  name: "clock",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
    ["path", { d: "M12 6v6l4 2", key: "mmk7yg" }]
  ]
};
__iconData38.node;
var Clock = createLucideIcon(__iconData38);

// node_modules/lucide-react/dist/esm/icons/cloud.mjs
var __iconData39 = {
  name: "cloud",
  size: 24,
  node: [["path", { d: "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z", key: "p7xjir" }]]
};
__iconData39.node;
var Cloud = createLucideIcon(__iconData39);

// node_modules/lucide-react/dist/esm/icons/code-xml.mjs
var __iconData40 = {
  name: "code-xml",
  size: 24,
  node: [
    ["path", { d: "m18 16 4-4-4-4", key: "1inbqp" }],
    ["path", { d: "m6 8-4 4 4 4", key: "15zrgr" }],
    ["path", { d: "m14.5 4-5 16", key: "e7oirm" }]
  ],
  aliases: ["code-2"]
};
__iconData40.node;
var CodeXml = createLucideIcon(__iconData40);

// node_modules/lucide-react/dist/esm/icons/code.mjs
var __iconData41 = {
  name: "code",
  size: 24,
  node: [
    ["path", { d: "m16 18 6-6-6-6", key: "eg8j8" }],
    ["path", { d: "m8 6-6 6 6 6", key: "ppft3o" }]
  ]
};
__iconData41.node;
var Code = createLucideIcon(__iconData41);

// node_modules/lucide-react/dist/esm/icons/coffee.mjs
var __iconData42 = {
  name: "coffee",
  size: 24,
  node: [
    ["path", { d: "M10 2v2", key: "7u0qdc" }],
    ["path", { d: "M14 2v2", key: "6buw04" }],
    [
      "path",
      {
        d: "M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1",
        key: "pwadti"
      }
    ],
    ["path", { d: "M6 2v2", key: "colzsn" }]
  ]
};
__iconData42.node;
var Coffee = createLucideIcon(__iconData42);

// node_modules/lucide-react/dist/esm/icons/coins.mjs
var __iconData43 = {
  name: "coins",
  size: 24,
  node: [
    ["path", { d: "M13.744 17.736a6 6 0 1 1-7.48-7.48", key: "bq4yh3" }],
    ["path", { d: "M15 6h1v4", key: "11y1tn" }],
    ["path", { d: "m6.134 14.768.866-.5 2 3.464", key: "17snzx" }],
    ["circle", { cx: "16", cy: "8", r: "6", key: "14bfc9" }]
  ]
};
__iconData43.node;
var Coins = createLucideIcon(__iconData43);

// node_modules/lucide-react/dist/esm/icons/compass.mjs
var __iconData44 = {
  name: "compass",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
    [
      "path",
      {
        d: "m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z",
        key: "9ktpf1"
      }
    ]
  ]
};
__iconData44.node;
var Compass = createLucideIcon(__iconData44);

// node_modules/lucide-react/dist/esm/icons/copy.mjs
var __iconData45 = {
  name: "copy",
  size: 24,
  node: [
    ["rect", { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2", key: "17jyea" }],
    ["path", { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2", key: "zix9uf" }]
  ]
};
__iconData45.node;
var Copy = createLucideIcon(__iconData45);

// node_modules/lucide-react/dist/esm/icons/cpu.mjs
var __iconData46 = {
  name: "cpu",
  size: 24,
  node: [
    ["path", { d: "M12 20v2", key: "1lh1kg" }],
    ["path", { d: "M12 2v2", key: "tus03m" }],
    ["path", { d: "M17 20v2", key: "1rnc9c" }],
    ["path", { d: "M17 2v2", key: "11trls" }],
    ["path", { d: "M2 12h2", key: "1t8f8n" }],
    ["path", { d: "M2 17h2", key: "7oei6x" }],
    ["path", { d: "M2 7h2", key: "asdhe0" }],
    ["path", { d: "M20 12h2", key: "1q8mjw" }],
    ["path", { d: "M20 17h2", key: "1fpfkl" }],
    ["path", { d: "M20 7h2", key: "1o8tra" }],
    ["path", { d: "M7 20v2", key: "4gnj0m" }],
    ["path", { d: "M7 2v2", key: "1i4yhu" }],
    ["rect", { x: "4", y: "4", width: "16", height: "16", rx: "2", key: "1vbyd7" }],
    ["rect", { x: "8", y: "8", width: "8", height: "8", rx: "1", key: "z9xiuo" }]
  ]
};
__iconData46.node;
var Cpu = createLucideIcon(__iconData46);

// node_modules/lucide-react/dist/esm/icons/credit-card.mjs
var __iconData47 = {
  name: "credit-card",
  size: 24,
  node: [
    ["rect", { width: "20", height: "14", x: "2", y: "5", rx: "2", key: "ynyp8z" }],
    ["line", { x1: "2", x2: "22", y1: "10", y2: "10", key: "1b3vmo" }],
    ["path", { d: "M6 14h2", key: "mk7k0u" }]
  ]
};
__iconData47.node;
var CreditCard = createLucideIcon(__iconData47);

// node_modules/lucide-react/dist/esm/icons/database.mjs
var __iconData48 = {
  name: "database",
  size: 24,
  node: [
    ["ellipse", { cx: "12", cy: "5", rx: "9", ry: "3", key: "msslwz" }],
    ["path", { d: "M3 5V19A9 3 0 0 0 21 19V5", key: "1wlel7" }],
    ["path", { d: "M3 12A9 3 0 0 0 21 12", key: "mv7ke4" }]
  ]
};
__iconData48.node;
var Database = createLucideIcon(__iconData48);

// node_modules/lucide-react/dist/esm/icons/download.mjs
var __iconData49 = {
  name: "download",
  size: 24,
  node: [
    ["path", { d: "M12 15V3", key: "m9g1x1" }],
    ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", key: "ih7n3h" }],
    ["path", { d: "m7 10 5 5 5-5", key: "brsn70" }]
  ]
};
__iconData49.node;
var Download = createLucideIcon(__iconData49);

// node_modules/lucide-react/dist/esm/icons/earth.mjs
var __iconData50 = {
  name: "earth",
  size: 24,
  node: [
    ["path", { d: "M21.54 15H17a2 2 0 0 0-2 2v4.54", key: "1djwo0" }],
    [
      "path",
      {
        d: "M7 3.34V5a3 3 0 0 0 3 3a2 2 0 0 1 2 2c0 1.1.9 2 2 2a2 2 0 0 0 2-2c0-1.1.9-2 2-2h3.17",
        key: "1tzkfa"
      }
    ],
    [
      "path",
      { d: "M11 21.95V18a2 2 0 0 0-2-2a2 2 0 0 1-2-2v-1a2 2 0 0 0-2-2H2.05", key: "14pb5j" }
    ],
    ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }]
  ],
  aliases: ["globe-2"]
};
__iconData50.node;
var Earth = createLucideIcon(__iconData50);

// node_modules/lucide-react/dist/esm/icons/eighth-notes.mjs
var __iconData51 = {
  name: "eighth-notes",
  size: 24,
  node: [
    ["path", { d: "M21 16V3a1 1 0 0 0-1.28-.96l-10 2.917a1 1 0 0 0-.72.96V19", key: "uy6ho8" }],
    ["circle", { cx: "18", cy: "16", r: "3", key: "1hluhg" }],
    ["circle", { cx: "6", cy: "19", r: "3", key: "1kj8tv" }]
  ],
  aliases: ["music"]
};
__iconData51.node;
var EighthNotes = createLucideIcon(__iconData51);

// node_modules/lucide-react/dist/esm/icons/ellipsis.mjs
var __iconData52 = {
  name: "ellipsis",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "12", r: "1", key: "41hilf" }],
    ["circle", { cx: "19", cy: "12", r: "1", key: "1wjl8i" }],
    ["circle", { cx: "5", cy: "12", r: "1", key: "1pcz8c" }]
  ],
  aliases: ["more-horizontal"]
};
__iconData52.node;
var Ellipsis = createLucideIcon(__iconData52);

// node_modules/lucide-react/dist/esm/icons/external-link.mjs
var __iconData53 = {
  name: "external-link",
  size: 24,
  node: [
    ["path", { d: "M15 3h6v6", key: "1q9fwt" }],
    ["path", { d: "M10 14 21 3", key: "gplh6r" }],
    ["path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6", key: "a6xqqp" }]
  ]
};
__iconData53.node;
var ExternalLink = createLucideIcon(__iconData53);

// node_modules/lucide-react/dist/esm/icons/eye.mjs
var __iconData54 = {
  name: "eye",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0",
        key: "1nclc0"
      }
    ],
    ["circle", { cx: "12", cy: "12", r: "3", key: "1v7zrd" }]
  ]
};
__iconData54.node;
var Eye = createLucideIcon(__iconData54);

// node_modules/lucide-react/dist/esm/icons/file-text.mjs
var __iconData55 = {
  name: "file-text",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
        key: "1oefj6"
      }
    ],
    ["path", { d: "M14 2v5a1 1 0 0 0 1 1h5", key: "wfsgrz" }],
    ["path", { d: "M10 9H8", key: "b1mrlr" }],
    ["path", { d: "M16 13H8", key: "t4e002" }],
    ["path", { d: "M16 17H8", key: "z1uh3a" }]
  ]
};
__iconData55.node;
var FileText = createLucideIcon(__iconData55);

// node_modules/lucide-react/dist/esm/icons/film.mjs
var __iconData56 = {
  name: "film",
  size: 24,
  node: [
    ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2", key: "afitv7" }],
    ["path", { d: "M7 3v18", key: "bbkbws" }],
    ["path", { d: "M3 7.5h4", key: "zfgn84" }],
    ["path", { d: "M3 12h18", key: "1i2n21" }],
    ["path", { d: "M3 16.5h4", key: "1230mu" }],
    ["path", { d: "M17 3v18", key: "in4fa5" }],
    ["path", { d: "M17 7.5h4", key: "myr1c1" }],
    ["path", { d: "M17 16.5h4", key: "go4c1d" }]
  ]
};
__iconData56.node;
var Film = createLucideIcon(__iconData56);

// node_modules/lucide-react/dist/esm/icons/flag.mjs
var __iconData57 = {
  name: "flag",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528",
        key: "1jaruq"
      }
    ]
  ]
};
__iconData57.node;
var Flag = createLucideIcon(__iconData57);

// node_modules/lucide-react/dist/esm/icons/flame.mjs
var __iconData58 = {
  name: "flame",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M12 3q1 4 4 6.5t3 5.5a1 1 0 0 1-14 0 5 5 0 0 1 1-3 1 1 0 0 0 5 0c0-2-1.5-3-1.5-5q0-2 2.5-4",
        key: "1slcih"
      }
    ]
  ]
};
__iconData58.node;
var Flame = createLucideIcon(__iconData58);

// node_modules/lucide-react/dist/esm/icons/flask-conical.mjs
var __iconData59 = {
  name: "flask-conical",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2",
        key: "18mbvz"
      }
    ],
    ["path", { d: "M6.453 15h11.094", key: "3shlmq" }],
    ["path", { d: "M8.5 2h7", key: "csnxdl" }]
  ]
};
__iconData59.node;
var FlaskConical = createLucideIcon(__iconData59);

// node_modules/lucide-react/dist/esm/icons/folder-open.mjs
var __iconData60 = {
  name: "folder-open",
  size: 24,
  node: [
    [
      "path",
      {
        d: "m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2",
        key: "usdka0"
      }
    ]
  ]
};
__iconData60.node;
var FolderOpen = createLucideIcon(__iconData60);

// node_modules/lucide-react/dist/esm/icons/folder.mjs
var __iconData61 = {
  name: "folder",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
        key: "1kt360"
      }
    ]
  ]
};
__iconData61.node;
var Folder = createLucideIcon(__iconData61);

// node_modules/lucide-react/dist/esm/icons/fuel.mjs
var __iconData62 = {
  name: "fuel",
  size: 24,
  node: [
    [
      "path",
      { d: "M14 13h2a2 2 0 0 1 2 2v2a2 2 0 0 0 4 0v-6.998a2 2 0 0 0-.59-1.42L18 5", key: "1wtuz0" }
    ],
    ["path", { d: "M14 21V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v16", key: "e09ifn" }],
    ["path", { d: "M2 21h13", key: "1x0fut" }],
    ["path", { d: "M3 9h11", key: "1p7c0w" }]
  ]
};
__iconData62.node;
var Fuel = createLucideIcon(__iconData62);

// node_modules/lucide-react/dist/esm/icons/funnel.mjs
var __iconData63 = {
  name: "funnel",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M10 20a1 1 0 0 0 .553.895l2 1A1 1 0 0 0 14 21v-7a2 2 0 0 1 .517-1.341L21.74 4.67A1 1 0 0 0 21 3H3a1 1 0 0 0-.742 1.67l7.225 7.989A2 2 0 0 1 10 14z",
        key: "sc7q7i"
      }
    ]
  ],
  aliases: ["filter"]
};
__iconData63.node;
var Funnel = createLucideIcon(__iconData63);

// node_modules/lucide-react/dist/esm/icons/gauge.mjs
var __iconData64 = {
  name: "gauge",
  size: 24,
  node: [
    ["path", { d: "m12 14 4-4", key: "9kzdfg" }],
    ["path", { d: "M3.34 19a10 10 0 1 1 17.32 0", key: "19p75a" }]
  ]
};
__iconData64.node;
var Gauge = createLucideIcon(__iconData64);

// node_modules/lucide-react/dist/esm/icons/gift.mjs
var __iconData65 = {
  name: "gift",
  size: 24,
  node: [
    ["path", { d: "M12 7v14", key: "1akyts" }],
    ["path", { d: "M20 11v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8", key: "1sqzm4" }],
    [
      "path",
      { d: "M7.5 7a1 1 0 0 1 0-5A4.8 8 0 0 1 12 7a4.8 8 0 0 1 4.5-5 1 1 0 0 1 0 5", key: "kc0143" }
    ],
    ["rect", { x: "3", y: "7", width: "18", height: "4", rx: "1", key: "1hberx" }]
  ]
};
__iconData65.node;
var Gift = createLucideIcon(__iconData65);

// node_modules/lucide-react/dist/esm/icons/globe.mjs
var __iconData66 = {
  name: "globe",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
    ["path", { d: "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20", key: "13o1zl" }],
    ["path", { d: "M2 12h20", key: "9i4pu4" }]
  ]
};
__iconData66.node;
var Globe = createLucideIcon(__iconData66);

// node_modules/lucide-react/dist/esm/icons/graduation-cap.mjs
var __iconData67 = {
  name: "graduation-cap",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z",
        key: "j76jl0"
      }
    ],
    ["path", { d: "M22 10v6", key: "1lu8f3" }],
    ["path", { d: "M6 12.5V16a6 3 0 0 0 12 0v-3.5", key: "1r8lef" }]
  ]
};
__iconData67.node;
var GraduationCap = createLucideIcon(__iconData67);

// node_modules/lucide-react/dist/esm/icons/hammer.mjs
var __iconData68 = {
  name: "hammer",
  size: 24,
  node: [
    ["path", { d: "m15 12-9.373 9.373a1 1 0 0 1-3.001-3L12 9", key: "1hayfq" }],
    ["path", { d: "m18 15 4-4", key: "16gjal" }],
    [
      "path",
      {
        d: "m21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172v-.344a2 2 0 0 0-.586-1.414l-1.657-1.657A6 6 0 0 0 12.516 3H9l1.243 1.243A6 6 0 0 1 12 8.485V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5",
        key: "15ts47"
      }
    ]
  ]
};
__iconData68.node;
var Hammer = createLucideIcon(__iconData68);

// node_modules/lucide-react/dist/esm/icons/hard-drive.mjs
var __iconData69 = {
  name: "hard-drive",
  size: 24,
  node: [
    ["path", { d: "M10 16h.01", key: "1bzywj" }],
    [
      "path",
      {
        d: "M2.212 11.577a2 2 0 0 0-.212.896V18a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5.527a2 2 0 0 0-.212-.896L18.55 5.11A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z",
        key: "18tbho"
      }
    ],
    ["path", { d: "M21.946 12.013H2.054", key: "zqlbp7" }],
    ["path", { d: "M6 16h.01", key: "1pmjb7" }]
  ]
};
__iconData69.node;
var HardDrive = createLucideIcon(__iconData69);

// node_modules/lucide-react/dist/esm/icons/headphones.mjs
var __iconData70 = {
  name: "headphones",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3",
        key: "1xhozi"
      }
    ]
  ]
};
__iconData70.node;
var Headphones = createLucideIcon(__iconData70);

// node_modules/lucide-react/dist/esm/icons/heart.mjs
var __iconData71 = {
  name: "heart",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5",
        key: "mvr1a0"
      }
    ]
  ]
};
__iconData71.node;
var Heart = createLucideIcon(__iconData71);

// node_modules/lucide-react/dist/esm/icons/hotel.mjs
var __iconData72 = {
  name: "hotel",
  size: 24,
  node: [
    ["path", { d: "M10 22v-6.57", key: "1wmca3" }],
    ["path", { d: "M12 11h.01", key: "z322tv" }],
    ["path", { d: "M12 7h.01", key: "1ivr5q" }],
    ["path", { d: "M14 15.43V22", key: "1q2vjd" }],
    ["path", { d: "M15 16a5 5 0 0 0-6 0", key: "o9wqvi" }],
    ["path", { d: "M16 11h.01", key: "xkw8gn" }],
    ["path", { d: "M16 7h.01", key: "1kdx03" }],
    ["path", { d: "M8 11h.01", key: "1dfujw" }],
    ["path", { d: "M8 7h.01", key: "1vti4s" }],
    ["rect", { x: "4", y: "2", width: "16", height: "20", rx: "2", key: "1uxh74" }]
  ]
};
__iconData72.node;
var Hotel = createLucideIcon(__iconData72);

// node_modules/lucide-react/dist/esm/icons/house.mjs
var __iconData73 = {
  name: "house",
  size: 24,
  node: [
    ["path", { d: "M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8", key: "5wwlr5" }],
    [
      "path",
      {
        d: "M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
        key: "r6nss1"
      }
    ]
  ],
  aliases: ["home"]
};
__iconData73.node;
var House = createLucideIcon(__iconData73);

// node_modules/lucide-react/dist/esm/icons/image-off.mjs
var __iconData74 = {
  name: "image-off",
  size: 24,
  node: [
    ["line", { x1: "2", x2: "22", y1: "2", y2: "22", key: "a6p6uj" }],
    ["path", { d: "M10.41 10.41a2 2 0 1 1-2.83-2.83", key: "1bzlo9" }],
    ["line", { x1: "13.5", x2: "6", y1: "13.5", y2: "21", key: "1q0aeu" }],
    ["line", { x1: "18", x2: "21", y1: "12", y2: "15", key: "5mozeu" }],
    [
      "path",
      {
        d: "M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59",
        key: "mmje98"
      }
    ],
    ["path", { d: "M21 15V5a2 2 0 0 0-2-2H9", key: "43el77" }]
  ]
};
__iconData74.node;
var ImageOff = createLucideIcon(__iconData74);

// node_modules/lucide-react/dist/esm/icons/image.mjs
var __iconData75 = {
  name: "image",
  size: 24,
  node: [
    ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2", ry: "2", key: "1m3agn" }],
    ["circle", { cx: "9", cy: "9", r: "2", key: "af1f0g" }],
    ["path", { d: "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21", key: "1xmnt7" }]
  ]
};
__iconData75.node;
var Image2 = createLucideIcon(__iconData75);

// node_modules/lucide-react/dist/esm/icons/info.mjs
var __iconData76 = {
  name: "info",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
    ["path", { d: "M12 16v-4", key: "1dtifu" }],
    ["path", { d: "M12 8h.01", key: "e9boi3" }]
  ]
};
__iconData76.node;
var Info = createLucideIcon(__iconData76);

// node_modules/lucide-react/dist/esm/icons/key.mjs
var __iconData77 = {
  name: "key",
  size: 24,
  node: [
    ["path", { d: "m2 21 9.6-9.6", key: "9l79m3" }],
    [
      "path",
      { d: "m7.5 15.5 2.3 2.3a1 1 0 0 1 0 1.4l-2.1 2.1a1 1 0 0 1-1.4 0L4 19", key: "fw8biw" }
    ],
    ["circle", { cx: "15.5", cy: "7.5", r: "5.5", key: "4wxmhb" }]
  ]
};
__iconData77.node;
var Key = createLucideIcon(__iconData77);

// node_modules/lucide-react/dist/esm/icons/landmark.mjs
var __iconData78 = {
  name: "landmark",
  size: 24,
  node: [
    ["path", { d: "M10 18v-7", key: "wt116b" }],
    [
      "path",
      {
        d: "M11.119 2.205a2 2 0 0 1 1.762 0l7.84 3.846A.5.5 0 0 1 20.5 7h-17a.5.5 0 0 1-.22-.949z",
        key: "yxxwt6"
      }
    ],
    ["path", { d: "M14 18v-7", key: "vav6t3" }],
    ["path", { d: "M18 18v-7", key: "aexdmj" }],
    ["path", { d: "M3 22h18", key: "8prr45" }],
    ["path", { d: "M6 18v-7", key: "1ivflk" }]
  ]
};
__iconData78.node;
var Landmark = createLucideIcon(__iconData78);

// node_modules/lucide-react/dist/esm/icons/languages.mjs
var __iconData79 = {
  name: "languages",
  size: 24,
  node: [
    ["path", { d: "m5 8 6 6", key: "1wu5hv" }],
    ["path", { d: "m4 14 6-6 2-3", key: "1k1g8d" }],
    ["path", { d: "M2 5h12", key: "or177f" }],
    ["path", { d: "M7 2h1", key: "1t2jsx" }],
    ["path", { d: "m22 22-5-10-5 10", key: "don7ne" }],
    ["path", { d: "M14 18h6", key: "1m8k6r" }]
  ]
};
__iconData79.node;
var Languages = createLucideIcon(__iconData79);

// node_modules/lucide-react/dist/esm/icons/laptop.mjs
var __iconData80 = {
  name: "laptop",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2z",
        key: "1pdavp"
      }
    ],
    ["path", { d: "M20.054 15.987H3.946", key: "14rxg9" }]
  ]
};
__iconData80.node;
var Laptop = createLucideIcon(__iconData80);

// node_modules/lucide-react/dist/esm/icons/layout-grid.mjs
var __iconData81 = {
  name: "layout-grid",
  size: 24,
  node: [
    ["rect", { width: "7", height: "7", x: "3", y: "3", rx: "1", key: "1g98yp" }],
    ["rect", { width: "7", height: "7", x: "14", y: "3", rx: "1", key: "6d4xhi" }],
    ["rect", { width: "7", height: "7", x: "14", y: "14", rx: "1", key: "nxv5o0" }],
    ["rect", { width: "7", height: "7", x: "3", y: "14", rx: "1", key: "1bb6yr" }]
  ]
};
__iconData81.node;
var LayoutGrid = createLucideIcon(__iconData81);

// node_modules/lucide-react/dist/esm/icons/leaf.mjs
var __iconData82 = {
  name: "leaf",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M11 20a10 10 0 0010-10 25.9 25.9 0 00-1.04-7.281 1 1 0 00-1.755-.325C15.833 5.5 13 5.5 9.8 6.1A7 7 0 0011 20",
        key: "1wjnjv"
      }
    ],
    ["path", { d: "M2 21a5 5 0 012.911-4.544C7.613 15.212 8.351 15.24 11 13", key: "c1ejpn" }]
  ]
};
__iconData82.node;
var Leaf = createLucideIcon(__iconData82);

// node_modules/lucide-react/dist/esm/icons/library.mjs
var __iconData83 = {
  name: "library",
  size: 24,
  node: [
    ["path", { d: "m16 6 4 14", key: "ji33uf" }],
    ["path", { d: "M12 6v14", key: "1n7gus" }],
    ["path", { d: "M8 8v12", key: "1gg7y9" }],
    ["path", { d: "M4 4v16", key: "6qkkli" }]
  ]
};
__iconData83.node;
var Library = createLucideIcon(__iconData83);

// node_modules/lucide-react/dist/esm/icons/lightbulb.mjs
var __iconData84 = {
  name: "lightbulb",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5",
        key: "1gvzjb"
      }
    ],
    ["path", { d: "M9 18h6", key: "x1upvd" }],
    ["path", { d: "M10 22h4", key: "ceow96" }]
  ]
};
__iconData84.node;
var Lightbulb = createLucideIcon(__iconData84);

// node_modules/lucide-react/dist/esm/icons/link-2.mjs
var __iconData85 = {
  name: "link-2",
  size: 24,
  node: [
    ["path", { d: "M9 17H7A5 5 0 0 1 7 7h2", key: "8i5ue5" }],
    ["path", { d: "M15 7h2a5 5 0 1 1 0 10h-2", key: "1b9ql8" }],
    ["line", { x1: "8", x2: "16", y1: "12", y2: "12", key: "1jonct" }]
  ]
};
__iconData85.node;
var Link2 = createLucideIcon(__iconData85);

// node_modules/lucide-react/dist/esm/icons/list-checks.mjs
var __iconData86 = {
  name: "list-checks",
  size: 24,
  node: [
    ["path", { d: "M13 5h8", key: "a7qcls" }],
    ["path", { d: "M13 12h8", key: "h98zly" }],
    ["path", { d: "M13 19h8", key: "c3s6r1" }],
    ["path", { d: "m3 17 2 2 4-4", key: "1jhpwq" }],
    ["path", { d: "m3 7 2 2 4-4", key: "1obspn" }]
  ]
};
__iconData86.node;
var ListChecks = createLucideIcon(__iconData86);

// node_modules/lucide-react/dist/esm/icons/loader.mjs
var __iconData87 = {
  name: "loader",
  size: 24,
  node: [
    ["path", { d: "M12 2v4", key: "3427ic" }],
    ["path", { d: "m16.2 7.8 2.9-2.9", key: "r700ao" }],
    ["path", { d: "M18 12h4", key: "wj9ykh" }],
    ["path", { d: "m16.2 16.2 2.9 2.9", key: "1bxg5t" }],
    ["path", { d: "M12 18v4", key: "jadmvz" }],
    ["path", { d: "m4.9 19.1 2.9-2.9", key: "bwix9q" }],
    ["path", { d: "M2 12h4", key: "j09sii" }],
    ["path", { d: "m4.9 4.9 2.9 2.9", key: "giyufr" }]
  ]
};
__iconData87.node;
var Loader = createLucideIcon(__iconData87);

// node_modules/lucide-react/dist/esm/icons/lock-open.mjs
var __iconData88 = {
  name: "lock-open",
  size: 24,
  node: [
    ["rect", { width: "18", height: "11", x: "3", y: "11", rx: "2", ry: "2", key: "1w4ew1" }],
    ["path", { d: "M7 11V7a5 5 0 0 1 9.9-1", key: "1mm8w8" }]
  ],
  aliases: ["unlock"]
};
__iconData88.node;
var LockOpen = createLucideIcon(__iconData88);

// node_modules/lucide-react/dist/esm/icons/lock.mjs
var __iconData89 = {
  name: "lock",
  size: 24,
  node: [
    ["rect", { width: "18", height: "11", x: "3", y: "11", rx: "2", ry: "2", key: "1w4ew1" }],
    ["path", { d: "M7 11V7a5 5 0 0 1 10 0v4", key: "fwvmzm" }]
  ]
};
__iconData89.node;
var Lock = createLucideIcon(__iconData89);

// node_modules/lucide-react/dist/esm/icons/log-in.mjs
var __iconData90 = {
  name: "log-in",
  size: 24,
  node: [
    ["path", { d: "m10 17 5-5-5-5", key: "1bsop3" }],
    ["path", { d: "M15 12H3", key: "6jk70r" }],
    ["path", { d: "M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4", key: "u53s6r" }]
  ]
};
__iconData90.node;
var LogIn = createLucideIcon(__iconData90);

// node_modules/lucide-react/dist/esm/icons/mail.mjs
var __iconData91 = {
  name: "mail",
  size: 24,
  node: [
    ["path", { d: "m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7", key: "132q7q" }],
    ["rect", { x: "2", y: "4", width: "20", height: "16", rx: "2", key: "izxlao" }]
  ]
};
__iconData91.node;
var Mail = createLucideIcon(__iconData91);

// node_modules/lucide-react/dist/esm/icons/map-pin.mjs
var __iconData92 = {
  name: "map-pin",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0",
        key: "1r0f0z"
      }
    ],
    ["circle", { cx: "12", cy: "10", r: "3", key: "ilqhr7" }]
  ]
};
__iconData92.node;
var MapPin = createLucideIcon(__iconData92);

// node_modules/lucide-react/dist/esm/icons/map.mjs
var __iconData93 = {
  name: "map",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M14.106 5.553a2 2 0 0 0 1.788 0l3.659-1.83A1 1 0 0 1 21 4.619v12.764a1 1 0 0 1-.553.894l-4.553 2.277a2 2 0 0 1-1.788 0l-4.212-2.106a2 2 0 0 0-1.788 0l-3.659 1.83A1 1 0 0 1 3 19.381V6.618a1 1 0 0 1 .553-.894l4.553-2.277a2 2 0 0 1 1.788 0z",
        key: "169xi5"
      }
    ],
    ["path", { d: "M15 5.764v15", key: "1pn4in" }],
    ["path", { d: "M9 3.236v15", key: "1uimfh" }]
  ]
};
__iconData93.node;
var Map2 = createLucideIcon(__iconData93);

// node_modules/lucide-react/dist/esm/icons/megaphone.mjs
var __iconData94 = {
  name: "megaphone",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M11 6a13 13 0 0 0 8.4-2.8A1 1 0 0 1 21 4v12a1 1 0 0 1-1.6.8A13 13 0 0 0 11 14H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z",
        key: "q8bfy3"
      }
    ],
    ["path", { d: "M6 14a12 12 0 0 0 2.4 7.2 2 2 0 0 0 3.2-2.4A8 8 0 0 1 10 14", key: "1853fq" }],
    ["path", { d: "M8 6v8", key: "15ugcq" }]
  ]
};
__iconData94.node;
var Megaphone = createLucideIcon(__iconData94);

// node_modules/lucide-react/dist/esm/icons/menu.mjs
var __iconData95 = {
  name: "menu",
  size: 24,
  node: [
    ["path", { d: "M4 5h16", key: "1tepv9" }],
    ["path", { d: "M4 12h16", key: "1lakjw" }],
    ["path", { d: "M4 19h16", key: "1djgab" }]
  ]
};
__iconData95.node;
var Menu = createLucideIcon(__iconData95);

// node_modules/lucide-react/dist/esm/icons/message-circle.mjs
var __iconData96 = {
  name: "message-circle",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719",
        key: "1sd12s"
      }
    ]
  ]
};
__iconData96.node;
var MessageCircle = createLucideIcon(__iconData96);

// node_modules/lucide-react/dist/esm/icons/minus.mjs
var __iconData97 = {
  name: "minus",
  size: 24,
  node: [["path", { d: "M5 12h14", key: "1ays0h" }]]
};
__iconData97.node;
var Minus = createLucideIcon(__iconData97);

// node_modules/lucide-react/dist/esm/icons/monitor.mjs
var __iconData98 = {
  name: "monitor",
  size: 24,
  node: [
    ["rect", { width: "20", height: "14", x: "2", y: "3", rx: "2", key: "48i651" }],
    ["line", { x1: "8", x2: "16", y1: "21", y2: "21", key: "1svkeh" }],
    ["line", { x1: "12", x2: "12", y1: "17", y2: "21", key: "vw1qmm" }]
  ]
};
__iconData98.node;
var Monitor = createLucideIcon(__iconData98);

// node_modules/lucide-react/dist/esm/icons/moon.mjs
var __iconData99 = {
  name: "moon",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401",
        key: "kfwtm"
      }
    ]
  ]
};
__iconData99.node;
var Moon = createLucideIcon(__iconData99);

// node_modules/lucide-react/dist/esm/icons/mountain.mjs
var __iconData100 = {
  name: "mountain",
  size: 24,
  node: [["path", { d: "m8 3 4 8 5-5 5 15H2L8 3z", key: "otkl63" }]]
};
__iconData100.node;
var Mountain = createLucideIcon(__iconData100);

// node_modules/lucide-react/dist/esm/icons/navigation.mjs
var __iconData101 = {
  name: "navigation",
  size: 24,
  node: [["polygon", { points: "3 11 22 2 13 21 11 13 3 11", key: "1ltx0t" }]]
};
__iconData101.node;
var Navigation = createLucideIcon(__iconData101);

// node_modules/lucide-react/dist/esm/icons/package.mjs
var __iconData102 = {
  name: "package",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z",
        key: "1a0edw"
      }
    ],
    ["path", { d: "M12 22V12", key: "d0xqtd" }],
    ["polyline", { points: "3.29 7 12 12 20.71 7", key: "ousv84" }],
    ["path", { d: "m7.5 4.27 9 5.15", key: "1c824w" }]
  ]
};
__iconData102.node;
var Package = createLucideIcon(__iconData102);

// node_modules/lucide-react/dist/esm/icons/palette.mjs
var __iconData103 = {
  name: "palette",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z",
        key: "e79jfc"
      }
    ],
    ["circle", { cx: "13.5", cy: "6.5", r: ".5", fill: "currentColor", key: "1okk4w" }],
    ["circle", { cx: "17.5", cy: "10.5", r: ".5", fill: "currentColor", key: "f64h9f" }],
    ["circle", { cx: "6.5", cy: "12.5", r: ".5", fill: "currentColor", key: "qy21gx" }],
    ["circle", { cx: "8.5", cy: "7.5", r: ".5", fill: "currentColor", key: "fotxhn" }]
  ]
};
__iconData103.node;
var Palette = createLucideIcon(__iconData103);

// node_modules/lucide-react/dist/esm/icons/pause.mjs
var __iconData104 = {
  name: "pause",
  size: 24,
  node: [
    ["rect", { x: "14", y: "3", width: "5", height: "18", rx: "1", key: "kaeet6" }],
    ["rect", { x: "5", y: "3", width: "5", height: "18", rx: "1", key: "1wsw3u" }]
  ]
};
__iconData104.node;
var Pause = createLucideIcon(__iconData104);

// node_modules/lucide-react/dist/esm/icons/pen-line.mjs
var __iconData105 = {
  name: "pen-line",
  size: 24,
  node: [
    ["path", { d: "M13 21h8", key: "1jsn5i" }],
    [
      "path",
      {
        d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
        key: "1a8usu"
      }
    ]
  ],
  aliases: ["edit-3"]
};
__iconData105.node;
var PenLine = createLucideIcon(__iconData105);

// node_modules/lucide-react/dist/esm/icons/percent.mjs
var __iconData106 = {
  name: "percent",
  size: 24,
  node: [
    ["line", { x1: "19", x2: "5", y1: "5", y2: "19", key: "1x9vlm" }],
    ["circle", { cx: "6.5", cy: "6.5", r: "2.5", key: "4mh3h7" }],
    ["circle", { cx: "17.5", cy: "17.5", r: "2.5", key: "1mdrzq" }]
  ]
};
__iconData106.node;
var Percent = createLucideIcon(__iconData106);

// node_modules/lucide-react/dist/esm/icons/phone.mjs
var __iconData107 = {
  name: "phone",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M13.832 16.568a1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 6.392 6.384",
        key: "9njp5v"
      }
    ]
  ]
};
__iconData107.node;
var Phone = createLucideIcon(__iconData107);

// node_modules/lucide-react/dist/esm/icons/plane.mjs
var __iconData108 = {
  name: "plane",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z",
        key: "1v9wt8"
      }
    ]
  ]
};
__iconData108.node;
var Plane = createLucideIcon(__iconData108);

// node_modules/lucide-react/dist/esm/icons/play.mjs
var __iconData109 = {
  name: "play",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z",
        key: "10ikf1"
      }
    ]
  ]
};
__iconData109.node;
var Play = createLucideIcon(__iconData109);

// node_modules/lucide-react/dist/esm/icons/plus.mjs
var __iconData110 = {
  name: "plus",
  size: 24,
  node: [
    ["path", { d: "M5 12h14", key: "1ays0h" }],
    ["path", { d: "M12 5v14", key: "s699le" }]
  ]
};
__iconData110.node;
var Plus = createLucideIcon(__iconData110);

// node_modules/lucide-react/dist/esm/icons/printer.mjs
var __iconData111 = {
  name: "printer",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2",
        key: "143wyd"
      }
    ],
    ["path", { d: "M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6", key: "1itne7" }],
    ["rect", { x: "6", y: "14", width: "12", height: "8", rx: "1", key: "1ue0tg" }]
  ]
};
__iconData111.node;
var Printer = createLucideIcon(__iconData111);

// node_modules/lucide-react/dist/esm/icons/rocket.mjs
var __iconData112 = {
  name: "rocket",
  size: 24,
  node: [
    ["path", { d: "M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5", key: "qeys4" }],
    [
      "path",
      {
        d: "M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09",
        key: "u4xsad"
      }
    ],
    [
      "path",
      {
        d: "M9 12a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.4 22.4 0 0 1-4 2z",
        key: "676m9"
      }
    ],
    ["path", { d: "M9 12H4s.55-3.03 2-4c1.62-1.08 5 .05 5 .05", key: "92ym6u" }]
  ]
};
__iconData112.node;
var Rocket = createLucideIcon(__iconData112);

// node_modules/lucide-react/dist/esm/icons/rotate-ccw-clock.mjs
var __iconData113 = {
  name: "rotate-ccw-clock",
  size: 24,
  node: [
    ["path", { d: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", key: "1357e3" }],
    ["path", { d: "M3 3v5h5", key: "1xhq8a" }],
    ["path", { d: "M12 7v5l4 2", key: "1fdv2h" }]
  ],
  aliases: ["history"]
};
__iconData113.node;
var RotateCcwClock = createLucideIcon(__iconData113);

// node_modules/lucide-react/dist/esm/icons/rotate-ccw.mjs
var __iconData114 = {
  name: "rotate-ccw",
  size: 24,
  node: [
    ["path", { d: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", key: "1357e3" }],
    ["path", { d: "M3 3v5h5", key: "1xhq8a" }]
  ]
};
__iconData114.node;
var RotateCcw = createLucideIcon(__iconData114);

// node_modules/lucide-react/dist/esm/icons/ruler.mjs
var __iconData115 = {
  name: "ruler",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z",
        key: "icamh8"
      }
    ],
    ["path", { d: "m14.5 12.5 2-2", key: "inckbg" }],
    ["path", { d: "m11.5 9.5 2-2", key: "fmmyf7" }],
    ["path", { d: "m8.5 6.5 2-2", key: "vc6u1g" }],
    ["path", { d: "m17.5 15.5 2-2", key: "wo5hmg" }]
  ]
};
__iconData115.node;
var Ruler = createLucideIcon(__iconData115);

// node_modules/lucide-react/dist/esm/icons/search.mjs
var __iconData116 = {
  name: "search",
  size: 24,
  node: [
    ["path", { d: "m21 21-4.34-4.34", key: "14j7rj" }],
    ["circle", { cx: "11", cy: "11", r: "8", key: "4ej97u" }]
  ]
};
__iconData116.node;
var Search = createLucideIcon(__iconData116);

// node_modules/lucide-react/dist/esm/icons/server.mjs
var __iconData117 = {
  name: "server",
  size: 24,
  node: [
    ["rect", { width: "20", height: "8", x: "2", y: "2", rx: "2", ry: "2", key: "ngkwjq" }],
    ["rect", { width: "20", height: "8", x: "2", y: "14", rx: "2", ry: "2", key: "iecqi9" }],
    ["line", { x1: "6", x2: "6.01", y1: "6", y2: "6", key: "16zg32" }],
    ["line", { x1: "6", x2: "6.01", y1: "18", y2: "18", key: "nzw8ys" }]
  ]
};
__iconData117.node;
var Server = createLucideIcon(__iconData117);

// node_modules/lucide-react/dist/esm/icons/settings.mjs
var __iconData118 = {
  name: "settings",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915",
        key: "1i5ecw"
      }
    ],
    ["circle", { cx: "12", cy: "12", r: "3", key: "1v7zrd" }]
  ]
};
__iconData118.node;
var Settings = createLucideIcon(__iconData118);

// node_modules/lucide-react/dist/esm/icons/share-2.mjs
var __iconData119 = {
  name: "share-2",
  size: 24,
  node: [
    ["circle", { cx: "18", cy: "5", r: "3", key: "gq8acd" }],
    ["circle", { cx: "6", cy: "12", r: "3", key: "w7nqdw" }],
    ["circle", { cx: "18", cy: "19", r: "3", key: "1xt0gg" }],
    ["line", { x1: "8.59", x2: "15.42", y1: "13.51", y2: "17.49", key: "47mynk" }],
    ["line", { x1: "15.41", x2: "8.59", y1: "6.51", y2: "10.49", key: "1n3mei" }]
  ]
};
__iconData119.node;
var Share2 = createLucideIcon(__iconData119);

// node_modules/lucide-react/dist/esm/icons/shield-check.mjs
var __iconData120 = {
  name: "shield-check",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
        key: "oel41y"
      }
    ],
    ["path", { d: "m9 12 2 2 4-4", key: "dzmm74" }]
  ]
};
__iconData120.node;
var ShieldCheck = createLucideIcon(__iconData120);

// node_modules/lucide-react/dist/esm/icons/shield.mjs
var __iconData121 = {
  name: "shield",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
        key: "oel41y"
      }
    ]
  ]
};
__iconData121.node;
var Shield = createLucideIcon(__iconData121);

// node_modules/lucide-react/dist/esm/icons/shopping-bag.mjs
var __iconData122 = {
  name: "shopping-bag",
  size: 24,
  node: [
    ["path", { d: "M16 10a4 4 0 0 1-8 0", key: "1ltviw" }],
    ["path", { d: "M3.103 6.034h17.794", key: "awc11p" }],
    [
      "path",
      {
        d: "M3.4 5.467a2 2 0 0 0-.4 1.2V20a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6.667a2 2 0 0 0-.4-1.2l-2-2.667A2 2 0 0 0 17 2H7a2 2 0 0 0-1.6.8z",
        key: "o988cm"
      }
    ]
  ]
};
__iconData122.node;
var ShoppingBag = createLucideIcon(__iconData122);

// node_modules/lucide-react/dist/esm/icons/shopping-cart.mjs
var __iconData123 = {
  name: "shopping-cart",
  size: 24,
  node: [
    [
      "path",
      {
        d: "m2.05 2.05 1.099-.028a1 1 0 0 1 1.008.815l2.69 14.347A1 1 0 0 0 7.83 18H18",
        key: "uebgi3"
      }
    ],
    [
      "path",
      {
        d: "M4.563 5h16.435a1 1 0 0 1 .981 1.204l-1.026 6.226A2 2 0 0 1 18.962 14H6.25",
        key: "1j7c9p"
      }
    ],
    ["circle", { cx: "18", cy: "20", r: "2", key: "t9985n" }],
    ["circle", { cx: "8", cy: "20", r: "2", key: "ckkr5m" }]
  ]
};
__iconData123.node;
var ShoppingCart = createLucideIcon(__iconData123);

// node_modules/lucide-react/dist/esm/icons/smartphone.mjs
var __iconData124 = {
  name: "smartphone",
  size: 24,
  node: [
    ["rect", { width: "14", height: "20", x: "5", y: "2", rx: "2", ry: "2", key: "1yt0o3" }],
    ["path", { d: "M12 18h.01", key: "mhygvu" }]
  ]
};
__iconData124.node;
var Smartphone = createLucideIcon(__iconData124);

// node_modules/lucide-react/dist/esm/icons/sparkles.mjs
var __iconData125 = {
  name: "sparkles",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z",
        key: "1s2grr"
      }
    ],
    ["path", { d: "M20 2v4", key: "1rf3ol" }],
    ["path", { d: "M22 4h-4", key: "gwowj6" }],
    ["circle", { cx: "4", cy: "20", r: "2", key: "6kqj1y" }]
  ],
  aliases: ["stars"]
};
__iconData125.node;
var Sparkles = createLucideIcon(__iconData125);

// node_modules/lucide-react/dist/esm/icons/star.mjs
var __iconData126 = {
  name: "star",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z",
        key: "r04s7s"
      }
    ]
  ]
};
__iconData126.node;
var Star = createLucideIcon(__iconData126);

// node_modules/lucide-react/dist/esm/icons/sun.mjs
var __iconData127 = {
  name: "sun",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "12", r: "4", key: "4exip2" }],
    ["path", { d: "M12 2v2", key: "tus03m" }],
    ["path", { d: "M12 20v2", key: "1lh1kg" }],
    ["path", { d: "m4.93 4.93 1.41 1.41", key: "149t6j" }],
    ["path", { d: "m17.66 17.66 1.41 1.41", key: "ptbguv" }],
    ["path", { d: "M2 12h2", key: "1t8f8n" }],
    ["path", { d: "M20 12h2", key: "1q8mjw" }],
    ["path", { d: "m6.34 17.66-1.41 1.41", key: "1m8zz5" }],
    ["path", { d: "m19.07 4.93-1.41 1.41", key: "1shlcs" }]
  ]
};
__iconData127.node;
var Sun = createLucideIcon(__iconData127);

// node_modules/lucide-react/dist/esm/icons/tag.mjs
var __iconData128 = {
  name: "tag",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z",
        key: "vktsd0"
      }
    ],
    ["circle", { cx: "7.5", cy: "7.5", r: ".5", fill: "currentColor", key: "kqv944" }]
  ]
};
__iconData128.node;
var Tag = createLucideIcon(__iconData128);

// node_modules/lucide-react/dist/esm/icons/target.mjs
var __iconData129 = {
  name: "target",
  size: 24,
  node: [
    ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
    ["circle", { cx: "12", cy: "12", r: "6", key: "1vlfrh" }],
    ["circle", { cx: "12", cy: "12", r: "2", key: "1c9p78" }]
  ]
};
__iconData129.node;
var Target = createLucideIcon(__iconData129);

// node_modules/lucide-react/dist/esm/icons/terminal.mjs
var __iconData130 = {
  name: "terminal",
  size: 24,
  node: [
    ["path", { d: "M12 19h8", key: "baeox8" }],
    ["path", { d: "m4 17 6-6-6-6", key: "1yngyt" }]
  ]
};
__iconData130.node;
var Terminal = createLucideIcon(__iconData130);

// node_modules/lucide-react/dist/esm/icons/thumbs-up.mjs
var __iconData131 = {
  name: "thumbs-up",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z",
        key: "emmmcr"
      }
    ],
    ["path", { d: "M7 10v12", key: "1qc93n" }]
  ]
};
__iconData131.node;
var ThumbsUp = createLucideIcon(__iconData131);

// node_modules/lucide-react/dist/esm/icons/ticket.mjs
var __iconData132 = {
  name: "ticket",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z",
        key: "qn84l0"
      }
    ],
    ["path", { d: "M13 5v2", key: "dyzc3o" }],
    ["path", { d: "M13 17v2", key: "1ont0d" }],
    ["path", { d: "M13 11v2", key: "1wjjxi" }]
  ]
};
__iconData132.node;
var Ticket = createLucideIcon(__iconData132);

// node_modules/lucide-react/dist/esm/icons/timer.mjs
var __iconData133 = {
  name: "timer",
  size: 24,
  node: [
    ["line", { x1: "10", x2: "14", y1: "2", y2: "2", key: "14vaq8" }],
    ["line", { x1: "12", x2: "15", y1: "14", y2: "11", key: "17fdiu" }],
    ["circle", { cx: "12", cy: "14", r: "8", key: "1e1u0o" }]
  ]
};
__iconData133.node;
var Timer = createLucideIcon(__iconData133);

// node_modules/lucide-react/dist/esm/icons/trash.mjs
var __iconData134 = {
  name: "trash",
  size: 24,
  node: [
    ["path", { d: "M10 11v6", key: "nco0om" }],
    ["path", { d: "M14 11v6", key: "outv1u" }],
    ["path", { d: "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", key: "miytrc" }],
    ["path", { d: "M3 6h18", key: "d0wm0j" }],
    ["path", { d: "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2", key: "e791ji" }]
  ],
  aliases: ["trash-2"]
};
__iconData134.node;
var Trash = createLucideIcon(__iconData134);

// node_modules/lucide-react/dist/esm/icons/trending-down.mjs
var __iconData135 = {
  name: "trending-down",
  size: 24,
  node: [
    ["path", { d: "M16 17h6v-6", key: "t6n2it" }],
    ["path", { d: "m22 17-8.5-8.5-5 5L2 7", key: "x473p" }]
  ]
};
__iconData135.node;
var TrendingDown = createLucideIcon(__iconData135);

// node_modules/lucide-react/dist/esm/icons/trending-up.mjs
var __iconData136 = {
  name: "trending-up",
  size: 24,
  node: [
    ["path", { d: "M16 7h6v6", key: "box55l" }],
    ["path", { d: "m22 7-8.5 8.5-5-5L2 17", key: "1t1m79" }]
  ]
};
__iconData136.node;
var TrendingUp = createLucideIcon(__iconData136);

// node_modules/lucide-react/dist/esm/icons/triangle-exclamation-point.mjs
var __iconData137 = {
  name: "triangle-exclamation-point",
  size: 24,
  node: [
    [
      "path",
      {
        d: "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3",
        key: "wmoenq"
      }
    ],
    ["path", { d: "M12 9v4", key: "juzpu7" }],
    ["path", { d: "M12 17h.01", key: "p32p05" }]
  ],
  aliases: ["alert-triangle", "triangle-alert"]
};
__iconData137.node;
var TriangleExclamationPoint = createLucideIcon(__iconData137);

// node_modules/lucide-react/dist/esm/icons/truck.mjs
var __iconData138 = {
  name: "truck",
  size: 24,
  node: [
    ["path", { d: "M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2", key: "wrbu53" }],
    ["path", { d: "M15 18H9", key: "1lyqi6" }],
    [
      "path",
      {
        d: "M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14",
        key: "lysw3i"
      }
    ],
    ["circle", { cx: "17", cy: "18", r: "2", key: "332jqn" }],
    ["circle", { cx: "7", cy: "18", r: "2", key: "19iecd" }]
  ]
};
__iconData138.node;
var Truck = createLucideIcon(__iconData138);

// node_modules/lucide-react/dist/esm/icons/tv.mjs
var __iconData139 = {
  name: "tv",
  size: 24,
  node: [
    ["path", { d: "m17 2-5 5-5-5", key: "16satq" }],
    ["rect", { width: "20", height: "15", x: "2", y: "7", rx: "2", key: "1e6viu" }]
  ]
};
__iconData139.node;
var Tv = createLucideIcon(__iconData139);

// node_modules/lucide-react/dist/esm/icons/umbrella.mjs
var __iconData140 = {
  name: "umbrella",
  size: 24,
  node: [
    ["path", { d: "M12 13v7a2 2 0 0 0 4 0", key: "rpgb42" }],
    ["path", { d: "M12 2v2", key: "tus03m" }],
    [
      "path",
      {
        d: "M20.992 13a1 1 0 0 0 .97-1.274 10.284 10.284 0 0 0-19.923 0A1 1 0 0 0 3 13z",
        key: "124nyo"
      }
    ]
  ]
};
__iconData140.node;
var Umbrella = createLucideIcon(__iconData140);

// node_modules/lucide-react/dist/esm/icons/upload.mjs
var __iconData141 = {
  name: "upload",
  size: 24,
  node: [
    ["path", { d: "M12 3v12", key: "1x0j5s" }],
    ["path", { d: "m17 8-5-5-5 5", key: "7q97r8" }],
    ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", key: "ih7n3h" }]
  ]
};
__iconData141.node;
var Upload = createLucideIcon(__iconData141);

// node_modules/lucide-react/dist/esm/icons/user-check.mjs
var __iconData142 = {
  name: "user-check",
  size: 24,
  node: [
    ["path", { d: "m16 11 2 2 4-4", key: "9rsbq5" }],
    ["path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", key: "1yyitq" }],
    ["circle", { cx: "9", cy: "7", r: "4", key: "nufk8" }]
  ]
};
__iconData142.node;
var UserCheck = createLucideIcon(__iconData142);

// node_modules/lucide-react/dist/esm/icons/user-plus.mjs
var __iconData143 = {
  name: "user-plus",
  size: 24,
  node: [
    ["path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", key: "1yyitq" }],
    ["circle", { cx: "9", cy: "7", r: "4", key: "nufk8" }],
    ["line", { x1: "19", x2: "19", y1: "8", y2: "14", key: "1bvyxn" }],
    ["line", { x1: "22", x2: "16", y1: "11", y2: "11", key: "1shjgl" }]
  ]
};
__iconData143.node;
var UserPlus = createLucideIcon(__iconData143);

// node_modules/lucide-react/dist/esm/icons/user.mjs
var __iconData144 = {
  name: "user",
  size: 24,
  node: [
    ["path", { d: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2", key: "975kel" }],
    ["circle", { cx: "12", cy: "7", r: "4", key: "17ys0d" }]
  ]
};
__iconData144.node;
var User = createLucideIcon(__iconData144);

// node_modules/lucide-react/dist/esm/icons/users.mjs
var __iconData145 = {
  name: "users",
  size: 24,
  node: [
    ["path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", key: "1yyitq" }],
    ["path", { d: "M16 3.128a4 4 0 0 1 0 7.744", key: "16gr8j" }],
    ["path", { d: "M22 21v-2a4 4 0 0 0-3-3.87", key: "kshegd" }],
    ["circle", { cx: "9", cy: "7", r: "4", key: "nufk8" }]
  ]
};
__iconData145.node;
var Users = createLucideIcon(__iconData145);

// node_modules/lucide-react/dist/esm/icons/utensils.mjs
var __iconData146 = {
  name: "utensils",
  size: 24,
  node: [
    ["path", { d: "M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2", key: "cjf0a3" }],
    ["path", { d: "M7 2v20", key: "1473qp" }],
    ["path", { d: "M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7", key: "j28e5" }]
  ],
  aliases: ["fork-knife"]
};
__iconData146.node;
var Utensils = createLucideIcon(__iconData146);

// node_modules/lucide-react/dist/esm/icons/wallet.mjs
var __iconData147 = {
  name: "wallet",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1",
        key: "18etb6"
      }
    ],
    ["path", { d: "M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4", key: "xoc0q4" }]
  ]
};
__iconData147.node;
var Wallet = createLucideIcon(__iconData147);

// node_modules/lucide-react/dist/esm/icons/wifi.mjs
var __iconData148 = {
  name: "wifi",
  size: 24,
  node: [
    ["path", { d: "M12 20h.01", key: "zekei9" }],
    ["path", { d: "M2 8.82a15 15 0 0 1 20 0", key: "dnpr2z" }],
    ["path", { d: "M5 12.859a10 10 0 0 1 14 0", key: "1x1e6c" }],
    ["path", { d: "M8.5 16.429a5 5 0 0 1 7 0", key: "1bycff" }]
  ]
};
__iconData148.node;
var Wifi = createLucideIcon(__iconData148);

// node_modules/lucide-react/dist/esm/icons/wrench.mjs
var __iconData149 = {
  name: "wrench",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z",
        key: "1ngwbx"
      }
    ]
  ]
};
__iconData149.node;
var Wrench = createLucideIcon(__iconData149);

// node_modules/lucide-react/dist/esm/icons/x.mjs
var __iconData150 = {
  name: "x",
  size: 24,
  node: [
    ["path", { d: "M18 6 6 18", key: "1bl5f8" }],
    ["path", { d: "m6 6 12 12", key: "d8bk6v" }]
  ]
};
__iconData150.node;
var X = createLucideIcon(__iconData150);

// node_modules/lucide-react/dist/esm/icons/zap.mjs
var __iconData151 = {
  name: "zap",
  size: 24,
  node: [
    [
      "path",
      {
        d: "M15.914 4a1.5 1.5 0 00-2.474-1.561l-9 9A1.5 1.5 0 005.5 14h4.002a.5.5 0 01.471.666L8.086 20a1.5 1.5 0 002.475 1.56l9-9A1.5 1.5 0 0018.5 10h-3.997a.5.5 0 01-.472-.667z",
        key: "1v7up4"
      }
    ]
  ]
};
__iconData151.node;
var Zap = createLucideIcon(__iconData151);

// public/src/react-panels/rich-ui/core/evaluator.ts
var EvaluationError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "EvaluationError";
  }
};
var fail2 = (message) => {
  throw new EvaluationError(message);
};
function numeric(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1e12)
    return fail2("Expected bounded finite number");
  return value;
}
function bounded(value) {
  if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > 1e12))
    return fail2("Numeric result out of bounds");
  if (typeof value === "string" && value.length > LIMITS.string)
    return fail2("String result too long");
  return value;
}
function evaluate(expr, state = /* @__PURE__ */ Object.create(null)) {
  let safe;
  try {
    safe = parseRichSpec({ version: 1, nodes: [{ type: "computed", expr }] }).nodes[0].expr;
  } catch (error) {
    throw new EvaluationError(
      error instanceof Error ? error.message : "Invalid expression"
    );
  }
  let steps = 0;
  function run(value) {
    if (++steps > LIMITS.evaluationSteps)
      return fail2("Evaluation budget exceeded");
    if (value === null || typeof value !== "object") return bounded(value);
    if ("state" in value) {
      const d = Object.getOwnPropertyDescriptor(state, value.state);
      if (!d) return null;
      if (!("value" in d)) return fail2("State accessors forbidden");
      const x = d.value;
      if (x !== null && !["number", "string", "boolean"].includes(typeof x))
        return fail2("State must contain scalars");
      return bounded(x);
    }
    const args = value.args;
    if (value.op === "and") {
      for (const a2 of args) if (!run(a2)) return false;
      return true;
    }
    if (value.op === "or") {
      for (const a2 of args) if (run(a2)) return true;
      return false;
    }
    const a = args.map(run);
    const n = (i) => numeric(a[i]);
    let out;
    switch (value.op) {
      case "add":
        out = a.reduce((s, x) => numeric(s + numeric(x)), 0);
        break;
      case "sub":
        out = n(0) - n(1);
        break;
      case "mul":
        out = a.reduce((s, x) => numeric(s * numeric(x)), 1);
        break;
      case "div":
        if (n(1) === 0) return fail2("Division by zero");
        out = n(0) / n(1);
        break;
      case "mod":
        if (n(1) === 0) return fail2("Division by zero");
        out = n(0) % n(1);
        break;
      case "pow":
        if (Math.abs(n(1)) > 100) return fail2("Exponent out of bounds");
        out = Math.pow(n(0), n(1));
        break;
      case "min":
        out = Math.min(...a.map(numeric));
        break;
      case "max":
        out = Math.max(...a.map(numeric));
        break;
      case "abs":
        out = Math.abs(n(0));
        break;
      case "floor":
        out = Math.floor(n(0));
        break;
      case "ceil":
        out = Math.ceil(n(0));
        break;
      case "round": {
        const digits = a.length === 2 ? n(1) : 0;
        if (!Number.isInteger(digits) || digits < 0 || digits > 12)
          return fail2("Invalid rounding precision");
        const factor = 10 ** digits;
        out = Math.round(n(0) * factor) / factor;
        break;
      }
      case "eq":
        out = a[0] === a[1];
        break;
      case "ne":
        out = a[0] !== a[1];
        break;
      case "gt":
        out = n(0) > n(1);
        break;
      case "gte":
        out = n(0) >= n(1);
        break;
      case "lt":
        out = n(0) < n(1);
        break;
      case "lte":
        out = n(0) <= n(1);
        break;
      case "not":
        out = !a[0];
        break;
      case "concat": {
        let s = "";
        for (const x of a) {
          s += String(x ?? "");
          if (s.length > LIMITS.string) return fail2("String result too long");
        }
        out = s;
        break;
      }
      case "format": {
        if (typeof a[0] !== "string")
          return fail2("Format template must be string");
        let length = 0;
        out = a[0].replace(/\{(\d{1,3})\}/g, (_match, index) => {
          const position = Number(index) + 1;
          const replacement = position < a.length ? String(a[position] ?? "") : "";
          length += replacement.length;
          if (length > LIMITS.string) return fail2("Format result too long");
          return replacement;
        });
        break;
      }
      default:
        return fail2("Unsupported operation");
    }
    return bounded(out);
  }
  return run(safe);
}
function getInitialState(input, parsed = false) {
  const spec = parsed ? input : parseRichSpec(input);
  const state = /* @__PURE__ */ Object.create(null);
  for (const [key2, value] of Object.entries(spec.initialState ?? {}))
    state[key2] = value;
  const set = (key2, value) => {
    assertSafeKey(key2);
    if (!Object.hasOwn(state, key2)) {
      if (Object.keys(state).length >= LIMITS.stateKeys)
        throw new RichValidationError("Too many state keys");
      state[key2] = value;
    }
  };
  function walk(nodes) {
    for (const node of nodes) {
      switch (node.type) {
        case "input":
          set(node.stateKey, node.inputType === "number" ? 0 : "");
          break;
        case "select":
          set(node.stateKey, node.options[0]?.value ?? null);
          break;
        case "checkbox":
          set(node.stateKey, false);
          break;
        case "radio":
        case "segmented":
          set(node.stateKey, node.options[0]?.value ?? null);
          break;
        case "slider":
          set(node.stateKey, node.min);
          break;
        case "switch":
          set(node.stateKey, false);
          break;
        case "tabs":
          set(node.stateKey, node.tabs[0]?.id ?? null);
          for (const tab of node.tabs) walk(tab.children);
          break;
      }
      if ("children" in node) walk(node.children);
      if (node.type === "conditional" && node.elseChildren)
        walk(node.elseChildren);
    }
  }
  walk(spec.nodes);
  return state;
}

// public/src/react-panels/rich-ui/ui/persistence.ts
var PREFIX = "dsh-rich-ui:state:v1:";
var MAX_RECORD = 32768;
function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map(
    (k) => `${JSON.stringify(k)}:${canonical(value[k])}`
  ).join(",")}}`;
}
function hash(text) {
  let a = 2166136261, b = 5381;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b, 33) ^ c;
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}
function contentFingerprint(spec) {
  return hash(canonical(spec));
}
function persistenceStorageKey(owner) {
  return PREFIX + hash(owner);
}
function storage() {
  try {
    return typeof window === "undefined" ? void 0 : window.sessionStorage;
  } catch {
    return void 0;
  }
}
function rules(spec) {
  const result = /* @__PURE__ */ new Map();
  const excluded = /* @__PURE__ */ new Set();
  const add = (key2, valid) => {
    assertSafeKey(key2);
    result.set(key2, [...result.get(key2) ?? [], valid]);
  };
  function walk(nodes) {
    for (const node of nodes) {
      switch (node.type) {
        case "input":
          excluded.add(node.stateKey);
          break;
        case "switch":
        case "checkbox":
          add(node.stateKey, (v) => typeof v === "boolean");
          break;
        case "select":
        case "radio":
        case "segmented":
          add(node.stateKey, (v) => node.options.some((o) => o.value === v));
          break;
        case "tabs":
          add(node.stateKey, (v) => node.tabs.some((t) => t.id === v));
          node.tabs.forEach((t) => walk(t.children));
          break;
        case "slider":
          add(node.stateKey, (v) => {
            if (typeof v !== "number" || !Number.isFinite(v) || v < node.min || v > node.max)
              return false;
            const steps = (v - node.min) / (node.step ?? 1);
            return Number.isFinite(steps) && Math.abs(steps - Math.round(steps)) < 1e-7;
          });
          break;
      }
      if ("children" in node) walk(node.children);
      if (node.type === "conditional" && node.elseChildren)
        walk(node.elseChildren);
    }
  }
  walk(spec.nodes);
  for (const key2 of excluded) result.delete(key2);
  return result;
}
function scalar2(value) {
  return value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e12 || typeof value === "string" && value.length <= LIMITS.string;
}
function filtered(spec, state) {
  const out = /* @__PURE__ */ Object.create(null);
  for (const [key2, validators] of rules(spec)) {
    const descriptor = Object.getOwnPropertyDescriptor(state, key2);
    if (!descriptor || !("value" in descriptor)) continue;
    const value = descriptor.value;
    if (scalar2(value) && validators.every((valid) => valid(value)))
      out[key2] = value;
  }
  return out;
}
function loadPersistedState(spec, owner) {
  const initial = getInitialState(spec);
  if (!owner || owner.length > 1024) return initial;
  try {
    const raw = storage()?.getItem(persistenceStorageKey(owner));
    if (!raw || raw.length > MAX_RECORD) return initial;
    const record = JSON.parse(raw);
    if (!record || typeof record !== "object" || Array.isArray(record))
      return initial;
    const data = record;
    if (data.version !== 1 || data.fingerprint !== contentFingerprint(spec) || !data.state || typeof data.state !== "object" || Array.isArray(data.state))
      return initial;
    const values = data.state;
    if (Object.keys(values).length > LIMITS.stateKeys) return initial;
    for (const key2 of Object.keys(values)) assertSafeKey(key2);
    return Object.assign(initial, filtered(spec, values));
  } catch {
    return initial;
  }
}
function savePersistedState(spec, owner, state) {
  if (!owner || owner.length > 1024) return;
  try {
    const record = JSON.stringify({
      version: 1,
      fingerprint: contentFingerprint(spec),
      state: filtered(spec, state)
    });
    if (record.length <= MAX_RECORD)
      storage()?.setItem(persistenceStorageKey(owner), record);
  } catch {
  }
}
function clearPersistedState(owner) {
  if (!owner || owner.length > 1024) return;
  try {
    storage()?.removeItem(persistenceStorageKey(owner));
  } catch {
  }
}

// public/src/react-panels/rich-ui/ui/primitives/index.tsx
import React, {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState
} from "../shared/react.js?v=^19.3.1";

// public/src/react-panels/rich-ui/ui/primitives/primitives.css
var primitives_default = `.ru-primitive-demo-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 1rem;
}
.ru-primitive-popover,
.ru-primitive-tooltip,
.ru-primitive-gallery {
  position: relative;
  display: inline-block;
  color: inherit;
  font: inherit;
}
.ru-primitive-trigger,
.ru-primitive-lightbox button {
  font: inherit;
  color: inherit;
  background: var(--ru-primitive-surface, Canvas);
  border: 1px solid var(--ru-primitive-border, GrayText);
  border-radius: 0.5rem;
  padding: 0.45rem 0.7rem;
  cursor: pointer;
}
.ru-primitive-trigger:disabled {
  opacity: 0.5;
  cursor: default;
}
.ru-primitive-popover-panel {
  position: absolute;
  z-index: 20;
  inset-block-start: calc(100% + 0.4rem);
  inset-inline-start: 0;
  box-sizing: border-box;
  min-width: min(15rem, 80vw);
  max-width: min(26rem, 85vw);
  max-height: 65dvh;
  overflow: auto;
  padding: 1rem;
  border: 1px solid var(--ru-primitive-border, GrayText);
  border-radius: 0.65rem;
  background: var(--ru-primitive-surface, Canvas);
  color: var(--ru-primitive-ink, CanvasText);
  box-shadow: 0 0.5rem 1.5rem #0002;
}
.ru-primitive-tooltip-text {
  position: absolute;
  z-index: 30;
  inset-block-end: 100%;
  inset-inline-start: 50%;
  transform: translateX(-50%);
  width: max-content;
  max-width: min(20rem, 80vw);
  padding: 0.4rem 0.6rem;
  border-radius: 0.35rem;
  background: var(--ru-primitive-tooltip-bg, #202020);
  color: var(--ru-primitive-tooltip-ink, #fff);
  font-size: 0.8rem;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.ru-primitive-lightbox {
  box-sizing: border-box;
  width: min(64rem, 94vw);
  max-width: 94vw;
  max-height: 94dvh;
  padding: 1rem;
  border: 1px solid var(--ru-primitive-border, GrayText);
  border-radius: 0.85rem;
  background: var(--ru-primitive-surface, Canvas);
  color: var(--ru-primitive-ink, CanvasText);
}
.ru-primitive-lightbox::backdrop {
  background: #000a;
}
.ru-primitive-lightbox-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}
.ru-primitive-lightbox-header h2 {
  margin: 0;
  font: inherit;
  font-weight: 600;
  overflow-wrap: anywhere;
  min-width: 0;
}
.ru-primitive-lightbox-header button {
  flex-shrink: 0;
}
.ru-primitive-lightbox-image {
  display: grid;
  place-items: center;
  min-height: 8rem;
  margin-block: 1rem;
}
.ru-primitive-lightbox-image img {
  display: block;
  max-width: 100%;
  max-height: 68dvh;
  object-fit: contain;
}
.ru-primitive-lightbox-controls {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 1rem;
}
.ru-primitive-trigger:focus-visible,
.ru-primitive-lightbox button:focus-visible,
.ru-primitive-popover-panel:focus-visible {
  outline: 2px solid Highlight;
  outline-offset: 3px;
}
/* Follow the surface's own theme, never the OS: the lab and Harness force a
   theme that may differ from prefers-color-scheme, and native controls must
   match the surface they are drawn on. */
.ru-primitive-popover-panel,
.ru-primitive-lightbox,
.ru-primitive-trigger {
  color-scheme: inherit;
}
.ru-primitive-popover-panel label {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  margin-bottom: 0.75rem;
  font-size: 0.875rem;
}
.ru-primitive-popover-panel input {
  box-sizing: border-box;
  width: 100%;
  font: inherit;
  color: var(--ru-ink, CanvasText);
  background: var(--ru-surface, Canvas);
  border: 1px solid var(--ru-border, GrayText);
  border-radius: 0.4rem;
  padding: 0.45rem 0.55rem;
}
.ru-primitive-popover-panel button {
  font: inherit;
  color: var(--ru-ink, CanvasText);
  background: var(--ru-surface, Canvas);
  border: 1px solid var(--ru-border, GrayText);
  border-radius: 0.45rem;
  padding: 0.45rem 0.7rem;
  cursor: pointer;
}
.ru-primitive-popover-panel input:focus-visible,
.ru-primitive-popover-panel button:focus-visible {
  outline: 2px solid var(--ru-accent, Highlight);
  outline-offset: 2px;
}
[data-theme="dark"] .ru-primitive-gallery,
[data-theme="dark"] .ru-primitive-popover {
  --ru-primitive-surface: #252525;
  --ru-primitive-ink: #eee;
  --ru-primitive-border: #666;
}
[data-theme="light"] .ru-primitive-gallery,
[data-theme="light"] .ru-primitive-popover {
  --ru-primitive-surface: #fff;
  --ru-primitive-ink: #202020;
  --ru-primitive-border: #888;
}
.ru-primitive-lightbox-caption {
  margin: 0.75rem 0 0;
  font-size: 0.85rem;
  line-height: 1.5;
  text-align: center;
  opacity: 0.75;
}
`;

// public/src/react-panels/rich-ui/ui/primitives/index.tsx
import { jsx, jsxs } from "../shared/react-jsx-runtime.js?v=^19.3.1";
var focusable = 'button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
function activeWithin(element) {
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? root.activeElement : document.activeElement;
}
function useViewportPlacement(open, anchor, panel, preferAbove = false) {
  useLayoutEffect(() => {
    const element = panel.current;
    const target = anchor.current;
    if (!open || !element || !target) return;
    const viewport = window.visualViewport;
    const place = () => {
      element.style.transform = "";
      element.style.maxHeight = "";
      const bounds = target.getBoundingClientRect();
      const margin = 8;
      const left = (viewport?.offsetLeft ?? 0) + margin;
      const top = (viewport?.offsetTop ?? 0) + margin;
      const right = left + (viewport?.width ?? window.innerWidth) - margin * 2;
      const bottom = top + (viewport?.height ?? window.innerHeight) - margin * 2;
      const rect = element.getBoundingClientRect();
      const gap = preferAbove ? 0 : 6;
      const above = Math.max(0, bounds.top - top - gap);
      const below = Math.max(0, bottom - bounds.bottom - gap);
      const useAbove = preferAbove ? above >= rect.height || above > below : below < rect.height && above > below;
      element.style.maxHeight = `${Math.min(rect.height, useAbove ? above : below)}px`;
      const sized = element.getBoundingClientRect();
      const x = Math.max(left, Math.min(sized.left, right - sized.width));
      const y = Math.max(
        top,
        useAbove ? bounds.top - gap - sized.height : bounds.bottom + gap
      );
      element.style.transform = `${preferAbove ? "translateX(-50%) " : ""}translate(${x - sized.left}px, ${y - sized.top}px)`;
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    observer?.observe(element);
    observer?.observe(target);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
      observer?.disconnect();
    };
  }, [open, anchor, panel, preferAbove]);
}
function Popover({ label, children }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const container = useRef(null);
  const trigger = useRef(null);
  const panel = useRef(null);
  useViewportPlacement(open, trigger, panel);
  useEffect(() => {
    if (!open) return;
    (panel.current?.querySelector(focusable) ?? panel.current)?.focus({ preventScroll: true });
    const close = () => {
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    };
    const pointer = (event) => {
      if (container.current && !event.composedPath().includes(container.current)) setOpen(false);
    };
    const key2 = (event) => {
      if (event.key === "Escape" && container.current && event.composedPath().includes(container.current)) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    document.addEventListener("pointerdown", pointer);
    document.addEventListener("keydown", key2);
    return () => {
      document.removeEventListener("pointerdown", pointer);
      document.removeEventListener("keydown", key2);
    };
  }, [open]);
  return /* @__PURE__ */ jsxs(
    "span",
    {
      className: "ru-primitive-popover",
      ref: container,
      onBlur: (event) => {
        if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          setOpen(false);
      },
      children: [
        /* @__PURE__ */ jsx(
          "button",
          {
            className: "ru-primitive-trigger",
            type: "button",
            ref: trigger,
            "aria-expanded": open,
            "aria-controls": open ? id : void 0,
            onClick: () => setOpen((value) => !value),
            children: label
          }
        ),
        open && /* @__PURE__ */ jsx(
          "div",
          {
            className: "ru-primitive-popover-panel",
            id,
            ref: panel,
            tabIndex: -1,
            role: "region",
            "aria-label": label,
            children
          }
        )
      ]
    }
  );
}
function Tooltip({ text, children }) {
  const id = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = (hovered || focused) && !dismissed;
  const anchor = useRef(null);
  const panel = useRef(null);
  useViewportPlacement(open, anchor, panel, true);
  useEffect(() => {
    if (!open) return;
    const key2 = (event) => {
      if (event.key === "Escape") {
        setDismissed(true);
        event.stopPropagation();
      }
    };
    document.addEventListener("keydown", key2);
    return () => document.removeEventListener("keydown", key2);
  }, [open]);
  const describedBy = [children.props["aria-describedby"], open ? id : void 0].filter(Boolean).join(" ") || void 0;
  return /* @__PURE__ */ jsxs(
    "span",
    {
      className: "ru-primitive-tooltip",
      ref: anchor,
      onMouseEnter: () => {
        setHovered(true);
        if (!focused) setDismissed(false);
      },
      onMouseLeave: () => {
        setHovered(false);
        if (!focused) setDismissed(false);
      },
      onFocus: () => {
        setFocused(true);
        if (!hovered) setDismissed(false);
      },
      onBlur: (event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
          if (!hovered) setDismissed(false);
        }
      },
      children: [
        React.cloneElement(children, { "aria-describedby": describedBy }),
        open && /* @__PURE__ */ jsx(
          "span",
          {
            className: "ru-primitive-tooltip-text",
            role: "tooltip",
            id,
            ref: panel,
            children: text
          }
        )
      ]
    }
  );
}
function ImageLightbox({
  src,
  alt,
  label = "Open gallery",
  initialIndex = 0,
  captions
}) {
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  const trigger = useRef(null);
  const dialog = useRef(null);
  const closeButton = useRef(null);
  const titleId = useId();
  const current = Math.min(index, Math.max(0, src.length - 1));
  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    setFailed(false);
  }, [current, src[current]]);
  useEffect(() => {
    if (!open || src.length < 2) return;
    for (const step of [1, -1]) {
      const near = new Image();
      near.src = src[(current + step + src.length) % src.length];
    }
  }, [open, current, src]);
  useEffect(() => {
    if (!open) return;
    const node = dialog.current;
    node.showModal();
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      node.close();
      trigger.current?.focus({ preventScroll: true });
    };
  }, [open]);
  useEffect(() => {
    if (!src.length && open) setOpen(false);
  }, [src.length, open]);
  return /* @__PURE__ */ jsxs("span", { className: "ru-primitive-gallery", children: [
    /* @__PURE__ */ jsx(
      "button",
      {
        className: "ru-primitive-trigger",
        type: "button",
        ref: trigger,
        disabled: !src.length,
        "aria-haspopup": "dialog",
        onClick: () => {
          setIndex(
            Number.isFinite(initialIndex) ? Math.min(Math.max(0, Math.trunc(initialIndex)), src.length - 1) : 0
          );
          setFailed(false);
          setOpen(true);
        },
        children: label
      }
    ),
    open && /* @__PURE__ */ jsxs(
      "dialog",
      {
        className: "ru-primitive-lightbox",
        ref: dialog,
        "aria-labelledby": titleId,
        onCancel: (event) => {
          event.preventDefault();
          close();
        },
        onClick: (event) => {
          if (event.target === event.currentTarget) {
            const bounds = event.currentTarget.getBoundingClientRect();
            if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)
              close();
          }
        },
        onKeyDown: (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
          }
          if (event.key === "ArrowRight") {
            event.preventDefault();
            setIndex((current + 1) % src.length);
          }
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            setIndex((current - 1 + src.length) % src.length);
          }
          if (event.key === "Home") {
            event.preventDefault();
            setIndex(0);
          }
          if (event.key === "End") {
            event.preventDefault();
            setIndex(src.length - 1);
          }
          if (event.key === "Tab") {
            const active = activeWithin(event.currentTarget);
            const controls = Array.from(
              event.currentTarget.querySelectorAll(focusable)
            );
            const first = controls[0], last = controls[controls.length - 1];
            if (event.shiftKey && (active === first || !event.currentTarget.contains(active))) {
              event.preventDefault();
              last?.focus({ preventScroll: true });
            } else if (!event.shiftKey && (active === last || !event.currentTarget.contains(active))) {
              event.preventDefault();
              first?.focus({ preventScroll: true });
            }
          }
        },
        children: [
          /* @__PURE__ */ jsxs("div", { className: "ru-primitive-lightbox-header", children: [
            /* @__PURE__ */ jsx("h2", { id: titleId, children: alt }),
            /* @__PURE__ */ jsx("button", { type: "button", ref: closeButton, onClick: close, children: "Close gallery" })
          ] }),
          /* @__PURE__ */ jsx("div", { className: "ru-primitive-lightbox-image", children: failed ? /* @__PURE__ */ jsx("p", { role: "status", children: "Image unavailable" }) : /* @__PURE__ */ jsx(
            "img",
            {
              src: src[current],
              alt,
              onError: () => setFailed(true)
            }
          ) }),
          captions?.[current] && /* @__PURE__ */ jsx("p", { className: "ru-primitive-lightbox-caption", children: captions[current] }),
          /* @__PURE__ */ jsxs("div", { className: "ru-primitive-lightbox-controls", children: [
            src.length > 1 && /* @__PURE__ */ jsx(
              "button",
              {
                type: "button",
                "aria-label": "Previous image",
                onClick: () => setIndex((current - 1 + src.length) % src.length),
                children: "\u2190"
              }
            ),
            /* @__PURE__ */ jsxs("span", { role: "status", "aria-live": "polite", children: [
              current + 1,
              " / ",
              src.length
            ] }),
            src.length > 1 && /* @__PURE__ */ jsx(
              "button",
              {
                type: "button",
                "aria-label": "Next image",
                onClick: () => setIndex((current + 1) % src.length),
                children: "\u2192"
              }
            )
          ] })
        ]
      }
    )
  ] });
}

// public/src/react-panels/rich-ui/ui/Gallery.tsx
import { useEffect as useEffect2, useState as useState3 } from "../shared/react.js?v=^19.3.1";

// public/src/react-panels/rich-ui/ui/Picture.tsx
import { useState as useState2 } from "../shared/react.js?v=^19.3.1";
import { jsx as jsx2, jsxs as jsxs2 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
function Picture({
  src,
  alt,
  ...props
}) {
  const [failedSrc, setFailedSrc] = useState2();
  return failedSrc === src ? /* @__PURE__ */ jsxs2(
    "div",
    {
      className: `ru-image-fallback ${props.className ?? ""}`,
      role: "img",
      "aria-label": alt,
      children: [
        /* @__PURE__ */ jsx2(ImageOff, { size: 22 }),
        /* @__PURE__ */ jsx2("span", { children: "Image unavailable" })
      ]
    }
  ) : /* @__PURE__ */ jsx2(
    "img",
    {
      ...props,
      src,
      alt,
      loading: "lazy",
      referrerPolicy: "no-referrer",
      onError: () => setFailedSrc(src)
    }
  );
}

// public/src/react-panels/rich-ui/ui/Gallery.tsx
import { jsx as jsx3, jsxs as jsxs3 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
function normalizeGalleryImages(images, fallbackAlt) {
  return (images ?? []).map(
    (entry, index) => typeof entry === "string" ? { src: entry, alt: `${fallbackAlt} \u2014 image ${index + 1}` } : entry
  );
}
function InlineGallery({ images, label }) {
  const [index, setIndex] = useState3(0);
  const signature = images.map((image) => image.src).join("\n");
  useEffect2(() => setIndex(0), [signature]);
  if (images.length === 0) return null;
  const current = Math.min(index, images.length - 1);
  const frame = images[current];
  const move = (step) => setIndex(Math.min(images.length - 1, Math.max(0, current + step)));
  return /* @__PURE__ */ jsxs3("figure", { className: "ru-gallery", "aria-label": label, children: [
    /* @__PURE__ */ jsx3("div", { className: "ru-gallery-frame", children: /* @__PURE__ */ jsx3(
      Picture,
      {
        src: frame.src,
        alt: frame.alt,
        className: "ru-gallery-photo"
      },
      `${current}:${frame.src}`
    ) }),
    /* @__PURE__ */ jsx3("figcaption", { className: "ru-gallery-caption", children: /* @__PURE__ */ jsx3("span", { children: frame.caption ?? frame.alt }) }),
    images.length > 1 && /* @__PURE__ */ jsxs3(
      "div",
      {
        className: "ru-gallery-controls",
        onKeyDown: (event) => {
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            move(-1);
          }
          if (event.key === "ArrowRight") {
            event.preventDefault();
            move(1);
          }
        },
        children: [
          /* @__PURE__ */ jsx3(
            "button",
            {
              type: "button",
              "aria-label": "Previous image",
              disabled: current === 0,
              onClick: () => move(-1),
              children: /* @__PURE__ */ jsx3(ChevronLeft, { size: 15, "aria-hidden": "true" })
            }
          ),
          /* @__PURE__ */ jsxs3("output", { "aria-live": "polite", children: [
            current + 1,
            " / ",
            images.length
          ] }),
          /* @__PURE__ */ jsx3(
            "button",
            {
              type: "button",
              "aria-label": "Next image",
              disabled: current === images.length - 1,
              onClick: () => move(1),
              children: /* @__PURE__ */ jsx3(ChevronRight, { size: 15, "aria-hidden": "true" })
            }
          )
        ]
      }
    )
  ] });
}

// public/src/react-panels/rich-ui/ui/EntityList.tsx
import { jsx as jsx4, jsxs as jsxs4 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
function shapeOf(entity, layout) {
  return entity.thumbShape ?? (layout === "feature" ? "landscape" : "poster");
}
function thumbClass(entity, layout) {
  return `ru-poster-thumb ru-poster-${shapeOf(entity, layout)}`;
}
function Badge({ entity }) {
  if (!entity.badge) return null;
  return /* @__PURE__ */ jsxs4(
    "span",
    {
      className: "ru-entity-badge",
      "data-tone": entity.badge.tone ?? "success",
      children: [
        /* @__PURE__ */ jsx4(Check, { size: 13, "aria-hidden": "true" }),
        entity.badge.label
      ]
    }
  );
}
function Sources({ entity }) {
  if (!entity.sources?.length) return null;
  return /* @__PURE__ */ jsx4("span", { className: "ru-entity-sources", children: entity.sources.map((source) => /* @__PURE__ */ jsxs4(
    "a",
    {
      href: source.url,
      target: "_blank",
      rel: "noopener noreferrer",
      children: [
        /* @__PURE__ */ jsx4(ExternalLink, { size: 13, "aria-hidden": "true" }),
        source.title
      ]
    },
    source.url
  )) });
}
function EntityList({
  node,
  entities: pool,
  onOpen
}) {
  const entities = node.entityIds.map((id) => pool.find((entry) => entry.id === id)).filter((entry) => Boolean(entry));
  if (entities.length === 0) return null;
  const layout = node.layout === "feature" ? "feature" : "compact";
  if (layout === "feature")
    return /* @__PURE__ */ jsx4("ul", { className: "ru-entity-rows", "data-layout": "feature", children: entities.map((entity) => /* @__PURE__ */ jsxs4(
      "li",
      {
        className: "ru-entity-feature",
        "data-shape": shapeOf(entity, "feature"),
        "data-media": entity.image ? "image" : "none",
        children: [
          entity.image && /* @__PURE__ */ jsx4(
            "button",
            {
              type: "button",
              className: `ru-feature-media ru-feature-media-${shapeOf(
                entity,
                "feature"
              )}`,
              onClick: () => onOpen(entity.id),
              "aria-label": `Details: ${entity.title}`,
              children: /* @__PURE__ */ jsx4(
                Picture,
                {
                  src: entity.image,
                  alt: "",
                  className: thumbClass(entity, "feature")
                }
              )
            }
          ),
          /* @__PURE__ */ jsxs4("div", { className: "ru-feature-body", children: [
            /* @__PURE__ */ jsx4("span", { className: "ru-eyebrow", children: entity.kind }),
            /* @__PURE__ */ jsx4("h3", { className: "ru-feature-title", children: /* @__PURE__ */ jsx4("button", { type: "button", onClick: () => onOpen(entity.id), children: entity.title }) }),
            entity.subtitle && /* @__PURE__ */ jsx4("p", { className: "ru-feature-subtitle", children: entity.subtitle }),
            entity.description && /* @__PURE__ */ jsx4("p", { className: "ru-feature-description", children: entity.description }),
            entity.badge && /* @__PURE__ */ jsx4(Badge, { entity }),
            /* @__PURE__ */ jsx4(Sources, { entity })
          ] })
        ]
      },
      entity.id
    )) });
  return /* @__PURE__ */ jsx4("ul", { className: "ru-entity-rows", "data-layout": "compact", children: entities.map((entity) => /* @__PURE__ */ jsx4("li", { children: /* @__PURE__ */ jsxs4(
    "button",
    {
      type: "button",
      className: "ru-entity-row",
      onClick: () => onOpen(entity.id),
      "aria-label": `Details: ${entity.title}`,
      children: [
        entity.image && /* @__PURE__ */ jsx4(
          Picture,
          {
            src: entity.image,
            alt: "",
            className: thumbClass(entity, "compact")
          }
        ),
        /* @__PURE__ */ jsxs4("span", { className: "ru-entity-row-meta", children: [
          /* @__PURE__ */ jsx4("span", { className: "ru-eyebrow", children: entity.kind }),
          /* @__PURE__ */ jsx4("strong", { children: entity.title }),
          entity.subtitle && /* @__PURE__ */ jsx4("span", { children: entity.subtitle }),
          entity.description && /* @__PURE__ */ jsx4("span", { className: "ru-entity-row-description", children: entity.description }),
          entity.badge && /* @__PURE__ */ jsx4(Badge, { entity })
        ] }),
        /* @__PURE__ */ jsx4(ChevronRight, { size: 18, "aria-hidden": "true" })
      ]
    }
  ) }, entity.id)) });
}

// public/src/react-panels/rich-ui/ui/inline.tsx
import React4 from "../shared/react.js?v=^19.3.1";
import { Fragment, jsx as jsx5, jsxs as jsxs5 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
var LINK = /^\[([^\]]{1,120})\]\((https?:\/\/[^\s)]{1,2048})\)$/;
var ENTITY = /^\[\[([A-Za-z_][A-Za-z0-9_-]{0,63})\]\]$/;
var TOKEN = /(`[^`]+`|\*\*[^*]+\*\*|\[\[[A-Za-z_][A-Za-z0-9_-]{0,63}\]\]|\[[^\]]{1,120}\]\(https?:\/\/[^\s)]{1,2048}\))/g;
function safeHttp(value) {
  try {
    const url2 = new URL(value);
    return (url2.protocol === "https:" || url2.protocol === "http:") && url2.username === "" && url2.password === "";
  } catch {
    return false;
  }
}
function Inline({ text, entities, onEntity }) {
  const parts = text.split(TOKEN).filter((part) => part !== "");
  return /* @__PURE__ */ jsx5(Fragment, { children: parts.map((part, index) => {
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`"))
      return /* @__PURE__ */ jsx5("code", { children: part.slice(1, -1) }, index);
    if (part.length > 4 && part.startsWith("**") && part.endsWith("**"))
      return /* @__PURE__ */ jsx5("strong", { children: part.slice(2, -2) }, index);
    const chip = ENTITY.exec(part);
    if (chip) {
      const entity = entities?.find((entry) => entry.id === chip[1]);
      if (!entity)
        return /* @__PURE__ */ jsx5(React4.Fragment, { children: part }, index);
      if (!onEntity)
        return /* @__PURE__ */ jsx5("span", { className: "ru-inline-entity", children: entity.title }, index);
      return /* @__PURE__ */ jsxs5(
        "button",
        {
          type: "button",
          className: "ru-inline-entity",
          onClick: () => onEntity(entity.id),
          "aria-label": `Open: ${entity.title}`,
          children: [
            entity.title,
            /* @__PURE__ */ jsx5(ArrowUpRight, { size: 11, "aria-hidden": "true" })
          ]
        },
        index
      );
    }
    const link = LINK.exec(part);
    if (link && safeHttp(link[2]))
      return /* @__PURE__ */ jsx5(
        "a",
        {
          href: link[2],
          target: "_blank",
          rel: "noopener noreferrer",
          children: link[1]
        },
        index
      );
    return /* @__PURE__ */ jsx5(React4.Fragment, { children: part }, index);
  }) });
}

// public/src/react-panels/rich-ui/ui/EntityDetails.tsx
import { useEffect as useEffect3, useId as useId2, useState as useState5 } from "../shared/react.js?v=^19.3.1";

// public/src/react-panels/rich-ui/ui/blocks/Metrics.tsx
import React5, { useLayoutEffect as useLayoutEffect2, useRef as useRef2, useState as useState4 } from "../shared/react.js?v=^19.3.1";

// public/src/react-panels/rich-ui/ui/icons.ts
var icons = {
  activity: Activity,
  "alarm-clock": AlarmClock,
  "alert-circle": CircleExclamationPoint,
  "alert-triangle": TriangleExclamationPoint,
  archive: Archive,
  "arrow-down": ArrowDown,
  "arrow-left": ArrowLeft,
  "arrow-right": ArrowRight,
  "arrow-up": ArrowUp,
  "arrow-up-right": ArrowUpRight,
  "arrowup-right": ArrowUpRight,
  award: Award,
  banknote: Banknote,
  battery: Battery,
  bell: Bell,
  bike: Bike,
  book: BookOpen,
  "book-open": BookOpen,
  box: Box,
  briefcase: Briefcase,
  building: Building,
  "building-2": BuildingComplex,
  cake: Cake,
  calculator: Calculator,
  calendar: Calendar,
  "calendar-days": CalendarDays,
  camera: Camera,
  car: Car,
  check: Check,
  "check-circle": CircleCheck,
  "check-circle2": CircleCheck,
  "check-circle-2": CircleCheck,
  "chevron-down": ChevronDown,
  "chevron-left": ChevronLeft,
  "chevron-right": ChevronRight,
  "chevron-up": ChevronUp,
  circle: Circle,
  "circle-check": CircleCheck,
  "circle-x": CircleX,
  "clipboard-check": ClipboardCheck,
  "clipboard-list": ClipboardList,
  clock: Clock,
  cloud: Cloud,
  code: Code,
  coffee: Coffee,
  coins: Coins,
  compass: Compass,
  copy: Copy,
  cpu: Cpu,
  "credit-card": CreditCard,
  database: Database,
  download: Download,
  earth: Earth,
  error: CircleX,
  "external-link": ExternalLink,
  eye: Eye,
  "file-text": FileText,
  film: Film,
  filter: Funnel,
  flag: Flag,
  flame: Flame,
  flask: FlaskConical,
  "flask-conical": FlaskConical,
  folder: Folder,
  "folder-open": FolderOpen,
  fuel: Fuel,
  gauge: Gauge,
  gift: Gift,
  globe: Globe,
  "graduation-cap": GraduationCap,
  hammer: Hammer,
  "hard-drive": HardDrive,
  headphones: Headphones,
  heart: Heart,
  history: RotateCcwClock,
  home: House,
  hotel: Hotel,
  image: Image2,
  "image-off": ImageOff,
  info: Info,
  key: Key,
  landmark: Landmark,
  languages: Languages,
  laptop: Laptop,
  "layout-grid": LayoutGrid,
  leaf: Leaf,
  library: Library,
  lightbulb: Lightbulb,
  "link-2": Link2,
  "list-checks": ListChecks,
  loader: Loader,
  lock: Lock,
  "log-in": LogIn,
  mail: Mail,
  map: Map2,
  "map-pin": MapPin,
  megaphone: Megaphone,
  menu: Menu,
  message: MessageCircle,
  "message-circle": MessageCircle,
  minus: Minus,
  monitor: Monitor,
  moon: Moon,
  more: Ellipsis,
  "more-horizontal": Ellipsis,
  mountain: Mountain,
  music: EighthNotes,
  navigation: Navigation,
  package: Package,
  palette: Palette,
  pause: Pause,
  "pen-line": PenLine,
  percent: Percent,
  phone: Phone,
  "pie-chart": ChartPie,
  plane: Plane,
  play: Play,
  plus: Plus,
  printer: Printer,
  rocket: Rocket,
  "rotate-ccw": RotateCcw,
  ruler: Ruler,
  search: Search,
  server: Server,
  settings: Settings,
  "share-2": Share2,
  shield: Shield,
  "shield-check": ShieldCheck,
  "shopping-bag": ShoppingBag,
  "shopping-cart": ShoppingCart,
  smartphone: Smartphone,
  sparkles: Sparkles,
  star: Star,
  sun: Sun,
  tag: Tag,
  target: Target,
  terminal: Terminal,
  "thumbs-up": ThumbsUp,
  ticket: Ticket,
  timer: Timer,
  "trash-2": Trash,
  "trending-down": TrendingDown,
  "trending-up": TrendingUp,
  truck: Truck,
  tv: Tv,
  umbrella: Umbrella,
  unlock: LockOpen,
  upload: Upload,
  user: User,
  "user-check": UserCheck,
  "user-plus": UserPlus,
  users: Users,
  utensils: Utensils,
  wallet: Wallet,
  wifi: Wifi,
  wrench: Wrench,
  x: X,
  zap: Zap
};
function resolveIcon(name) {
  const kebab = name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/[\s_]+/g, "-").toLowerCase();
  return icons[kebab] ?? icons[name.toLowerCase()];
}

// public/src/react-panels/rich-ui/ui/blocks/Metrics.tsx
import { Fragment as Fragment2, jsx as jsx6, jsxs as jsxs6 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
function formatNumber(value) {
  if (!Number.isFinite(value)) return "\u2014";
  const magnitude = Math.abs(value);
  if (magnitude > 0 && magnitude < 1e-4) return value.toExponential(2);
  if (magnitude > 0 && magnitude < 0.01)
    return value.toLocaleString("en-US", {
      maximumSignificantDigits: 3
    });
  return value.toLocaleString("en-US", {
    maximumFractionDigits: 2,
    useGrouping: magnitude >= 1e4
  });
}
function formatValue(value) {
  if (typeof value === "number") return formatNumber(value);
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value ?? "");
}
function Stat({
  node,
  value,
  delta
}) {
  const Icon2 = node.icon ? resolveIcon(node.icon) : void 0;
  const numeric2 = typeof delta === "number" ? delta : void 0;
  const tone = node.tone ?? (numeric2 === void 0 ? "accent" : numeric2 > 0 ? "success" : numeric2 < 0 ? "danger" : "muted");
  const deltaText = numeric2 === void 0 ? delta === null || delta === void 0 || delta === "" ? "" : String(delta) : `${numeric2 > 0 ? "+" : numeric2 < 0 ? "\u2212" : ""}${Math.abs(numeric2).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
  return /* @__PURE__ */ jsxs6("article", { className: "ru-stat", "data-tone": tone, children: [
    /* @__PURE__ */ jsxs6("header", { children: [
      Icon2 && /* @__PURE__ */ jsx6("span", { className: "ru-stat-icon", "aria-hidden": "true", children: /* @__PURE__ */ jsx6(Icon2, { size: 16, strokeWidth: 1.8 }) }),
      /* @__PURE__ */ jsx6("span", { className: "ru-stat-label", children: node.label })
    ] }),
    /* @__PURE__ */ jsx6("p", { className: "ru-stat-value", children: formatValue(value) }),
    (deltaText || node.deltaLabel) && /* @__PURE__ */ jsxs6("p", { className: "ru-stat-delta", children: [
      deltaText && /* @__PURE__ */ jsx6("span", { "data-tone": tone, children: deltaText }),
      node.deltaLabel && /* @__PURE__ */ jsx6("span", { children: node.deltaLabel })
    ] }),
    node.hint && /* @__PURE__ */ jsx6("p", { className: "ru-stat-hint", children: node.hint })
  ] });
}
function Progress({
  node,
  value
}) {
  const max = node.max ?? 100;
  const raw = typeof value === "number" && Number.isFinite(value) ? value : 0;
  const clamped = Math.min(max, Math.max(0, raw));
  const percent = Math.round(clamped / max * 100);
  return /* @__PURE__ */ jsxs6("div", { className: "ru-progress", "data-tone": node.tone ?? "accent", children: [
    (node.label || node.showValue !== false) && /* @__PURE__ */ jsxs6("p", { className: "ru-progress-head", children: [
      /* @__PURE__ */ jsx6("span", { children: node.label }),
      node.showValue !== false && /* @__PURE__ */ jsxs6("output", { children: [
        percent,
        "%"
      ] })
    ] }),
    /* @__PURE__ */ jsx6(
      "div",
      {
        className: "ru-progress-track",
        role: "progressbar",
        "aria-label": node.label ?? "Progress",
        "aria-valuemin": 0,
        "aria-valuemax": max,
        "aria-valuenow": clamped,
        "aria-valuetext": `${percent}%`,
        children: /* @__PURE__ */ jsx6("span", { style: { width: `${percent}%` } })
      }
    )
  ] });
}
function Status({ node }) {
  return /* @__PURE__ */ jsxs6("span", { className: "ru-status-pill", "data-tone": node.tone ?? "muted", children: [
    /* @__PURE__ */ jsx6("i", { "aria-hidden": "true" }),
    node.label
  ] });
}
function planRows(steps, width) {
  const lines = [];
  let line = [];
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
  let turnFrom = null;
  let reverse = false;
  return lines.map((stepsInLine) => {
    const first = stepsInLine[0].card;
    const last = stepsInLine[stepsInLine.length - 1].card;
    const lineWidth = stepsInLine.reduce(
      (sum, step, position) => sum + (position ? step.full : step.card),
      0
    );
    const inset = turnFrom === null ? 0 : Math.max(
      0,
      reverse ? width - (turnFrom + first / 2) : turnFrom - first / 2
    );
    const start = reverse ? width - inset : inset;
    const end = reverse ? start - lineWidth : start + lineWidth;
    const plan = { steps: stepsInLine, inset, reverse, turnFrom };
    turnFrom = reverse ? end + last / 2 : end - last / 2;
    reverse = !reverse;
    return plan;
  });
}
function FlowCard({ step, index }) {
  return /* @__PURE__ */ jsxs6("div", { className: "ru-diagram-card", children: [
    /* @__PURE__ */ jsx6("span", { className: "ru-diagram-index", children: index + 1 }),
    /* @__PURE__ */ jsx6("strong", { children: step.label }),
    step.detail && /* @__PURE__ */ jsx6("span", { children: step.detail })
  ] });
}
function HorizontalFlow({ node }) {
  const measureRef = useRef2(null);
  const [plan, setPlan] = useState4(
    null
  );
  useLayoutEffect2(() => {
    const container = measureRef.current;
    if (!container) return;
    const measure = () => {
      const scale = container.clientWidth ? container.getBoundingClientRect().width / container.clientWidth : 1;
      const width = container.clientWidth;
      const steps = Array.from(
        container.querySelectorAll(":scope > .ru-diagram-item")
      ).map((item, index) => {
        const indent = parseFloat(getComputedStyle(item).marginLeft);
        const card = item.querySelector(".ru-diagram-card")?.getBoundingClientRect().width ?? 0;
        return {
          index,
          full: item.getBoundingClientRect().width / scale + indent,
          card: card / scale + indent
        };
      });
      setPlan({ rows: planRows(steps, width), width });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [node]);
  const stepAt = (item) => node.steps[item.index];
  return /* @__PURE__ */ jsxs6(Fragment2, { children: [
    /* @__PURE__ */ jsx6("div", { className: "ru-diagram-measure", ref: measureRef, "aria-hidden": "true", children: node.steps.map((step, index) => /* @__PURE__ */ jsxs6(
      "div",
      {
        className: "ru-diagram-item",
        "data-depth": step.depth ?? 0,
        "data-tone": step.tone ?? "default",
        children: [
          index > 0 && /* @__PURE__ */ jsxs6("span", { className: "ru-diagram-link", children: [
            step.connector && /* @__PURE__ */ jsx6("em", { children: step.connector }),
            /* @__PURE__ */ jsx6(ArrowRight, { size: 15, "aria-hidden": "true" })
          ] }),
          /* @__PURE__ */ jsx6(FlowCard, { step, index })
        ]
      },
      step.id
    )) }),
    plan && /* @__PURE__ */ jsx6("div", { className: "ru-diagram-rows", role: "list", children: plan.rows.map((row, position) => /* @__PURE__ */ jsxs6(React5.Fragment, { children: [
      position > 0 && row.turnFrom !== null && /* @__PURE__ */ jsxs6(
        "div",
        {
          className: "ru-diagram-turn",
          role: "presentation",
          "data-side": row.turnFrom > plan.width / 2 ? "left" : "right",
          style: { "--ru-turn-x": `${row.turnFrom}px` },
          children: [
            /* @__PURE__ */ jsx6(ArrowDown, { size: 15, "aria-hidden": "true" }),
            stepAt(row.steps[0]).connector && /* @__PURE__ */ jsx6("em", { children: stepAt(row.steps[0]).connector })
          ]
        }
      ),
      /* @__PURE__ */ jsx6(
        "div",
        {
          className: "ru-diagram-row",
          role: "presentation",
          "data-reverse": row.reverse ? "true" : void 0,
          style: row.reverse ? { paddingRight: row.inset } : { paddingLeft: row.inset },
          children: row.steps.map((item, column) => {
            const step = stepAt(item);
            return /* @__PURE__ */ jsxs6(
              "div",
              {
                className: "ru-diagram-item",
                role: "listitem",
                "data-depth": step.depth ?? 0,
                "data-tone": step.tone ?? "default",
                children: [
                  column > 0 && /* @__PURE__ */ jsx6("span", { className: "ru-diagram-link", children: row.reverse ? /* @__PURE__ */ jsxs6(Fragment2, { children: [
                    /* @__PURE__ */ jsx6(ArrowLeft, { size: 15, "aria-hidden": "true" }),
                    step.connector && /* @__PURE__ */ jsx6("em", { children: step.connector })
                  ] }) : /* @__PURE__ */ jsxs6(Fragment2, { children: [
                    step.connector && /* @__PURE__ */ jsx6("em", { children: step.connector }),
                    /* @__PURE__ */ jsx6(ArrowRight, { size: 15, "aria-hidden": "true" })
                  ] }) }),
                  /* @__PURE__ */ jsx6(FlowCard, { step, index: item.index })
                ]
              },
              step.id
            );
          })
        }
      )
    ] }, position)) })
  ] });
}
function Diagram({
  node,
  caption
}) {
  const direction = node.direction ?? "horizontal";
  const vertical = direction === "vertical";
  return /* @__PURE__ */ jsxs6("figure", { className: "ru-diagram", "data-direction": direction, children: [
    vertical ? /* @__PURE__ */ jsx6("ol", { children: node.steps.map((step, index) => /* @__PURE__ */ jsxs6(
      "li",
      {
        "data-depth": step.depth ?? 0,
        "data-tone": step.tone ?? "default",
        children: [
          index > 0 && /* @__PURE__ */ jsxs6("div", { className: "ru-step-edge", children: [
            step.connector && /* @__PURE__ */ jsx6("em", { children: step.connector }),
            /* @__PURE__ */ jsx6(ArrowDown, { size: 12, "aria-hidden": "true" })
          ] }),
          /* @__PURE__ */ jsxs6("div", { className: "ru-step-row", children: [
            /* @__PURE__ */ jsx6("span", { className: "ru-step-index", children: index + 1 }),
            /* @__PURE__ */ jsxs6("div", { className: "ru-step-body", children: [
              /* @__PURE__ */ jsx6("strong", { children: step.label }),
              step.detail && /* @__PURE__ */ jsx6("span", { className: "ru-step-detail", children: step.detail })
            ] })
          ] })
        ]
      },
      step.id
    )) }) : /* @__PURE__ */ jsx6(HorizontalFlow, { node }),
    (caption ?? node.caption) && /* @__PURE__ */ jsx6("figcaption", { children: caption ?? node.caption })
  ] });
}

// public/src/react-panels/rich-ui/ui/EntityDetails.tsx
import { Fragment as Fragment3, jsx as jsx7, jsxs as jsxs7 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
function EntityDetails({
  entity,
  entities,
  onSelect,
  titleId,
  titleRef
}) {
  const [rawPage, setPage] = useState5(0);
  const fallbackId = useId2();
  const id = titleId ?? fallbackId;
  useEffect3(() => setPage(0), [entity.id]);
  const sourceKey = normalizeGalleryImages(
    entity.images?.length ? entity.images : entity.image ? [entity.image] : [],
    entity.title
  ).map((frame) => frame.src).join("\n");
  useEffect3(() => setPage(0), [sourceKey]);
  const images = normalizeGalleryImages(
    entity.images?.length ? entity.images : entity.image ? [entity.image] : [],
    entity.title
  );
  const single = entity.galleryLayout === "single";
  const perPage = single ? 1 : images.length > 1 ? 2 : 1;
  const pages = Math.ceil(images.length / perPage);
  const page = Math.min(rawPage, Math.max(0, pages - 1));
  const first = page * perPage;
  const visible = images.slice(first, first + perPage);
  const related = (entity.related ?? []).map((entry) => entities.find((candidate) => candidate.id === entry)).filter((entry) => Boolean(entry));
  return /* @__PURE__ */ jsxs7(Fragment3, { children: [
    single && images.length > 0 && /* @__PURE__ */ jsx7(InlineGallery, { images, label: entity.title }),
    !single && images.length > 0 && /* @__PURE__ */ jsxs7(
      "div",
      {
        className: `ru-detail-gallery${visible.length > 1 ? " ru-detail-gallery-pair" : ""}`,
        children: [
          /* @__PURE__ */ jsx7("div", { className: "ru-detail-page", children: visible.map((frame, index) => /* @__PURE__ */ jsxs7(
            "figure",
            {
              className: "ru-detail-figure",
              children: [
                /* @__PURE__ */ jsx7(
                  Picture,
                  {
                    src: frame.src,
                    alt: frame.alt,
                    className: "ru-detail-photo"
                  }
                ),
                frame.caption && /* @__PURE__ */ jsx7("figcaption", { children: frame.caption })
              ]
            },
            `${first + index}:${frame.src}`
          )) }),
          pages > 1 && pages <= 5 && /* @__PURE__ */ jsx7("div", { className: "ru-detail-dots", children: Array.from({ length: pages }, (_, index) => /* @__PURE__ */ jsx7(
            "button",
            {
              type: "button",
              "aria-label": `Gallery page ${index + 1} of ${pages}`,
              "aria-pressed": page === index,
              onClick: () => setPage(index)
            },
            index
          )) }),
          pages > 5 && /* @__PURE__ */ jsxs7("div", { className: "ru-detail-pager", children: [
            /* @__PURE__ */ jsx7(
              "button",
              {
                type: "button",
                "aria-label": "Previous photos",
                disabled: page === 0,
                onClick: () => setPage((current) => Math.max(0, current - 1)),
                children: /* @__PURE__ */ jsx7(ChevronLeft, { size: 15, "aria-hidden": "true" })
              }
            ),
            /* @__PURE__ */ jsxs7("output", { "aria-live": "polite", children: [
              page + 1,
              " / ",
              pages
            ] }),
            /* @__PURE__ */ jsx7(
              "button",
              {
                type: "button",
                "aria-label": "Next photos",
                disabled: page === pages - 1,
                onClick: () => setPage((current) => Math.min(pages - 1, current + 1)),
                children: /* @__PURE__ */ jsx7(ChevronRight, { size: 15, "aria-hidden": "true" })
              }
            )
          ] })
        ]
      }
    ),
    /* @__PURE__ */ jsxs7("div", { className: "ru-detail-body", children: [
      /* @__PURE__ */ jsx7("h2", { id, ref: titleRef, tabIndex: -1, children: entity.title }),
      entity.subtitle && /* @__PURE__ */ jsx7("p", { className: "ru-detail-subtitle", children: entity.subtitle }),
      entity.description && /* @__PURE__ */ jsx7("p", { children: entity.description }),
      entity.badge && /* @__PURE__ */ jsxs7(
        "span",
        {
          className: "ru-entity-badge ru-detail-badge",
          "data-tone": entity.badge.tone ?? "success",
          children: [
            /* @__PURE__ */ jsx7(Check, { size: 13, "aria-hidden": "true" }),
            entity.badge.label
          ]
        }
      ),
      entity.facts?.length ? /* @__PURE__ */ jsx7("dl", { className: "ru-facts", children: entity.facts.map((fact) => /* @__PURE__ */ jsxs7("div", { children: [
        /* @__PURE__ */ jsx7("dt", { children: fact.label }),
        /* @__PURE__ */ jsx7("dd", { children: typeof fact.value === "number" ? formatNumber(fact.value) : String(fact.value ?? "\u2014") })
      ] }, fact.label)) }) : null,
      entity.cast?.length ? /* @__PURE__ */ jsxs7("section", { children: [
        /* @__PURE__ */ jsx7("h3", { className: "ru-section-title", children: "Cast" }),
        /* @__PURE__ */ jsx7("ul", { className: "ru-cast", children: entity.cast.map((member) => /* @__PURE__ */ jsxs7("li", { children: [
          member.image ? /* @__PURE__ */ jsx7(
            Picture,
            {
              src: member.image,
              alt: "",
              className: "ru-cast-photo"
            }
          ) : /* @__PURE__ */ jsx7("span", { className: "ru-cast-initial", "aria-hidden": "true", children: member.name.slice(0, 1) }),
          /* @__PURE__ */ jsxs7("span", { className: "ru-cast-copy", children: [
            /* @__PURE__ */ jsx7("strong", { title: member.name, children: member.name }),
            member.role && /* @__PURE__ */ jsx7("small", { title: member.role, children: member.role })
          ] })
        ] }, `${member.name}-${member.role ?? ""}`)) })
      ] }) : null,
      entity.sources?.length ? /* @__PURE__ */ jsxs7("section", { children: [
        /* @__PURE__ */ jsx7("h3", { className: "ru-section-title", children: "Sources" }),
        entity.sources.map((source) => /* @__PURE__ */ jsxs7(
          "a",
          {
            className: "ru-source",
            href: source.url,
            target: "_blank",
            rel: "noopener noreferrer",
            children: [
              /* @__PURE__ */ jsx7(ExternalLink, { size: 15, "aria-hidden": "true" }),
              /* @__PURE__ */ jsxs7("span", { children: [
                source.title,
                /* @__PURE__ */ jsx7("small", { children: new URL(source.url).hostname })
              ] }),
              /* @__PURE__ */ jsx7(ArrowUpRight, { size: 15, "aria-hidden": "true" })
            ]
          },
          source.url
        ))
      ] }) : null,
      related.length > 0 && /* @__PURE__ */ jsxs7("section", { children: [
        /* @__PURE__ */ jsx7("h3", { className: "ru-section-title", children: "Related" }),
        related.map((entry) => /* @__PURE__ */ jsxs7(
          "button",
          {
            type: "button",
            className: "ru-related",
            onClick: () => onSelect(entry.id),
            children: [
              entry.title,
              /* @__PURE__ */ jsx7(ChevronRight, { size: 16 })
            ]
          },
          entry.id
        ))
      ] }),
      entity.sources?.length ? /* @__PURE__ */ jsx7("p", { className: "ru-provenance", children: "Details on this panel are linked to the sources above." }) : null
    ] })
  ] });
}

// public/src/react-panels/rich-ui/ui/blocks/Chart.tsx
import { useEffect as useEffect4, useId as useId3, useRef as useRef3, useState as useState6 } from "../shared/react.js?v=^19.3.1";
import { Fragment as Fragment4, jsx as jsx8, jsxs as jsxs8 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
var COLORS = [
  "var(--ru-chart-1)",
  "var(--ru-chart-2)",
  "var(--ru-chart-3)",
  "var(--ru-chart-4)",
  "var(--ru-chart-5)",
  "var(--ru-chart-6)"
];
function useContainerWidth(ref) {
  const [width, setWidth] = useState6(0);
  useEffect4(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => setWidth(element.getBoundingClientRect().width);
    update();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(update);
      observer.observe(element);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [ref]);
  return width;
}
function allValues(series) {
  return series.flatMap((s) => s.values).filter((v) => Number.isFinite(v));
}
function ticksFor(min, max, count = 5) {
  let lo = Math.min(0, min);
  let hi = Math.max(0, max);
  if (hi === lo) hi = lo + 1;
  const raw = (hi - lo) / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const normal = raw / (magnitude || raw);
  const candidate = (normal <= 1 ? 1 : normal <= 2 ? 2 : normal <= 2.5 ? 2.5 : normal <= 5 ? 5 : 10) * (magnitude || raw);
  const step = Number.isFinite(candidate) && candidate > 0 ? candidate : raw || 1;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let index = 0; index <= 1e3; index++) {
    const value = lo + index * step;
    if (value > hi + step / 2) break;
    const tick = Number(value.toPrecision(12));
    if (ticks[ticks.length - 1] !== tick) ticks.push(tick);
  }
  return { lo, hi, ticks };
}
function compact(value) {
  if (!Number.isFinite(value)) return "\u2014";
  if (Math.abs(value) < 1e3) return formatNumber(value);
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1
  }).format(value);
}
function readable(value, unit) {
  const text = formatNumber(value);
  return unit ? `${text} ${unit}` : text;
}
function chartNumber(value) {
  const numeric2 = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (!Number.isFinite(numeric2) || Math.abs(numeric2) > 1e12)
    throw new Error("Chart value is not a finite number");
  return numeric2;
}
function readSeries(node, state) {
  if (node.series?.length && node.categories?.length)
    return {
      categories: node.categories,
      series: node.series.map((entry) => ({
        label: entry.label,
        values: entry.values.map(
          (value) => chartNumber(evaluate(value, state))
        )
      }))
    };
  const data = node.data ?? [];
  return {
    categories: data.map((entry) => entry.label),
    series: [
      {
        label: node.kind === "donut" ? "Share" : "Value",
        values: data.map((entry) => chartNumber(evaluate(entry.value, state)))
      }
    ]
  };
}
function Chart({
  node,
  state
}) {
  const shell = useRef3(null);
  const measured = useContainerWidth(shell);
  const gradient = useId3().replace(/:/g, "");
  const [hover, setHover] = useState6(null);
  const W = measured > 0 ? Math.min(680, Math.max(280, Math.round(measured))) : 680;
  const narrow = W < 520;
  const H = narrow ? 236 : 254;
  const M = narrow ? { top: 16, right: 12, bottom: 32, left: 44 } : { top: 18, right: 18, bottom: 38, left: 62 };
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;
  if (node.kind === "scatter") {
    return /* @__PURE__ */ jsx8("div", { className: "ru-chart-shell", ref: shell, children: /* @__PURE__ */ jsx8(Scatter, { node, narrow, W, H, M }) });
  }
  let model;
  try {
    model = readSeries(node, state);
  } catch {
    return /* @__PURE__ */ jsx8("div", { className: "ru-chart-shell", ref: shell, children: /* @__PURE__ */ jsx8("p", { role: "alert", className: "ru-evaluation-error", children: "Could not render the chart." }) });
  }
  const { categories, series } = model;
  if (node.kind === "donut" && series.some((entry) => entry.values.some((v) => v < 0)))
    return /* @__PURE__ */ jsx8("div", { className: "ru-chart-shell", ref: shell, children: /* @__PURE__ */ jsx8("p", { role: "alert", className: "ru-evaluation-error", children: "Donut values cannot be negative." }) });
  const values = allValues(series);
  const total = series.reduce(
    (sum, entry) => sum + entry.values.reduce((inner, value) => inner + Math.max(0, value), 0),
    0
  );
  const { lo, hi, ticks } = ticksFor(
    Math.min(...values, 0),
    Math.max(...values, 0)
  );
  const span = hi - lo || 1;
  const y = (value) => M.top + plotH - (value - lo) / span * plotH;
  const slot = plotW / Math.max(1, categories.length);
  const x = (index) => node.kind === "bar" ? M.left + slot * (index + 0.5) : M.left + (categories.length === 1 ? plotW / 2 : index * plotW / (categories.length - 1));
  const multi = series.length > 1;
  const labelEvery = Math.ceil(categories.length / (narrow ? 6 : 9));
  const description = `${node.kind === "donut" ? "Donut chart" : node.kind === "bar" ? "Bar chart" : node.kind === "area" ? "Area chart" : "Line chart"}: ${categories.length} categories${multi ? `, ${series.length} series` : ""}`;
  if (categories.length === 0)
    return /* @__PURE__ */ jsx8("div", { className: "ru-chart-shell", ref: shell, children: /* @__PURE__ */ jsx8("p", { className: "ru-empty", children: "No data for the chart." }) });
  return /* @__PURE__ */ jsx8("div", { className: "ru-chart-shell", ref: shell, children: /* @__PURE__ */ jsxs8("figure", { className: "ru-chart", "aria-label": description, children: [
    node.kind !== "donut" && node.unit ? /* @__PURE__ */ jsx8("div", { className: "ru-chart-unit", children: node.unit }) : null,
    /* @__PURE__ */ jsxs8("div", { className: "ru-chart-canvas", children: [
      /* @__PURE__ */ jsx8("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": description, children: node.kind === "donut" ? /* @__PURE__ */ jsx8(
        Donut,
        {
          categories,
          values: series[0]?.values ?? [],
          total,
          unit: node.unit,
          centerX: W / 2,
          centerY: H / 2 - 6
        }
      ) : /* @__PURE__ */ jsxs8(Fragment4, { children: [
        ticks.map((tick) => /* @__PURE__ */ jsxs8("g", { children: [
          /* @__PURE__ */ jsx8(
            "line",
            {
              x1: M.left,
              x2: W - M.right,
              y1: y(tick),
              y2: y(tick),
              stroke: "var(--ru-grid)",
              strokeWidth: "1"
            }
          ),
          /* @__PURE__ */ jsx8(
            "text",
            {
              x: M.left - 10,
              y: y(tick) + 3.5,
              textAnchor: "end",
              className: "ru-axis",
              children: compact(tick)
            }
          )
        ] }, tick)),
        categories.map(
          (label, index) => index % labelEvery === 0 ? /* @__PURE__ */ jsx8(
            "text",
            {
              x: x(index),
              y: H - M.bottom + 20,
              textAnchor: "middle",
              className: "ru-axis",
              children: label.length > (narrow ? 8 : 14) ? `${label.slice(0, narrow ? 7 : 13)}\u2026` : label
            },
            `${label}-${index}`
          ) : null
        ),
        node.kind === "bar" ? categories.map((label, index) => {
          const groupWidth = slot * 0.66;
          const barWidth = Math.max(
            3,
            groupWidth / Math.max(1, series.length)
          );
          return series.map((entry, s) => {
            const value = entry.values[index] ?? 0;
            const barHeight = Math.abs(y(value) - y(0));
            return /* @__PURE__ */ jsx8(
              "rect",
              {
                x: x(index) - groupWidth / 2 + s * barWidth + (series.length > 1 ? 1 : 0),
                y: value >= 0 ? y(value) : y(0),
                width: Math.max(
                  2,
                  barWidth - (series.length > 1 ? 2 : 0)
                ),
                height: Math.max(0, barHeight),
                rx: "4",
                fill: COLORS[s % COLORS.length],
                opacity: hover === null || hover === index ? 1 : 0.45
              },
              `${label}-${s}`
            );
          });
        }) : series.map((entry, s) => {
          const points = entry.values.map((value, index) => ({
            px: x(index),
            py: y(value),
            value
          }));
          const line = points.map(
            (point, index) => `${index === 0 ? "M" : "L"} ${point.px} ${point.py}`
          ).join(" ");
          return /* @__PURE__ */ jsxs8("g", { children: [
            node.kind === "area" && /* @__PURE__ */ jsxs8(Fragment4, { children: [
              /* @__PURE__ */ jsx8("defs", { children: /* @__PURE__ */ jsxs8(
                "linearGradient",
                {
                  id: `${gradient}-${s}`,
                  x1: "0",
                  y1: "0",
                  x2: "0",
                  y2: "1",
                  children: [
                    /* @__PURE__ */ jsx8(
                      "stop",
                      {
                        offset: "0%",
                        stopColor: COLORS[s % COLORS.length],
                        stopOpacity: "0.28"
                      }
                    ),
                    /* @__PURE__ */ jsx8(
                      "stop",
                      {
                        offset: "100%",
                        stopColor: COLORS[s % COLORS.length],
                        stopOpacity: "0"
                      }
                    )
                  ]
                }
              ) }),
              /* @__PURE__ */ jsx8(
                "path",
                {
                  d: `${line} L ${points[points.length - 1]?.px ?? M.left} ${y(lo)} L ${points[0]?.px ?? M.left} ${y(lo)} Z`,
                  fill: `url(#${gradient}-${s})`
                }
              )
            ] }),
            /* @__PURE__ */ jsx8(
              "path",
              {
                d: line,
                fill: "none",
                stroke: COLORS[s % COLORS.length],
                strokeWidth: "2.5",
                strokeLinecap: "round",
                strokeLinejoin: "round"
              }
            ),
            points.map((point, index) => /* @__PURE__ */ jsx8(
              "circle",
              {
                cx: point.px,
                cy: point.py,
                r: hover === index ? 5.5 : 4,
                fill: "var(--ru-bg)",
                stroke: COLORS[s % COLORS.length],
                strokeWidth: "2.5"
              },
              index
            ))
          ] }, entry.label);
        }),
        categories.map((label, index) => /* @__PURE__ */ jsx8(
          "rect",
          {
            x: M.left + slot * index,
            y: M.top,
            width: slot,
            height: plotH,
            fill: "transparent",
            tabIndex: 0,
            role: "img",
            "aria-label": `${label}: ${series.map(
              (entry) => `${entry.label} ${readable(entry.values[index] ?? 0, node.unit)}`
            ).join(", ")}`,
            onPointerEnter: () => setHover(index),
            onPointerLeave: () => setHover(null),
            onFocus: () => setHover(index),
            onBlur: () => setHover(null),
            className: "ru-chart-hit"
          },
          `hit-${label}-${index}`
        ))
      ] }) }),
      hover !== null && node.kind !== "donut" && /* @__PURE__ */ jsxs8(
        "div",
        {
          className: "ru-chart-tip",
          style: {
            left: `${Math.min(86, Math.max(14, x(hover) / W * 100))}%`
          },
          children: [
            /* @__PURE__ */ jsx8("strong", { children: categories[hover] }),
            series.map((entry) => /* @__PURE__ */ jsxs8("span", { children: [
              /* @__PURE__ */ jsx8(
                "i",
                {
                  style: {
                    background: COLORS[series.indexOf(entry) % COLORS.length]
                  }
                }
              ),
              multi ? `${entry.label}: ` : "",
              readable(entry.values[hover] ?? 0, node.unit)
            ] }, entry.label))
          ]
        }
      )
    ] }),
    /* @__PURE__ */ jsxs8("figcaption", { children: [
      node.kind === "donut" ? categories.map((label, index) => /* @__PURE__ */ jsxs8("span", { children: [
        /* @__PURE__ */ jsx8("i", { style: { background: COLORS[index % COLORS.length] } }),
        label,
        /* @__PURE__ */ jsxs8("strong", { children: [
          readable(series[0]?.values[index] ?? 0, node.unit),
          total > 0 ? ` \xB7 ${Math.round((series[0]?.values[index] ?? 0) / total * 100)}%` : ""
        ] })
      ] }, label)) : multi ? series.map((entry, index) => /* @__PURE__ */ jsxs8("span", { children: [
        /* @__PURE__ */ jsx8("i", { style: { background: COLORS[index % COLORS.length] } }),
        entry.label
      ] }, entry.label)) : null,
      node.caption && /* @__PURE__ */ jsx8("p", { className: "ru-chart-caption", children: node.caption })
    ] }),
    /* @__PURE__ */ jsx8("div", { className: "ru-sr-only", children: /* @__PURE__ */ jsxs8("table", { children: [
      /* @__PURE__ */ jsx8("caption", { children: description }),
      /* @__PURE__ */ jsx8("thead", { children: /* @__PURE__ */ jsxs8("tr", { children: [
        /* @__PURE__ */ jsx8("th", { children: "Category" }),
        series.map((entry) => /* @__PURE__ */ jsx8("th", { children: entry.label }, entry.label))
      ] }) }),
      /* @__PURE__ */ jsx8("tbody", { children: categories.map((label, index) => /* @__PURE__ */ jsxs8("tr", { children: [
        /* @__PURE__ */ jsx8("th", { children: label }),
        series.map((entry) => /* @__PURE__ */ jsx8("td", { children: entry.values[index] ?? 0 }, entry.label))
      ] }, label)) })
    ] }) })
  ] }) });
}
function Donut({
  categories,
  values,
  total,
  unit,
  centerX,
  centerY
}) {
  const radius = 74;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  const summary = total > 0 ? total : 1;
  return /* @__PURE__ */ jsxs8("g", { transform: `translate(${centerX} ${centerY})`, children: [
    /* @__PURE__ */ jsx8("circle", { r: radius, fill: "none", stroke: "var(--ru-grid)", strokeWidth: "26" }),
    values.map((value, index) => {
      const share = Math.max(0, value) / summary;
      const dash = share * circumference;
      const element = /* @__PURE__ */ jsx8(
        "circle",
        {
          r: radius,
          fill: "none",
          stroke: COLORS[index % COLORS.length],
          strokeWidth: "26",
          strokeDasharray: `${Math.max(0, dash - 2)} ${circumference}`,
          strokeDashoffset: -offset,
          transform: "rotate(-90)",
          strokeLinecap: "butt"
        },
        categories[index] ?? index
      );
      offset += dash;
      return element;
    }),
    /* @__PURE__ */ jsx8(
      "text",
      {
        textAnchor: "middle",
        y: "-2",
        className: "ru-donut-value",
        fill: "var(--ru-ink)",
        children: total.toLocaleString("en-US", { maximumFractionDigits: 1 })
      }
    ),
    /* @__PURE__ */ jsx8("text", { textAnchor: "middle", y: "20", className: "ru-axis", children: unit ?? "total" })
  ] });
}
function Scatter({
  node,
  narrow,
  W,
  H,
  M
}) {
  const points = node.points ?? [];
  const [hover, setHover] = useState6(null);
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  let xLo = Math.min(...xs);
  let xHi = Math.max(...xs);
  let yLo = Math.min(...ys);
  let yHi = Math.max(...ys);
  if (xHi - xLo === 0) {
    xLo -= 1;
    xHi += 1;
  }
  if (yHi - yLo === 0) {
    yLo -= 1;
    yHi += 1;
  }
  const xPad = (xHi - xLo) * 0.05;
  const yPad = (yHi - yLo) * 0.08;
  xLo -= xPad;
  xHi += xPad;
  yLo -= yPad;
  yHi += yPad;
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;
  const sx = (value) => M.left + (value - xLo) / (xHi - xLo) * plotW;
  const sy = (value) => M.top + plotH - (value - yLo) / (yHi - yLo) * plotH;
  const xTicks = niceTicks(xLo, xHi);
  const yTicks = niceTicks(yLo, yHi);
  const label = (value) => formatTick(value);
  const description = `Scatter chart: ${points.length} points`;
  const active = hover === null ? null : points[hover];
  return /* @__PURE__ */ jsxs8("figure", { className: "ru-chart ru-chart-scatter", "aria-label": description, children: [
    node.unit ? /* @__PURE__ */ jsx8("div", { className: "ru-chart-unit", children: node.unit }) : null,
    /* @__PURE__ */ jsxs8("div", { className: "ru-chart-canvas", children: [
      /* @__PURE__ */ jsxs8("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": description, children: [
        yTicks.map((tick) => /* @__PURE__ */ jsxs8("g", { children: [
          /* @__PURE__ */ jsx8(
            "line",
            {
              x1: M.left,
              x2: W - M.right,
              y1: sy(tick),
              y2: sy(tick),
              className: "ru-grid-line"
            }
          ),
          /* @__PURE__ */ jsx8(
            "text",
            {
              x: M.left - 10,
              y: sy(tick),
              dy: "0.32em",
              textAnchor: "end",
              className: "ru-axis",
              children: label(tick)
            }
          )
        ] }, `y${tick}`)),
        xTicks.map((tick) => /* @__PURE__ */ jsxs8("g", { children: [
          /* @__PURE__ */ jsx8(
            "line",
            {
              x1: sx(tick),
              x2: sx(tick),
              y1: M.top,
              y2: H - M.bottom,
              className: "ru-grid-line ru-grid-line-x"
            }
          ),
          /* @__PURE__ */ jsx8(
            "text",
            {
              x: sx(tick),
              y: H - M.bottom + 16,
              textAnchor: "middle",
              className: "ru-axis",
              children: label(tick)
            }
          )
        ] }, `x${tick}`)),
        /* @__PURE__ */ jsx8(
          "line",
          {
            x1: M.left,
            x2: W - M.right,
            y1: H - M.bottom,
            y2: H - M.bottom,
            className: "ru-axis-line"
          }
        ),
        /* @__PURE__ */ jsx8(
          "line",
          {
            x1: M.left,
            x2: M.left,
            y1: M.top,
            y2: H - M.bottom,
            className: "ru-axis-line"
          }
        ),
        node.xUnit ? /* @__PURE__ */ jsx8(
          "text",
          {
            x: W - M.right,
            y: H - M.bottom + 30,
            textAnchor: "end",
            className: "ru-axis",
            children: node.xUnit
          }
        ) : null,
        points.map((point, index) => {
          const spoken = `${point.label ? `${point.label}: ` : ""}${label(
            point.x
          )}${node.xUnit ? ` ${node.xUnit}` : ""}, ${label(point.y)}${node.unit ? ` ${node.unit}` : ""}`;
          return /* @__PURE__ */ jsx8(
            "circle",
            {
              cx: sx(point.x),
              cy: sy(point.y),
              r: hover === index ? 5.2 : 3.6,
              className: "ru-scatter-point",
              tabIndex: 0,
              role: "img",
              "aria-label": spoken,
              onMouseEnter: () => setHover(index),
              onMouseLeave: () => setHover(null),
              onFocus: () => setHover(index),
              onBlur: () => setHover(null),
              children: /* @__PURE__ */ jsx8("title", { children: spoken })
            },
            `${point.x}:${point.y}:${index}`
          );
        })
      ] }),
      active ? /* @__PURE__ */ jsxs8(
        "div",
        {
          className: "ru-chart-tip",
          style: {
            left: `${Math.min(86, Math.max(14, sx(active.x) / W * 100))}%`,
            top: `${Math.min(84, Math.max(2, sy(active.y) / H * 100 - 14))}%`
          },
          children: [
            /* @__PURE__ */ jsx8("strong", { children: active.label ?? "Point" }),
            /* @__PURE__ */ jsxs8("span", { children: [
              label(active.x),
              node.xUnit ? ` ${node.xUnit}` : ""
            ] }),
            /* @__PURE__ */ jsxs8("span", { children: [
              label(active.y),
              node.unit ? ` ${node.unit}` : ""
            ] })
          ]
        }
      ) : null
    ] }),
    node.caption ? /* @__PURE__ */ jsx8("figcaption", { children: /* @__PURE__ */ jsx8("p", { className: "ru-chart-caption", children: node.caption }) }) : null,
    /* @__PURE__ */ jsx8("div", { className: "ru-sr-only", children: /* @__PURE__ */ jsxs8("table", { children: [
      /* @__PURE__ */ jsx8("caption", { children: description }),
      /* @__PURE__ */ jsx8("thead", { children: /* @__PURE__ */ jsxs8("tr", { children: [
        /* @__PURE__ */ jsx8("th", { children: node.xUnit ?? "X" }),
        /* @__PURE__ */ jsx8("th", { children: node.unit ?? "Y" }),
        /* @__PURE__ */ jsx8("th", { children: "Label" })
      ] }) }),
      /* @__PURE__ */ jsx8("tbody", { children: points.map((point, index) => /* @__PURE__ */ jsxs8("tr", { children: [
        /* @__PURE__ */ jsx8("td", { children: point.x }),
        /* @__PURE__ */ jsx8("td", { children: point.y }),
        /* @__PURE__ */ jsx8("td", { children: point.label ?? "" })
      ] }, `${point.x}:${point.y}:${index}`)) })
    ] }) })
  ] });
}
function niceTicks(lo, hi, count = 5) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [];
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  if (!Number.isFinite(magnitude) || magnitude <= 0) return [lo, hi];
  const normalized = raw / magnitude;
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;
  if (!Number.isFinite(step) || step <= 0) return [lo, hi];
  const start = Math.ceil(lo / step) * step;
  const ticks = [];
  for (let index = 0; index <= count + 1; index += 1) {
    const value = start + index * step;
    if (!Number.isFinite(value) || value > hi + step * 1e-3) break;
    const rounded = Number(value.toPrecision(12));
    if (!ticks.length || rounded !== ticks[ticks.length - 1])
      ticks.push(rounded);
  }
  return ticks.length > 1 ? ticks : [lo, hi];
}
function formatTick(value) {
  return formatNumber(value);
}

// public/src/react-panels/rich-ui/ui/blocks/CodeBlock.tsx
import React8, { useEffect as useEffect5, useRef as useRef4, useState as useState7 } from "../shared/react.js?v=^19.3.1";
import { jsx as jsx9, jsxs as jsxs9 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
var KEYWORDS = {
  js: new Set(
    "await async break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield".split(
      " "
    )
  ),
  json: /* @__PURE__ */ new Set(),
  go: new Set(
    "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var".split(
      " "
    )
  ),
  python: new Set(
    "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(
      " "
    )
  ),
  bash: new Set(
    "case do done elif else esac fi for function if in select then until while".split(
      " "
    )
  ),
  sql: new Set(
    "select from where group by order having join left right inner outer on insert into values update set delete create table alter drop index and or not null as limit offset union all distinct".split(
      " "
    )
  ),
  css: /* @__PURE__ */ new Set()
};
var ALIASES = {
  javascript: "js",
  jsx: "js",
  ts: "js",
  typescript: "js",
  tsx: "js",
  golang: "go",
  py: "python",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  postgres: "sql",
  postgresql: "sql",
  mysql: "sql",
  html: "plain",
  xml: "plain",
  yml: "plain",
  yaml: "plain",
  text: "plain",
  plaintext: "plain"
};
var LITERALS = /* @__PURE__ */ new Set([
  "true",
  "false",
  "null",
  "undefined",
  "nil",
  "None",
  "True",
  "False",
  "NaN",
  "Infinity"
]);
var HASH_COMMENT = /* @__PURE__ */ new Set(["python", "bash"]);
var DASH_COMMENT = /* @__PURE__ */ new Set(["sql"]);
function tokenize(code, language) {
  const lang = ALIASES[language.toLowerCase()] ?? language.toLowerCase();
  if (lang === "plain") return [{ text: code }];
  const keywords = KEYWORDS[lang] ?? /* @__PURE__ */ new Set();
  const pattern = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|--[^\n]*)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b0[xX][0-9a-fA-F]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|([A-Za-z_$][\w$]*)|(\s+)|([^\s])/g;
  const tokens = [];
  let last = 0;
  let match;
  while (match = pattern.exec(code)) {
    if (match.index > last)
      tokens.push({ text: code.slice(last, match.index) });
    const [text, comment, string, number, word] = match;
    last = match.index + text.length;
    if (comment !== void 0) {
      const hash2 = text.startsWith("#");
      const dash = text.startsWith("--");
      const allowed = (!hash2 || HASH_COMMENT.has(lang)) && (!dash || DASH_COMMENT.has(lang));
      tokens.push({ text, kind: allowed ? "comment" : void 0 });
    } else if (string !== void 0) tokens.push({ text, kind: "string" });
    else if (number !== void 0) tokens.push({ text, kind: "number" });
    else if (word !== void 0)
      tokens.push({
        text,
        kind: keywords.has(word) ? "keyword" : LITERALS.has(word) ? "literal" : void 0
      });
    else tokens.push({ text });
  }
  if (last < code.length) tokens.push({ text: code.slice(last) });
  const isBlank = (token) => token.kind === void 0 && !token.text.trim();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== void 0) continue;
    if (!/^[A-Za-z_$][\w$]*$/.test(token.text)) continue;
    let next;
    for (let probe = index + 1; probe < tokens.length; probe += 1) {
      if (isBlank(tokens[probe])) continue;
      next = tokens[probe];
      break;
    }
    if (next?.text.startsWith("(")) token.kind = "function";
    else if (/^[A-Z][A-Za-z0-9_]*$/.test(token.text)) token.kind = "type";
  }
  return tokens;
}
function splitLines(tokens) {
  const lines = [[]];
  for (const token of tokens) {
    const pieces = token.text.split("\n");
    pieces.forEach((piece, index) => {
      if (index > 0) lines.push([]);
      if (piece)
        lines[lines.length - 1].push({ text: piece, kind: token.kind });
    });
  }
  return lines;
}
var LABELS = {
  js: "JavaScript",
  json: "JSON",
  go: "Go",
  python: "Python",
  bash: "Shell",
  sql: "SQL",
  css: "CSS",
  html: "HTML"
};
function CodeBlock({
  code,
  language,
  title,
  lineNumbers
}) {
  const [copied, setCopied] = useState7("idle");
  const timer = useRef4();
  const languageKey = (language ?? "").toLowerCase();
  const lang = ALIASES[languageKey] ?? languageKey;
  const label = LABELS[lang] ?? (language ? language : "Code");
  const lines = splitLines(tokenize(code, languageKey));
  const gutter = lineNumbers ?? lines.length > 12;
  useEffect5(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied("done");
    } catch {
      setCopied("failed");
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied("idle"), 2200);
  };
  return /* @__PURE__ */ jsxs9("figure", { className: "ru-code", children: [
    /* @__PURE__ */ jsxs9("figcaption", { className: "ru-code-head", children: [
      /* @__PURE__ */ jsxs9("span", { className: "ru-code-lang", children: [
        /* @__PURE__ */ jsx9(CodeXml, { size: 14, "aria-hidden": "true" }),
        label
      ] }),
      title ? /* @__PURE__ */ jsx9("span", { className: "ru-code-title", children: title }) : null,
      /* @__PURE__ */ jsxs9(
        "button",
        {
          type: "button",
          className: "ru-code-copy",
          onClick: () => void copy(),
          "aria-label": "Copy code",
          title: copied === "done" ? "Copied" : "Copy code",
          children: [
            copied === "done" ? /* @__PURE__ */ jsx9(Check, { size: 15 }) : /* @__PURE__ */ jsx9(Copy, { size: 15 }),
            /* @__PURE__ */ jsx9("span", { className: "ru-sr-only", "aria-live": "polite", children: copied === "done" ? "Copied" : copied === "failed" ? "Failed" : "Copy" })
          ]
        }
      )
    ] }),
    /* @__PURE__ */ jsx9("pre", { children: /* @__PURE__ */ jsx9("code", { children: lines.map((line, index) => /* @__PURE__ */ jsxs9("span", { className: "ru-code-line", children: [
      gutter && /* @__PURE__ */ jsx9("span", { className: "ru-code-number", "aria-hidden": "true", children: index + 1 }),
      /* @__PURE__ */ jsx9("span", { className: "ru-code-text", children: line.length === 0 ? "\xA0" : line.map(
        (token, position) => token.kind ? /* @__PURE__ */ jsx9("span", { className: `ru-tok-${token.kind}`, children: token.text }, position) : /* @__PURE__ */ jsx9(React8.Fragment, { children: token.text }, position)
      ) })
    ] }, index)) }) })
  ] });
}

// public/src/react-panels/rich-ui/ui/blocks/Table.tsx
import { useEffect as useEffect6, useMemo as useMemo2, useRef as useRef5, useState as useState8 } from "../shared/react.js?v=^19.3.1";
import { jsx as jsx10, jsxs as jsxs10 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
function percentOf(column, value) {
  const max = column.max ?? 100;
  const numeric2 = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric2)) return 0;
  return Math.round(Math.min(max, Math.max(0, numeric2)) / max * 100);
}
function display(column, value) {
  if (value === null || value === "")
    return { value, text: "\u2014", tone: column.tones?.[""] };
  if (column.format === "progress")
    return { value, text: `${percentOf(column, value)}%` };
  const text = typeof value === "number" && column.format !== "status" ? formatNumber(value) : String(value);
  return { value, text, tone: column.tones?.[String(value)] };
}
function compare(left, right) {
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
function TableFrame({
  label,
  children
}) {
  const scroller = useRef5(null);
  const [more, setMore] = useState8(false);
  useEffect6(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => {
      const overflow = element.scrollWidth - element.clientWidth > 1;
      const atEnd = element.scrollLeft + element.clientWidth >= element.scrollWidth - 1;
      setMore(overflow && !atEnd);
    };
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    const table = element.firstElementChild;
    const observer = typeof ResizeObserver === "undefined" ? void 0 : new ResizeObserver(measure);
    if (observer) {
      observer.observe(element);
      if (table) observer.observe(table);
    }
    return () => {
      element.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, []);
  return /* @__PURE__ */ jsxs10("div", { className: "ru-table-frame", children: [
    /* @__PURE__ */ jsx10(
      "div",
      {
        className: "ru-table-wrap",
        ref: scroller,
        tabIndex: 0,
        "aria-label": label,
        children
      }
    ),
    more && /* @__PURE__ */ jsx10("span", { className: "ru-table-more", "aria-hidden": "true", children: "Scroll \u2192" })
  ] });
}
function SortableTable({
  node,
  state
}) {
  const [sort, setSort] = useState8(null);
  const [query, setQuery] = useState8("");
  const rows = useMemo2(
    () => node.rows.map(
      (row) => node.columns.map((column) => {
        const expr = row[column.key];
        if (expr === void 0) return { value: null, text: "\u2014" };
        try {
          return display(column, evaluate(expr, state));
        } catch {
          return { value: null, text: "\u2014" };
        }
      })
    ),
    [node, state]
  );
  const visible = useMemo2(() => {
    const needle = query.trim().toLocaleLowerCase("en");
    const filtered2 = needle ? rows.filter(
      (row) => row.some(
        (cell) => cell.text.toLocaleLowerCase("en").includes(needle)
      )
    ) : rows;
    if (!sort) return filtered2;
    const index = node.columns.findIndex((column) => column.key === sort.key);
    if (index < 0) return filtered2;
    return [...filtered2].sort(
      (left, right) => compare(left[index].value, right[index].value) * sort.dir
    );
  }, [rows, sort, query, node.columns]);
  const numeric2 = node.columns.map(
    (column, index) => column.format === "number" ? true : rows.every(
      (row) => row[index] === void 0 || row[index].value === null || typeof row[index].value === "number"
    )
  );
  if (rows.length === 0)
    return /* @__PURE__ */ jsx10("p", { className: "ru-empty", children: node.empty ?? "No data" });
  const caption = node.caption;
  const table = /* @__PURE__ */ jsx10(TableFrame, { label: caption ?? "Table", children: /* @__PURE__ */ jsxs10("table", { "aria-label": caption, children: [
    /* @__PURE__ */ jsx10("thead", { children: /* @__PURE__ */ jsx10("tr", { children: node.columns.map((column, index) => {
      const active = sort?.key === column.key;
      const align = column.align ?? (column.format === "status" || column.format === "progress" ? "left" : numeric2[index] ? "right" : "left");
      return /* @__PURE__ */ jsx10(
        "th",
        {
          scope: "col",
          "data-align": align,
          "data-format": column.format ?? "text",
          "aria-sort": active ? sort.dir === 1 ? "ascending" : "descending" : node.sortable ? "none" : void 0,
          children: node.sortable ? /* @__PURE__ */ jsxs10(
            "button",
            {
              type: "button",
              className: "ru-th-button",
              onClick: () => setSort((current) => {
                if (current?.key !== column.key)
                  return { key: column.key, dir: 1 };
                return current.dir === 1 ? { key: column.key, dir: -1 } : null;
              }),
              children: [
                /* @__PURE__ */ jsx10("span", { className: "ru-th-label", children: column.label }),
                active ? sort.dir === 1 ? /* @__PURE__ */ jsx10(ArrowUp, { size: 13, "aria-hidden": "true" }) : /* @__PURE__ */ jsx10(ArrowDown, { size: 13, "aria-hidden": "true" }) : /* @__PURE__ */ jsx10(ArrowUpDown, { size: 13, "aria-hidden": "true" })
              ]
            }
          ) : column.label
        },
        column.key
      );
    }) }) }),
    /* @__PURE__ */ jsxs10("tbody", { children: [
      visible.map((row, index) => /* @__PURE__ */ jsx10("tr", { children: node.columns.map((column, cell) => {
        const value = row[cell];
        const align = column.align ?? (column.format === "status" || column.format === "progress" ? "left" : numeric2[cell] ? "right" : "left");
        return /* @__PURE__ */ jsx10(
          "td",
          {
            "data-align": align,
            "data-format": column.format ?? "text",
            children: column.format === "status" ? /* @__PURE__ */ jsxs10(
              "span",
              {
                className: "ru-status-pill",
                "data-tone": value.tone ?? "muted",
                children: [
                  /* @__PURE__ */ jsx10("i", { "aria-hidden": "true" }),
                  value.text
                ]
              }
            ) : column.format === "progress" ? /* @__PURE__ */ jsxs10(
              "span",
              {
                className: "ru-table-progress",
                "data-tone": column.tone ?? "accent",
                children: [
                  /* @__PURE__ */ jsx10(
                    "span",
                    {
                      className: "ru-table-bar",
                      role: "progressbar",
                      "aria-label": column.label,
                      "aria-valuemin": 0,
                      "aria-valuemax": 100,
                      "aria-valuenow": percentOf(column, value.value),
                      children: /* @__PURE__ */ jsx10(
                        "i",
                        {
                          style: {
                            width: `${percentOf(column, value.value)}%`
                          }
                        }
                      )
                    }
                  ),
                  /* @__PURE__ */ jsx10("output", { children: value.text })
                ]
              }
            ) : value.text
          },
          column.key
        );
      }) }, index)),
      visible.length === 0 && /* @__PURE__ */ jsx10("tr", { children: /* @__PURE__ */ jsx10(
        "td",
        {
          colSpan: node.columns.length,
          className: "ru-table-none",
          role: "status",
          children: "Nothing found"
        }
      ) })
    ] })
  ] }) });
  const title = caption && /* @__PURE__ */ jsx10("div", { className: "ru-table-title", children: caption });
  if (!node.filterable)
    return title ? /* @__PURE__ */ jsxs10("div", { className: "ru-table-block", children: [
      title,
      table
    ] }) : table;
  return /* @__PURE__ */ jsxs10("div", { className: "ru-table-block", children: [
    title,
    /* @__PURE__ */ jsxs10("div", { className: "ru-table-toolbar", children: [
      /* @__PURE__ */ jsxs10("label", { className: "ru-table-filter", children: [
        /* @__PURE__ */ jsx10(Search, { size: 14, "aria-hidden": "true" }),
        /* @__PURE__ */ jsx10(
          "input",
          {
            type: "search",
            value: query,
            "aria-label": "Filter the table",
            placeholder: node.filterPlaceholder ?? "Filter\u2026",
            onChange: (event) => setQuery(event.target.value)
          }
        )
      ] }),
      query.trim() !== "" && /* @__PURE__ */ jsxs10("span", { className: "ru-table-count", role: "status", children: [
        visible.length,
        " of ",
        rows.length
      ] })
    ] }),
    table
  ] });
}

// public/src/react-panels/rich-ui/ui/blocks/Layers.tsx
import React10 from "../shared/react.js?v=^19.3.1";
import { jsx as jsx11, jsxs as jsxs11 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
function LayerCard({ layer, depth }) {
  const Glyph = layer.icon ? resolveIcon(layer.icon) : void 0;
  return /* @__PURE__ */ jsxs11(
    "div",
    {
      className: "ru-layer",
      "data-depth": depth,
      "data-tone": layer.tone ?? "default",
      children: [
        /* @__PURE__ */ jsxs11("div", { className: "ru-layer-head", children: [
          Glyph ? /* @__PURE__ */ jsx11(Glyph, { size: 16, "aria-hidden": "true" }) : null,
          /* @__PURE__ */ jsxs11("div", { className: "ru-layer-labels", children: [
            /* @__PURE__ */ jsx11("strong", { children: layer.title }),
            layer.detail ? /* @__PURE__ */ jsx11("span", { className: "ru-layer-detail", children: layer.detail }) : null
          ] })
        ] }),
        layer.items?.length ? /* @__PURE__ */ jsx11("ul", { className: "ru-layer-items", children: layer.items.map((item) => {
          const ItemGlyph = item.icon ? resolveIcon(item.icon) : void 0;
          return /* @__PURE__ */ jsxs11("li", { "data-tone": item.tone ?? "default", children: [
            ItemGlyph ? /* @__PURE__ */ jsx11(ItemGlyph, { size: 15, "aria-hidden": "true" }) : null,
            /* @__PURE__ */ jsx11("span", { children: item.label }),
            item.detail ? /* @__PURE__ */ jsx11("small", { children: item.detail }) : null
          ] }, item.label);
        }) }) : null,
        layer.layers?.length ? /* @__PURE__ */ jsx11("div", { className: "ru-layer-inner", children: layer.layers.map((child, index) => /* @__PURE__ */ jsxs11(React10.Fragment, { children: [
          index > 0 ? /* @__PURE__ */ jsx11("span", { className: "ru-layer-arrow", "aria-hidden": "true", children: /* @__PURE__ */ jsx11(ArrowDown, { size: 14 }) }) : null,
          /* @__PURE__ */ jsx11(LayerCard, { layer: child, depth: depth + 1 })
        ] }, `${child.title}-${index}`)) }) : null
      ]
    }
  );
}
function Layers({ node }) {
  return /* @__PURE__ */ jsxs11("figure", { className: "ru-layers", children: [
    /* @__PURE__ */ jsx11("div", { className: "ru-layers-stack", children: node.layers.map((layer, index) => /* @__PURE__ */ jsxs11(React10.Fragment, { children: [
      index > 0 ? /* @__PURE__ */ jsx11("span", { className: "ru-layers-arrow", "aria-hidden": "true", children: /* @__PURE__ */ jsx11(ArrowDown, { size: 16 }) }) : null,
      /* @__PURE__ */ jsx11(LayerCard, { layer, depth: 0 })
    ] }, `${layer.title}-${index}`)) }),
    node.caption ? /* @__PURE__ */ jsx11("figcaption", { children: node.caption }) : null
  ] });
}

// public/src/react-panels/rich-ui/ui/blocks/Field.tsx
import {
  useCallback,
  useEffect as useEffect7,
  useId as useId4,
  useLayoutEffect as useLayoutEffect3,
  useRef as useRef6,
  useState as useState9
} from "../shared/react.js?v=^19.3.1";
import { createPortal } from "../shared/react-dom.js?v=^19.3.1";
import { jsx as jsx12, jsxs as jsxs12 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
var NUMBER_LIMIT = "1,000,000,000,000";
function SelectChevron() {
  return /* @__PURE__ */ jsx12(
    "svg",
    {
      className: "claw-select-chevron",
      width: "12",
      height: "12",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: "2.5",
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
      children: /* @__PURE__ */ jsx12("polyline", { points: "6 9 12 15 18 9" })
    }
  );
}
function SelectField({
  node,
  value,
  onCommit
}) {
  const labelId = useId4();
  const listId = useId4();
  const triggerRef = useRef6(null);
  const panelRef = useRef6(null);
  const [open, setOpen] = useState9(false);
  const [placement, setPlacement] = useState9(null);
  const selectedIndex = node.options.findIndex(
    (option) => option.value === value
  );
  const selectedLabel = node.options[selectedIndex]?.label ?? "";
  useLayoutEffect3(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const panelHeight = panelRef.current?.offsetHeight ?? 0;
    const spaceBelow = window.innerHeight - rect.bottom;
    setPlacement({
      left: rect.left,
      minWidth: Math.max(rect.width, 180),
      top: panelHeight > spaceBelow && rect.top > spaceBelow ? rect.top - panelHeight - 4 : rect.bottom + 4
    });
  }, [open]);
  const close = useCallback(() => setOpen(false), []);
  useEffect7(() => {
    if (!open) return;
    const onDocumentClick = (event) => {
      const path = event.composedPath();
      if (path.includes(triggerRef.current) || path.includes(panelRef.current)) {
        return;
      }
      close();
    };
    const onKeyDown = (event) => {
      if (event.key !== "Escape") return;
      close();
      triggerRef.current?.focus();
    };
    const onScroll = (event) => {
      if (panelRef.current?.contains(event.target)) return;
      close();
    };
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
  const choose = (option) => {
    onCommit(option);
    close();
    triggerRef.current?.focus();
  };
  return /* @__PURE__ */ jsxs12("div", { className: "ru-field", children: [
    /* @__PURE__ */ jsx12("span", { id: labelId, children: node.label }),
    /* @__PURE__ */ jsx12("div", { className: `claw-select${open ? " open" : ""}`, children: /* @__PURE__ */ jsxs12(
      "button",
      {
        ref: triggerRef,
        type: "button",
        className: "claw-select-trigger",
        "aria-labelledby": `${labelId} ${labelId}-value`,
        "aria-haspopup": "listbox",
        "aria-expanded": open,
        "aria-controls": open ? listId : void 0,
        onClick: () => setOpen((current) => !current),
        children: [
          /* @__PURE__ */ jsx12("span", { className: "claw-select-label", id: `${labelId}-value`, children: selectedLabel }),
          /* @__PURE__ */ jsx12(SelectChevron, {})
        ]
      }
    ) }),
    open && createPortal(
      /* @__PURE__ */ jsx12(
        "div",
        {
          ref: panelRef,
          id: listId,
          className: "claw-select-panel visible",
          role: "listbox",
          "aria-labelledby": labelId,
          style: {
            left: placement?.left,
            top: placement?.top,
            minWidth: placement?.minWidth
          },
          children: /* @__PURE__ */ jsx12("div", { className: "claw-select-panel-inner", children: node.options.map((option, index) => /* @__PURE__ */ jsx12(
            "div",
            {
              role: "option",
              "aria-selected": index === selectedIndex,
              className: `claw-select-item${index === selectedIndex ? " active" : ""}`,
              onClick: () => choose(option.value),
              children: option.label
            },
            index
          )) })
        }
      ),
      document.body
    )
  ] });
}
function InputField({
  node,
  value,
  onCommit
}) {
  const errorId = useId4();
  const inputType = node.inputType ?? "text";
  const [draft, setDraft] = useState9(() => String(value ?? ""));
  const [error, setError] = useState9("");
  const focused = useRef6(false);
  useEffect7(() => {
    if (!focused.current) setDraft(String(value ?? ""));
  }, [value]);
  if (inputType !== "number") {
    return /* @__PURE__ */ jsxs12("label", { className: "ru-field", children: [
      /* @__PURE__ */ jsx12("span", { children: node.label }),
      /* @__PURE__ */ jsx12(
        "input",
        {
          "aria-label": node.label ?? node.stateKey,
          type: inputType,
          value: String(value ?? ""),
          placeholder: node.placeholder,
          maxLength: inputType === "text" ? LIMITS.string : void 0,
          onChange: (event) => onCommit(
            inputType === "text" ? event.target.value.slice(0, LIMITS.string) : event.target.value
          )
        }
      )
    ] });
  }
  const commit = (raw) => {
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
  return /* @__PURE__ */ jsxs12("label", { className: "ru-field", children: [
    /* @__PURE__ */ jsx12("span", { children: node.label }),
    /* @__PURE__ */ jsx12(
      "input",
      {
        "aria-label": node.label ?? node.stateKey,
        type: "number",
        value: draft,
        placeholder: node.placeholder,
        "aria-invalid": error ? true : void 0,
        "aria-describedby": error ? errorId : void 0,
        onFocus: () => {
          focused.current = true;
        },
        onBlur: () => {
          focused.current = false;
        },
        onChange: (event) => commit(event.target.value)
      }
    ),
    error && /* @__PURE__ */ jsx12("small", { id: errorId, className: "ru-field-error", role: "alert", children: error })
  ] });
}

// public/src/react-panels/rich-ui/ui/blocks/Media.tsx
import { useState as useState10 } from "../shared/react.js?v=^19.3.1";
import { jsx as jsx13, jsxs as jsxs13 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
function Caption({ title, caption }) {
  if (!title && !caption) return null;
  return /* @__PURE__ */ jsxs13("figcaption", { children: [
    title ? /* @__PURE__ */ jsx13("strong", { children: title }) : null,
    caption ? /* @__PURE__ */ jsx13("span", { children: caption }) : null
  ] });
}
function Unavailable({
  kind,
  src,
  title,
  caption
}) {
  return /* @__PURE__ */ jsxs13("figure", { className: kind === "Audio" ? "ru-media ru-media-audio" : "ru-media", children: [
    /* @__PURE__ */ jsxs13("div", { className: "ru-media-fallback", role: "alert", children: [
      /* @__PURE__ */ jsxs13("span", { children: [
        kind,
        " unavailable."
      ] }),
      /* @__PURE__ */ jsx13("a", { href: src, target: "_blank", rel: "noopener noreferrer", children: "Open the file" })
    ] }),
    /* @__PURE__ */ jsx13(Caption, { title, caption })
  ] });
}
function Video({ node }) {
  const [failedSrc, setFailedSrc] = useState10();
  const label = node.title ?? node.caption ?? "Video";
  if (failedSrc === node.src)
    return /* @__PURE__ */ jsx13(
      Unavailable,
      {
        kind: "Video",
        src: node.src,
        title: node.title,
        caption: node.caption
      }
    );
  return /* @__PURE__ */ jsxs13("figure", { className: "ru-media", children: [
    /* @__PURE__ */ jsx13(
      "video",
      {
        className: "ru-media-video",
        src: node.src,
        poster: node.poster,
        controls: true,
        preload: "metadata",
        playsInline: true,
        "aria-label": label,
        onError: () => setFailedSrc(node.src)
      }
    ),
    /* @__PURE__ */ jsx13(Caption, { title: node.title, caption: node.caption })
  ] });
}
function Audio({ node }) {
  const [failedSrc, setFailedSrc] = useState10();
  const label = node.title ?? node.caption ?? "Audio";
  if (failedSrc === node.src)
    return /* @__PURE__ */ jsx13(
      Unavailable,
      {
        kind: "Audio",
        src: node.src,
        title: node.title,
        caption: node.caption
      }
    );
  return /* @__PURE__ */ jsxs13("figure", { className: "ru-media ru-media-audio", children: [
    /* @__PURE__ */ jsx13(
      "audio",
      {
        className: "ru-media-audio-player",
        src: node.src,
        controls: true,
        preload: "metadata",
        "aria-label": label,
        onError: () => setFailedSrc(node.src)
      }
    ),
    /* @__PURE__ */ jsx13(Caption, { title: node.title, caption: node.caption })
  ] });
}

// public/src/react-panels/rich-ui/ui/rich-ui.css
var rich_ui_default = `/* Rich UI surfaces.
   One token set, two themes, and a host bridge that adopts the harness palette
   without inheriting its widget chrome. */

.rich-ui {
  --ru-bg: #ffffff;
  --ru-surface: #f6f6f7;
  --ru-surface-2: #ececee;
  --ru-elevated: #ffffff;
  --ru-ink: #171717;
  --ru-ink-soft: #3a3a3a;
  --ru-muted: #6b6b6b;
  --ru-faint: #6e6e6e;
  --ru-caption-ink: #5c5c60;
  --ru-border: #e4e4e6;
  --ru-border-strong: #d3d3d6;
  --ru-grid: #ededee;
  --ru-accent: #1f7a63;
  --ru-accent-ink: #ffffff;
  --ru-accent-soft: #e9f5f0;
  --ru-success: #177a4f;
  --ru-success-soft: #e8f5ee;
  --ru-warning: #92600f;
  --ru-warning-soft: #fdf3e2;
  --ru-danger: #b03529;
  --ru-danger-soft: #fceceb;
  --ru-info: #2f6db0;
  --ru-info-soft: #eaf2fb;
  --ru-chart-1: #1f7a63;
  --ru-chart-2: #3f6fc4;
  --ru-chart-3: #a16ba6;
  --ru-chart-4: #c08a35;
  --ru-chart-5: #b5524c;
  --ru-chart-6: #4a9490;
  --ru-code-bg: #f8f8f9;
  --ru-code-ink: #1f2328;
  --ru-code-keyword: #96368f;
  --ru-code-string: #1f6f43;
  --ru-code-number: #9a5b00;
  --ru-code-comment: #85858a;
  --ru-code-literal: #0f6b96;
  --ru-code-function: #7a3fbf;
  --ru-code-type: #0f6b96;
  --ru-space-1: 4px;
  --ru-space-2: 8px;
  --ru-space-3: 12px;
  --ru-space-4: 16px;
  --ru-space-5: 20px;
  --ru-space-6: 24px;
  --ru-radius: 16px;
  --ru-radius-sm: 10px;
  --ru-shadow: 0 1px 2px rgb(0 0 0 / 4%), 0 8px 24px rgb(0 0 0 / 4%);
  width: 100%;
  min-width: 0;
  color: var(--ru-ink);
  font-family: inherit;
  font-size: 15px;
  line-height: 1.62;
  letter-spacing: -0.006em;
  color-scheme: light;
  -webkit-text-size-adjust: 100%;
}

[data-theme="dark"] .rich-ui,
.rich-ui[data-theme="dark"] {
  --ru-bg: #212121;
  --ru-surface: #2a2a2b;
  --ru-surface-2: #353537;
  --ru-elevated: #262627;
  --ru-ink: #ececec;
  --ru-ink-soft: #d2d2d3;
  --ru-muted: #a3a3a5;
  --ru-faint: #8b8b8e;
  --ru-border: #3a3a3c;
  --ru-border-strong: #4a4a4d;
  --ru-grid: #343436;
  --ru-accent: #6fc5a6;
  --ru-accent-ink: #10231c;
  --ru-accent-soft: #24382f;
  --ru-success: #74c79f;
  --ru-success-soft: #22362c;
  --ru-warning: #e0b062;
  --ru-warning-soft: #3a3122;
  --ru-danger: #f08a80;
  --ru-danger-soft: #3c2725;
  --ru-info: #85b6ee;
  --ru-info-soft: #24303e;
  --ru-chart-1: #6fc5a6;
  --ru-chart-2: #86aaea;
  --ru-chart-3: #d0a0d4;
  --ru-chart-4: #e2b977;
  --ru-chart-5: #e58e86;
  --ru-chart-6: #82cbc5;
  --ru-caption-ink: #b8b8ba;
  --ru-code-bg: #1b1b1c;
  --ru-code-ink: #e6e6e6;
  --ru-code-keyword: #d99ad9;
  --ru-code-string: #8fd3aa;
  --ru-code-number: #e6c07b;
  --ru-code-comment: #8d8d90;
  --ru-code-literal: #86c8ec;
  --ru-code-function: #c9a8f2;
  --ru-code-type: #86c8ec;
  --ru-shadow: 0 1px 2px rgb(0 0 0 / 30%), 0 12px 32px rgb(0 0 0 / 24%);
  color-scheme: dark;
}

/* Inside the harness: adopt its palette and metrics so a reply does not read as
   a foreign widget. Component language stays ours. */
/* Low-specificity bridge: a dark host rule must win, otherwise the hard-coded
   light info tokens survive on a dark page and alerts lose their contrast. */
:where([data-rich-ui-root]) .rich-ui:not([data-theme="dark"]),
:where([data-rich-ui-root]).rich-ui:not([data-theme="dark"]) {
  --ru-bg: var(--dsw-alias-bg-layer-1, #ffffff);
  --ru-surface: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #171717) 4%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  --ru-surface-2: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #171717) 8%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  --ru-ink: var(--dsw-alias-label-primary, #171717);
  --ru-ink-soft: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #171717) 88%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  --ru-muted: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #171717) 70%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  --ru-faint: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #171717) 60%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  --ru-caption-ink: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #171717) 78%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  --ru-border: var(--dsw-alias-border-l1, #e4e4e6);
  --ru-border-strong: var(--dsw-alias-border-l2, #d3d3d6);
  --ru-grid: var(--dsw-alias-border-l1, #ededee);
  --ru-accent: var(--dsw-alias-state-business-primary, #1f7a63);
  --ru-accent-soft: color-mix(
    in srgb,
    var(--dsw-alias-state-business-primary, #1f7a63) 12%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  /* Success is its own semantic token. The host business accent is frequently
     blue, and reusing it painted green "done" states as links. */
  --ru-success: var(--dsw-alias-state-success-primary, #177a4f);
  --ru-success-soft: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, #177a4f) 12%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  --ru-warning: var(--dsw-alias-state-warn-primary, #92600f);
  --ru-warning-soft: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, #92600f) 12%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  --ru-danger: var(--dsw-alias-state-error-primary, #b03529);
  --ru-danger-soft: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, #b03529) 10%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  --ru-info: #2f6db0;
  --ru-info-soft: color-mix(
    in srgb,
    #2f6db0 10%,
    var(--dsw-alias-bg-layer-1, #ffffff)
  );
  --ru-chart-1: var(--dsw-alias-state-business-primary, #1f7a63);
  --ru-chart-2: #3f6fc4;
  --ru-chart-3: #a16ba6;
  --ru-chart-4: #c08a35;
  --ru-chart-5: #b5524c;
  --ru-chart-6: #4a9490;
  --ru-code-bg: var(--dsw-alias-markdown-code-block, var(--ru-surface));
  font-size: var(--dsh-content-font-size, 15px);
  font-family: inherit;
}

body[data-ds-dark-theme] .rich-ui {
  --ru-bg: var(--dsw-alias-bg-layer-1, #212121);
  --ru-elevated: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #ececec) 7%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-surface: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #ececec) 6%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-surface-2: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #ececec) 10%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-ink: var(--dsw-alias-label-primary, #ececec);
  --ru-ink-soft: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #ececec) 88%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-muted: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #ececec) 70%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-faint: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #ececec) 60%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-caption-ink: color-mix(
    in srgb,
    var(--dsw-alias-label-primary, #ececec) 78%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-border: var(--dsw-alias-border-l1, #3a3a3c);
  --ru-border-strong: var(--dsw-alias-border-l2, #4a4a4d);
  --ru-grid: var(--dsw-alias-border-l1, #343436);
  --ru-accent: var(--dsw-alias-state-business-primary, #6fc5a6);
  --ru-accent-soft: color-mix(
    in srgb,
    var(--dsw-alias-state-business-primary, #6fc5a6) 18%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-success: var(--dsw-alias-state-success-primary, #74c79f);
  --ru-success-soft: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, #74c79f) 18%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-warning: var(--dsw-alias-state-warn-primary, #e0b062);
  --ru-warning-soft: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, #e0b062) 16%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-danger: var(--dsw-alias-state-error-primary, #f08a80);
  --ru-danger-soft: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, #f08a80) 14%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-info: #85b6ee;
  --ru-info-soft: color-mix(
    in srgb,
    #85b6ee 14%,
    var(--dsw-alias-bg-layer-1, #212121)
  );
  --ru-chart-1: var(--dsw-alias-state-business-primary, #6fc5a6);
  --ru-chart-2: #86aaea;
  --ru-chart-3: #d0a0d4;
  --ru-chart-4: #e2b977;
  --ru-chart-5: #e58e86;
  --ru-chart-6: #82cbc5;
  --ru-code-bg: var(--dsw-alias-markdown-code-block, #1b1b1c);
  --ru-code-ink: #e6e6e6;
  --ru-code-keyword: #d99ad9;
  --ru-code-string: #8fd3aa;
  --ru-code-number: #e6c07b;
  --ru-code-comment: #8d8d90;
  --ru-code-literal: #86c8ec;
  --ru-code-function: #c9a8f2;
  --ru-code-type: #86c8ec;
  --ru-shadow: 0 1px 2px rgb(0 0 0 / 30%), 0 12px 32px rgb(0 0 0 / 24%);
  color-scheme: dark;
}

.rich-ui *,
.rich-ui *::before,
.rich-ui *::after {
  box-sizing: border-box;
}
.rich-ui button,
.rich-ui input,
.rich-ui select,
.rich-ui textarea {
  font: inherit;
  color: inherit;
  letter-spacing: inherit;
}
.rich-ui button {
  cursor: pointer;
}
.rich-ui button:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}
.rich-ui :focus-visible {
  outline: 2px solid var(--ru-accent);
  outline-offset: 3px;
  border-radius: 6px;
}
.rich-ui a {
  color: var(--ru-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
  text-decoration-thickness: 1px;
}
.rich-ui a:hover {
  text-decoration-thickness: 2px;
}
.rich-ui p {
  margin: 0;
}
.rich-ui h2 {
  margin: 0 0 var(--ru-space-4);
  font-size: 24px;
  line-height: 1.28;
  font-weight: 640;
  letter-spacing: -0.022em;
}
.rich-ui h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 620;
  line-height: 1.4;
}
.rich-ui .ru-section-title {
  font-size: 16px;
  font-weight: 620;
  letter-spacing: -0.01em;
  margin-bottom: 0;
}

/* Rhythm ------------------------------------------------------------------ */

.ru-response-body {
  display: flex;
  flex-direction: column;
  gap: var(--ru-space-5);
  min-width: 0;
}
.ru-response-body > * {
  min-width: 0;
}
.ru-stack {
  display: flex;
  flex-direction: column;
  gap: var(--ru-space-3);
}
.ru-row {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  min-width: 0;
}
.ru-row > .ru-text {
  min-width: 0;
  flex: 1;
}
.ru-row > .ru-icon {
  margin-top: 4px;
}
/* Semantic icon colour: the glyph carries meaning, so tone is a token, not a hex value. */
.ru-icon {
  display: inline-flex;
  flex-shrink: 0;
  color: var(--ru-muted);
}
.ru-icon[data-tone="default"] {
  color: var(--ru-ink);
}
.ru-icon[data-tone="muted"] {
  color: var(--ru-muted);
}
.ru-icon[data-tone="success"] {
  color: var(--ru-success);
}
.ru-icon[data-tone="warning"] {
  color: var(--ru-warning);
}
.ru-icon[data-tone="danger"] {
  color: var(--ru-danger);
}
.ru-icon[data-tone="info"] {
  color: var(--ru-info);
}
.ru-icon[data-tone="accent"] {
  color: var(--ru-accent);
}
.ru-grid {
  display: grid;
  grid-template-columns: repeat(var(--ru-columns, 2), minmax(0, 1fr));
  gap: var(--ru-space-4);
}
.ru-grid > .ru-section-title {
  grid-column: 1 / -1;
}
.ru-card {
  border: 1px solid var(--ru-border);
  border-radius: var(--ru-radius);
  padding: var(--ru-space-4);
  display: flex;
  flex-direction: column;
  gap: var(--ru-space-3);
  min-width: 0;
  background: var(--ru-bg);
}
.ru-card > .ru-card {
  background: var(--ru-surface);
  padding: var(--ru-space-3);
}

/* Text -------------------------------------------------------------------- */

.ru-text {
  overflow-wrap: anywhere;
}
.ru-body {
  font-size: 15px;
  line-height: 1.68;
  color: var(--ru-ink);
}
.ru-title {
  font-size: 21px;
  line-height: 1.32;
  letter-spacing: -0.02em;
  font-weight: 620;
  color: var(--ru-ink);
}
.ru-subtitle {
  font-size: 15px;
  font-weight: 600;
  color: var(--ru-ink);
}
.ru-caption {
  font-size: 13px;
  line-height: 1.55;
  color: var(--ru-caption-ink);
}
.rich-ui code {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Consolas, monospace;
  font-size: 0.9em;
  background: var(--ru-surface);
  border: 1px solid var(--ru-border);
  padding: 1px 5px;
  border-radius: 5px;
  white-space: nowrap;
}
.rich-ui .ru-row code,
.rich-ui .ru-body code {
  white-space: normal;
  overflow-wrap: anywhere;
}
.ru-muted {
  color: var(--ru-muted);
}
.ru-eyebrow {
  text-transform: uppercase;
  letter-spacing: 0.08em;
  font-size: 11px;
  line-height: 1.4;
  color: var(--ru-muted);
  font-weight: 600;
}

/* Divider ----------------------------------------------------------------- */

.ru-divider {
  position: relative;
  height: 1px;
  background: var(--ru-border);
  margin: 4px 0;
}
.ru-divider:has(span) {
  height: auto;
  background: none;
  margin: 16px 0 8px;
}
.ru-divider span {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  background: var(--ru-bg);
  padding-right: 10px;
  color: var(--ru-muted);
  font-size: 11.5px;
  letter-spacing: 0.01em;
}
.ru-divider:has(span) span {
  position: static;
  display: block;
  transform: none;
  padding: 0;
  background: none;
  color: var(--ru-ink-soft);
  font-size: 12px;
  font-weight: 650;
  line-height: 1.45;
  letter-spacing: 0.055em;
  text-transform: uppercase;
}

/* Buttons and fields ------------------------------------------------------ */

.ru-button {
  border: 1px solid var(--ru-border);
  border-radius: 10px;
  min-height: 38px;
  padding: 8px 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  align-self: flex-start;
  background: var(--ru-bg);
  color: var(--ru-ink);
  font-size: 13px !important;
  font-weight: 560;
  text-decoration: none;
  transition:
    background 120ms ease,
    border-color 120ms ease;
}
.ru-button:hover {
  background: var(--ru-surface);
}
/* The generic link colour must not repaint a button that is an anchor. */
.rich-ui a.ru-button {
  color: var(--ru-ink);
  text-decoration: none;
}
.rich-ui a.ru-button-primary {
  color: var(--ru-bg);
}
.ru-button-primary {
  background: var(--ru-ink);
  border-color: var(--ru-ink);
  color: var(--ru-bg) !important;
}
.ru-button-primary:hover {
  background: var(--ru-ink);
  opacity: 0.9;
}
.ru-button-ghost {
  border-color: transparent;
  background: transparent;
}
.ru-field {
  display: flex;
  flex-direction: column;
  gap: 7px;
  font-size: 13px;
  color: var(--ru-muted);
  min-width: 0;
}
.ru-field > span {
  font-weight: 500;
}
.ru-field input:not([type="range"]) {
  width: 100%;
  min-height: 40px;
  background: var(--ru-bg);
  border: 1px solid var(--ru-border-strong);
  border-radius: 9px;
  padding: 8px 11px;
  color: var(--ru-ink);
  transition: border-color 120ms ease;
}
.ru-field input:not([type="range"]):focus {
  border-color: var(--ru-accent);
  outline: none;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ru-accent) 18%, transparent);
}
.ru-field input[aria-invalid="true"] {
  border-color: var(--ru-danger);
  box-shadow: none;
}
.ru-field input[aria-invalid="true"]:focus {
  border-color: var(--ru-danger);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ru-danger) 20%, transparent);
}
.ru-field-error {
  font-size: 12px;
  line-height: 1.4;
  color: var(--ru-danger);
}
.ru-slider > span {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  color: var(--ru-ink);
}
.ru-slider output {
  font-weight: 620;
  color: var(--ru-ink);
  font-variant-numeric: tabular-nums;
}
.ru-slider input[type="range"] {
  appearance: none;
  -webkit-appearance: none;
  width: 100%;
  height: 30px;
  margin: 0;
  background: transparent;
  cursor: pointer;
  border: 0;
  padding: 0;
}
.ru-slider input[type="range"]::-webkit-slider-runnable-track {
  height: 6px;
  border-radius: 999px;
  background: var(--ru-surface-2);
}
.ru-slider input[type="range"]::-moz-range-track {
  height: 6px;
  border-radius: 999px;
  background: var(--ru-surface-2);
}
/* A thumb filled with the surface colour disappeared into the track in dark
   mode; the ink colour keeps it visible in both themes. */
.ru-slider input[type="range"]::-webkit-slider-thumb {
  appearance: none;
  -webkit-appearance: none;
  box-sizing: border-box;
  width: 18px;
  height: 18px;
  margin-top: -6px;
  border-radius: 50%;
  background: var(--ru-ink);
  border: 2px solid var(--ru-bg);
  box-shadow: 0 1px 3px rgb(0 0 0 / 30%);
}
.ru-slider input[type="range"]::-moz-range-thumb {
  box-sizing: border-box;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--ru-ink);
  border: 2px solid var(--ru-bg);
  box-shadow: 0 1px 3px rgb(0 0 0 / 30%);
}
.ru-slider input[type="range"]:focus-visible {
  outline-offset: 2px;
}
@media (forced-colors: active) {
  .ru-slider input[type="range"] {
    appearance: auto;
    -webkit-appearance: auto;
  }
}
.ru-switch {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  font-size: 14px;
  cursor: pointer;
  color: var(--ru-ink-soft);
}
.ru-switch input {
  appearance: none;
  width: 36px;
  height: 22px;
  border-radius: 30px;
  background: var(--ru-surface-2);
  position: relative;
  flex-shrink: 0;
  cursor: pointer;
  transition: background 150ms ease;
  margin: 0;
}
.ru-switch input::after {
  content: "";
  display: block;
  position: absolute;
  width: 18px;
  height: 18px;
  top: 2px;
  left: 2px;
  background: #fff;
  border-radius: 50%;
  box-shadow: 0 1px 2px rgb(0 0 0 / 30%);
  transition: transform 150ms ease;
}
.ru-switch input:checked {
  background: var(--ru-accent);
}
.ru-switch input:checked::after {
  transform: translateX(14px);
}
.ru-checkbox {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  font-size: 14px;
  line-height: 1.5;
  cursor: pointer;
  color: var(--ru-ink-soft);
}
.ru-checkbox input {
  appearance: none;
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  margin: 2px 0 0;
  border: 1px solid var(--ru-border-strong);
  border-radius: 5px;
  background: var(--ru-bg);
  cursor: pointer;
}
.ru-checkbox input:checked {
  background: var(--ru-ink);
  border-color: var(--ru-ink);
}
.ru-checkbox input:checked::after {
  content: "";
  display: block;
  width: 5px;
  height: 9px;
  margin: 2px auto 0;
  border: solid var(--ru-bg);
  border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}
.ru-choice {
  border: 0;
  margin: 0;
  padding: 0;
  min-width: 0;
}
.ru-choice > legend {
  padding: 0;
  margin-bottom: 8px;
  font-size: 13px;
  color: var(--ru-muted);
}
.ru-row[data-columns] > * {
  flex: 1 1 0;
  min-width: 0;
}
.ru-choice-options {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
}
.ru-choice-options > label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  cursor: pointer;
}
.ru-choice-options input {
  appearance: none;
  width: 17px;
  height: 17px;
  flex-shrink: 0;
  margin: 0;
  border: 1px solid var(--ru-border-strong);
  border-radius: 50%;
  background: var(--ru-bg);
  cursor: pointer;
}
.ru-choice-options input:checked {
  border: 5px solid var(--ru-ink);
}
.ru-segmented {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  padding: 3px;
  background: var(--ru-surface);
  border-radius: 10px;
  width: fit-content;
  max-width: 100%;
  border: 1px solid var(--ru-border);
}
.ru-segmented legend {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.ru-segmented .ru-row[data-columns] > * {
  flex: 1 1 0;
  min-width: 0;
}
.ru-choice-options {
  gap: 3px;
}
.ru-segmented .ru-choice-options input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  border: 0;
}
.ru-segmented .ru-choice-options > label {
  padding: 6px 13px;
  border-radius: 7px;
  font-size: 13px;
  color: var(--ru-muted);
  font-weight: 500;
}
.ru-segmented .ru-choice-options > label:has(input:checked) {
  background: var(--ru-bg);
  color: var(--ru-ink);
  box-shadow: 0 1px 3px rgb(0 0 0 / 10%);
}
.ru-segmented .ru-choice-options > label:has(input:focus-visible) {
  outline: 2px solid var(--ru-accent);
  outline-offset: 2px;
}

/* Computed value ---------------------------------------------------------- */

.ru-computed {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.ru-computed > span {
  color: var(--ru-muted);
  font-size: 12px;
}
.ru-computed output {
  font-size: 30px;
  letter-spacing: -0.03em;
  font-weight: 650;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
  color: var(--ru-ink);
}

/* Stat -------------------------------------------------------------------- */

.ru-stat {
  display: flex;
  flex-direction: column;
  gap: var(--ru-space-2);
  padding: var(--ru-space-4);
  border: 1px solid var(--ru-border);
  border-radius: var(--ru-radius);
  background: var(--ru-bg);
  min-width: 0;
}
.ru-stat header {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.ru-stat-icon {
  display: inline-flex;
  color: var(--ru-muted);
}
.ru-stat-label {
  font-size: 12px;
  font-weight: 550;
  color: var(--ru-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ru-stat-value {
  font-size: 30px;
  line-height: 1.15;
  font-weight: 650;
  letter-spacing: -0.03em;
  font-variant-numeric: tabular-nums;
  color: var(--ru-ink);
  overflow-wrap: anywhere;
}
.ru-stat[data-tone="success"] .ru-stat-value {
  color: var(--ru-success);
}
.ru-stat[data-tone="warning"] .ru-stat-value {
  color: var(--ru-warning);
}
.ru-stat[data-tone="danger"] .ru-stat-value {
  color: var(--ru-danger);
}
.ru-stat-delta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ru-muted);
}
.ru-stat-delta > span:first-child {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.ru-stat-delta [data-tone="success"] {
  color: var(--ru-success);
}
.ru-stat-delta [data-tone="danger"] {
  color: var(--ru-danger);
}
.ru-stat-hint {
  font-size: 13px;
  color: var(--ru-faint);
}

/* Progress and status ----------------------------------------------------- */

.ru-progress {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}
.ru-progress-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  font-size: 13px;
  color: var(--ru-ink-soft);
}
.ru-progress-head output {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--ru-muted);
}
.ru-progress-track {
  height: 8px;
  border-radius: 999px;
  background: var(--ru-surface-2);
  overflow: hidden;
}
.ru-progress-track > span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--ru-accent);
  transition: width 220ms ease;
}
.ru-progress[data-tone="success"] .ru-progress-track > span {
  background: var(--ru-success);
}
.ru-progress[data-tone="warning"] .ru-progress-track > span {
  background: var(--ru-warning);
}
.ru-progress[data-tone="danger"] .ru-progress-track > span {
  background: var(--ru-danger);
}
.ru-progress[data-tone="info"] .ru-progress-track > span {
  background: var(--ru-info);
}
.ru-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px 4px 9px;
  border-radius: 999px;
  font-size: 12.5px;
  line-height: 1.5;
  font-weight: 550;
  white-space: nowrap;
  color: var(--ru-muted);
  background: var(--ru-surface);
}
.ru-status-pill i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.ru-status-pill[data-tone="success"] {
  color: var(--ru-success);
  background: var(--ru-success-soft);
}
.ru-status-pill[data-tone="warning"] {
  color: var(--ru-warning);
  background: var(--ru-warning-soft);
}
.ru-status-pill[data-tone="danger"] {
  color: var(--ru-danger);
  background: var(--ru-danger-soft);
}
.ru-status-pill[data-tone="info"] {
  color: var(--ru-info);
  background: var(--ru-info-soft);
}
.ru-status-pill[data-tone="accent"] {
  color: var(--ru-accent);
  background: var(--ru-accent-soft);
}

/* Tabs -------------------------------------------------------------------- */

.ru-tabs {
  display: flex;
  gap: 3px;
  padding: 3px;
  background: var(--ru-surface);
  border: 1px solid var(--ru-border);
  border-radius: 10px;
  width: fit-content;
  max-width: 100%;
  overflow: auto;
  scrollbar-width: none;
}
.ru-tabs::-webkit-scrollbar {
  display: none;
}
.ru-tabs button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 0;
  background: transparent;
  color: var(--ru-muted);
  padding: 6px 13px;
  border-radius: 7px;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
}
.ru-tabs [aria-selected="true"] {
  background: var(--ru-bg);
  color: var(--ru-ink);
  box-shadow: 0 1px 3px rgb(0 0 0 / 10%);
}
.ru-tabpanel {
  padding-top: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* Callout ----------------------------------------------------------------- */

.ru-callout {
  display: flex;
  gap: 10px;
  padding: 12px 16px;
  background: var(--ru-surface);
  border: 1px solid transparent;
  border-radius: 11px;
  font-size: 14px;
  line-height: 1.6;
  color: var(--ru-ink-soft);
}
.ru-callout-title {
  display: block;
  margin-bottom: 2px;
  font-weight: 620;
  color: var(--ru-ink);
}
.ru-callout > svg {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--ru-muted);
}
.ru-callout.ru-success {
  background: var(--ru-success-soft);
  color: var(--ru-success);
  border-color: color-mix(in srgb, var(--ru-success) 24%, transparent);
}
.ru-callout.ru-success .ru-callout-title {
  color: var(--ru-success);
}
.ru-callout.ru-error {
  background: var(--ru-danger-soft);
  color: var(--ru-danger);
  border-color: color-mix(in srgb, var(--ru-danger) 24%, transparent);
}
.ru-callout.ru-error .ru-callout-title {
  color: var(--ru-danger);
}
.ru-callout.ru-warning {
  background: var(--ru-warning-soft);
  color: var(--ru-warning);
  border-color: color-mix(in srgb, var(--ru-warning) 26%, transparent);
}
.ru-callout.ru-info {
  background: var(--ru-info-soft);
  color: var(--ru-info);
  border-color: color-mix(in srgb, var(--ru-info) 24%, transparent);
}
.ru-callout.ru-info .ru-callout-title {
  color: var(--ru-info);
}
.ru-callout.ru-warning .ru-callout-title {
  color: var(--ru-warning);
}
.ru-callout.ru-success > svg,
.ru-callout.ru-error > svg,
.ru-callout.ru-warning > svg,
.ru-callout.ru-info > svg {
  color: currentColor;
}
.ru-callout a {
  color: inherit;
}

/* Table ------------------------------------------------------------------- */

.ru-table-wrap {
  overflow: auto;
  max-width: 100%;
  min-width: 0;
  /* A bounded scroll region is what makes the sticky header useful; without a
     height limit the header scrolls away with the page. */
  max-height: min(70vh, 560px);
  overscroll-behavior-x: contain;
  -webkit-overflow-scrolling: touch;
  border: 1px solid var(--ru-border);
  border-radius: 12px;
  background: var(--ru-bg);
  scrollbar-width: thin;
}
.ru-table-wrap::-webkit-scrollbar {
  height: 8px;
}
.ru-table-wrap::-webkit-scrollbar-thumb {
  background: var(--ru-border-strong);
  border-radius: 999px;
}
.ru-table-frame {
  position: relative;
  min-width: 0;
}
.ru-table-more {
  display: block;
  margin-top: 4px;
  text-align: right;
  font-size: 12px;
  line-height: 1.6;
  color: var(--ru-muted);
  pointer-events: none;
}
.ru-table-wrap:focus-visible {
  outline: 2px solid var(--ru-accent);
  outline-offset: 2px;
}
.ru-table-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.ru-table-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.ru-table-filter {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 34px;
  padding: 0 10px;
  border: 1px solid var(--ru-border-strong);
  border-radius: 9px;
  background: var(--ru-bg);
  color: var(--ru-muted);
  flex: 1 1 200px;
  max-width: 280px;
}
.ru-table-filter:focus-within {
  border-color: var(--ru-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ru-accent) 18%, transparent);
}
.ru-table-filter input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  padding: 7px 0;
  font-size: 13px;
  color: var(--ru-ink);
}
/* Focus belongs to the composite search field, not its inner input. */
.ru-table-filter input:focus-visible {
  outline: none;
}
.ru-table-filter svg {
  flex-shrink: 0;
}
.ru-table-count {
  font-size: 12px;
  color: var(--ru-muted);
  font-variant-numeric: tabular-nums;
}
.ru-table-none {
  text-align: center !important;
  color: var(--ru-muted);
  padding: 18px 10px !important;
}
.ru-status-pill {
  vertical-align: middle;
}
/* A table inside a card is a table, not a second nested box. */
.ru-card .ru-table-wrap {
  border: 0;
  border-radius: 0;
  background: transparent;
}
.ru-card .ru-table-wrap th {
  background: transparent;
  border-bottom: 1px solid var(--ru-border-strong);
}
.rich-ui table {
  border-collapse: collapse;
  width: 100%;
  font-size: 14px;
  text-align: left;
}
/* The caption sits above the card as its own heading line, not inside the
   border: two grey small-text rows read as one cut sentence, not a title. */
.ru-table-title {
  font-size: 16px;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: -0.01em;
  color: var(--ru-ink);
}
.rich-ui th {
  position: sticky;
  top: 0;
  z-index: 2;
  font-weight: 600;
  color: color-mix(in srgb, var(--ru-muted) 50%, var(--ru-ink) 50%);
  font-size: 13px;
  letter-spacing: 0;
  /* One step lighter than the card: the header reads as a band without
     cutting the card in two. Opaque so sticky headers cover scrolling rows. */
  background: color-mix(in srgb, var(--ru-surface) 40%, var(--ru-bg));
  border-bottom: 1px solid var(--ru-border-strong);
}
.rich-ui th,
.rich-ui td {
  border-bottom: 1px solid var(--ru-border);
  padding: 11px 16px;
  vertical-align: middle;
}
.rich-ui td {
  white-space: normal;
  overflow-wrap: break-word;
}
/* A header stays on one line: it sets the column's minimum width, so the
   label is never cut in half. */
.rich-ui th {
  white-space: nowrap;
}
/* Numbers, pills and bars never wrap; prose columns do, so a wide table fits
   instead of being clipped by the card edge. */
.rich-ui th[data-align="right"],
.rich-ui td[data-align="right"],
.rich-ui td[data-format="status"],
.rich-ui td[data-format="progress"] {
  white-space: nowrap;
}
.rich-ui th[data-align="right"],
.rich-ui td[data-align="right"] {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.rich-ui th[data-align="center"],
.rich-ui td[data-align="center"] {
  text-align: center;
}
.rich-ui tbody tr:last-child td {
  border-bottom: 0;
}
.rich-ui tbody tr:hover {
  background: var(--ru-surface);
}
.rich-ui th:first-child,
.rich-ui td:first-child {
  padding-left: 16px;
}
.ru-th-button {
  display: inline-flex;
  align-items: flex-start;
  gap: 5px;
  text-align: left;
  border: 0;
  background: none;
  padding: 0;
  font: inherit;
  color: inherit;
  font-weight: 600;
}
.ru-th-button:hover {
  color: var(--ru-ink);
}
.ru-th-button svg {
  flex: none;
  margin-top: 2px;
  opacity: 0.55;
}
.ru-th-label {
  min-width: 0;
}
.ru-th-button:hover svg,
.rich-ui th[aria-sort="ascending"] .ru-th-button svg,
.rich-ui th[aria-sort="descending"] .ru-th-button svg {
  opacity: 1;
}
.ru-empty {
  padding: 16px;
  border: 1px dashed var(--ru-border-strong);
  border-radius: 12px;
  color: var(--ru-muted);
  font-size: 13px;
  text-align: center;
}

/* Code -------------------------------------------------------------------- */

.ru-code {
  margin: 0;
  border: 1px solid var(--ru-border);
  border-radius: 16px;
  overflow: hidden;
  background: var(--ru-code-bg);
  min-width: 0;
}
.ru-code-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px 9px 14px;
  font-size: 12px;
  color: var(--ru-muted);
}
.ru-code-title {
  font-size: 12.5px;
  font-weight: 550;
  color: var(--ru-ink-soft);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ru-code-lang {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--ru-muted);
  font-size: 12px;
  white-space: nowrap;
}
.ru-code-lang::after {
  content: "";
  width: 1px;
  height: 12px;
  background: var(--ru-border-strong);
  margin-left: 2px;
}
.ru-code-lang:only-of-type::after {
  display: none;
}
.ru-code-copy {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ru-muted);
  border-radius: 8px;
  padding: 5px;
  min-width: 28px;
  min-height: 28px;
  font-size: 11.5px;
}
.ru-code-copy:hover {
  background: var(--ru-surface-2);
  color: var(--ru-ink);
}
.ru-code pre {
  margin: 0;
  padding: 4px 14px 14px;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.62;
  color: var(--ru-code-ink);
  tab-size: 2;
}
.ru-code code {
  background: none;
  border: 0;
  padding: 0;
  font-size: inherit;
  white-space: pre;
}
.ru-code-line {
  display: flex;
  min-height: 1.62em;
}
.ru-code-number {
  flex: 0 0 auto;
  width: 2.4em;
  margin-right: 12px;
  text-align: right;
  color: var(--ru-faint);
  user-select: none;
}
.ru-code-text {
  flex: 1 1 auto;
  min-width: 0;
}
.ru-tok-comment {
  color: var(--ru-code-comment);
  font-style: italic;
}
.ru-tok-string {
  color: var(--ru-code-string);
}
.ru-tok-number {
  color: var(--ru-code-number);
}
.ru-tok-keyword {
  color: var(--ru-code-keyword);
}
.ru-tok-function {
  color: var(--ru-code-function);
}
.ru-tok-type {
  color: var(--ru-code-type);
}
.ru-tok-literal {
  color: var(--ru-code-literal);
}

/* Chart ------------------------------------------------------------------- */

.ru-chart-shell {
  min-width: 0;
}
.ru-chart {
  margin: 0;
  min-width: 0;
  position: relative;
}
.ru-chart-canvas {
  position: relative;
}
.ru-chart svg {
  width: 100%;
  height: auto;
  display: block;
  overflow: hidden;
}
.ru-chart-unit {
  margin: 0 0 var(--ru-space-1);
  font-size: 11.5px;
  line-height: 1.3;
  color: var(--ru-faint);
}
.ru-axis {
  fill: var(--ru-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.ru-donut-value {
  font-size: 26px;
  font-weight: 650;
  letter-spacing: -0.03em;
}
.ru-chart-hit {
  cursor: crosshair;
  outline: none;
}
.ru-chart-hit:focus-visible {
  outline: 1px solid var(--ru-accent);
  outline-offset: -1px;
}
.ru-chart-tip {
  position: absolute;
  top: 0;
  transform: translateX(-50%);
  background: var(--ru-elevated);
  border: 1px solid var(--ru-border-strong);
  border-radius: 9px;
  box-shadow: var(--ru-shadow);
  padding: 7px 9px;
  font-size: 11.5px;
  line-height: 1.5;
  pointer-events: none;
  z-index: 3;
  max-width: 220px;
  white-space: nowrap;
}
.ru-chart-tip strong {
  display: block;
  font-size: 11px;
  color: var(--ru-muted);
  font-weight: 550;
}
.ru-chart-tip span {
  display: flex;
  align-items: center;
  gap: 6px;
  font-variant-numeric: tabular-nums;
}
.ru-chart-tip i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}
.ru-chart figcaption {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 16px;
  margin-top: var(--ru-space-3);
  font-size: 12.5px;
  color: var(--ru-muted);
}
.ru-chart figcaption span {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.ru-chart figcaption i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}
.ru-chart figcaption strong {
  color: var(--ru-ink);
  font-weight: 550;
  font-variant-numeric: tabular-nums;
}
.ru-chart-caption {
  flex-basis: 100%;
  font-size: 12.5px;
  color: var(--ru-faint);
}
.ru-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}

/* Diagram ----------------------------------------------------------------- */

.ru-diagram {
  margin: 0;
  min-width: 0;
  position: relative;
}
/* Horizontal flow: a hidden measuring copy the browser wraps at the real
   width, and the visible serpentine rows planned from those measurements. */
.ru-diagram-measure,
.ru-diagram-rows {
  display: flex;
  flex-wrap: wrap;
  align-items: stretch;
  gap: 0;
}
.ru-diagram-measure {
  position: absolute;
  inset: 0 0 auto 0;
  visibility: hidden;
  pointer-events: none;
}
.ru-diagram-rows {
  flex-direction: column;
  flex-wrap: nowrap;
  align-items: stretch;
}
.ru-diagram-row {
  display: flex;
  align-items: stretch;
  gap: 0;
  min-width: 0;
}
/* Odd lines read right to left; the DOM order is the step order. The item is
   reversed too, so its connector lands between its card and the step before. */
.ru-diagram-row[data-reverse="true"],
.ru-diagram-row[data-reverse="true"] .ru-diagram-item {
  flex-direction: row-reverse;
}
/* The turn between lines: a drop under the last card of the line above,
   carrying the connector label of the first step in the line below. */
.ru-diagram-turn {
  position: relative;
  height: 30px;
}
.ru-diagram-turn svg {
  position: absolute;
  left: var(--ru-turn-x);
  top: 7px;
  transform: translateX(-50%);
  color: var(--ru-faint);
}
.ru-diagram-turn em {
  position: absolute;
  top: 9px;
  font-style: normal;
  font-size: 13px;
  line-height: 1.4;
  color: var(--ru-muted);
  white-space: nowrap;
}
.ru-diagram-turn[data-side="right"] em {
  left: calc(var(--ru-turn-x) + 8px);
}
.ru-diagram-turn[data-side="left"] em {
  right: calc(100% - var(--ru-turn-x) + 8px);
}
.ru-diagram-item {
  display: flex;
  align-items: center;
  /* Spacing between a card and its connector lives on the connector, so it
     is the same on both sides. */
  gap: 0;
  min-width: 0;
}
/* Connector: label and arrow on one line, centred on the card's middle. */
.ru-diagram-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--ru-faint);
  margin: 0 6px;
  flex-shrink: 0;
}
.ru-diagram-link em {
  font-style: normal;
  font-size: 13px;
  line-height: 1.4;
  color: var(--ru-muted);
  white-space: nowrap;
}
.ru-diagram-card {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 3px;
  padding: 12px 14px;
  border: 1px solid var(--ru-border);
  border-radius: 12px;
  background: var(--ru-bg);
  min-width: 128px;
  max-width: 240px;
  align-self: stretch;
}
.ru-diagram-index {
  font-size: 12px;
  font-weight: 600;
  color: var(--ru-faint);
  font-variant-numeric: tabular-nums;
}
.ru-diagram-card strong {
  font-size: 16px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--ru-ink);
}
.ru-diagram-card > span:last-child:not(.ru-diagram-index) {
  font-size: 13px;
  line-height: 1.5;
  color: var(--ru-muted);
}
.ru-diagram-item[data-tone="success"] .ru-diagram-card {
  border-color: color-mix(in srgb, var(--ru-success) 40%, var(--ru-border));
  background: var(--ru-success-soft);
}
.ru-diagram-item[data-tone="warning"] .ru-diagram-card {
  border-color: color-mix(in srgb, var(--ru-warning) 40%, var(--ru-border));
  background: var(--ru-warning-soft);
}
.ru-diagram-item[data-tone="danger"] .ru-diagram-card {
  border-color: color-mix(in srgb, var(--ru-danger) 40%, var(--ru-border));
  background: var(--ru-danger-soft);
}
.ru-diagram-item[data-tone="info"] .ru-diagram-card {
  border-color: color-mix(in srgb, var(--ru-info) 40%, var(--ru-border));
  background: var(--ru-info-soft);
}
.ru-diagram-item[data-depth="1"] {
  margin-left: 18px;
}
.ru-diagram-item[data-depth="2"] {
  margin-left: 36px;
}

/* Vertical is a step sequence, so it renders as a timeline: numbered circles
   joined by one line, title and detail to the right. It shares .ru-diagram
   with the horizontal flow but owns its list: any gap or margin between
   items breaks the line. */
.ru-diagram[data-direction="vertical"] ol {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  flex-wrap: nowrap;
  align-items: stretch;
  gap: 0;
}
.ru-diagram[data-direction="vertical"] li {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0;
  margin-bottom: 0;
  margin-left: 0;
  min-width: 0;
}
/* The line is drawn in two parts: on the connector row (every step, because
   the last step is also reached through a connector) and below the circle on
   the step row (not on the last step, so nothing pokes out under the last
   circle). Circles are opaque and sit above the line. */
.ru-diagram[data-direction="vertical"] .ru-step-edge,
.ru-diagram[data-direction="vertical"] .ru-step-row {
  position: relative;
}
.ru-diagram[data-direction="vertical"] .ru-step-edge::before,
.ru-diagram[data-direction="vertical"] li:not(:last-child) .ru-step-row::before {
  content: "";
  position: absolute;
  left: 13.5px;
  width: 1px;
  background: var(--ru-border-strong);
}
.ru-diagram[data-direction="vertical"] .ru-step-edge::before {
  top: 0;
  bottom: 0;
}
.ru-diagram[data-direction="vertical"] li:not(:last-child) .ru-step-row::before {
  top: 28px;
  bottom: 0;
}
/* The connector is the transition from the previous step to this one: the
   same space above (to the previous title) and below (to the circle). */
.ru-step-edge {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 0 13px 42px;
  font-size: 13px;
  line-height: 1.4;
  color: var(--ru-muted);
}
.ru-step-edge svg {
  flex-shrink: 0;
  color: var(--ru-faint);
}
.ru-step-edge em {
  font-style: normal;
}
.ru-step-row {
  display: flex;
  align-items: flex-start;
  gap: 14px;
}
.ru-step-index {
  flex: 0 0 28px;
  position: relative;
  z-index: 1;
  width: 28px;
  height: 28px;
  border-radius: 999px;
  display: grid;
  place-items: center;
  background: var(--ru-bg);
  border: 1px solid var(--ru-border-strong);
  font-size: 13px;
  font-weight: 600;
  color: var(--ru-muted);
  font-variant-numeric: tabular-nums;
}
.ru-step-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  /* Pads the 15px title line to the 28px circle's middle. */
  padding: 3px 0 0;
  min-width: 0;
}
.ru-step-body strong {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--ru-ink);
}
.ru-step-detail {
  font-size: 13px;
  line-height: 1.55;
  color: var(--ru-muted);
}
/* A tone marks the step, not a card: only the circle takes the colour. */
.ru-diagram[data-direction="vertical"] li[data-tone="success"] .ru-step-index {
  border-color: color-mix(in srgb, var(--ru-success) 55%, var(--ru-border));
  color: var(--ru-success);
  background: var(--ru-success-soft);
}
.ru-diagram[data-direction="vertical"] li[data-tone="warning"] .ru-step-index {
  border-color: color-mix(in srgb, var(--ru-warning) 55%, var(--ru-border));
  color: var(--ru-warning);
  background: var(--ru-warning-soft);
}
.ru-diagram[data-direction="vertical"] li[data-tone="danger"] .ru-step-index {
  border-color: color-mix(in srgb, var(--ru-danger) 55%, var(--ru-border));
  color: var(--ru-danger);
  background: var(--ru-danger-soft);
}
.ru-diagram[data-direction="vertical"] li[data-tone="info"] .ru-step-index {
  border-color: color-mix(in srgb, var(--ru-info) 55%, var(--ru-border));
  color: var(--ru-info);
  background: var(--ru-info-soft);
}
/* 14px from the last row or step. The list items carry no bottom margin, so
   the caption's own margin is the only gap. */
.ru-diagram figcaption {
  font-size: 12px;
  color: var(--ru-faint);
  margin-top: 14px;
}

/* Images ------------------------------------------------------------------ */

.ru-image {
  margin: 0;
  min-width: 0;
}
.ru-image img {
  max-width: 100%;
  border-radius: 12px;
  display: block;
}
.ru-image figcaption {
  font-size: 12px;
  color: var(--ru-muted);
  margin-top: 7px;
}
.ru-image-fallback {
  display: flex;
  min-height: 140px;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-direction: column;
  background: var(--ru-surface);
  color: var(--ru-muted);
  font-size: 11.5px;
  text-align: center;
  padding: 12px;
}
/* A broken poster must not reserve a 2:3 empty billboard. Keep the card
   compact and let the row thumbnail stay the size of a real thumbnail. */
.ru-image-fallback.ru-poster {
  aspect-ratio: auto;
  min-height: 120px;
  max-height: 160px;
}
.ru-poster-frame > .ru-image-fallback.ru-poster {
  width: 100%;
  height: 100%;
  min-height: 0;
  max-height: none;
}
.ru-image-fallback.ru-poster-thumb {
  width: 52px;
  height: 74px;
  min-height: 0;
  padding: 4px;
}
.ru-image-fallback.ru-poster-thumb span {
  display: none;
}
.ru-image-fallback.ru-poster-square {
  height: 52px;
}
.rich-ui img {
  max-width: 100%;
}

/* Entity list ------------------------------------------------------------- */

.ru-entity-rows {
  list-style: none;
  margin: 0;
  padding: 0;
  border: 1px solid var(--ru-border);
  border-radius: 14px;
  background: var(--ru-bg);
  overflow: hidden;
}
.ru-entity-rows > li + li {
  border-top: 1px solid var(--ru-border);
}
.ru-entity-row {
  display: flex;
  align-items: center;
  gap: 14px;
  width: 100%;
  padding: 12px 14px;
  border: 0;
  background: transparent;
  text-align: left;
  transition: background 120ms ease;
}
.ru-entity-row:hover {
  background: var(--ru-surface);
}
.ru-poster-thumb {
  flex-shrink: 0;
  width: 52px;
  height: 74px;
  object-fit: contain;
  border-radius: 8px;
  background: var(--ru-surface);
  border: 1px solid var(--ru-border);
}
.ru-entity-row-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.ru-entity-row-meta > strong {
  font-size: 14.5px;
  font-weight: 620;
  line-height: 1.35;
  color: var(--ru-ink);
}
.ru-entity-row-meta > span:not(.ru-eyebrow):not(.ru-entity-badge) {
  font-size: 12px;
  line-height: 1.5;
  color: var(--ru-caption-ink);
}
.ru-entity-row-meta > .ru-entity-row-description {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  color: var(--ru-ink-soft);
  line-height: 1.55;
}
.ru-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--ru-caption-ink);
}
.ru-meta-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
}
.ru-meta-item + .ru-meta-item::before {
  content: "\xB7";
  margin-right: 2px;
  color: var(--ru-faint);
}
.ru-entity-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-top: 5px;
  padding: 2px 8px 2px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 550;
  line-height: 1.6;
  width: fit-content;
  color: var(--ru-success);
  background: var(--ru-success-soft);
}
.ru-entity-badge[data-tone="warning"] {
  color: var(--ru-warning);
  background: var(--ru-warning-soft);
}
.ru-entity-badge[data-tone="danger"] {
  color: var(--ru-danger);
  background: var(--ru-danger-soft);
}
.ru-entity-badge[data-tone="accent"] {
  color: var(--ru-accent);
  background: var(--ru-accent-soft);
}
.ru-entity-badge[data-tone="info"] {
  color: var(--ru-info);
  background: var(--ru-info-soft);
}
.ru-entity-row > svg {
  flex-shrink: 0;
  color: var(--ru-faint);
}

/* Carousel and cards ------------------------------------------------------ */

.ru-carousel {
  min-width: 0;
  position: relative;
}
.ru-carousel-controls {
  display: flex;
  justify-content: flex-end;
  gap: var(--ru-space-2);
  margin-bottom: var(--ru-space-3);
}
.ru-carousel-controls button,
.ru-detail-top button {
  border: 1px solid var(--ru-border);
  background: var(--ru-bg);
  height: 30px;
  width: 30px;
  padding: 0;
  border-radius: 50%;
  display: grid;
  place-items: center;
  color: var(--ru-muted);
}
.ru-carousel-controls button:hover,
.ru-detail-top button:hover {
  background: var(--ru-surface);
  color: var(--ru-ink);
}
.ru-carousel-track {
  display: flex;
  gap: var(--ru-space-4);
  overflow-x: auto;
  scroll-snap-type: x mandatory;
  scrollbar-width: thin;
  padding-bottom: 6px;
}
.ru-carousel-track > * {
  flex: 0 0 min(280px, 78vw);
  scroll-snap-align: start;
}
.ru-entity-card {
  padding: 0;
  border: 1px solid var(--ru-border);
  background: var(--ru-bg);
  border-radius: var(--ru-radius);
  overflow: hidden;
  text-align: left;
  display: flex;
  flex-direction: column;
  transition:
    border-color 140ms ease,
    transform 140ms ease,
    box-shadow 140ms ease;
  min-width: 0;
}
.ru-entity-card:hover {
  border-color: var(--ru-border-strong);
  transform: translateY(-2px);
  box-shadow: var(--ru-shadow);
}
/* The frame owns the cap. Putting max-height on the replaced element itself
   lets the browser shrink its used width to keep the 2:3 ratio, which leaves a
   blank strip beside the cover on some mobile engines. */
.ru-poster-frame {
  display: block;
  flex-shrink: 0;
  width: 100%;
  max-height: 300px;
  aspect-ratio: 2 / 3;
  overflow: hidden;
  background: var(--ru-surface);
}
.ru-poster {
  display: block;
  width: 100%;
  height: 100%;
  aspect-ratio: auto;
  max-height: none;
  object-fit: cover;
  background: var(--ru-surface);
}
.ru-entity-meta {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  padding: var(--ru-space-3) var(--ru-space-3) var(--ru-space-4);
}
.ru-entity-meta > strong {
  font-size: 15.5px;
  font-weight: 620;
  line-height: 1.3;
  color: var(--ru-ink);
}
.ru-entity-meta > span:not(.ru-eyebrow) {
  font-size: 13px;
  line-height: 1.5;
  color: var(--ru-caption-ink);
}
.ru-entity-meta > .ru-entity-description {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  color: var(--ru-ink-soft);
  line-height: 1.55;
}
.ru-entity-open {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: auto;
  padding-top: 6px;
  color: var(--ru-ink) !important;
  font-weight: 550;
  font-size: 12px !important;
}

/* Detail panel ------------------------------------------------------------ */

.ru-detail {
  width: min(520px, 100%);
  height: 100dvh;
  background: var(--ru-bg);
  color: var(--ru-ink);
  overflow: auto;
  overscroll-behavior: contain;
  animation: ru-enter 0.2s cubic-bezier(0.2, 0.7, 0.3, 1);
}
.ru-detail-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 18px;
  position: sticky;
  top: 0;
  z-index: 3;
  background: color-mix(in srgb, var(--ru-bg) 88%, transparent);
  backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--ru-border);
}
.ru-detail-gallery {
  background: var(--ru-surface);
  padding: 14px 14px 10px;
  position: relative;
}
/* Two portrait photos share the panel width; the dots sit on the image. */
.ru-detail-gallery-pair {
  padding: 0;
}
.ru-detail-gallery-pair .ru-detail-page {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 2px;
}
.ru-detail-gallery-pair .ru-detail-photo {
  height: auto;
  aspect-ratio: 2 / 3;
  object-fit: cover;
  border-radius: 0;
}
.ru-detail-photo {
  width: 100%;
  height: 288px;
  object-fit: contain;
  display: block;
  border-radius: 10px;
}
.ru-detail-dots {
  position: absolute;
  right: 10px;
  bottom: 10px;
  display: flex;
  gap: 1px;
  padding: 2px 4px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--ru-bg) 72%, transparent);
  backdrop-filter: blur(8px);
}
.ru-detail-dots button {
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  background: none;
  display: grid;
  place-items: center;
}
.ru-detail-dots button::after {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ru-muted);
  opacity: 0.55;
}
.ru-detail-dots button[aria-pressed="true"]::after {
  background: var(--ru-ink);
  opacity: 1;
}
/* Long galleries: a dot per page would overflow the panel, so swap the strip
   for arrows and a counter. Two photos still share one page. */
.ru-detail-pager {
  position: absolute;
  right: 10px;
  bottom: 10px;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 3px 5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--ru-bg) 72%, transparent);
  backdrop-filter: blur(8px);
}
.ru-detail-pager button {
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: none;
  color: var(--ru-ink);
  display: grid;
  place-items: center;
}
.ru-detail-pager button:hover:not(:disabled) {
  background: var(--ru-surface-2);
}
.ru-detail-pager button:disabled {
  opacity: 0.35;
}
.ru-detail-pager output {
  min-width: 38px;
  text-align: center;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--ru-ink);
}
.ru-detail-body {
  padding: 22px 24px 32px;
}
.ru-detail-body h2 {
  margin: 0 0 4px;
  font-size: 26px;
  line-height: 1.25;
  letter-spacing: -0.024em;
  font-weight: 650;
  outline: none;
}
.ru-detail-subtitle {
  font-size: 13.5px;
  color: var(--ru-ink-soft);
  margin-bottom: 14px !important;
}
.ru-detail-body > p {
  font-size: 15px;
  line-height: 1.7;
  color: var(--ru-ink-soft);
}
.ru-detail-badge {
  margin-top: 12px;
}
.ru-facts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1px;
  margin: 20px 0 0;
  background: var(--ru-border);
  border: 1px solid var(--ru-border);
  border-radius: 11px;
  overflow: hidden;
}
.ru-facts > div {
  background: var(--ru-bg);
  padding: 10px 12px;
}
/* An odd fact count fills the last row instead of leaving a tinted hole. */
.ru-facts > div:last-child:nth-child(odd) {
  grid-column: 1 / -1;
}
.ru-facts dt {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ru-muted);
  margin-bottom: 2px;
}
.ru-facts dd {
  margin: 0;
  font-size: 13px;
  font-weight: 550;
  color: var(--ru-ink);
}
.ru-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 20px;
}
.ru-detail-body section {
  margin-top: 26px;
}
.ru-cast {
  display: flex;
  gap: 10px;
  margin: 0;
  padding: 0 0 2px;
  list-style: none;
  overflow-x: auto;
}
.ru-cast > li {
  flex: 1 1 82px;
  min-width: 0;
  max-width: 120px;
}
.ru-cast-photo,
.ru-cast-initial {
  display: flex;
  width: 100%;
  height: auto;
  aspect-ratio: 1;
  border-radius: 9px;
  object-fit: cover;
  background: var(--ru-surface-2);
}
.ru-cast-initial {
  align-items: center;
  justify-content: center;
  color: var(--ru-ink);
  font-size: 24px;
  font-weight: 620;
}
.ru-cast-copy {
  display: block;
  margin-top: 6px;
  min-width: 0;
}
.ru-cast-copy strong,
.ru-cast-copy small {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ru-cast-copy strong {
  font-size: 12px;
  font-weight: 600;
  color: var(--ru-ink);
  white-space: normal;
  overflow-wrap: anywhere;
}
.ru-cast-copy small {
  font-size: 11px;
  color: var(--ru-muted);
}
.ru-source {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 0;
  border-bottom: 1px solid var(--ru-border);
  color: var(--ru-ink) !important;
  text-decoration: none;
  font-size: 13px;
}
.ru-source:last-of-type {
  border-bottom: 0;
}
.rich-ui .ru-source {
  text-decoration: none;
}
.rich-ui .ru-source:hover {
  text-decoration: underline;
}
.ru-source > span {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ru-source small {
  display: block;
  color: var(--ru-muted);
  font-size: 10.5px;
}
.ru-related {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  border: 0;
  border-bottom: 1px solid var(--ru-border);
  background: none;
  padding: 11px 0;
  text-align: left;
  font-size: 13px !important;
  color: var(--ru-ink);
}
.ru-related:last-of-type {
  border-bottom: 0;
}
.ru-related:hover {
  color: var(--ru-accent);
}
.ru-provenance {
  font-size: 11px !important;
  line-height: 1.6;
  color: var(--ru-faint) !important;
  margin-top: 26px !important;
}

/* Status and errors ------------------------------------------------------- */

.ru-evaluation-error {
  color: var(--ru-danger);
  background: var(--ru-danger-soft);
  border: 1px solid color-mix(in srgb, var(--ru-danger) 26%, transparent);
  border-radius: 9px;
  padding: 10px 12px;
  font-size: 13px;
}
.ru-status {
  font-size: 12px;
  color: var(--ru-muted);
}
.ru-status:empty {
  display: none;
}

@keyframes ru-enter {
  from {
    transform: translateX(24px);
    opacity: 0.4;
  }
  to {
    transform: none;
    opacity: 1;
  }
}

/* Responsive -------------------------------------------------------------- */

@media (max-width: 600px) {
  .rich-ui {
    font-size: 14.5px;
  }
  .ru-grid {
    grid-template-columns: 1fr;
  }
  /* Metrics are short: two per row keeps three KPI cards from turning into a
     screen of mostly empty space. Complex grids still collapse to one column. */
  .ru-grid:has(> .ru-stat) {
    grid-template-columns: repeat(auto-fit, minmax(132px, 1fr));
    gap: var(--ru-space-3);
  }
  .ru-grid:has(> .ru-stat) > .ru-stat {
    padding: 13px;
  }
  .ru-grid:has(> .ru-stat) > .ru-stat:last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }
  .ru-card {
    padding: 15px;
    border-radius: 12px;
  }
  .rich-ui h2 {
    font-size: 21px;
  }
  .ru-stat-value {
    font-size: 26px;
  }
  .ru-carousel-track > * {
    flex-basis: 240px;
  }
  .ru-detail {
    width: 100%;
    height: 94dvh;
    margin-top: 6dvh;
    border-radius: 20px 20px 0 0;
  }
  .ru-detail-photo {
    height: 220px;
  }
  .ru-detail-body {
    padding: 18px 18px 26px;
  }
  .ru-detail-body h2 {
    font-size: 22px;
  }
  .ru-detail-top {
    border-radius: 20px 20px 0 0;
    padding: 8px 14px;
  }
  .ru-row {
    gap: 9px;
  }
  .ru-row code {
    overflow-wrap: anywhere;
  }
  .rich-ui th,
  .rich-ui td {
    padding: 8px 10px;
    font-size: 13px;
  }
  .rich-ui th {
    font-size: 12px;
  }
  .rich-ui th:first-child,
  .rich-ui td:first-child {
    padding-left: 10px;
  }
  .rich-ui td .ru-status-pill {
    padding: 3px 6px;
    gap: 4px;
    font-size: 12px;
  }
  .rich-ui td .ru-status-pill i {
    display: none;
  }
  .ru-table-progress output {
    min-width: 28px;
    font-size: 12px;
  }
  .ru-th-button svg {
    display: none;
  }
  /* No nested vertical scroller on a phone, and no permanent fade: a header
     keeps one line so words are not split, and the scroll hint appears only
     while content really continues to the right. */
  .ru-table-wrap {
    max-height: none;
  }
  .rich-ui th {
    position: static;
    white-space: nowrap;
    overflow-wrap: normal;
    font-size: 12px;
  }
  .ru-table-filter {
    max-width: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .rich-ui *,
  .rich-ui *::before,
  .rich-ui *::after {
    animation: none !important;
    transition: none !important;
    scroll-behavior: auto !important;
  }
}

/* Progress cell: compact bar plus a numeric readout. */
.ru-table-progress {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 118px;
  vertical-align: middle;
}
.ru-table-bar {
  flex: 1 1 auto;
  min-width: 56px;
  height: 5px;
  border-radius: 999px;
  background: var(--ru-surface-2);
  overflow: hidden;
}
.ru-table-bar > i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--ru-accent);
  transition: width 180ms ease;
}
.ru-table-progress[data-tone="success"] .ru-table-bar > i {
  background: var(--ru-success);
}
.ru-table-progress[data-tone="warning"] .ru-table-bar > i {
  background: var(--ru-warning);
}
.ru-table-progress[data-tone="danger"] .ru-table-bar > i {
  background: var(--ru-danger);
}
.ru-table-progress[data-tone="info"] .ru-table-bar > i {
  background: var(--ru-info);
}
.ru-table-progress output {
  min-width: 34px;
  text-align: right;
  font-size: 13px;
  color: var(--ru-muted);
  font-variant-numeric: tabular-nums;
}
.ru-poster-square {
  width: 56px;
  height: 56px;
  border-radius: 9px;
}
@media (max-width: 600px) {
  .ru-table-bar {
    display: none;
  }
  .ru-table-progress {
    min-width: 0;
  }
}

/* Inline entity chip: a reference inside a sentence, not a card. */
.ru-inline-entity {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
  margin: 0 1px;
  padding: 0 6px;
  border: 1px solid var(--ru-border);
  border-radius: 6px;
  background: var(--ru-surface);
  color: var(--ru-ink);
  font: inherit;
  font-size: 0.94em;
  line-height: 1.55;
  text-decoration: none;
  vertical-align: baseline;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}
button.ru-inline-entity {
  cursor: pointer;
}
button.ru-inline-entity:hover {
  border-color: var(--ru-border-strong);
  background: var(--ru-surface-2);
}
.ru-inline-entity svg {
  opacity: 0.55;
  flex-shrink: 0;
}

/* Stacked architecture: boxes inside boxes, members as chips. */
.ru-layers {
  margin: 0;
  min-width: 0;
}
.ru-layers-stack {
  display: flex;
  flex-direction: column;
  align-items: stretch;
}
.ru-layer {
  border: 1px solid var(--ru-border);
  border-radius: 12px;
  background: var(--ru-bg);
  padding: 16px;
  min-width: 0;
}
.ru-layer[data-depth="1"] {
  border-radius: 10px;
  background: var(--ru-surface);
}
.ru-layer[data-depth="2"] {
  border-radius: 10px;
  background: var(--ru-surface-2);
}
.ru-layer-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}
.ru-layer-head > svg {
  flex: none;
  margin-top: 3px;
  color: var(--ru-muted);
}
.ru-layer-labels {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.ru-layer-labels strong {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--ru-ink);
}
.ru-layer-detail {
  font-size: 13px;
  line-height: 1.5;
  color: var(--ru-muted);
}
.ru-layer-inner {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
}
.ru-layer-arrow,
.ru-layers-arrow {
  display: flex;
  justify-content: center;
  padding: 6px 0;
  color: var(--ru-faint);
}
/* Members sit flush with the title and read from the left. A centred group
   under a left-aligned title floats, and centre-aligned text has no edge. */
.ru-layer-items {
  list-style: none;
  margin: 12px 0 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-start;
  gap: 8px;
}
.ru-layer-items li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 6px;
  min-width: 0;
  max-width: 100%;
  padding: 10px 14px;
  border: 1px solid var(--ru-border);
  border-radius: 8px;
  background: var(--ru-surface);
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--ru-ink);
  text-align: left;
}
.ru-layer-items li svg {
  flex: none;
  color: var(--ru-muted);
}
.ru-layer-items li small {
  flex-basis: 100%;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.45;
  color: var(--ru-muted);
}
.ru-layer-items li[data-tone="success"] svg {
  color: var(--ru-success);
}
.ru-layer-items li[data-tone="warning"] svg {
  color: var(--ru-warning);
}
.ru-layer-items li[data-tone="danger"] svg {
  color: var(--ru-danger);
}
.ru-layers figcaption {
  margin-top: 10px;
  font-size: 12px;
  color: var(--ru-muted);
}

/* A column layout turns radio options into a navigable list. */
.ru-radio[data-layout="column"] .ru-choice-options {
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
}
.ru-radio[data-layout="column"] label {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 7px 9px;
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.35;
}
.ru-radio[data-layout="column"] label:hover {
  background: var(--ru-surface);
}
.ru-radio[data-layout="column"] label:has(input:checked) {
  background: var(--ru-accent-soft);
  color: var(--ru-ink);
}
.ru-radio[data-layout="column"] input {
  margin: 0;
}

/* Media ------------------------------------------------------------------- */
.ru-media {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.ru-media-fallback {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  padding: 14px;
  border: 1px dashed var(--ru-border-strong);
  border-radius: 12px;
  background: var(--ru-surface);
  color: var(--ru-muted);
  font-size: 13px;
}
.ru-media-fallback a {
  color: var(--ru-accent);
}
.ru-media-video {
  width: 100%;
  aspect-ratio: 16 / 9;
  max-height: 420px;
  object-fit: contain;
  border-radius: 12px;
  background: var(--ru-surface);
  border: 1px solid var(--ru-border);
  display: block;
}
.ru-media-audio-player {
  width: 100%;
  min-height: 44px;
  border-radius: 10px;
  background: var(--ru-surface);
  border: 1px solid var(--ru-border);
  padding: 4px;
  display: block;
}
.ru-media figcaption {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12.5px;
  color: var(--ru-caption-ink);
}
.ru-media figcaption strong {
  font-size: 13px;
  color: var(--ru-ink);
  font-weight: 600;
}

/* Scatter ----------------------------------------------------------------- */
.ru-chart-scatter .ru-grid-line-x {
  opacity: 0.45;
}
.ru-axis-line {
  stroke: var(--ru-border-strong);
  stroke-width: 1;
}
.ru-scatter-point {
  fill: var(--ru-chart-1);
  stroke: var(--ru-bg);
  stroke-width: 1.5;
  cursor: pointer;
  transition: r 90ms ease;
}

/* Landscape thumbnails ----------------------------------------------------
   Application screenshots are wide; a 2:3 poster frame shrinks them into a
   strip. The shape is opt-in, so existing posters and squares keep their size. */
.ru-poster-thumb.ru-poster-landscape {
  width: 92px;
  height: 69px;
}
.ru-image-fallback.ru-poster-thumb.ru-poster-landscape {
  width: 92px;
  height: 69px;
}

/* Feature entity list -----------------------------------------------------
   A wide preview, the whole description and visible sources: enough to judge a
   software shortlist without opening every panel. The compact list above is
   untouched, so older documents render exactly as before. */
.ru-entity-rows[data-layout="feature"] {
  container-type: inline-size;
  background: transparent;
  border: 0;
  border-radius: 0;
  overflow: visible;
}
.ru-entity-rows[data-layout="feature"] > li + li {
  border-top: 1px solid var(--ru-border);
}
.ru-entity-feature {
  display: grid;
  grid-template-columns: 208px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
  padding: 18px 0;
}
.ru-entity-feature[data-shape="poster"] {
  grid-template-columns: 150px minmax(0, 1fr);
}
/* Without a preview the text must not inherit the empty 208px column. */
.ru-entity-feature[data-media="none"] {
  grid-template-columns: minmax(0, 1fr);
}
.ru-feature-media {
  display: block;
  width: 100%;
  padding: 0;
  border: 1px solid var(--ru-border);
  border-radius: 10px;
  background: var(--ru-surface);
  overflow: hidden;
  cursor: pointer;
}
.ru-feature-media-landscape {
  aspect-ratio: 4 / 3;
}
.ru-feature-media-poster {
  aspect-ratio: 2 / 3;
}
.ru-feature-media-square {
  aspect-ratio: 1 / 1;
}
.ru-feature-media .ru-poster-thumb {
  width: 100%;
  height: 100%;
  border: 0;
  border-radius: 0;
  background: transparent;
}
.ru-feature-media .ru-image-fallback {
  width: 100%;
  height: 100%;
  min-height: 0;
  padding: 8px;
  border: 0;
  border-radius: 0;
}
.ru-feature-media:focus-visible {
  outline: 2px solid var(--ru-accent);
  outline-offset: 2px;
}
.ru-feature-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.ru-feature-title {
  margin: 0;
  font-size: 18px;
  line-height: 1.3;
  font-weight: 650;
  color: var(--ru-ink);
}
.ru-feature-title button {
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.ru-feature-title button:hover {
  text-decoration: underline;
}
.ru-feature-title button:focus-visible {
  outline: 2px solid var(--ru-accent);
  outline-offset: 2px;
  border-radius: 3px;
}
.ru-feature-subtitle {
  margin: 0;
  font-size: 13px;
  color: var(--ru-caption-ink);
}
.ru-feature-description {
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
  color: var(--ru-ink-soft);
}
.ru-entity-sources {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  margin-top: 2px;
}
.ru-entity-sources a {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12.5px;
  color: var(--ru-accent);
  text-decoration: none;
}
.ru-entity-sources a:hover {
  text-decoration: underline;
}
@container (max-width: 620px) {
  .ru-entity-feature,
  .ru-entity-feature[data-shape="poster"] {
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
  }
  .ru-entity-feature[data-shape="poster"] .ru-feature-media {
    max-width: 150px;
  }
  .ru-feature-media-square {
    max-width: 160px;
  }
}

/* Captioned gallery -------------------------------------------------------
   One frame at a time with its own caption. The frame keeps a fixed shape so
   changing pictures never reflows the text below. */
.ru-gallery {
  margin: 0;
  max-width: 720px;
}
.ru-gallery-frame {
  display: grid;
  place-items: center;
  aspect-ratio: 16 / 10;
  background: var(--ru-surface);
  border: 1px solid var(--ru-border);
  border-radius: 12px;
  overflow: hidden;
}
.ru-gallery-photo {
  max-width: 100%;
  max-height: 100%;
  width: auto;
  height: auto;
  object-fit: contain;
}
.ru-gallery-frame .ru-image-fallback {
  width: 100%;
  height: 100%;
  min-height: 0;
}
.ru-gallery-caption {
  margin-top: 8px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--ru-caption-ink);
}
.ru-gallery-controls {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  margin-top: 8px;
}
.ru-gallery-controls button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--ru-border);
  border-radius: 999px;
  background: var(--ru-bg);
  color: var(--ru-ink);
  cursor: pointer;
}
.ru-gallery-controls button:disabled {
  opacity: 0.4;
  cursor: default;
}
.ru-gallery-controls output {
  font-size: 12px;
  color: var(--ru-caption-ink);
  font-variant-numeric: tabular-nums;
}
.ru-detail-figure {
  margin: 0;
  min-width: 0;
}
.ru-detail-figure figcaption {
  padding: 6px 2px 0;
  font-size: 12px;
  color: var(--ru-muted);
  line-height: 1.45;
}
`;

// public/src/react-panels/rich-ui/ui/RichResponse.tsx
import { jsx as jsx14, jsxs as jsxs14 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
var TONE_ICONS = {
  success: CircleCheck,
  error: CircleX,
  warning: TriangleExclamationPoint,
  info: Info
};
function ChoiceBlock({
  node,
  state,
  update
}) {
  const uid = useId5();
  const current = state[node.stateKey];
  return /* @__PURE__ */ jsxs14(
    "fieldset",
    {
      className: `ru-choice ru-${node.type}`,
      "aria-label": node.label,
      "data-layout": node.layout,
      children: [
        node.label && /* @__PURE__ */ jsx14("legend", { children: node.label }),
        /* @__PURE__ */ jsx14("div", { className: "ru-choice-options", children: node.options.map((option, index) => /* @__PURE__ */ jsxs14("label", { children: [
          /* @__PURE__ */ jsx14(
            "input",
            {
              type: "radio",
              name: `${uid}-group`,
              value: index,
              checked: current === option.value,
              onChange: () => update(node.stateKey, option.value)
            }
          ),
          /* @__PURE__ */ jsx14("span", { children: option.label })
        ] }, index)) })
      ]
    }
  );
}
function TabsBlock({
  node,
  state,
  update,
  render
}) {
  const uid = useId5();
  const requested = String(state[node.stateKey] ?? node.tabs[0]?.id);
  const current = node.tabs.some((tab) => tab.id === requested) ? requested : node.tabs[0]?.id ?? "";
  return /* @__PURE__ */ jsxs14("div", { children: [
    /* @__PURE__ */ jsx14("div", { className: "ru-tabs", role: "tablist", children: node.tabs.map((tab, index) => /* @__PURE__ */ jsxs14(
      "button",
      {
        type: "button",
        id: `${uid}-${tab.id}`,
        role: "tab",
        "aria-selected": current === tab.id,
        "aria-controls": `${uid}-panel`,
        tabIndex: current === tab.id ? 0 : -1,
        onClick: () => update(node.stateKey, tab.id),
        onKeyDown: (event) => {
          if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key))
            return;
          event.preventDefault();
          const next = event.key === "Home" ? 0 : event.key === "End" ? node.tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + node.tabs.length) % node.tabs.length;
          update(node.stateKey, node.tabs[next].id);
          event.currentTarget.parentElement?.children[next]?.focus();
        },
        children: [
          (() => {
            const Glyph = tab.icon ? resolveIcon(tab.icon) : void 0;
            return Glyph ? /* @__PURE__ */ jsx14(Glyph, { size: 14, "aria-hidden": "true" }) : null;
          })(),
          tab.label
        ]
      },
      tab.id
    )) }),
    /* @__PURE__ */ jsx14(
      "div",
      {
        role: "tabpanel",
        id: `${uid}-panel`,
        "aria-labelledby": `${uid}-${current}`,
        className: "ru-tabpanel",
        children: node.tabs.find((tab) => tab.id === current)?.children.map(render)
      },
      current
    )
  ] });
}
function RichResponse({ spec, persistenceKey }) {
  const [state, setInteractiveState] = useState11(
    () => loadPersistedState(spec, persistenceKey)
  );
  const domains = React13.useMemo(() => collectStateDomains(spec), [spec]);
  const [selected, setSelected] = useState11(null);
  const [notice, setNotice] = useState11("");
  const closePanel = React13.useCallback(() => setSelected(null), []);
  const update = (key2, value) => {
    const next = { ...state, [key2]: value };
    setInteractiveState(next);
    savePersistedState(spec, persistenceKey, next);
  };
  const ev = (expr) => evaluate(expr, state);
  const openEntity = React13.useCallback(
    (id) => {
      const entity2 = spec.entities?.find((entry) => entry.id === id);
      if (entity2) setSelected(id);
    },
    [spec]
  );
  const act = async (action2) => {
    try {
      switch (action2.type) {
        case "set": {
          const value = ev(action2.value);
          const domain = domains.get(action2.key);
          if (domain && !stateValueFits(domain, value))
            throw new Error(`value is not valid for "${action2.key}"`);
          update(action2.key, value);
          break;
        }
        case "toggle": {
          const next = !state[action2.key];
          const domain = domains.get(action2.key);
          if (domain && !stateValueFits(domain, next))
            throw new Error(`value is not valid for "${action2.key}"`);
          update(action2.key, next);
          break;
        }
        case "reset":
          setInteractiveState(getInitialState(spec, true));
          clearPersistedState(persistenceKey);
          break;
        case "open-entity":
          openEntity(action2.entityId);
          break;
        case "close-entity":
          setSelected(null);
          break;
        case "copy":
          try {
            await navigator.clipboard.writeText(String(ev(action2.text)));
            setNotice("Copied");
          } catch {
            setNotice("Copy failed");
          }
          break;
        case "open-url":
          window.open(action2.url, "_blank", "noopener,noreferrer");
          break;
        case "send-message":
          break;
      }
    } catch (error) {
      setNotice(
        `Action failed: ${error instanceof Error ? error.message : "calculation error"}.`
      );
    }
  };
  const render = (n, i) => {
    const key2 = n.id ?? i;
    try {
      switch (n.type) {
        case "popover":
          return /* @__PURE__ */ jsx14(Popover, { label: n.label, children: n.children.map(render) }, key2);
        case "tooltip":
          return /* @__PURE__ */ jsx14(Tooltip, { text: n.text, children: /* @__PURE__ */ jsx14("button", { type: "button", className: "ru-primitive-trigger", children: n.label }) }, key2);
        case "image-group": {
          const pictures = n.items?.length ? n.items : (n.src ?? []).map((src, index) => ({
            src,
            alt: `${n.alt} \u2014 image ${index + 1}`
          }));
          return n.presentation === "gallery" ? /* @__PURE__ */ jsx14(InlineGallery, { images: pictures, label: n.label }, key2) : /* @__PURE__ */ jsx14(
            ImageLightbox,
            {
              src: pictures.map((picture) => picture.src),
              captions: pictures.map((picture) => picture.caption),
              alt: n.alt,
              label: n.label
            },
            key2
          );
        }
        case "text":
          return /* @__PURE__ */ jsx14("div", { className: `ru-text ru-${n.variant ?? "body"}`, children: /* @__PURE__ */ jsx14(
            Inline,
            {
              text: String(ev(n.content) ?? ""),
              entities: spec.entities,
              onEntity: openEntity
            }
          ) }, key2);
        case "row":
        case "stack":
        case "grid":
        case "card":
          return /* @__PURE__ */ jsxs14(
            "div",
            {
              className: `ru-${n.type}`,
              "data-columns": n.type === "row" && n.columns ? n.columns : void 0,
              style: {
                gap: n.gap,
                ...n.type === "grid" ? { "--ru-columns": n.columns ?? 2 } : {}
              },
              children: [
                n.title && /* @__PURE__ */ jsx14("h3", { className: "ru-section-title", children: n.title }),
                n.children.map(render)
              ]
            },
            key2
          );
        case "icon": {
          const Glyph = resolveIcon(n.name) ?? Info;
          return /* @__PURE__ */ jsx14(
            "span",
            {
              className: "ru-icon",
              "data-tone": n.tone ?? "default",
              "aria-hidden": "true",
              children: /* @__PURE__ */ jsx14(Glyph, { size: n.size ?? 19, strokeWidth: 1.7 })
            },
            key2
          );
        }
        case "stat":
          return /* @__PURE__ */ jsx14(
            Stat,
            {
              node: n,
              value: ev(n.value),
              delta: n.delta === void 0 ? void 0 : ev(n.delta)
            },
            key2
          );
        case "progress":
          return /* @__PURE__ */ jsx14(Progress, { node: n, value: ev(n.value) }, key2);
        case "status":
          return /* @__PURE__ */ jsx14(Status, { node: n }, key2);
        case "diagram":
          return /* @__PURE__ */ jsx14(Diagram, { node: n }, key2);
        case "layers":
          return /* @__PURE__ */ jsx14(Layers, { node: n }, key2);
        case "meta":
          return /* @__PURE__ */ jsx14("div", { className: "ru-meta", children: n.items.map((item, index) => {
            const Glyph = item.icon ? resolveIcon(item.icon) : void 0;
            return /* @__PURE__ */ jsxs14("span", { className: "ru-meta-item", children: [
              Glyph && /* @__PURE__ */ jsx14("span", { className: "ru-icon", "data-tone": "muted", children: /* @__PURE__ */ jsx14(Glyph, { size: 15, strokeWidth: 1.7 }) }),
              item.text
            ] }, index);
          }) }, key2);
        case "entity-list":
          return /* @__PURE__ */ jsx14(
            EntityList,
            {
              node: n,
              entities: spec.entities ?? [],
              onOpen: openEntity
            },
            key2
          );
        case "divider":
          return /* @__PURE__ */ jsx14("div", { className: "ru-divider", children: n.label && /* @__PURE__ */ jsx14("span", { children: n.label }) }, key2);
        case "callout": {
          const Icon2 = TONE_ICONS[n.tone ?? "info"];
          return /* @__PURE__ */ jsxs14("aside", { className: `ru-callout ru-${n.tone ?? "info"}`, children: [
            /* @__PURE__ */ jsx14(Icon2, { size: 18, "aria-hidden": "true" }),
            /* @__PURE__ */ jsxs14("div", { children: [
              n.title && /* @__PURE__ */ jsx14("strong", { className: "ru-callout-title", children: n.title }),
              /* @__PURE__ */ jsx14(
                Inline,
                {
                  text: String(ev(n.content) ?? ""),
                  entities: spec.entities,
                  onEntity: openEntity
                }
              )
            ] })
          ] }, key2);
        }
        case "computed": {
          const value = ev(n.expr);
          return /* @__PURE__ */ jsxs14("div", { className: "ru-computed", children: [
            n.label && /* @__PURE__ */ jsx14("span", { children: n.label }),
            /* @__PURE__ */ jsx14("output", { children: typeof value === "number" ? formatNumber(value) : String(value ?? "") })
          ] }, key2);
        }
        case "button":
          return /* @__PURE__ */ jsxs14(
            "button",
            {
              type: "button",
              className: `ru-button ru-button-${n.variant ?? "secondary"}`,
              disabled: Boolean(n.disabled && ev(n.disabled)) || n.action.type === "send-message",
              onClick: () => void act(n.action),
              children: [
                n.label,
                n.action.type === "open-url" && /* @__PURE__ */ jsx14(ArrowUpRight, { size: 15 })
              ]
            },
            key2
          );
        case "input":
          return /* @__PURE__ */ jsx14(
            InputField,
            {
              node: n,
              value: state[n.stateKey],
              onCommit: (value) => update(n.stateKey, value)
            },
            key2
          );
        case "select":
          return /* @__PURE__ */ jsx14(
            SelectField,
            {
              node: n,
              value: state[n.stateKey],
              onCommit: (value) => update(n.stateKey, value)
            },
            key2
          );
        case "slider":
          return /* @__PURE__ */ jsxs14("label", { className: "ru-field ru-slider", children: [
            /* @__PURE__ */ jsxs14("span", { children: [
              n.label,
              /* @__PURE__ */ jsx14("output", { children: Number(state[n.stateKey] ?? n.min).toLocaleString("en-US") })
            ] }),
            /* @__PURE__ */ jsx14(
              "input",
              {
                "aria-label": n.label ?? n.stateKey,
                type: "range",
                min: n.min,
                max: n.max,
                step: n.step ?? 1,
                value: Number(state[n.stateKey] ?? n.min),
                onChange: (event) => update(n.stateKey, Number(event.target.value))
              }
            )
          ] }, key2);
        case "switch":
          return /* @__PURE__ */ jsxs14("label", { className: "ru-switch", children: [
            /* @__PURE__ */ jsx14("span", { children: n.label }),
            /* @__PURE__ */ jsx14(
              "input",
              {
                "aria-label": n.label ?? n.stateKey,
                type: "checkbox",
                role: "switch",
                checked: Boolean(state[n.stateKey]),
                onChange: (event) => update(n.stateKey, event.target.checked)
              }
            )
          ] }, key2);
        case "checkbox":
          return /* @__PURE__ */ jsxs14("label", { className: "ru-checkbox", children: [
            /* @__PURE__ */ jsx14(
              "input",
              {
                type: "checkbox",
                checked: Boolean(state[n.stateKey]),
                onChange: (event) => update(n.stateKey, event.target.checked)
              }
            ),
            /* @__PURE__ */ jsx14("span", { children: n.label })
          ] }, key2);
        case "radio":
        case "segmented":
          return /* @__PURE__ */ jsx14(ChoiceBlock, { node: n, state, update }, key2);
        case "conditional": {
          const branch = ev(n.when) ? "then" : "else";
          return (
            // The two branches are separate subtrees, so a node at the same
            // position must not inherit the other branch's local UI state.
            /* @__PURE__ */ jsx14(React13.Fragment, { children: (branch === "then" ? n.children : n.elseChildren ?? []).map(
              render
            ) }, `${String(key2)}:${branch}`)
          );
        }
        case "tabs":
          return /* @__PURE__ */ jsx14(
            TabsBlock,
            {
              node: n,
              state,
              update,
              render
            },
            key2
          );
        case "table":
          return /* @__PURE__ */ jsx14(SortableTable, { node: n, state }, key2);
        case "chart":
          return /* @__PURE__ */ jsx14(Chart, { node: n, state }, key2);
        case "code":
          return /* @__PURE__ */ jsx14(
            CodeBlock,
            {
              code: n.code,
              language: n.language,
              title: n.title,
              lineNumbers: n.lineNumbers
            },
            key2
          );
        case "image":
          return /* @__PURE__ */ jsxs14("figure", { className: "ru-image", children: [
            /* @__PURE__ */ jsx14(Picture, { src: n.src, alt: n.alt }),
            n.caption && /* @__PURE__ */ jsx14("figcaption", { children: n.caption })
          ] }, key2);
        case "video":
          return /* @__PURE__ */ jsx14(Video, { node: n }, key2);
        case "audio":
          return /* @__PURE__ */ jsx14(Audio, { node: n }, key2);
        case "carousel":
          return /* @__PURE__ */ jsx14(Carousel, { children: n.children.map(render) }, key2);
        case "entity-ref": {
          const entity2 = spec.entities?.find(
            (entry) => entry.id === n.entityId
          );
          if (!entity2) return null;
          return /* @__PURE__ */ jsxs14(
            "button",
            {
              type: "button",
              className: "ru-entity-card",
              onClick: () => openEntity(entity2.id),
              "aria-label": `Details: ${entity2.title}`,
              children: [
                entity2.image && /* @__PURE__ */ jsx14("span", { className: "ru-poster-frame", children: /* @__PURE__ */ jsx14(Picture, { src: entity2.image, alt: "", className: "ru-poster" }) }),
                /* @__PURE__ */ jsxs14("span", { className: "ru-entity-meta", children: [
                  /* @__PURE__ */ jsx14("span", { className: "ru-eyebrow", children: entity2.kind }),
                  /* @__PURE__ */ jsx14("strong", { children: entity2.title }),
                  entity2.subtitle && /* @__PURE__ */ jsx14("span", { children: entity2.subtitle }),
                  entity2.description && /* @__PURE__ */ jsx14("span", { className: "ru-entity-description", children: entity2.description }),
                  /* @__PURE__ */ jsxs14("span", { className: "ru-entity-open", children: [
                    "Details ",
                    /* @__PURE__ */ jsx14(ArrowUpRight, { size: 14 })
                  ] })
                ] })
              ]
            },
            key2
          );
        }
      }
    } catch {
      return /* @__PURE__ */ jsx14("p", { role: "alert", className: "ru-evaluation-error", children: "Could not compute this block." }, key2);
    }
  };
  const entity = spec.entities?.find((entry) => entry.id === selected);
  return /* @__PURE__ */ jsxs14(
    "section",
    {
      className: "rich-ui",
      "aria-label": spec.title ?? "Interactive response",
      children: [
        spec.title && /* @__PURE__ */ jsx14("h2", { children: spec.title }),
        /* @__PURE__ */ jsx14("div", { className: "ru-response-body", children: spec.nodes.map(render) }),
        /* @__PURE__ */ jsx14("span", { role: "status", className: "ru-status", children: notice }),
        entity && /* @__PURE__ */ jsx14(
          EntityPanel,
          {
            entity,
            entities: spec.entities ?? [],
            onClose: closePanel,
            onSelect: setSelected
          }
        )
      ]
    }
  );
}
function Carousel({ children }) {
  const ref = useRef7(null);
  const move = (direction) => {
    const track = ref.current;
    if (!track) return;
    const card = track.firstElementChild;
    const gap = Number.parseFloat(getComputedStyle(track).columnGap) || 0;
    const distance = card ? card.getBoundingClientRect().width + gap : 330;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    track.scrollBy({
      left: direction * distance,
      behavior: reduced ? "auto" : "smooth"
    });
  };
  return /* @__PURE__ */ jsxs14("div", { className: "ru-carousel", children: [
    /* @__PURE__ */ jsxs14("div", { className: "ru-carousel-controls", children: [
      /* @__PURE__ */ jsx14(
        "button",
        {
          type: "button",
          "aria-label": "Previous cards",
          onClick: () => move(-1),
          children: /* @__PURE__ */ jsx14(ChevronLeft, { size: 17 })
        }
      ),
      /* @__PURE__ */ jsx14("button", { type: "button", "aria-label": "Next cards", onClick: () => move(1), children: /* @__PURE__ */ jsx14(ChevronRight, { size: 17 }) })
    ] }),
    /* @__PURE__ */ jsx14(
      "div",
      {
        ref,
        className: "ru-carousel-track",
        tabIndex: 0,
        "aria-label": "Card collection",
        children
      }
    )
  ] });
}
function EntityPanel({
  entity,
  entities,
  onClose,
  onSelect
}) {
  const dialog = useRef7(null);
  const close = useRef7(null);
  const title = useId5();
  React13.useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    close.current?.focus({ preventScroll: true });
    return () => node.close();
  }, []);
  return /* @__PURE__ */ jsxs14(
    "dialog",
    {
      ref: dialog,
      className: "ru-detail",
      "aria-labelledby": title,
      onCancel: (event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      },
      children: [
        /* @__PURE__ */ jsxs14("header", { className: "ru-detail-top", children: [
          /* @__PURE__ */ jsx14("span", { className: "ru-eyebrow", children: entity.kind }),
          /* @__PURE__ */ jsx14("button", { ref: close, type: "button", "aria-label": "Close details", onClick: onClose, children: /* @__PURE__ */ jsx14(X, { size: 19 }) })
        ] }),
        /* @__PURE__ */ jsx14(EntityDetails, { entity, entities, titleId: title, onSelect: (id) => {
          close.current?.focus({ preventScroll: true });
          onSelect(id);
        } })
      ]
    }
  );
}

// public/src/react-panels/rich-ui/claw-theme.css
var claw_theme_default = '/* Applied inside the block\'s shadow tree. Host theme variables cross it; the\n   Markdown reset and Rich UI\'s widget rules do not cross in either direction. */\n:host {\n  display: block;\n  min-width: 0;\n  /* Block rhythm: paragraph 16 < inside-block 20 < around-block 24. Symmetric,\n     so the gap to the prose is the same above and below the block.\n     Claw\'s own stylesheet resets `* { margin: 0 }`; an outer normal declaration\n     beats this :host rule, so components.css declares the same value for\n     claw-rich-ui. Keep the two in step. */\n  margin-block: 24px;\n}\n\n.rich-ui {\n  --ru-bg: var(--panel-bg);\n  --ru-surface: var(--bg-secondary);\n  --ru-surface-2: var(--active-bg);\n  --ru-elevated: var(--input-card-bg);\n  --ru-ink: var(--text-primary);\n  --ru-ink-soft: var(--text-primary);\n  --ru-muted: var(--text-secondary);\n  --ru-faint: var(--text-secondary);\n  --ru-caption-ink: var(--text-secondary);\n  --ru-border: var(--border-color);\n  --ru-border-strong: color-mix(in srgb, var(--text-secondary) 45%, var(--border-color));\n  --ru-grid: var(--border-color);\n  --ru-accent: var(--code-accent);\n  --ru-accent-ink: var(--bg-color);\n  --ru-accent-soft: var(--accent-bg);\n  --ru-success: color-mix(in srgb, var(--success-color) 70%, var(--text-primary));\n  --ru-warning: color-mix(in srgb, var(--warning-color) 65%, var(--text-primary));\n  --ru-danger: color-mix(in srgb, var(--error-color) 75%, var(--text-primary));\n  --ru-info: var(--code-accent);\n  --ru-success-soft: color-mix(in srgb, var(--ru-success) 12%, var(--ru-bg));\n  --ru-warning-soft: color-mix(in srgb, var(--ru-warning) 12%, var(--ru-bg));\n  --ru-danger-soft: color-mix(in srgb, var(--ru-danger) 12%, var(--ru-bg));\n  --ru-info-soft: var(--accent-bg);\n  --ru-chart-1: var(--code-accent);\n  --ru-chart-2: var(--ru-success);\n  --ru-chart-3: var(--accent-text);\n  --ru-chart-4: var(--ru-warning);\n  --ru-chart-5: var(--ru-danger);\n  --ru-chart-6: var(--file-ref-text);\n  --ru-code-bg: var(--input-card-bg);\n  --ru-code-ink: var(--text-primary);\n  --ru-code-keyword: var(--accent-text);\n  --ru-code-string: var(--ru-success);\n  --ru-code-number: var(--file-ref-text);\n  --ru-code-comment: var(--text-secondary);\n  --ru-code-literal: var(--code-accent);\n  --ru-code-function: var(--accent-text);\n  --ru-code-type: var(--code-accent);\n  --ru-radius: 12px;\n  --ru-shadow: 0 4px 16px var(--shadow-color);\n  color-scheme: dark;\n  font-size: 14px;\n  letter-spacing: normal;\n}\n:host-context(body[data-theme="light"]) .rich-ui { color-scheme: light; }\n.rich-ui .ru-detail {\n  width: min(560px, calc(100% - 32px));\n  height: auto;\n  max-height: 85dvh;\n  padding: 0;\n  margin: auto;\n  border: 1px solid var(--ru-border);\n  border-radius: 20px;\n  box-shadow: var(--ru-shadow);\n}\n.ru-detail::backdrop { background: var(--shadow-strong); }\n.ru-detail-top button {\n  display: grid;\n  place-items: center;\n  width: 32px;\n  height: 32px;\n  border-radius: 999px;\n  border: 0;\n  background: var(--hover-bg);\n}\n.ru-detail-top button:hover { background: var(--active-bg); }\n\n/* Keep a media box in the flow before bytes arrive and on failure. A delayed\n   image above the reader must not displace the current message. */\n.ru-image > :is(img, .ru-image-fallback),\n.ru-media:not(.ru-media-audio) > :is(video, .ru-media-fallback) {\n  width: 100%;\n  height: auto;\n  min-height: 0;\n  max-height: 360px;\n  aspect-ratio: 16 / 9;\n  object-fit: contain;\n  background: var(--ru-surface);\n}\n.ru-media-audio > :is(audio, .ru-media-fallback) { height: 48px; min-height: 0; }\n\n/* \u2500\u2500 Claw recipes, copied into the shadow tree \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\n   Claw\'s stylesheets do not reach inside the block, so a control that Claw\n   already has is brought over property for property rather than redrawn\n   (design-system.md: reuse the recipe; the recipe is the whole property set).\n   When layout.css or components.css changes one, change it here too. */\n\n/* Segmented control and tabs: layout.css `.usage-info-segment`. The fieldset\n   and tablist are only layout shells; the options row carries the look. */\n.ru-segmented {\n  padding: 0;\n  border: 0;\n  background: transparent;\n  gap: 0;\n}\n.ru-segmented .ru-choice-options,\n.ru-tabs {\n  display: inline-flex;\n  padding: 3px;\n  gap: 2px;\n  border-radius: 10px;\n  background: rgba(255, 255, 255, 0.05);\n  border: 1px solid rgba(255, 255, 255, 0.07);\n  -webkit-backdrop-filter: blur(8px);\n  backdrop-filter: blur(8px);\n}\n.ru-segmented .ru-choice-options > label,\n.ru-tabs button {\n  border: none;\n  border-radius: 8px;\n  padding: 8px 10px;\n  color: var(--text-secondary);\n  background: transparent;\n  font-size: 12px;\n  font-weight: 600;\n}\n.ru-segmented .ru-choice-options > label:hover,\n.ru-segmented .ru-choice-options > label:has(input:checked),\n.ru-tabs button:hover,\n.ru-tabs [aria-selected="true"] {\n  color: var(--text-primary);\n  background: rgba(255, 255, 255, 0.09);\n  box-shadow: none;\n}\n:host-context(body[data-theme="light"]) .ru-segmented .ru-choice-options,\n:host-context(body[data-theme="light"]) .ru-tabs {\n  border-color: rgba(0, 0, 0, 0.08);\n  background: rgba(0, 0, 0, 0.025);\n  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.4);\n}\n:host-context(body[data-theme="light"]) .ru-segmented .ru-choice-options > label:hover,\n:host-context(body[data-theme="light"]) .ru-segmented .ru-choice-options > label:has(input:checked),\n:host-context(body[data-theme="light"]) .ru-tabs button:hover,\n:host-context(body[data-theme="light"]) .ru-tabs [aria-selected="true"] {\n  background: #fff;\n}\n\n/* Select trigger: components.css `.claw-select-trigger`. The panel is portalled\n   to document.body by SelectField and takes Claw\'s rules directly. The trigger\n   rules sit under .ru-field because rich-ui.css resets every button to\n   `font: inherit; color: inherit` at (0,1,1); at one class they would lose to\n   it and take the field label\'s size and colour. */\n.ru-field .claw-select {\n  position: relative;\n  display: block;\n  width: 100%;\n}\n.ru-field .claw-select-trigger {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 8px;\n  width: 100%;\n  padding: 10px 14px;\n  border-radius: 10px;\n  border: 1px solid rgba(255, 255, 255, 0.1);\n  background: rgba(255, 255, 255, 0.04);\n  color: var(--text-primary);\n  font-size: 14px;\n  font-family: inherit;\n  cursor: pointer;\n  outline: none;\n  transition: border-color 0.2s, box-shadow 0.2s, background 0.15s;\n  box-sizing: border-box;\n}\n.ru-field .claw-select-trigger:hover {\n  border-color: rgba(255, 255, 255, 0.18);\n}\n.ru-field .claw-select-trigger:focus,\n.ru-field .claw-select-trigger:focus-visible {\n  border-color: rgba(99, 145, 255, 0.5);\n  box-shadow: 0 0 0 3px rgba(99, 145, 255, 0.12);\n}\n.claw-select-label {\n  flex: 1;\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  text-align: left;\n}\n.claw-select-chevron {\n  flex-shrink: 0;\n  opacity: 0.5;\n  transition: transform 0.2s, opacity 0.15s;\n}\n.ru-field .claw-select-trigger:hover .claw-select-chevron {\n  opacity: 0.8;\n}\n.ru-field .claw-select.open .claw-select-chevron {\n  transform: rotate(180deg);\n  opacity: 0.8;\n}\n:host-context(body[data-theme="light"]) .ru-field .claw-select-trigger {\n  border-color: #d0d5dd;\n  background: #fff;\n}\n:host-context(body[data-theme="light"]) .ru-field .claw-select-trigger:hover {\n  border-color: #b0b6c0;\n}\n:host-context(body[data-theme="light"]) .ru-field .claw-select-trigger:focus,\n:host-context(body[data-theme="light"]) .ru-field .claw-select-trigger:focus-visible {\n  border-color: #6391ff;\n  box-shadow: 0 0 0 3px rgba(99, 145, 255, 0.1);\n}\n';

// public/src/react-panels/rich-ui/index.tsx
import { jsx as jsx15 } from "../shared/react-jsx-runtime.js?v=^19.3.1";
var styles = new CSSStyleSheet();
styles.replaceSync(`${rich_ui_default}
${primitives_default}
${claw_theme_default}`);
var roots = /* @__PURE__ */ new WeakMap();
var attempted = /* @__PURE__ */ new WeakSet();
var tag = "claw-rich-ui";
if (!customElements.get(tag)) customElements.define(tag, class extends HTMLElement {
  disconnectedCallback() {
    queueMicrotask(() => {
      if (this.isConnected) return;
      const root = roots.get(this);
      if (!root) return;
      roots.delete(this);
      attempted.delete(this);
      root.unmount();
    });
  }
});
var SourceFallback = class extends React14.Component {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? /* @__PURE__ */ jsx15("slot", {}) : this.props.children;
  }
};
function mountRichUi(seat, persistenceKey) {
  if (attempted.has(seat)) return false;
  attempted.add(seat);
  let spec;
  try {
    const source = seat.querySelector("pre > code")?.textContent;
    if (!source || source.length > 256001) return false;
    spec = parseRichSpec(JSON.parse(source, (key2, value) => {
      if (key2 === "__proto__" || key2 === "constructor" || key2 === "prototype") throw new Error("Unsafe JSON key");
      return value;
    }));
  } catch {
    return false;
  }
  const shadow = seat.shadowRoot ?? seat.attachShadow({ mode: "open" });
  shadow.adoptedStyleSheets = [styles];
  const body = document.createElement("div");
  shadow.replaceChildren(body);
  const root = createRoot(body);
  roots.set(seat, root);
  flushSync(() => root.render(
    /* @__PURE__ */ jsx15(SourceFallback, { children: /* @__PURE__ */ jsx15(RichResponse, { spec, persistenceKey }) })
  ));
  return true;
}
export {
  mountRichUi
};
/*! Bundled license information:

lucide-react/dist/esm/shared/src/utils/toKebabCase.mjs:
lucide-react/dist/esm/shared/src/utils/toLucideIconData.mjs:
lucide-react/dist/esm/shared/src/utils/toCamelCase.mjs:
lucide-react/dist/esm/shared/src/utils/toPascalCase.mjs:
lucide-react/dist/esm/shared/src/utils/mergeClasses.mjs:
lucide-react/dist/esm/shared/src/build/defaultAttributes.mjs:
lucide-react/dist/esm/shared/src/build/buildLucideIconNode.mjs:
lucide-react/dist/esm/shared/src/build/buildLucideIconForReact.mjs:
lucide-react/dist/esm/shared/src/utils/hasA11yProp.mjs:
lucide-react/dist/esm/context.mjs:
lucide-react/dist/esm/Icon.mjs:
lucide-react/dist/esm/createLucideIcon.mjs:
lucide-react/dist/esm/icons/activity.mjs:
lucide-react/dist/esm/icons/alarm-clock.mjs:
lucide-react/dist/esm/icons/archive.mjs:
lucide-react/dist/esm/icons/arrow-down.mjs:
lucide-react/dist/esm/icons/arrow-left.mjs:
lucide-react/dist/esm/icons/arrow-right.mjs:
lucide-react/dist/esm/icons/arrow-up-down.mjs:
lucide-react/dist/esm/icons/arrow-up-right.mjs:
lucide-react/dist/esm/icons/arrow-up.mjs:
lucide-react/dist/esm/icons/award.mjs:
lucide-react/dist/esm/icons/banknote.mjs:
lucide-react/dist/esm/icons/battery.mjs:
lucide-react/dist/esm/icons/bell.mjs:
lucide-react/dist/esm/icons/bike.mjs:
lucide-react/dist/esm/icons/book-open.mjs:
lucide-react/dist/esm/icons/box.mjs:
lucide-react/dist/esm/icons/briefcase.mjs:
lucide-react/dist/esm/icons/building-complex.mjs:
lucide-react/dist/esm/icons/building.mjs:
lucide-react/dist/esm/icons/cake.mjs:
lucide-react/dist/esm/icons/calculator.mjs:
lucide-react/dist/esm/icons/calendar-days.mjs:
lucide-react/dist/esm/icons/calendar.mjs:
lucide-react/dist/esm/icons/camera.mjs:
lucide-react/dist/esm/icons/car.mjs:
lucide-react/dist/esm/icons/chart-pie.mjs:
lucide-react/dist/esm/icons/check.mjs:
lucide-react/dist/esm/icons/chevron-down.mjs:
lucide-react/dist/esm/icons/chevron-left.mjs:
lucide-react/dist/esm/icons/chevron-right.mjs:
lucide-react/dist/esm/icons/chevron-up.mjs:
lucide-react/dist/esm/icons/circle-check.mjs:
lucide-react/dist/esm/icons/circle-exclamation-point.mjs:
lucide-react/dist/esm/icons/circle-x.mjs:
lucide-react/dist/esm/icons/circle.mjs:
lucide-react/dist/esm/icons/clipboard-check.mjs:
lucide-react/dist/esm/icons/clipboard-list.mjs:
lucide-react/dist/esm/icons/clock.mjs:
lucide-react/dist/esm/icons/cloud.mjs:
lucide-react/dist/esm/icons/code-xml.mjs:
lucide-react/dist/esm/icons/code.mjs:
lucide-react/dist/esm/icons/coffee.mjs:
lucide-react/dist/esm/icons/coins.mjs:
lucide-react/dist/esm/icons/compass.mjs:
lucide-react/dist/esm/icons/copy.mjs:
lucide-react/dist/esm/icons/cpu.mjs:
lucide-react/dist/esm/icons/credit-card.mjs:
lucide-react/dist/esm/icons/database.mjs:
lucide-react/dist/esm/icons/download.mjs:
lucide-react/dist/esm/icons/earth.mjs:
lucide-react/dist/esm/icons/eighth-notes.mjs:
lucide-react/dist/esm/icons/ellipsis.mjs:
lucide-react/dist/esm/icons/external-link.mjs:
lucide-react/dist/esm/icons/eye.mjs:
lucide-react/dist/esm/icons/file-text.mjs:
lucide-react/dist/esm/icons/film.mjs:
lucide-react/dist/esm/icons/flag.mjs:
lucide-react/dist/esm/icons/flame.mjs:
lucide-react/dist/esm/icons/flask-conical.mjs:
lucide-react/dist/esm/icons/folder-open.mjs:
lucide-react/dist/esm/icons/folder.mjs:
lucide-react/dist/esm/icons/fuel.mjs:
lucide-react/dist/esm/icons/funnel.mjs:
lucide-react/dist/esm/icons/gauge.mjs:
lucide-react/dist/esm/icons/gift.mjs:
lucide-react/dist/esm/icons/globe.mjs:
lucide-react/dist/esm/icons/graduation-cap.mjs:
lucide-react/dist/esm/icons/hammer.mjs:
lucide-react/dist/esm/icons/hard-drive.mjs:
lucide-react/dist/esm/icons/headphones.mjs:
lucide-react/dist/esm/icons/heart.mjs:
lucide-react/dist/esm/icons/hotel.mjs:
lucide-react/dist/esm/icons/house.mjs:
lucide-react/dist/esm/icons/image-off.mjs:
lucide-react/dist/esm/icons/image.mjs:
lucide-react/dist/esm/icons/info.mjs:
lucide-react/dist/esm/icons/key.mjs:
lucide-react/dist/esm/icons/landmark.mjs:
lucide-react/dist/esm/icons/languages.mjs:
lucide-react/dist/esm/icons/laptop.mjs:
lucide-react/dist/esm/icons/layout-grid.mjs:
lucide-react/dist/esm/icons/leaf.mjs:
lucide-react/dist/esm/icons/library.mjs:
lucide-react/dist/esm/icons/lightbulb.mjs:
lucide-react/dist/esm/icons/link-2.mjs:
lucide-react/dist/esm/icons/list-checks.mjs:
lucide-react/dist/esm/icons/loader.mjs:
lucide-react/dist/esm/icons/lock-open.mjs:
lucide-react/dist/esm/icons/lock.mjs:
lucide-react/dist/esm/icons/log-in.mjs:
lucide-react/dist/esm/icons/mail.mjs:
lucide-react/dist/esm/icons/map-pin.mjs:
lucide-react/dist/esm/icons/map.mjs:
lucide-react/dist/esm/icons/megaphone.mjs:
lucide-react/dist/esm/icons/menu.mjs:
lucide-react/dist/esm/icons/message-circle.mjs:
lucide-react/dist/esm/icons/minus.mjs:
lucide-react/dist/esm/icons/monitor.mjs:
lucide-react/dist/esm/icons/moon.mjs:
lucide-react/dist/esm/icons/mountain.mjs:
lucide-react/dist/esm/icons/navigation.mjs:
lucide-react/dist/esm/icons/package.mjs:
lucide-react/dist/esm/icons/palette.mjs:
lucide-react/dist/esm/icons/pause.mjs:
lucide-react/dist/esm/icons/pen-line.mjs:
lucide-react/dist/esm/icons/percent.mjs:
lucide-react/dist/esm/icons/phone.mjs:
lucide-react/dist/esm/icons/plane.mjs:
lucide-react/dist/esm/icons/play.mjs:
lucide-react/dist/esm/icons/plus.mjs:
lucide-react/dist/esm/icons/printer.mjs:
lucide-react/dist/esm/icons/rocket.mjs:
lucide-react/dist/esm/icons/rotate-ccw-clock.mjs:
lucide-react/dist/esm/icons/rotate-ccw.mjs:
lucide-react/dist/esm/icons/ruler.mjs:
lucide-react/dist/esm/icons/search.mjs:
lucide-react/dist/esm/icons/server.mjs:
lucide-react/dist/esm/icons/settings.mjs:
lucide-react/dist/esm/icons/share-2.mjs:
lucide-react/dist/esm/icons/shield-check.mjs:
lucide-react/dist/esm/icons/shield.mjs:
lucide-react/dist/esm/icons/shopping-bag.mjs:
lucide-react/dist/esm/icons/shopping-cart.mjs:
lucide-react/dist/esm/icons/smartphone.mjs:
lucide-react/dist/esm/icons/sparkles.mjs:
lucide-react/dist/esm/icons/star.mjs:
lucide-react/dist/esm/icons/sun.mjs:
lucide-react/dist/esm/icons/tag.mjs:
lucide-react/dist/esm/icons/target.mjs:
lucide-react/dist/esm/icons/terminal.mjs:
lucide-react/dist/esm/icons/thumbs-up.mjs:
lucide-react/dist/esm/icons/ticket.mjs:
lucide-react/dist/esm/icons/timer.mjs:
lucide-react/dist/esm/icons/trash.mjs:
lucide-react/dist/esm/icons/trending-down.mjs:
lucide-react/dist/esm/icons/trending-up.mjs:
lucide-react/dist/esm/icons/triangle-exclamation-point.mjs:
lucide-react/dist/esm/icons/truck.mjs:
lucide-react/dist/esm/icons/tv.mjs:
lucide-react/dist/esm/icons/umbrella.mjs:
lucide-react/dist/esm/icons/upload.mjs:
lucide-react/dist/esm/icons/user-check.mjs:
lucide-react/dist/esm/icons/user-plus.mjs:
lucide-react/dist/esm/icons/user.mjs:
lucide-react/dist/esm/icons/users.mjs:
lucide-react/dist/esm/icons/utensils.mjs:
lucide-react/dist/esm/icons/wallet.mjs:
lucide-react/dist/esm/icons/wifi.mjs:
lucide-react/dist/esm/icons/wrench.mjs:
lucide-react/dist/esm/icons/x.mjs:
lucide-react/dist/esm/icons/zap.mjs:
lucide-react/dist/esm/lucide-react.mjs:
  (**
   * @license lucide-react v1.70.0 - ISC
   *
   * This source code is licensed under the ISC license.
   * See the LICENSE file in the root directory of this source tree.
   *)
*/
