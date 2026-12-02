"use client";

import { useEffect, useState } from "react";

interface ListRow {
  key: string;
  name: string;
  url: string;
  clicks: number;
}

function toText(rows: ListRow[]): string {
  return rows.map((row) => `${row.key} | ${row.name} | ${row.url}`).join("\n");
}

function fromText(text: string) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const [key = "", name = "", ...rest] = line.split("|");
      return { key: key.trim(), name: name.trim(), url: rest.join("|").trim() };
    });
}

export default function ListsPage() {
  const [rows, setRows] = useState<ListRow[]>([]);
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(
    null
  );

  async function fetchLists(): Promise<ListRow[] | null> {
    const response = await fetch("/api/lists");
    const json = await response.json();
    return json.success ? json.data : null;
  }

  async function load() {
    const data = await fetchLists();
    if (data) {
      setRows(data);
      setText(toText(data));
    }
    setLoading(false);
  }

  useEffect(() => {
    let cancelled = false;
    fetchLists().then((data) => {
      if (cancelled) return;
      if (data) {
        setRows(data);
        setText(toText(data));
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function save() {
    setSaving(true);
    setMessage(null);
    const response = await fetch("/api/lists", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lists: fromText(text) }),
    });
    const json = await response.json();
    setSaving(false);
    if (json.success) {
      setMessage({ ok: true, text: `${json.data.saved} lists saved` });
      await load();
    } else {
      setMessage({ ok: false, text: json.error ?? "Could not save" });
    }
  }

  if (loading) {
    return <div className="panel rounded p-8 h-64" />;
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-foreground">Lists</h1>
        <p className="mt-1 text-sm text-muted">
          One line per list: key | name | link. The key is a hashtag to put in
          the reel caption (#ugg), or a reel link for a reel already published.
          The name replaces {"{list}"} in the messages. A reel with no known
          key gets the campaign&apos;s own link.
        </p>
      </div>

      <section className="panel rounded p-4 sm:p-6 space-y-3">
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={18}
          spellCheck={false}
          className="w-full rounded border border-border bg-surface p-3 font-mono text-xs text-foreground"
          placeholder="#ugg | the five sheepskin boots to buy instead of UGG | https://..."
        />
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={save}
            disabled={saving}
            className="rounded border border-border bg-surface px-4 py-2 text-sm font-semibold text-foreground transition hover:border-border-hover disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save"}
          </button>
          {message && (
            <p
              className={`whitespace-pre-line text-sm ${
                message.ok ? "text-muted" : "text-error"
              }`}
            >
              {message.text}
            </p>
          )}
        </div>
      </section>

      <section className="panel rounded p-4 sm:p-6">
        <h2 className="text-base font-semibold text-foreground">
          Clicks per list
        </h2>
        <div className="mt-4 space-y-1">
          {rows.length === 0 && (
            <p className="py-5 text-center text-sm text-muted">No list yet</p>
          )}
          {[...rows]
            .sort((a, b) => b.clicks - a.clicks)
            .map((row) => (
              <div
                key={row.key}
                className="flex items-center justify-between gap-3 border-b border-border py-2 text-sm"
              >
                <span className="min-w-0 flex-1 truncate text-foreground">
                  <span className="font-mono text-muted">{row.key}</span>{" "}
                  {row.name}
                </span>
                <span className="shrink-0 font-semibold text-foreground">
                  {row.clicks}
                </span>
              </div>
            ))}
        </div>
      </section>
    </div>
  );
}
