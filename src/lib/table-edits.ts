/**
 * The only edits chat may make to data. The model proposes a list of these; the
 * app validates and runs them. Nothing outside this list can change a table.
 */
import type { Table } from "./analysis";

export type Condition = { column: string; op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | "blank" | "not_blank"; value?: string };
type Operand = { column?: string; value?: string };
export type EditOp = Record<string, unknown> & { op: string };

export type EditStep = { label: string; cellsChanged: number; rowsRemoved: number };
export type EditResult = { table: Table; steps: EditStep[] };

const MARKER = /<!--\s*edit:\s*(\{[\s\S]*?\})\s*-->/;

export function editOpsFromMarkdown(markdown: string): EditOp[] {
  const match = markdown.match(MARKER);
  if (!match) return [];
  try {
    const ops = (JSON.parse(match[1]!) as { ops?: unknown }).ops;
    return Array.isArray(ops) ? (ops.filter((o) => o && typeof (o as EditOp).op === "string") as EditOp[]).slice(0, 20) : [];
  } catch {
    return [];
  }
}

export const stripEditOps = (markdown: string) => markdown.replace(new RegExp(MARKER, "g"), "").trimEnd();

const text = (value: unknown): string => (typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "");
const blank = (value: string) => value.trim() === "";

function toNumber(value: string): number | null {
  const cleaned = value.trim().replace(/^[$€£₹]\s*/, "").replace(/,/g, "").replace(/%$/, "");
  return /^-?(\d+(\.\d*)?|\.\d+)$/.test(cleaned) ? Number(cleaned) : null;
}

