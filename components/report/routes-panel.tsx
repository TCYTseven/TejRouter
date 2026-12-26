"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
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
import { ROUTES_FILE, type Prefer } from "@/lib/routes/types";
import type { ArmInfo } from "./arms";
import { ms, pct, usd } from "./format";
import { bestText, holdsPrompts, routesLead, whyNot } from "./routes-copy";
import { ArmLabel, MethodLink, Panel, useReportCtx, Val } from "./section";

const TITLE = "Put this result to work";
const SERVE = `npx github:TCYTseven/TejRouter serve --routes ${ROUTES_FILE}`;

const PREFER_KEY = "tejrouter:report-prefer:v1";
const PREFER: { value: Prefer; label: string; title: string }[] = [
  { value: "cost", label: "Cost", title: "The cheapest target within 2 points of the most accurate one" },
  { value: "speed", label: "Speed", title: "The fastest target within 2 points of the most accurate one" },
  { value: "accuracy", label: "Accuracy", title: "The most accurate target, whatever it costs" },
];
const isPrefer = (v: unknown): v is Prefer => PREFER.some((p) => p.value === v);

type Learned = { run: BenchRun; prefer: Prefer } & ({ result: LearnResult } | { error: string });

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
        setLearned({ run, prefer, error: expected ? whyNot(message) : `The routes could not be worked out (${message}). Reload the page to try again.` });
      },
    );
    return () => {
      current = false;
    };
  }, [run, prefer]);
  return { learned: learned?.run === run ? learned : null, busy: learned?.prefer !== prefer };
}

/** From the result to something that runs: which target gets which kind of task, as a file `tejrouter serve` follows. */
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
    return (
      <Panel id="routes" title={TITLE} takeaway={learned.error}>
        <ButtonLink href="/benchmarks" size="sm">
          Run a new benchmark
        </ButtonLink>
      </Panel>
    );
  }

  const { result } = learned;
  const { routes, report } = result;
  return (
    <Panel
      id="routes"
      title={TITLE}
      takeaway={<span className="text-fg">{routesLead(result, armFor(routes.default.to).kind === "router")}</span>}
      actions={
        <>
          <span aria-hidden="true" className="text-[13px] text-fg-muted">
            Prefer
          </span>
          <Segmented label="What to prefer" value={prefer} onChange={setPrefer} options={PREFER} />
        </>
      }
    >
      <div className={cn("transition-opacity duration-200", busy && "opacity-60")} aria-busy={busy || undefined}>
        <p className="max-w-3xl text-[15px] text-fg-muted">{report.verdict.join(" ")}</p>
        {report.strategy === "by-kind" ? <Kinds kinds={report.kinds} prefer={report.prefer} armFor={armFor} /> : null}
        {report.notes.length ? (
          <ul className={cn("mt-5 max-w-3xl space-y-1 text-[13px] text-fg-muted", report.notes.length > 1 && "list-disc pl-5")}>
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
              <Button size="sm" variant="primary" leftIcon={<IconDownload size={14} />} disabled={busy} onClick={() => downloadJson(ROUTES_FILE, routes)}>
                Download routes
              </Button>
              <span>
                Saves <Code>{ROUTES_FILE}</Code>.{holdsPrompts(result, run.tasks) ? " It holds words from your prompts, which is how it recognises each kind." : ""}
              </span>
            </div>
          </Step>
          <Step n={2}>
            <p>Start the endpoint in the folder you saved it to. Router keys are read from .env.local there or from your environment.</p>
            <div className="mt-2 flex items-start gap-2 rounded-lg bg-surface-2 py-1.5 pr-1.5 pl-3">
              <code className="min-w-0 flex-1 py-1.5 font-mono text-[13px] leading-5 text-fg [overflow-wrap:anywhere]">{SERVE}</code>
              <CopyButton text={SERVE} label="Copy command" toastTitle="Command copied" iconOnly />
            </div>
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

function Kinds({ kinds, prefer, armFor }: { kinds: KindReport[]; prefer: Prefer; armFor: (to: string) => ArmInfo }) {
  const sendTo = (k: KindReport) => (
    <>
      <ArmLabel arm={armFor(k.to)} className="max-w-full text-balance text-fg" truncate={false} />
      {k.routed ? null : <span className="block pl-4 text-[13px] text-fg-muted">Default route</span>}
    </>
  );
  const cost = (k: KindReport) => <Val v={k.evidence.costUsd} fmt={usd} reason="no cost was reported" />;
  const time = (k: KindReport) => <Val v={k.evidence.latencyMs} fmt={ms} reason="no time was recorded" />;
  const bySpeed = prefer === "speed";
  return (
    <>
      <table className="mt-5 hidden w-full text-left text-sm md:table">
        <caption className="sr-only">Where each kind of task goes, and what the most accurate target gets on it</caption>
        <thead className="align-bottom text-[13px] text-fg-muted lg:whitespace-nowrap">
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
            <th scope="col" className="w-36 py-2 font-medium lg:w-48">
              Most accurate
            </th>
          </tr>
        </thead>
        <tbody>
          {kinds.map((k) => {
            const best = bestText(k, prefer);
            return (
              <tr key={k.kind} className="border-b border-border last:border-b-0">
                <th scope="row" className="max-w-[14rem] py-2.5 pr-4 font-medium break-words text-fg">
                  {k.kind}
                </th>
                <td className="num py-2.5 pr-4 text-right text-fg-muted">{k.tasks}</td>
                <td className="py-2.5 pr-4">{sendTo(k)}</td>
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
        </tbody>
      </table>

      <ul className="mt-5 divide-y divide-border md:hidden" aria-label="Where each kind of task goes">
        {kinds.map((k) => {
          const best = bestText(k, prefer);
          return (
            <li key={k.kind} className="py-3 text-sm first:pt-0 last:pb-0">
              <p className="flex items-baseline justify-between gap-3">
                <span className="font-medium text-fg [overflow-wrap:anywhere]">{k.kind}</span>
                <span className="num shrink-0 text-[13px] text-fg-muted">
                  {k.tasks} task{k.tasks === 1 ? "" : "s"}
                </span>
              </p>
              <div className="mt-1">{sendTo(k)}</div>
              <p className="num mt-1 text-fg">
                {pct(k.evidence.accuracy, 0)} right{bySpeed ? <> in {time(k)}</> : null} at {cost(k)}
                {best ? "" : ", the most accurate"}
              </p>
              {best ? (
                <p className="mt-1 text-[13px] text-fg-muted">
                  Most accurate: {k.best.label}, <span className="num">{best}</span>
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}
