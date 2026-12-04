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
};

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
  return Math.max(1, Math.round(+match[1]! * (unit === "month" ? 30 : unit ? 7 : 1)));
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

    const tasks: GanttTask[] = [];
    let next = projectStart;
    for (let r = i + 2; r < lines.length && lines[r]!.trim().startsWith("|"); r++) {
      const row = cells(lines[r]!);
      if (!row[task]) continue;
      const stated = start >= 0 ? parseDate(row[start] ?? "", projectStart) : null;
      const finish = end >= 0 ? parseDate(row[end] ?? "", projectStart) : null;
      let days = duration >= 0 ? parseDuration(row[duration] ?? "") : null;
      if (days != null && header[duration] === "weeks") days *= 7;
      const from = stated ?? (finish && days ? addDays(finish, 1 - days) : next);
      if (days == null) days = finish ? Math.max(1, Math.round((finish.getTime() - from.getTime()) / DAY) + 1) : 7;
      const percent = progress >= 0 ? parseFloat(row[progress] ?? "") : NaN;
      tasks.push({
        task: row[task]!,
        owner: owner >= 0 ? (row[owner] ?? "") : "",
        start: from,
        duration: days,
        progress: Number.isFinite(percent) ? Math.min(1, Math.max(0, percent / 100)) : 0,
        estimated: !stated && !finish,
      });
      next = addDays(from, days);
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

export async function buildGanttWorkbook(tasks: GanttTask[], title: string): Promise<ArrayBuffer> {
  const module = await import("exceljs");
  const ExcelJS = module.default ?? module;
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Gantt", { views: [{ state: "frozen", xSplit: 6, ySplit: 4 }] });

  const first = Math.min(...tasks.map((t) => t.start.getTime()));
  const last = Math.max(...tasks.map((t) => addDays(t.start, t.duration - 1).getTime()));
  const span = Math.round((last - first) / DAY) + 1;
  const step = span <= 90 ? 1 : 7;
  // A few spare columns so a later date still shows after editing.
  const periods = Math.min(260, Math.ceil(span / step) + (step === 1 ? 14 : 4));
  const top = 5;
  const bottom = top + tasks.length - 1;

  sheet.getCell("A1").value = title;
  sheet.getCell("A1").font = { bold: true, size: 14 };
  sheet.getCell("A2").value =
    `Edit Start, Days or % Done and the bars update. One column = ${step === 1 ? "1 day" : "1 week"}.` +
    (tasks.some((t) => t.estimated) ? " Dates are estimates: please check them." : "");
  sheet.getRow(4).values = ["Task", "Owner", "Start", "Days", "End", "% Done"];
  [44, 18, 12, 7, 12, 8].forEach((width, i) => (sheet.getColumn(i + 1).width = width));

  tasks.forEach((t, i) => {
    const r = top + i;
    sheet.getRow(r).values = [t.task, t.owner, t.start, t.duration];
    sheet.getCell(r, 3).numFmt = "dd-mmm-yy";
    sheet.getCell(r, 5).value = { formula: `C${r}+D${r}-1`, result: addDays(t.start, t.duration - 1) };
    sheet.getCell(r, 5).numFmt = "dd-mmm-yy";
    sheet.getCell(r, 6).value = t.progress;
    sheet.getCell(r, 6).numFmt = "0%";
  });

  for (let p = 0; p < periods; p++) {
    const column = 7 + p;
    const cell = sheet.getCell(4, column);
    const result = new Date(first + p * step * DAY);
    cell.value =
      p === 0
        ? { formula: `MIN($C$${top}:$C$${bottom})`, result }
        : { formula: `${sheet.getColumn(column - 1).letter}4+${step}`, result };
    cell.numFmt = "dd-mmm";
    cell.alignment = { textRotation: 90, horizontal: "center" };
    sheet.getColumn(column).width = 3.2;
  }
  sheet.getRow(4).height = 48;
  sheet.getRow(4).font = { bold: true };

  const lastColumn = sheet.getColumn(6 + periods).letter;
  const overlaps = `G$4<=$E${top},G$4+${step - 1}>=$C${top}`;
  const fill = (argb: string) => ({ fill: { type: "pattern" as const, pattern: "solid" as const, bgColor: { argb } } });
  sheet.addConditionalFormatting({
    ref: `G${top}:${lastColumn}${bottom}`,
    rules: [
      { type: "expression", priority: 1, formulae: [`AND(${overlaps},G$4<$C${top}+$D${top}*$F${top})`], style: fill("FF1E4E8C") },
      { type: "expression", priority: 2, formulae: [`AND(${overlaps})`], style: fill("FF5B9BD5") },
    ],
  });
  for (let r = 4; r <= bottom; r++) {
    for (let c = 1; c <= 6 + periods; c++) {
      const edge = { style: "hair" as const, color: { argb: "FFBFBFBF" } };
      sheet.getCell(r, c).border = { top: edge, bottom: edge, left: edge, right: edge };
    }
  }
  sheet.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };

  return (await book.xlsx.writeBuffer()) as ArrayBuffer;
}

export async function downloadGantt(tasks: GanttTask[], title: string): Promise<void> {
  const data = await buildGanttWorkbook(tasks, title);
  const url = URL.createObjectURL(new Blob([data], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${title.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "gantt"}.xlsx`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
