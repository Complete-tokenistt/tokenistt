
"use client";

import { useEffect, useState } from "react";
import Badge from "@/components/Badge";
import Section from "@/components/Section";
import { SimpleTable, fmtTime } from "@/components/SimpleTable";
import { StateNote, gatewayFetch } from "@/lib/useGateway";
import styles from "./journey.module.css";

type Summary = {
  visitors: number;
  leads: number;
  customers: number;
  chat_cost: number;
  classifier_cost: number;
  cost_per_lead: number | null;
  cost_per_customer: number | null;
  waste_share: number | null;
  unpriced: number;
  includes_simulated: boolean;
};
type Topic = { topic: string; conversations: number; cost: number; leads: number; customers: number; unpriced: number };
type Person = { id: string; visitors: number; cost: number; unpriced: number; first_seen: string };
type Event = { event_id: string; at: string; kind: "call" | "lead" | "customer"; visitor: string | null; detail: string; cost: number | null; unpriced: boolean };
type Report<T> = { data: T };
type Result<T> = { data?: T; error?: string; updatedAt?: string };

const PAGE_SIZE = 25;
const REFRESH_MS = 3000;
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const money = (cost: number | null) => cost === null ? "n/a" : usd.format(cost);
const share = (value: number | null) => value === null ? "n/a" : percent.format(value);
const conversion = (count: number, total: number) => `${share(count / total)} (${count}/${total})`;

