/**
 * Turns the Markdown that DataSimplr produces (chat replies, briefs, operational
 * documents) into a real .docx, in the browser. The `docx` library is loaded only
 * when someone actually downloads.
 */
type Docx = typeof import("docx");

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|(\s*:?-{2,}:?\s*\|)+\s*$/;

function inline(d: Docx, text: string, bold = false) {
  return text
    .split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/g)
    .filter(Boolean)
    .map((part) => {
      if (part.startsWith("**") && part.endsWith("**")) return new d.TextRun({ text: part.slice(2, -2), bold: true });
      if (part.startsWith("`") && part.endsWith("`")) return new d.TextRun({ text: part.slice(1, -1), font: "Consolas", bold });
      if (part.length > 2 && part.startsWith("*") && part.endsWith("*")) return new d.TextRun({ text: part.slice(1, -1), italics: true, bold });
      return new d.TextRun({ text: part.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)").replace(/<br\s*\/?>/gi, " "), bold });
    });
}

const cells = (line: string) =>
  line.trim().slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));

export async function markdownToDocxBlob(markdown: string): Promise<Blob> {
  const d = await import("docx");
  const lines = markdown
    .replace(/<!--[\s\S]*?-->/g, "")
    // The "click the button below" hint belongs to the chat, not to the document.
    .replace(/^.*\bclick\b.*\bDownload (Word|Excel).*$/gim, "")
    .split(/\r?\n/);
  const body: (InstanceType<Docx["Paragraph"]> | InstanceType<Docx["Table"]>)[] = [];
  const headings = [d.HeadingLevel.HEADING_1, d.HeadingLevel.HEADING_2, d.HeadingLevel.HEADING_3, d.HeadingLevel.HEADING_4];
  let code = false;
  let list = 0;
  let inNumbered = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      code = !code;
      continue;
    }
    if (code) {
      body.push(new d.Paragraph({ children: [new d.TextRun({ text: line, font: "Consolas", size: 18 })] }));
      continue;
    }
    if (!line.trim() || /^\s*(-{3,}|\*{3,})\s*$/.test(line)) continue;

    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (numbered) {
      // Each separate numbered list starts again at 1.
      if (!inNumbered) list++;
      inNumbered = true;
      body.push(new d.Paragraph({ children: inline(d, numbered[1]!), numbering: { reference: "numbers", level: 0, instance: list } }));
      continue;
    }
    inNumbered = false;

    if (TABLE_ROW.test(line)) {
      const rows: string[][] = [];
      while (i < lines.length && TABLE_ROW.test(lines[i]!)) {
        if (!TABLE_RULE.test(lines[i]!)) rows.push(cells(lines[i]!));
        i++;
      }
      i--;
      if (!rows.length) continue;
      const width = Math.max(...rows.map((row) => row.length));
      body.push(
        new d.Table({
          width: { size: 100, type: d.WidthType.PERCENTAGE },
          columnWidths: Array.from({ length: width }, () => Math.floor(9000 / width)),
          rows: rows.map(
            (row, r) =>
              new d.TableRow({
                tableHeader: r === 0,
                children: Array.from(
                  { length: width },
                  (_, c) => new d.TableCell({ children: [new d.Paragraph({ children: inline(d, row[c] ?? "", r === 0) })] }),
                ),
              }),
          ),
        }),
        new d.Paragraph({}),
      );
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      body.push(new d.Paragraph({ children: inline(d, heading[2]!), heading: headings[Math.min(heading[1]!.length, 4) - 1]! }));
      continue;
    }
    const bullet = line.match(/^(\s*)[-*•]\s+(.*)$/);
    if (bullet) {
      body.push(new d.Paragraph({ children: inline(d, bullet[2]!), bullet: { level: Math.min(Math.floor(bullet[1]!.length / 2), 3) } }));
      continue;
    }
    body.push(new d.Paragraph({ children: inline(d, line.replace(/^\s*>\s?/, "")), spacing: { after: 120 } }));
  }

  const doc = new d.Document({
    numbering: {
      config: [
        {
          reference: "numbers",
          levels: [
            {
              level: 0,
              format: d.LevelFormat.DECIMAL,
              text: "%1.",
              alignment: d.AlignmentType.START,
              style: { paragraph: { indent: { left: 720, hanging: 360 } } },
            },
          ],
        },
      ],
    },
    sections: [{ children: body }],
  });
  return d.Packer.toBlob(doc);
}

export async function downloadDocx(markdown: string, baseName: string): Promise<void> {
  const blob = await markdownToDocxBlob(markdown);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${baseName.replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "document"}.docx`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
