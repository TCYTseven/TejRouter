import Link from "next/link";
import { connection } from "next/server";
import { ComparisonCard } from "@/components/landing/comparison-card";
import { LandingFooter } from "@/components/landing/landing-footer";
import { LandingNav } from "@/components/landing/landing-nav";
import { Reveal } from "@/components/landing/reveal";
import { ButtonLink } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { ProviderDot } from "@/components/ui/provider";
import { providerStatuses } from "@/lib/providers/server";
import { pageMetadata, REPO_URL, SITE_NAME, SITE_URL } from "@/lib/seo";
import type { ProviderStatus } from "@/lib/types";

const TITLE = "TejRouter: find out which LLM router is actually better";
const DESCRIPTION =
  "Send the same prompts to Ramp Router, Enclave Cyberouter, OpenRouter, Requesty, FastLLM, Martian or any OpenAI-compatible endpoint, and see which model each one picked, how fast it answered, what it cost and whether it was right. Then serve the result as one local endpoint. Runs locally, no account.";

export const metadata = pageMetadata({
  title: TITLE,
  description: DESCRIPTION,
  path: "/",
  absoluteTitle: true,
});

const STEPS = [
  { title: "Connect your routers", body: "Add API keys to .env.local, or start with the two practice routers that need no keys." },
  { title: "Send the same prompts", body: "Every router gets the same prompt at the same time, either one at a time or as a graded benchmark." },
  { title: "See which wins, then use it", body: "Compare the model each router picked, its speed, its cost and how often it was right. Then serve the result to your app." },
];

const NPX = `npx github:${REPO_URL.replace("https://github.com/", "")}`;
const WORK = [
  // Two pinned models, so that there is something to choose between with a single key.
  {
    cmd: `${NPX} bench --tasks prompts.jsonl \\
  --routers openrouter=openai/gpt-4o-mini,openrouter=anthropic/claude-sonnet-4.5`,
    note: "# measure on your own prompts",
  },
  { cmd: `${NPX} learn`, note: "# write tejrouter.routes.json" },
  { cmd: `${NPX} serve`, note: "# http://localhost:4141/v1" },
];

const QUICKSTART = [
  { cmd: `git clone ${REPO_URL} && cd TejRouter` },
  { cmd: "npm install" },
  { cmd: "cp .env.example .env.local", note: "# optional: add router keys" },
  { cmd: "npm run dev" },
];

function statusLabel(p: ProviderStatus) {
  if (p.simulated) return "Practice router, no key needed";
  return p.configured ? "Connected" : "Needs a key";
}

