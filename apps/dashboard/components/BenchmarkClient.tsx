"use client";

import { useRef, useState } from "react";
import { type ColumnDef } from "@tanstack/react-table";
import {
  BENCHMARK_MODELS,
  recommendId,
  type BenchmarkResult,
} from "@/lib/benchmark-data";
import { fmtUsd } from "@/lib/format";
import Section from "./Section";
import ProgressBar from "./ProgressBar";
import Badge from "./Badge";
import { DataTable } from "./DataTable";

type Prompt = { prompt: string; expected: string };
type Mode = "live" | null;

const TEMPLATE_CSV = "prompt,expected\n";

export default function BenchmarkClient() {
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  const [datasetLabel, setDatasetLabel] = useState("No dataset uploaded");
  const [selected, setSelected] = useState<string[]>([
    "gpt-4o",
    "claude-3-5-sonnet",
    "gpt-4o-mini",
    "claude-3-haiku",
  ]);
  const [apiKey, setApiKey] = useState("");

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState("");
  const [results, setResults] = useState<BenchmarkResult[] | null>(null);
  const [mode, setMode] = useState<Mode>(null);
  const [recommendedId, setRecommendedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  function parseDataset(text: string): Prompt[] {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) return [];
    const delim = lines[0].includes("\t")
      ? "\t"
      : lines[0].includes(";")
        ? ";"
        : ",";
    const headers = lines[0].split(delim).map((h) => h.trim().toLowerCase());
    const iPrompt = headers.findIndex((h) => h.includes("prompt"));
    const iExpected = headers.findIndex(
      (h) =>
        h.includes("expected") || h.includes("output") || h.includes("answer"),
    );
    if (iPrompt < 0 || iExpected < 0) return [];
    const out: Prompt[] = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(delim);
      const p = cols[iPrompt]?.trim();
      const e = cols[iExpected]?.trim();
      if (p && e) out.push({ prompt: p, expected: e });
    }
    return out;
  }

  async function handleFile(file: File) {
    setError(null);
    try {
      const text = await file.text();
      const parsed = parseDataset(text);
      if (parsed.length === 0)
        throw new Error("No valid prompt/expected rows found.");
      setPrompts(parsed);
      setDatasetLabel(`${file.name} (${parsed.length} prompts)`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed.");
    }
  }

  function toggleModel(id: string) {
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  // Runs the evaluation through this dashboard's gateway.
  // The progress bar animates during the (possibly long) request.
  async function runEval() {
    if (selected.length === 0 || prompts.length === 0 || !apiKey.trim() || running) return;
    setRunning(true);
    setProgress(0);
    setResults(null);
    setRecommendedId(null);
    setError(null);
    setMode(null);

    const total = prompts.length;
    const timer = setInterval(() => {
      setProgress((p) => Math.min(p + (92 - p) * 0.06 + 1.5, 93));
    }, 150);

    try {
      const res = await fetch("/api/benchmark/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          models: selected,
          prompts,
          apiKey: apiKey.trim(),
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as
          | { error?: string }
          | null;
        throw new Error(err?.error ?? "Evaluation failed");
      }
      const data = (await res.json()) as {
        mode: string;
        results: BenchmarkResult[];
      };
      if (data.mode !== "live") {
        throw new Error(
          "The gateway returned an invalid benchmark response.",
        );
      }
      setResults(data.results);
      setMode("live");
      setRecommendedId(recommendId(data.results));
      setStatus(`Evaluated ${total} prompts × ${selected.length} models`);
      setProgress(100);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Evaluation failed");
    } finally {
      clearInterval(timer);
      setRunning(false);
    }
  }

  const columns: ColumnDef<BenchmarkResult, unknown>[] = [
    {
      accessorKey: "label",
      header: "Model",
      cell: ({ row }) => (
        <div className="flex items-center gap-2">
          <span
            className="h-2.5 w-2.5 rounded-full"
            style={{ background: row.original.color }}
          />
          <span className="font-medium" style={{ color: "var(--fg)" }}>{row.original.label}</span>
        </div>
      ),
    },
    {
      accessorKey: "costPerRequest",
      header: "Cost / request",
      cell: ({ getValue }) => (
        <span className="mono tabular-nums" style={{ color: "var(--fg)" }}>
          ${getValue<number>().toFixed(4)}
        </span>
      ),
    },
    {
      id: "total",
      header: `Total cost (${prompts.length})`,
      cell: ({ row }) => (
        <span className="mono tabular-nums" style={{ color: "var(--fg-2)" }}>
          {fmtUsd(row.original.costPerRequest * prompts.length, 2)}
        </span>
      ),
    },
    {
      accessorKey: "accuracy",
      header: "Accuracy",
      cell: ({ getValue }) => (
        <span className="mono tabular-nums" style={{ color: "var(--fg)" }}>
          {(getValue<number>() * 100).toFixed(1)}%
        </span>
      ),
    },
    {
      accessorKey: "latencyMs",
      header: "Latency",
      cell: ({ getValue }) => (
        <span className="mono tabular-nums" style={{ color: "var(--fg-3)" }}>
          {getValue<number>()} ms
        </span>
      ),
    },
    {
      accessorKey: "quality",
      header: "Quality",
      cell: ({ getValue }) => (
        <span className="mono tabular-nums" style={{ color: "var(--fg)" }}>{getValue<number>().toFixed(1)}/10</span>
      ),
    },
    {
      id: "rec",
      header: "",
      cell: ({ row }) =>
        row.original.id === recommendedId ? (
          <Badge tone="emerald">Recommended</Badge>
        ) : null,
    },
  ];

  const recommendedLabel = results?.find((r) => r.id === recommendedId)?.label;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">Model Benchmarking (A/B)</h2>
        <p className="text-xs mono" style={{ color: "var(--fg-4)" }}>
          Compare model performance across providers before you commit
        </p>
      </div>

      {/* 1. Dataset */}
      <Section
        title="1 · Test dataset"
        description="Upload a CSV with prompt + expected output"
      >
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => fileRef.current?.click()}
            className="btn btn-violet btn-sm"
          >
            Upload dataset (CSV)
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f);
              e.target.value = "";
            }}
          />
          <span className="text-xs mono" style={{ color: "var(--fg-3)" }}>{datasetLabel}</span>
          <a
            href={`data:text/csv;charset=utf-8,${encodeURIComponent(TEMPLATE_CSV)}`}
            download="benchmark-template.csv"
            className="ml-auto text-xs mono font-medium hover:underline"
            style={{ color: "var(--violet)" }}
          >
            Download CSV template
          </a>
        </div>
        {error && <p className="mt-2 text-xs mono" style={{ color: "var(--red)" }}>{error}</p>}
      </Section>

      {/* 2. Model selection */}
      <Section
        title="2 · Models to compare"
        description="Select two or more models"
      >
        <div className="flex flex-wrap gap-2">
          {BENCHMARK_MODELS.map((m) => {
            const on = selected.includes(m.id);
            return (
              <button
                key={m.id}
                onClick={() => toggleModel(m.id)}
                className="flex items-center gap-2 rounded-full px-3 py-1.5 text-sm font-medium transition mono"
                style={{
                  background: on ? "var(--violet-glow)" : "var(--bg-2)",
                  color: on ? "var(--fg)" : "var(--fg-3)",
                  border: `1px solid ${on ? "var(--violet)" : "var(--line-soft)"}`,
                }}
              >
                <span
                  className="h-2.5 w-2.5 rounded-full"
                  style={{ background: m.color }}
                />
                {m.label}
              </button>
            );
          })}
        </div>
      </Section>

      {/* 3. Gateway settings + run */}
      <Section
        title="3 · Run evaluation"
        description="Runs through this dashboard’s gateway using your Tokenistt API key."
      >
        <div className="mb-4 max-w-md">
          <label className="text-xs mono" style={{ color: "var(--fg-4)" }}>
            Tokenistt API key
            <input
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              type="password"
              autoComplete="off"
              placeholder="tktt_live_…"
              className="mt-1 w-full rounded-md px-2 py-1.5 text-sm mono"
              style={{
                background: "var(--bg-3)",
                color: "var(--fg)",
                border: "1px solid var(--line)",
              }}
            />
          </label>
        </div>

        <button
          onClick={runEval}
          disabled={selected.length === 0 || prompts.length === 0 || !apiKey.trim() || running}
          className="btn btn-violet btn-sm disabled:opacity-60"
        >
          {running ? "Running…" : "Run evaluation"}
        </button>

        {(running || progress > 0) && (
          <div className="mt-4 max-w-xl">
            <ProgressBar valuePct={progress} tone={running ? "brand" : "emerald"} />
            <p className="mt-1 text-xs mono" style={{ color: "var(--fg-3)" }}>{status}</p>
          </div>
        )}
      </Section>

      {/* 4. Results */}
      {results && (
        <Section
          title="4 · Results"
          description="Cost, accuracy, latency, quality"
        >
          <div
            className="card p-3 mb-3 text-sm"
            style={{
              background: "oklch(0.760 0.150 155 / 0.12)",
              borderColor: "var(--green)",
              color: "var(--green)",
            }}
          >
            Recommended model <strong>{recommendedLabel}</strong>
          </div>
          <DataTable columns={columns} data={results} />
        </Section>
      )}
    </div>
  );
}
