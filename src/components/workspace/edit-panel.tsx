import { useMemo, useState } from "react";
import * as XLSX from "xlsx";
import { Button } from "@/components/ui/button";
import { tableToCsv, type Table } from "@/lib/analysis";
import { applyEdits, type EditOp } from "@/lib/table-edits";

export type EditTarget = {
  name: string;
  table: Table;
  /** Saved datasets get a new version; uploaded files are saved as a new dataset. */
  kind: "saved" | "upload";
  save: (table: Table, summary: string) => Promise<{ undo?: () => Promise<void> }>;
  /** Keeps the edited copy in the chat for an uploaded file. */
  replace?: (table: Table) => void;
};

function download(table: Table, name: string, type: "csv" | "xlsx") {
  const base = `${name.replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|]+/g, "-") || "data"}-edited`;
  if (type === "xlsx") {
    // Plain numbers become numbers in Excel; codes with leading zeros stay text.
    const rows = table.rows.map((r) => r.map((v) => (/^-?([1-9]\d{0,14}|0)(\.\d+)?$/.test(v) ? Number(v) : v)));
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([table.columns, ...rows]), "Data");
    XLSX.writeFile(book, `${base}.xlsx`);
    return;
  }
  const url = URL.createObjectURL(new Blob([tableToCsv(table, Number.POSITIVE_INFINITY)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${base}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Applying reloads the dataset, which remounts the panel; this keeps its Undo.
const applied = new Map<string, { source: Table; undo: () => Promise<void> }>();

/** Preview of the edits chat proposed. Nothing changes until Apply is clicked. */
export function EditPanel({ ops, target, messageId }: { ops: EditOp[]; target: EditTarget; messageId: string }) {
  const storageKey = `ds_edit_applied_${messageId}`;
  // The table as it was when the preview was shown, so applying cannot run twice.
  const [source] = useState(() => applied.get(messageId)?.source ?? target.table);
  const [done, setDone] = useState(() => typeof window !== "undefined" && localStorage.getItem(storageKey) === "1");
  const [undo, setUndo] = useState<(() => Promise<void>) | null>(() => applied.get(messageId)?.undo ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const preview = useMemo(() => {
    try {
      return { result: applyEdits(source, ops), problem: null };
    } catch (e) {
      return { result: null, problem: e instanceof Error ? e.message : "Could not prepare that edit." };
    }
  }, [source, ops]);

  if (done && !undo) return <p className="mt-3 text-xs text-muted-foreground">These edits were already applied.</p>;
  if (!preview.result) return <p className="mt-3 text-xs text-destructive">This edit can't be run: {preview.problem}</p>;
  const { table, steps } = preview.result;
  const summary = steps.map((s) => s.label).join("; ");

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work. Nothing was changed.");
    } finally {
      setBusy(false);
    }
  };

  const markApplied = (revertWork: () => Promise<void>) => {
    applied.set(messageId, { source, undo: revertWork });
    localStorage.setItem(storageKey, "1");
    setUndo(() => revertWork);
    setDone(true);
  };

  const apply = () =>
    run(async () => {
      if (target.kind === "upload") {
        target.replace?.(table);
        markApplied(async () => undefined);
        return;
      }
      const saved = await target.save(table, summary);
      markApplied(saved.undo ?? (async () => undefined));
    });

  const revert = () =>
    run(async () => {
      await undo?.();
      applied.delete(messageId);
      localStorage.removeItem(storageKey);
      setUndo(null);
      setDone(false);
    });

  const shown = table.rows.slice(0, 5);
  return (
    <div className="mt-3 space-y-2 rounded-xl border border-primary/40 bg-primary/5 p-3 text-xs" data-testid="edit-panel">
      <p className="font-semibold">{done ? "Applied" : "Proposed changes (not applied yet)"} · {target.name}</p>
      <ul className="list-disc pl-4">
        {steps.map((s, i) => (
          <li key={i}>
            {s.label}: {s.cellsChanged.toLocaleString()} cells changed, {s.rowsRemoved.toLocaleString()} rows removed
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground">
        Rows {source.rows.length.toLocaleString()} → {table.rows.length.toLocaleString()} · Columns {source.columns.length} → {table.columns.length}. First rows after the change:
      </p>
      <div className="max-h-44 overflow-auto rounded-lg border border-border bg-card">
        <table className="w-full">
          <thead>
            <tr>{table.columns.map((c) => <th key={c} className="whitespace-nowrap px-2 py-1 text-left">{c}</th>)}</tr>
          </thead>
          <tbody>
            {shown.map((row, r) => (
              <tr key={r}>{table.columns.map((c, i) => <td key={c} className="whitespace-nowrap px-2 py-0.5">{row[i]}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap gap-2">
        {done ? (
          <>
            {target.kind === "saved" && <Button size="sm" variant="outline" disabled={busy} onClick={revert}>Undo</Button>}
            <Button size="sm" variant="outline" onClick={() => download(table, target.name, "xlsx")}>Download Excel</Button>
            <Button size="sm" variant="outline" onClick={() => download(table, target.name, "csv")}>Download CSV</Button>
          </>
        ) : (
          <>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void apply()}
            >
              {busy ? "Saving…" : target.kind === "saved" ? "Apply as new version" : "Apply to this file"}
            </Button>
          </>
        )}
        {done && target.kind === "upload" && (
          <Button size="sm" disabled={busy} onClick={() => run(async () => void (await target.save(table, summary)))}>
            Save to My Datasets
          </Button>
        )}
      </div>
      {target.kind === "saved" && !done && <p className="text-muted-foreground">Your original file is not changed.</p>}
      {error && <p className="text-destructive">{error}</p>}
    </div>
  );
}
