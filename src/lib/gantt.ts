/**
 * Gantt charts as real .xlsx files: a task sheet plus a timeline whose bars are
 * conditional formatting, so editing a date in Excel moves the bar.
 * `exceljs` is loaded only when someone downloads.
 */
export type GanttTask = {
  task: string;
  owner: string;
  start: Date;
  duration: number;
  /** 0 to 1 */
  progress: number;
  /** True when the dates were filled in by us rather than stated. */
  estimated: boolean;
  /** Index of an earlier task this one starts after. */
  after?: number;
  /** Any other table columns, carried into the sheet. */
  extra?: Record<string, string>;
};

export type GanttOptions = {
  title?: string;
  view?: "day" | "week" | "month";
  color?: string;
  /** Task name to colour. */
  taskColors?: Record<string, string>;
};

const COLORS: Record<string, string> = {
  blue: "5B9BD5", green: "70AD47", red: "E0524D", orange: "ED7D31", purple: "8E6CC0",
  yellow: "F2C037", teal: "2AA6A0", pink: "E377A8", gray: "8C8C8C", grey: "8C8C8C", black: "404040",
};

function hex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  const code = name.replace(/^#/, "");
  return COLORS[name] ?? (/^[0-9a-f]{6}$/.test(code) ? code.toUpperCase() : null);
}

const darker = (code: string) =>
  [0, 2, 4].map((i) => Math.round(parseInt(code.slice(i, i + 2), 16) * 0.6).toString(16).padStart(2, "0")).join("").toUpperCase();

const OPTIONS = /<!--\s*gantt:\s*(\{[\s\S]*?\})\s*-->/;

/** Chart settings the chat model puts in a hidden comment. Unknown or bad values are ignored. */
export function ganttOptionsFromMarkdown(markdown: string): GanttOptions {
  const match = markdown.match(OPTIONS);
  if (!match) return {};
  try {
    const raw = JSON.parse(match[1]!) as Record<string, unknown>;
    const options: GanttOptions = {};
    if (typeof raw["title"] === "string") options.title = raw["title"].slice(0, 80);
    const view = raw["view"];
    if (view === "day" || view === "week" || view === "month") options.view = view;
    if (typeof raw["color"] === "string") options.color = raw["color"];
    if (raw["taskColors"] && typeof raw["taskColors"] === "object") options.taskColors = raw["taskColors"] as Record<string, string>;
    return options;
  } catch {
    return {};
  }
}

export const stripGanttOptions = (markdown: string) => markdown.replace(new RegExp(OPTIONS, "g"), "").trimEnd();

const DAY = 86_400_000;
const addDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY);
// Dates are held at UTC midnight so Excel shows the same day in every timezone.
export const todayUtc = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
};

