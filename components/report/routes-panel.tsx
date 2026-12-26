"use client";

import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, ButtonLink } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { IconDownload } from "@/components/ui/icons";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton, SkeletonText } from "@/components/ui/skeleton";
import type { BenchRun } from "@/lib/bench/types";
import { cn } from "@/lib/client/cn";
import { downloadJson, learnInBrowser } from "@/lib/client/report";
import { useStoredState } from "@/lib/client/storage";
import type { KindReport, LearnResult } from "@/lib/routes/learn";
import { formatTarget } from "@/lib/routes/targets";
import type { Prefer } from "@/lib/routes/types";
import type { ArmInfo } from "./arms";
import { ms, pct, usd } from "./format";
import { bestText, foldKinds, goalRule, holdsPrompts, NPX, ownTasksFix, routesFileName, routesVerdict, whyNot } from "./routes-copy";
import { ArmLabel, MethodLink, Panel, useReportCtx, Val } from "./section";

const TITLE = "Put this result to work";

const PREFER_KEY = "tejrouter:report-prefer:v1";
const PREFER: { value: Prefer; label: string }[] = [
  { value: "cost", label: "Cost" },
  { value: "speed", label: "Speed" },
  { value: "accuracy", label: "Accuracy" },
];
const isPrefer = (v: unknown): v is Prefer => PREFER.some((p) => p.value === v);

/** `unexpected`: a fault of ours, so running anything again would not help. */
type Learned = { run: BenchRun; prefer: Prefer } & ({ result: LearnResult } | { error: string; unexpected: boolean });

/** Routes learned from the run. The previous ones stay while a new preference is worked out. */
function useRoutes(run: BenchRun, prefer: Prefer): { learned: Learned | null; busy: boolean } {
  const [learned, setLearned] = useState<Learned | null>(null);
  useEffect(() => {
    let current = true;
    learnInBrowser(run, prefer).then(
      (result) => current && setLearned({ run, prefer, result }),
      (e: unknown) => {
        if (!current) return;
        const message = e instanceof Error ? e.message : String(e);
        const expected = e instanceof Error && e.name === "LearnError";
        setLearned({ run, prefer, error: expected ? whyNot(message) : `The routes could not be worked out (${message}). Reload the page to try again.`, unexpected: !expected });
      },
    );
    return () => {
      current = false;
    };
  }, [run, prefer]);
  return { learned: learned?.run === run ? learned : null, busy: learned?.prefer !== prefer };
}