function toIsoDate(value: string): string | null {
  const v = value.trim();
  const iso = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  if (!/[a-z]{3}/i.test(v) || !/\b\d{4}\b/.test(v)) return null;
  const parsed = new Date(`${v} UTC`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

function column(table: Table, name: unknown): number {
  const wanted = text(name).trim().toLowerCase();
  const index = table.columns.findIndex((c) => c.trim().toLowerCase() === wanted);
  if (index < 0) throw new Error(`There is no column called "${text(name)}".`);
  return index;
}

const columnList = (table: Table, names: unknown): number[] =>
  Array.isArray(names) && names.length ? names.map((n) => column(table, n)) : table.columns.map((_, i) => i);

function matcher(table: Table, where: unknown): (row: string[]) => boolean {
  if (!Array.isArray(where) || !where.length) throw new Error("This edit needs a condition saying which rows it applies to.");
  const tests = (where as Condition[]).map((c) => {
    const i = column(table, c.column);
    const target = text(c.value);
    return (row: string[]) => {
      const cell = row[i] ?? "";
      if (c.op === "blank") return blank(cell);
      if (c.op === "not_blank") return !blank(cell);
      if (c.op === "contains") return !blank(target) && cell.toLowerCase().includes(target.toLowerCase());
      const numbers = [toNumber(cell), toNumber(target)] as const;
      const dates = [toIsoDate(cell), toIsoDate(target)] as const;
      let order: number | null = null;
      if (numbers[0] != null && numbers[1] != null) order = Math.sign(numbers[0] - numbers[1]);
      else if (dates[0] && dates[1]) order = dates[0].localeCompare(dates[1]);
      if (c.op === "eq" || c.op === "ne") {
        const equal = order != null ? order === 0 : cell.trim().toLowerCase() === target.trim().toLowerCase();
        return c.op === "eq" ? equal : !equal;
      }
      // A value that cannot be compared never matches, so it is never deleted by accident.
      if (order == null) return false;
      if (c.op === "gt") return order > 0;
      if (c.op === "gte") return order >= 0;
      if (c.op === "lt") return order < 0;
      if (c.op === "lte") return order <= 0;
      throw new Error(`Unknown condition "${String(c.op)}".`);
    };
  });
  return (row) => tests.every((test) => test(row));
}

function newName(table: Table, name: unknown, except = -1): string {
  const value = text(name).trim();
  if (!value) throw new Error("A column name is needed.");
  if (table.columns.some((c, i) => i !== except && c.toLowerCase() === value.toLowerCase())) {
    throw new Error(`A column called "${value}" already exists.`);
  }
  return value;
}

function compute(a: string, operator: string, b: string): string {
  if (operator === "concat") return `${a}${blank(a) || blank(b) ? "" : " "}${b}`;
  const x = toNumber(a);
  const y = toNumber(b);
  if (x == null || y == null) return "";
  const result = operator === "+" ? x + y : operator === "-" ? x - y : operator === "*" ? x * y : y === 0 ? null : x / y;
  return result == null ? "" : String(Math.round(result * 1e6) / 1e6);
}

function applyOne(table: Table, edit: EditOp): { table: Table; step: EditStep } {
  let columns = [...table.columns];
  let rows = table.rows.map((r) => columns.map((_, i) => r[i] ?? ""));
  let cellsChanged = 0;
  let label = "";
  const set = (row: string[], i: number, value: string) => {
    if (row[i] !== value) {
      row[i] = value;
      cellsChanged++;
    }
  };

  switch (edit.op) {
    case "remove_duplicates": {
      const keys = columnList(table, edit["columns"]);
      const seen = new Set<string>();
      rows = rows.filter((row) => {
        const key = JSON.stringify(keys.map((i) => row[i]));
        return seen.has(key) ? false : (seen.add(key), true);
      });
      label = "Remove duplicate rows";
      break;
    }
    case "trim": {
      const targets = columnList(table, edit["columns"]);
      rows.forEach((row) => targets.forEach((i) => set(row, i, row[i]!.trim().replace(/\s+/g, " "))));
      label = "Trim extra spaces";
      break;
    }
    case "fill_blank": {
      const i = column(table, edit["column"]);
      const value = text(edit["value"]);
      rows.forEach((row) => blank(row[i]!) && set(row, i, value));
      label = `Fill blank ${columns[i]} with "${value}"`;
      break;
    }
    case "replace": {
      const find = text(edit["find"]);
      const replacement = text(edit["replace"]);
      if (!find) throw new Error("Find and replace needs the text to find.");
      const targets = edit["column"] ? [column(table, edit["column"])] : columns.map((_, i) => i);
      rows.forEach((row) =>
        targets.forEach((i) => {
          if (edit["wholeCell"] === false) set(row, i, row[i]!.split(find).join(replacement));
          else if (row[i]!.trim().toLowerCase() === find.trim().toLowerCase()) set(row, i, replacement);
        }),
      );
      label = `Replace "${find}" with "${replacement}"`;
      break;
    }
    case "rename": {
      const i = column(table, edit["column"]);
      const to = newName(table, edit["to"], i);
      label = `Rename column ${columns[i]} to ${to}`;
      columns[i] = to;
      break;
    }
    case "drop_columns": {
      if (!Array.isArray(edit["columns"]) || !edit["columns"].length) throw new Error("Say which columns to drop.");
      const drop = new Set(edit["columns"].map((n) => column(table, n)));
      if (drop.size >= columns.length) throw new Error("That would remove every column.");
      label = `Drop columns: ${[...drop].map((i) => columns[i]).join(", ")}`;
      columns = columns.filter((_, i) => !drop.has(i));
      rows = rows.map((row) => row.filter((_, i) => !drop.has(i)));
      break;
    }
    case "add_column": {
      const name = newName(table, edit["name"]);
      const formula = (edit["formula"] ?? {}) as { left?: Operand; operator?: string; right?: Operand };
      const operator = text(formula.operator);
      if (!["+", "-", "*", "/", "concat"].includes(operator)) throw new Error("A new column can only add, subtract, multiply, divide or join values.");
      const reader = (side: Operand | undefined) => {
        if (side?.column) {
          const i = column(table, side.column);
          return (row: string[]) => row[i]!;
        }
        return () => text(side?.value);
      };
      const left = reader(formula.left);
      const right = reader(formula.right);
      rows.forEach((row) => row.push(compute(left(row), operator, right(row))));
      cellsChanged = rows.length;
      columns.push(name);
      label = `Add column ${name}`;
      break;
    }
    case "set_type": {
      const i = column(table, edit["column"]);
      const type = text(edit["type"]);
      if (!["number", "date", "text"].includes(type)) throw new Error("Types can be number, date or text.");
      // Values that cannot be converted are left exactly as they were.
      rows.forEach((row) => {
        const number = type === "number" ? toNumber(row[i]!) : null;
        const date = type === "date" ? toIsoDate(row[i]!) : null;
        if (number != null) set(row, i, String(number));
        if (date) set(row, i, date);
      });
      label = `Format ${columns[i]} as ${type}`;
      break;
    }
    case "filter_rows": {
      const match = matcher(table, edit["where"]);
      const keep = edit["action"] === "keep";
      if (!keep && edit["action"] !== "delete") throw new Error("Rows can be kept or deleted.");
      rows = rows.filter((row) => match(row) === keep);
      label = keep ? "Keep only matching rows" : "Delete matching rows";
      break;
    }
    case "set_values": {
      const i = column(table, edit["column"]);
      const match = matcher(table, edit["where"]);
      const value = text(edit["value"]);
      rows.forEach((row) => match(row) && set(row, i, value));
      label = `Set ${columns[i]} to "${value}" in matching rows`;
      break;
    }
    case "sort": {
      const i = column(table, edit["column"]);
      const direction = edit["direction"] === "desc" ? -1 : 1;
      rows.sort((a, b) => {
        const x = a[i]!;
        const y = b[i]!;
        // Blanks stay at the bottom in either direction.
        if (blank(x) || blank(y)) return Number(blank(x)) - Number(blank(y));
        const nx = toNumber(x);
        const ny = toNumber(y);
        const order = nx != null && ny != null ? nx - ny : (toIsoDate(x) ?? x).localeCompare(toIsoDate(y) ?? y);
        return order * direction;
      });
      label = `Sort by ${columns[i]} ${direction === 1 ? "ascending" : "descending"}`;
      break;
    }
    default:
      throw new Error(`"${edit.op}" is not a supported edit.`);
  }

  return { table: { columns, rows }, step: { label, cellsChanged, rowsRemoved: table.rows.length - rows.length } };
}

/** Runs every edit in order. One bad edit fails the whole list. */
export function applyEdits(source: Table, ops: EditOp[]): EditResult {
  let table = source;
  const steps: EditStep[] = [];
  for (const edit of ops) {
    const out = applyOne(table, edit);
    table = out.table;
    steps.push(out.step);
  }
  if (!table.rows.length) throw new Error("That would remove every row.");
  return { table, steps };
}