function parseDate(value: string, projectStart: Date): Date | null {
  const iso = value.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return new Date(Date.UTC(+iso[1]!, +iso[2]! - 1, +iso[3]!));
  const offset = value.match(/^(day|week)\s*(\d+)/i);
  if (offset) return addDays(projectStart, (+offset[2]! - 1) * (offset[1]!.toLowerCase() === "week" ? 7 : 1));
  if (/[a-z]{3}/i.test(value) && /\b\d{4}\b/.test(value)) {
    const parsed = new Date(`${value} UTC`);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

function parseDuration(value: string): number | null {
  const match = value.match(/(\d+(?:\.\d+)?)\s*(week|wk|month)?/i);
  if (!match) return null;
  const unit = match[2]?.toLowerCase();
  // Zero days means a milestone.
  return Math.max(0, Math.round(+match[1]! * (unit === "month" ? 30 : unit ? 7 : 1)));
}

const clean = (value: string) => value.replace(/\*\*|`/g, "").trim();
const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map(clean);

/** Tasks from the first Markdown table that has a task column and some timing column. */
export function ganttTasksFromMarkdown(markdown: string, projectStart: Date = todayUtc()): GanttTask[] {
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i]!.trim().startsWith("|") || !/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1]!)) continue;
    const header = cells(lines[i]!).map((h) => h.toLowerCase());
    const find = (pattern: RegExp) => header.findIndex((h) => pattern.test(h));
    const task = find(/task|activity|phase|milestone/);
    const start = find(/start|begin/);
    const end = find(/\bend\b|end date|finish|due|target date/);
    const duration = find(/duration|^days$|^weeks$/);
    if (task < 0 || (start < 0 && end < 0 && duration < 0)) continue;
    const owner = find(/owner|assignee|responsible|lead/);
    const progress = find(/complete|progress|%/);
    const depends = find(/depends|predecessor|^after$/);
    const used = new Set([task, start, end, duration, owner, progress, depends]);
    const names = cells(lines[i]!);

    const tasks: GanttTask[] = [];
    let next = projectStart;
    for (let r = i + 2; r < lines.length && lines[r]!.trim().startsWith("|"); r++) {
      const row = cells(lines[r]!);
      if (!row[task]) continue;
      const wanted = depends >= 0 ? (row[depends] ?? "").toLowerCase() : "";
      const after = wanted ? tasks.findIndex((t) => t.task.toLowerCase() === wanted) : -1;
      const stated = start >= 0 ? parseDate(row[start] ?? "", projectStart) : null;
      const finish = end >= 0 ? parseDate(row[end] ?? "", projectStart) : null;
      let days = duration >= 0 ? parseDuration(row[duration] ?? "") : null;
      if (days != null && header[duration] === "weeks") days *= 7;
      const previous = tasks[after];
      const from = previous
        ? addDays(previous.start, Math.max(previous.duration, 1))
        : (stated ?? (finish && days ? addDays(finish, 1 - days) : next));
      if (days == null) days = finish ? Math.max(1, Math.round((finish.getTime() - from.getTime()) / DAY) + 1) : 7;
      const percent = progress >= 0 ? parseFloat(row[progress] ?? "") : NaN;
      tasks.push({
        task: row[task]!,
        owner: owner >= 0 ? (row[owner] ?? "") : "",
        start: from,
        duration: days,
        progress: Number.isFinite(percent) ? Math.min(1, Math.max(0, percent / 100)) : 0,
        estimated: !stated && !finish && !previous,
        ...(previous ? { after } : {}),
        extra: Object.fromEntries(names.flatMap((name, c) => (used.has(c) || !name ? [] : [[name, row[c] ?? ""]]))),
      });
      next = addDays(from, Math.max(days, 1));
    }
    if (tasks.length) return tasks;
  }
  return [];
}

/** Charter milestones give a due day ("Day 15"); each phase runs from the previous one's due day. */
export function ganttTasksFromMilestones(
  milestones: { phase: string; targetDate: string }[],
  projectStart: Date = todayUtc(),
): GanttTask[] {
  let from = projectStart;
  return milestones.map((m) => {
    const due = parseDate(m.targetDate, projectStart) ?? addDays(from, 6);
    const duration = Math.max(1, Math.round((due.getTime() - from.getTime()) / DAY) + 1);
    const item = { task: m.phase, owner: "", start: from, duration, progress: 0, estimated: true };
    from = addDays(from, duration);
    return item;
  });
}

export async function buildGanttWorkbook(tasks: GanttTask[], title: string, options: GanttOptions = {}): Promise<ArrayBuffer> {
  const module = await import("exceljs");
  const ExcelJS = module.default ?? module;
  const book = new ExcelJS.Workbook();

  const extras = [...new Set(tasks.flatMap((t) => Object.keys(t.extra ?? {})))].slice(0, 8);
  const fixed = 6 + extras.length;
  const sheet = book.addWorksheet("Gantt", { views: [{ state: "frozen", xSplit: fixed, ySplit: 4 }] });

  const finishOf = (t: GanttTask) => addDays(t.start, Math.max(t.duration, 1) - 1);
  const first = new Date(Math.min(...tasks.map((t) => t.start.getTime())));
  const last = new Date(Math.max(...tasks.map((t) => finishOf(t).getTime())));
  const span = Math.round((last.getTime() - first.getTime()) / DAY) + 1;
  const view = options.view ?? (span <= 90 ? "day" : "week");
  const months = (last.getUTCFullYear() - first.getUTCFullYear()) * 12 + last.getUTCMonth() - first.getUTCMonth() + 1;
  // A few spare columns so a later date still shows after editing.
  const periods = Math.min(
    366,
    view === "month" ? months + 3 : view === "week" ? Math.ceil(span / 7) + 4 : span + 14,
  );
  const top = 5;
  const bottom = top + tasks.length - 1;

  sheet.getCell("A1").value = options.title ?? title;
  sheet.getCell("A1").font = { bold: true, size: 14 };
  sheet.getCell("A2").value =
    `Edit Start, Days or % Done and the bars update. One column = 1 ${view}. Days 0 = milestone.` +
    (tasks.some((t) => t.estimated) ? " Dates are estimates: please check them." : "");
  sheet.getRow(4).values = ["Task", "Owner", "Start", "Days", "End", "% Done", ...extras];
  [44, 18, 12, 7, 12, 8, ...extras.map(() => 16)].forEach((width, i) => (sheet.getColumn(i + 1).width = width));

  tasks.forEach((t, i) => {
    const r = top + i;
    sheet.getRow(r).values = [t.task, t.owner, t.start, t.duration];
    if (t.after != null) sheet.getCell(r, 3).value = { formula: `E${top + t.after}+1`, result: t.start };
    sheet.getCell(r, 3).numFmt = "dd-mmm-yy";
    sheet.getCell(r, 5).value = { formula: `C${r}+MAX(D${r},1)-1`, result: finishOf(t) };
    sheet.getCell(r, 5).numFmt = "dd-mmm-yy";
    sheet.getCell(r, 6).value = t.progress;
    sheet.getCell(r, 6).numFmt = "0%";
    extras.forEach((name, e) => (sheet.getCell(r, 7 + e).value = t.extra?.[name] ?? ""));
  });

  const firstColumn = sheet.getColumn(fixed + 1).letter;
  const periodEnd = (column: string) =>
    view === "month"
      ? `DATE(YEAR(${column}$4),MONTH(${column}$4)+1,1)-1`
      : `${column}$4+${view === "week" ? 6 : 0}`;
  const columnStart = (p: number) =>
    view === "month"
      ? new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + p, 1))
      : addDays(first, p * (view === "week" ? 7 : 1));
  const earliest = `MIN($C$${top}:$C$${bottom})`;

  for (let p = 0; p < periods; p++) {
    const column = fixed + 1 + p;
    const letter = sheet.getColumn(column).letter;
    const cell = sheet.getCell(4, column);
    const previous = p === 0 ? "" : sheet.getColumn(column - 1).letter;
    const formula =
      p === 0
        ? view === "month"
          ? `DATE(YEAR(${earliest}),MONTH(${earliest}),1)`
          : earliest
        : view === "month"
          ? `DATE(YEAR(${previous}4),MONTH(${previous}4)+1,1)`
          : `${previous}4+${view === "week" ? 7 : 1}`;
    cell.value = { formula, result: columnStart(p) };
    cell.numFmt = view === "month" ? "mmm-yy" : "dd-mmm";
    cell.alignment = { textRotation: 90, horizontal: "center" };
    sheet.getColumn(column).width = 3.2;

    const nextStart = columnStart(p + 1).getTime();
    tasks.forEach((t, i) => {
      const r = top + i;
      const here = t.start.getTime() >= columnStart(p).getTime() && t.start.getTime() < nextStart;
      sheet.getCell(r, column).value = {
        formula: `IF(AND($D${r}=0,$C${r}>=${letter}$4,$C${r}<=${periodEnd(letter)}),"◆","")`,
        result: t.duration === 0 && here ? "◆" : "",
      };
      sheet.getCell(r, column).alignment = { horizontal: "center" };
    });
  }
  sheet.getRow(4).height = 48;
  sheet.getRow(4).font = { bold: true };

  const lastColumn = sheet.getColumn(fixed + periods).letter;
  const fill = (code: string) => ({
    fill: { type: "pattern" as const, pattern: "solid" as const, bgColor: { argb: `FF${code}` } },
  });
  const perTask = new Map(
    Object.entries(options.taskColors ?? {}).map(([name, value]) => [name.toLowerCase(), hex(value)]),
  );
  tasks.forEach((t, i) => {
    const r = top + i;
    const color = perTask.get(t.task.toLowerCase()) ?? hex(options.color) ?? COLORS["blue"]!;
    const overlaps = `$D${r}>0,${firstColumn}$4<=$E${r},${periodEnd(firstColumn)}>=$C${r}`;
    sheet.addConditionalFormatting({
      ref: `${firstColumn}${r}:${lastColumn}${r}`,
      rules: [
        { type: "expression", priority: 2 * i + 1, formulae: [`AND(${overlaps},${firstColumn}$4<$C${r}+$D${r}*$F${r})`], style: fill(darker(color)) },
        { type: "expression", priority: 2 * i + 2, formulae: [`AND(${overlaps})`], style: fill(color) },
      ],
    });
  });
  for (let r = 4; r <= bottom; r++) {
    for (let c = 1; c <= fixed + periods; c++) {
      const edge = { style: "hair" as const, color: { argb: "FFBFBFBF" } };
      sheet.getCell(r, c).border = { top: edge, bottom: edge, left: edge, right: edge };
    }
  }
  sheet.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };

  return (await book.xlsx.writeBuffer()) as ArrayBuffer;
}

export async function downloadGantt(tasks: GanttTask[], title: string, options: GanttOptions = {}): Promise<void> {
  const data = await buildGanttWorkbook(tasks, title, options);
  const url = URL.createObjectURL(new Blob([data], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${(options.title ?? title).replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "gantt"}.xlsx`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