/** From the result to something that runs: which router or model gets which kind of task, as a file `tejrouter serve` follows. */
export function RoutesPanel() {
  const { run, arm } = useReportCtx();
  const [prefer, setPrefer] = useStoredState<Prefer>(PREFER_KEY, "cost", isPrefer);
  const { learned, busy } = useRoutes(run, prefer);
  const armByTarget = useMemo(() => new Map(run.arms.map((a) => [formatTarget(a), a.id])), [run]);
  const armFor = (to: string) => arm(armByTarget.get(to) ?? to);

  if (!learned) {
    return (
      <Panel id="routes" title={TITLE}>
        <div role="status" aria-label="Working out the routes">
          <SkeletonText lines={2} className="max-w-3xl" />
          <Skeleton className="mt-6 h-32 w-full" />
        </div>
      </Panel>
    );
  }
  if ("error" in learned) {
    const fix = learned.unexpected ? null : ownTasksFix(run);
    return (
      <Panel id="routes" title={TITLE} takeaway={learned.error}>
        {fix ? (
          <>
            <p className="max-w-3xl text-sm text-fg-muted">{fix.text}</p>
            <Command>{fix.command}</Command>
          </>
        ) : (
          <ButtonLink href="/benchmarks" size="sm">
            Run a new benchmark
          </ButtonLink>
        )}
      </Panel>
    );
  }

  const { result } = learned;
  const { routes, report } = result;
  const { lead, detail } = routesVerdict(result);
  const file = routesFileName(result);
  return (
    <Panel
      id="routes"
      title={TITLE}
      takeaway={<span className="[overflow-wrap:anywhere] text-fg">{lead}</span>}
      actions={
        <>
          <span aria-hidden="true" className="text-[13px] text-fg-muted">
            Prefer
          </span>
          <Segmented label="What to prefer" value={prefer} onChange={setPrefer} options={PREFER.map((p) => ({ ...p, title: goalRule(p.value, report.maxLoss) }))} />
        </>
      }
    >
      <div className={cn("transition-opacity duration-200", busy && "opacity-60")} aria-busy={busy || undefined}>
        {detail ? <p className="mb-2 max-w-3xl [overflow-wrap:anywhere] text-[15px] text-fg-muted">{detail}</p> : null}
        <p className="max-w-3xl text-[13px] text-fg-muted">{goalRule(report.prefer, report.maxLoss)}</p>
        {report.strategy === "by-kind" ? <Kinds kinds={report.kinds} prefer={report.prefer} byDefault={routes.default.to} armFor={armFor} /> : null}
        {report.notes.length ? (
          <ul className={cn("mt-5 max-w-3xl space-y-1 [overflow-wrap:anywhere] text-[13px] text-fg-muted", report.notes.length > 1 && "list-disc pl-5")}>
            {report.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        ) : null}
        <p className="mt-4">
          <MethodLink heading="30. Learned routes" />
        </p>
        <ol className="mt-6 space-y-4 border-t border-border pt-5 text-sm text-fg-muted">
          <Step n={1} tall>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Button size="sm" variant="primary" leftIcon={<IconDownload size={14} />} disabled={busy} onClick={() => downloadJson(file, routes)}>
                Download routes
              </Button>
              <span>
                Saves <Code>{file}</Code>.{holdsPrompts(result, run.tasks) ? " It holds words from your prompts, which is how it recognises each kind." : ""}
              </span>
            </div>
          </Step>
          <Step n={2}>
            <p>Start the endpoint in the folder you saved it to. Router keys are read from .env.local there or from your environment.</p>
            <Command>{`${NPX} serve --routes ${file}`}</Command>
          </Step>
          <Step n={3}>
            <p>
              Point any OpenAI-compatible app at <Code>http://localhost:4141/v1</Code> with the model <Code>tejrouter/auto</Code>.
            </p>
          </Step>
        </ol>
      </div>
    </Panel>
  );
}

/** `tall`: the step starts with a button, which is higher than a line of text. */
function Step({ n, tall, children }: { n: number; tall?: boolean; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span aria-hidden="true" className={cn("num", tall && "leading-8")}>
        {n}.
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <code className="font-mono text-[13px] text-fg [overflow-wrap:anywhere]">{children}</code>;
}

function Command({ children }: { children: string }) {
  return (
    <div className="mt-2 flex items-start gap-2 rounded-lg bg-surface-2 py-1.5 pr-1.5 pl-3">
      <code className="min-w-0 flex-1 py-1.5 font-mono text-[13px] leading-5 text-fg [overflow-wrap:anywhere]">{children}</code>
      <CopyButton text={children} label="Copy command" toastTitle="Command copied" iconOnly />
    </div>
  );
}

/** Lets a name such as "customer_support_emails" break after an underscore, where a browser would not. */
const breakable = (name: string) =>
  name.split(/(?<=_)/).map((part, i) => (
    <Fragment key={i}>
      {part}
      <wbr />
    </Fragment>
  ));

/** `byDefault`: where the kinds without a route of their own go. */
function Kinds({ kinds, prefer, byDefault, armFor }: { kinds: KindReport[]; prefer: Prefer; byDefault: string; armFor: (to: string) => ArmInfo }) {
  const [showAll, setShowAll] = useState(false);
  const short = foldKinds(kinds);
  const { shown, others } = showAll ? { shown: kinds, others: null } : short;
  const sendTo = (k: { to: string; routed: boolean }) => (
    <>
      <ArmLabel arm={armFor(k.to)} className="max-w-full text-balance text-fg" truncate={false} />
      {k.routed ? null : <span className="block pl-4 text-[13px] text-fg-muted">Default route</span>}
    </>
  );
  const sendOthers = sendTo({ to: byDefault, routed: false });
  const whyOthers = "Too little data on each to choose a route";
  const cost = (k: KindReport) => <Val v={k.evidence.costUsd} fmt={usd} reason="no cost was reported" />;
  const time = (k: KindReport) => <Val v={k.evidence.latencyMs} fmt={ms} reason="no time was recorded" />;
  const bySpeed = prefer === "speed";
  return (
    <>
      <table className="mt-5 hidden w-full text-left text-sm md:table">
        <caption className="sr-only">Where each kind of task goes, and what the most accurate router or model gets on it</caption>
        <thead className="align-bottom text-[13px] text-fg-muted xl:whitespace-nowrap">
          <tr className="border-b border-border">
            <th scope="col" className="py-2 pr-4 font-medium">
              Kind of task
            </th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">
              Tasks
            </th>
            <th scope="col" className="py-2 pr-4 font-medium">
              Send to
            </th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">
              Accuracy
            </th>
            {bySpeed ? (
              <th scope="col" className="py-2 pr-4 text-right font-medium">
                Typical time
              </th>
            ) : null}
            <th scope="col" className="py-2 pr-6 text-right font-medium">
              Cost per answer
            </th>
            <th scope="col" className="w-36 py-2 font-medium xl:w-48">
              Most accurate
            </th>
          </tr>
        </thead>
        <tbody>
          {shown.map((k) => {
            const best = bestText(k, prefer);
            return (
              <tr key={k.kind} className="border-b border-border last:border-b-0">
                <th scope="row" className="max-w-[14rem] min-w-32 py-2.5 pr-4 font-medium [overflow-wrap:anywhere] text-fg">
                  {breakable(k.kind)}
                </th>
                <td className="num py-2.5 pr-4 text-right text-fg-muted">{k.tasks}</td>
                <td className="min-w-40 py-2.5 pr-4 [overflow-wrap:anywhere]">{sendTo(k)}</td>
                <td className="num py-2.5 pr-4 text-right text-fg">{pct(k.evidence.accuracy, 0)}</td>
                {bySpeed ? <td className="py-2.5 pr-4 text-right whitespace-nowrap text-fg">{time(k)}</td> : null}
                <td className="py-2.5 pr-6 text-right text-fg">{cost(k)}</td>
                <td className="py-2.5 text-fg-muted">
                  {best ? (
                    <>
                      <span className="num block text-fg">{best}</span>
                      {/* Zero wide with a full minimum: a long name is cut to the column instead of stretching it. */}
                      <span className="block w-0 min-w-full">
                        <ArmLabel arm={armFor(k.best.to)} className="max-w-full text-[13px]" />
                      </span>
                    </>
                  ) : (
                    "The same"
                  )}
                </td>
              </tr>
            );
          })}
          {others ? (
            <tr>
              <th scope="row" className="py-2.5 pr-4 font-medium text-fg">
                {others.kinds} other kinds
              </th>
              <td className="num py-2.5 pr-4 text-right text-fg-muted">{others.tasks}</td>
              <td className="min-w-40 py-2.5 pr-4 [overflow-wrap:anywhere]">{sendOthers}</td>
              <td colSpan={bySpeed ? 4 : 3} className="py-2.5 text-fg-muted">
                {whyOthers}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>

      <ul className="mt-5 divide-y divide-border md:hidden" aria-label="Where each kind of task goes">
        {shown.map((k) => {
          const best = bestText(k, prefer);
          return (
            <li key={k.kind} className="py-3 text-sm first:pt-0 last:pb-0">
              <p className="flex items-baseline justify-between gap-3">
                <span className="font-medium text-fg [overflow-wrap:anywhere]">{k.kind}</span>
                <span className="num shrink-0 text-[13px] text-fg-muted">
                  {k.tasks} task{k.tasks === 1 ? "" : "s"}
                </span>
              </p>
              <div className="mt-1 [overflow-wrap:anywhere]">{sendTo(k)}</div>
              <p className="num mt-1 text-fg">
                {pct(k.evidence.accuracy, 0)} right{bySpeed ? <> in {time(k)}</> : null} at {cost(k)}
                {best ? "" : ", the most accurate"}
              </p>
              {best ? (
                <p className="mt-1 [overflow-wrap:anywhere] text-[13px] text-fg-muted">
                  Most accurate: {k.best.label}, <span className="num">{best}</span>
                </p>
              ) : null}
            </li>
          );
        })}
        {others ? (
          <li className="py-3 text-sm last:pb-0">
            <p className="flex items-baseline justify-between gap-3">
              <span className="font-medium text-fg">{others.kinds} other kinds</span>
              <span className="num shrink-0 text-[13px] text-fg-muted">{others.tasks} tasks</span>
            </p>
            <div className="mt-1 [overflow-wrap:anywhere]">{sendOthers}</div>
            <p className="mt-1 text-[13px] text-fg-muted">{whyOthers}</p>
          </li>
        ) : null}
      </ul>
      {short.shown.length < kinds.length ? (
        <Button size="sm" variant="ghost" className="mt-3" onClick={() => setShowAll((s) => !s)}>
          {showAll ? "Show fewer" : `Show all ${kinds.length} kinds`}
        </Button>
      ) : null}
    </>
  );
}