function useReport<T>(path: string | null, revision: number): Result<T> {
  const [result, setResult] = useState<Result<T> & { path: string }>({ path: "" });
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let pending = false;

    async function refresh() {
      if (!path || pending || document.hidden || controller.signal.aborted) return;
      pending = true;
      try {
        const { data } = await gatewayFetch<Report<T>>(path, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setResult({ path, data, updatedAt: new Date().toISOString() });
      } catch (error) {
        if (!controller.signal.aborted) setResult(previous => ({
          ...(previous.path === path ? previous : { path }),
          error: error instanceof Error ? error.message : "Could not refresh report",
        }));
      } finally {
        pending = false;
        if (!controller.signal.aborted && !document.hidden) timer = window.setTimeout(refresh, REFRESH_MS);
      }
    }

    function onVisibilityChange() {
      window.clearTimeout(timer);
      if (!document.hidden) void refresh();
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [path, revision]);
  return path === result.path ? result : {};
}

function Paging({ offset, length, setOffset }: { offset: number; length: number; setOffset: (value: number) => void }) {
  return <div className={styles.actions}>
    <button className="btn" disabled={offset === 0} onClick={() => setOffset(offset - PAGE_SIZE)}>Previous</button>
    <button className="btn" disabled={length < PAGE_SIZE} onClick={() => setOffset(offset + PAGE_SIZE)}>Next</button>
  </div>;
}

export default function CustomerEconomicsPage() {
  const [liveOnly, setLiveOnly] = useState(false);
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [timelineOffset, setTimelineOffset] = useState(0);
  const [person, setPerson] = useState<string | null>(null);
  const query = `live_only=${liveOnly}`;
  const summary = useReport<Summary>(`journey/summary?${query}`, revision);
  const topics = useReport<Topic[]>(`journey/topics?${query}`, revision);
  const people = useReport<Person[]>(`journey/people?${query}&limit=${PAGE_SIZE}&offset=${offset}`, revision);
  const timeline = useReport<Event[]>(person ? `journey/people/${encodeURIComponent(person)}?${query}&limit=${PAGE_SIZE}&offset=${timelineOffset}` : null, revision);
  const totals = summary.data;

  return <>
    <Section title="Conversion funnel"
      description="Visitors whose first tagged chat was in the last 30 days, with their latest linked outcomes."
      action={<div className={styles.actions}>
        <label><input type="checkbox" checked={liveOnly} onChange={e => {
          setLiveOnly(e.target.checked);
          setOffset(0);
          setPerson(null);
        }} /> Live traffic only</label>
        <button className="btn" onClick={() => setRevision(value => value + 1)}>Refresh</button>
      </div>}>
      <StateNote loading={!totals && !summary.error} error={summary.error ?? null} />
      {summary.updatedAt && <p className={styles.note}>
        {summary.error ? "Last successful update" : "Auto-refresh every 3 seconds · Last updated"}{" "}
        <time dateTime={summary.updatedAt}>{new Date(summary.updatedAt).toLocaleTimeString()}</time>
      </p>}
      {totals && <>
        <div className={styles.flags}>
          {totals.includes_simulated && <Badge tone="warning">Includes simulated traffic</Badge>}
          {totals.unpriced > 0 && <Badge tone="warning">{totals.unpriced} unpriced calls excluded from dollar totals</Badge>}
        </div>
        <ol className={styles.funnel}>
          {[
            { label: "Visitors", count: totals.visitors, cost: totals.chat_cost, metric: "Total chat AI cost" },
            { label: "Leads", count: totals.leads, cost: totals.cost_per_lead, metric: "Cost per lead" },
            { label: "Customers", count: totals.customers, cost: totals.cost_per_customer, metric: "Cost per customer" },
          ].map(stage => <li key={stage.label}>
            <div>{stage.label}</div>
            <strong className="mono">{stage.count.toLocaleString()}</strong>
            <span>{stage.metric} <b className="mono">{money(stage.cost)}</b></span>
          </li>)}
        </ol>
        <div className={styles.actions}>
          <span>Spend on visitors who never became leads <b className="mono">{share(totals.waste_share)}</b></span>
          <span>Topic classifier overhead <b className="mono">{money(totals.classifier_cost)}</b></span>
        </div>
        <p className={styles.note}>Cost per outcome divides total cohort chat cost, including spend on visitors who never converted, by unique leads or customers. Costs cover gateway model calls.</p>
      </>}
    </Section>

    <Section title="Conversation topics"
      description="Each conversation uses its latest label. Conversion rates show correlation with topic.">
      <StateNote loading={!topics.data && !topics.error} error={topics.error ?? null} />
      {topics.data && <SimpleTable rows={topics.data} rowKey={r => r.topic} empty="No tagged conversations in this cohort." columns={[
        { header: "Topic", cell: r => r.topic.replaceAll("_", " ") },
        { header: "Conversations", cell: r => r.conversations },
        { header: "Chat cost", cell: r => <>{money(r.cost)}{r.unpriced > 0 && <small> ({r.unpriced} unpriced)</small>}</> },
        { header: "Reached lead", cell: r => conversion(r.leads, r.conversations) },
        { header: "Reached customer", cell: r => conversion(r.customers, r.conversations) },
      ]} />}
    </Section>

    <Section title="People" description="Direct cost sums model calls across a person's linked visitor IDs, including classifier calls.">
      <StateNote loading={!people.data && !people.error} error={people.error ?? null} />
      {people.data && <>
        <SimpleTable rows={people.data} rowKey={r => r.id} empty="No people on this page." columns={[
          { header: "Identity", cell: r => <button className="btn mono" onClick={() => { setPerson(r.id); setTimelineOffset(0); }}>{r.id}</button> },
          { header: "Visitor IDs", cell: r => r.visitors },
          { header: "First call", cell: r => fmtTime(r.first_seen) },
          { header: "Direct cost", cell: r => money(r.cost) },
          { header: "Unpriced calls", cell: r => r.unpriced },
        ]} />
        <Paging offset={offset} length={people.data.length} setOffset={setOffset} />
      </>}
    </Section>

    {person && <Section title="Person timeline" description={person}
      action={<button className="btn" onClick={() => setPerson(null)}>Close timeline</button>}>
      <StateNote loading={!timeline.data && !timeline.error} error={timeline.error ?? null} />
      {timeline.data && <>
        <SimpleTable rows={timeline.data} rowKey={r => r.event_id} empty="No events on this page." columns={[
          { header: "When", cell: r => fmtTime(r.at) },
          { header: "Event", cell: r => r.kind },
          { header: "Visitor", cell: r => r.visitor ?? "n/a" },
          { header: "Details", cell: r => r.detail },
          { header: "Cost", cell: r => r.unpriced ? "Unpriced" : money(r.cost) },
        ]} />
        <Paging offset={timelineOffset} length={timeline.data.length} setOffset={setTimelineOffset} />
      </>}
    </Section>}
  </>;
}