export default async function LandingPage() {
  await connection();
  const providers = providerStatuses();

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: SITE_NAME,
    alternateName: TITLE,
    description: DESCRIPTION,
    url: SITE_URL,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Any (Node.js 20.9+)",
    codeRepository: REPO_URL,
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    featureList: [
      "Send one prompt to several LLM routers side by side",
      "See the model each router picked, its speed and its cost",
      "Graded benchmarks that measure accuracy",
      "Confidence ranges and significance tests on every result",
      "Blind voting leaderboard",
      "Routes learned from a benchmark, served as a local OpenAI-compatible endpoint with fallbacks",
      "Router Index checks: single models that beat a router, and hindsight baselines at the router's spend",
    ],
  };

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }} />
      <noscript>
        <style>{"[data-reveal]{opacity:1!important;transform:none!important}"}</style>
      </noscript>
      <LandingNav />
      <main id="main" className="mx-auto max-w-5xl px-4 sm:px-6">
        {/* Hero */}
        <section aria-labelledby="hero-title" className="pt-12 pb-12 sm:pt-24 sm:pb-16">
          <div className="max-w-2xl">
            <Reveal as="h1" onLoad className="text-4xl leading-[1.1] font-semibold tracking-tight text-balance text-fg sm:text-5xl">
              <span id="hero-title">Find out which LLM router is actually better.</span>
            </Reveal>
            <Reveal as="p" onLoad delay={0.1} className="mt-5 text-lg leading-relaxed text-pretty text-fg-muted">
              TejRouter sends the same prompts to each router and shows you the model it picked, how fast it answered, what it cost and
              whether it got the answer right. Then it serves the result to your app as one local endpoint.
            </Reveal>
            <Reveal onLoad delay={0.2} className="mt-8 flex flex-wrap gap-3">
              <ButtonLink href="/playground" variant="primary" size="lg">
                Compare routers
              </ButtonLink>
              <ButtonLink href="/benchmarks" variant="secondary" size="lg">
                Run a benchmark
              </ButtonLink>
            </Reveal>
          </div>
          <Reveal onLoad delay={0.3} className="mt-14">
            <ComparisonCard />
          </Reveal>
        </section>

        {/* How it works */}
        <section aria-labelledby="how-title" className="border-t border-border py-12 sm:py-16">
          <h2 id="how-title" className="text-2xl font-semibold tracking-tight text-fg">
            How it works
          </h2>
          <ol className="mt-8 grid gap-8 sm:grid-cols-3">
            {STEPS.map((s, i) => (
              <Reveal as="li" key={s.title} delay={i * 0.1}>
                <h3 className="text-[15px] font-semibold text-fg">
                  <span className="num mr-2 text-fg-muted">{i + 1}.</span>
                  {s.title}
                </h3>
                <p className="mt-2 text-[15px] leading-relaxed text-fg-muted">{s.body}</p>
              </Reveal>
            ))}
          </ol>
        </section>

        {/* Rigor */}
        <section aria-labelledby="rigor-title" className="border-t border-border py-12 sm:py-16">
          <Reveal className="max-w-2xl">
            <h2 id="rigor-title" className="text-2xl font-semibold tracking-tight text-fg">
              Know when a difference is real
            </h2>
            <p className="mt-3 text-[15px] leading-relaxed text-fg-muted">
              Every result comes with a confidence range and a significance test, so a lucky run is never mistaken for a better
              router.{" "}
              <Link href="/methodology" className="link">
                Read the methodology
              </Link>
            </p>
          </Reveal>
        </section>

        {/* Router Index checks */}
        <section aria-labelledby="single-title" className="border-t border-border py-12 sm:py-16">
          <Reveal className="max-w-2xl">
            <h2 id="single-title" className="text-2xl font-semibold tracking-tight text-fg">
              Does your router beat one good model?
            </h2>
            <p className="mt-3 text-[15px] leading-relaxed text-fg-muted">
              The{" "}
              <a href="https://www.vals.ai/blogs/routers-new-ai-primitive" className="link" target="_blank" rel="noreferrer">
                Vals AI Router Index
              </a>{" "}
              found every router it tested beaten on both score and cost by at least one single model. TejRouter runs the same checks on
              your prompts: it flags any single model that is more accurate and no more expensive than your router, and shows what the
              router&apos;s own models would have scored for the same money, with one model per task type or the best pick for every
              task.
            </p>
          </Reveal>
        </section>

        {/* Learned routes */}
        <section aria-labelledby="work-title" className="border-t border-border py-12 sm:py-16">
          <Reveal className="max-w-2xl">
            <h2 id="work-title" className="text-2xl font-semibold tracking-tight text-fg">
              Put the result to work
            </h2>
            <p className="mt-3 text-[15px] leading-relaxed text-fg-muted">
              A benchmark run becomes routes: one model for everything, or one per kind of task when that paid off on prompts held back
              from learning. TejRouter serves them on your machine as an OpenAI-compatible endpoint, so your app only changes its base URL
              and asks for the model <code className="font-mono text-[13px] text-fg">tejrouter/auto</code>. If a router fails, the next one
              is tried.
            </p>
            <p className="mt-3 text-[15px] leading-relaxed text-fg-muted">
              <code className="font-mono text-[13px] text-fg">prompts.jsonl</code> is your own file: one prompt, the answer you expect and
              a category such as &ldquo;support&rdquo; or &ldquo;sql&rdquo; per line, at least 10 of them and better 50 or more. The
              example compares two models with one OpenRouter key; swap in any routers and models you have keys for.
            </p>
          </Reveal>
          <Commands lines={WORK} />
        </section>

        {/* Routers */}
        <section aria-labelledby="routers-title" className="border-t border-border py-12 sm:py-16">
          <h2 id="routers-title" className="text-2xl font-semibold tracking-tight text-fg">
            Supported routers
          </h2>
          <p className="mt-3 text-[15px] text-fg-muted">
            Any OpenAI-compatible endpoint works. Status below is for this machine.
          </p>
          <ul className="mt-8 grid gap-x-8 sm:grid-cols-2 lg:grid-cols-3">
            {providers.map((p, i) => (
              <Reveal as="li" key={p.id} delay={(i % 3) * 0.06 + Math.floor(i / 3) * 0.04} className="flex items-center gap-3 border-b border-border py-3">
                <ProviderDot provider={p} size={10} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] text-fg">{p.name}</span>
                  <span className="block text-[13px] text-fg-muted">{statusLabel(p)}</span>
                </span>
              </Reveal>
            ))}
          </ul>
        </section>

        {/* Quickstart */}
        <section aria-labelledby="quickstart-title" className="border-t border-border py-12 sm:py-16">
          <h2 id="quickstart-title" className="text-2xl font-semibold tracking-tight text-fg">
            Run it locally
          </h2>
          <p className="mt-3 text-[15px] text-fg-muted">
            No account. Keys stay on your machine. Open <span className="text-fg">localhost:3000</span> when it starts.
          </p>
          <Commands lines={QUICKSTART} />
        </section>
      </main>
      <LandingFooter />
    </>
  );
}

/** Terminal commands with their notes; the copy button takes only the commands. */
function Commands({ lines }: { lines: { cmd: string; note?: string }[] }) {
  return (
    <Reveal className="mt-6 flex items-start gap-2 rounded-xl border border-border bg-surface py-3 pr-3 pl-5">
      {/* Narrow screens wrap long commands and put the note below; wide ones have room for both on one line. */}
      <pre className="min-w-0 flex-1 overflow-x-auto py-1 font-mono text-[13px] leading-7 text-fg max-lg:space-y-2 max-lg:leading-6 max-lg:[overflow-wrap:anywhere] max-lg:whitespace-pre-wrap">
        {lines.map((l) => (
          <code key={l.cmd} className="block">
            {l.cmd} {l.note ? <span className="text-fg-muted max-lg:block lg:ml-4">{l.note}</span> : null}
          </code>
        ))}
      </pre>
      <CopyButton text={lines.map((l) => l.cmd).join("\n")} label="Copy commands" toastTitle="Commands copied" iconOnly />
    </Reveal>
  );
}
