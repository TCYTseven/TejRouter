<div align="center">

<img src=".github/assets/logo.svg" width="72" height="72" alt="TejRouter logo" />

# TejRouter

**The router that tests routers, then routes with what it learned.**

Benchmark the LLM routers and models you use on your own prompts, find the cheapest one that holds up<br />
for each kind of task, and serve the result to your app from one OpenAI-compatible endpoint.

```bash
npx github:TCYTseven/TejRouter bench   # which router or model is right, how often, at what cost
npx github:TCYTseven/TejRouter learn   # turn the run into routes
npx github:TCYTseven/TejRouter serve   # follow them from http://127.0.0.1:4141/v1
```

They work from any directory. No account, and no keys needed to try them.

[![CI](https://github.com/TCYTseven/TejRouter/actions/workflows/ci.yml/badge.svg)](https://github.com/TCYTseven/TejRouter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/TCYTseven/TejRouter?style=flat&logo=github)](https://github.com/TCYTseven/TejRouter/stargazers)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

[Quickstart](#quickstart) · [Route your traffic](#route-your-traffic) · [Commands](#commands) · [Your own prompts](#your-own-prompts) · [CI](#catch-a-router-getting-worse) · [Routers](#routers) · [Benchmarks](#benchmarks) · [Methodology](docs/METHODOLOGY.md) · [Contributing](CONTRIBUTING.md)

<a href="docs/tejrouter_trailer_v1.mp4">
  <img src=".github/assets/trailer.gif" width="880" alt="TejRouter trailer: one prompt sent to every router, a 221-task benchmark, cost per answer, regret, and a plain verdict backed by statistics" />
</a>

<sub><a href="docs/tejrouter_trailer_v1.mp4">Watch the full trailer with sound (MP4)</a></sub>

</div>

## Why

LLM routers (Ramp Router, Enclave Cyberouter, OpenRouter, Requesty, FastLLM, Martian, or any OpenAI-compatible gateway) all promise to send each prompt to the right model. TejRouter checks that promise on prompts with known answers, yours or the 249 built in, and tells you which router is more accurate, cheaper or faster, whether the difference is real, and whether a router got worse since the last time you checked. Then it puts the answer to work: `learn` writes routes from the run, and `serve` follows them for any app that speaks the OpenAI API.

- **One command to an answer.** `npm run bench` prints which router to use. No account and no database.
- **A lower bill, with the evidence.** `learn` looks for the cheapest model within 2 points of your best one on each kind of task, and reports the saving and the accuracy on prompts it had not seen. When one model for everything is the better choice, it says so.
- **Failover included.** When a router is down, slow or rate limited, `serve` tries the next one before your app has received a single token.
- **Your own prompts.** Point it at a file of prompts and expected answers to test routers on your workload instead of a generic benchmark.
- **Runs in CI.** Compare each run with a saved baseline and fail the job when a router's accuracy drops.
- **Works with zero keys.** Two offline practice routers let you try everything immediately.
- **Deterministic grading.** No LLM judge in the score: exact and numeric matching, JSON field checks, regex, and code run against tests.
- **Real statistics.** Paired tests, bootstrap intervals, routing analysis and cost-quality frontiers, all documented in [METHODOLOGY.md](docs/METHODOLOGY.md).

## Quickstart

Try it with nothing installed. With no keys it compares two offline practice routers, so you see the output before spending anything (the first run takes about half a minute to install):

```bash
npx github:TCYTseven/TejRouter bench
```

Then test real routers on your own prompts. `init` writes a starter `prompts.jsonl` and a `.env.local` with a line for every router's key:

```bash
npx github:TCYTseven/TejRouter init
# add your keys to .env.local and your prompts to prompts.jsonl, then:
npx github:TCYTseven/TejRouter bench --tasks prompts.jsonl
```

When the run holds two or more routers or models and at least 10 tasks (the starter file has 6), turn it into routes and point your app at them:

```bash
npx github:TCYTseven/TejRouter learn
npx github:TCYTseven/TejRouter serve
```

Or clone it, which is faster to rerun and includes the dashboard:

```bash
git clone https://github.com/TCYTseven/TejRouter
cd TejRouter
npm install
cp .env.example .env.local   # add whichever router keys you have (all optional)
npm run bench
```

This is `npm run bench -- --preset standard --seed 1`, the two practice routers on every built-in task:

```
249 tasks × 2 routers = 498 calls (seed 1)
Practice: Budget vs Practice: Smart, standard
249 tasks, 2 routers, 498 calls

Practice: Smart · sim/auto has the highest accuracy: 83.2% correct at $0.00186 per answer, but it is about the same as Practice: Budget · sim/auto: this run cannot separate them.
If cost matters, Practice: Budget · sim/auto gets 79.0% for 11× less per answer.

Router                       Accuracy  Likely range  Cost per answer  Typical time  Failed calls
Practice: Smart · sim/auto      83.2%        79–88%         $0.00186        801 ms            0%
Practice: Budget · sim/auto     79.0%        74–83%         $0.00017        468 ms            0%

Practice: Smart · sim/auto: Picks per task; uses sim/large for 49% of tasks (sim/small 51%, sim/large 49%)
Practice: Budget · sim/auto: Picks per task; uses sim/large for 7% of tasks (sim/small 93%, sim/large 7%)

Notes
- Each task ran once. Add --reps 3 to measure how consistent each router is.
- No model is pinned in this run. Add one, such as openrouter=openai/gpt-4o-mini, to see whether routing beats always using one model.

Run saved to data/runs/run-20261126-212928-mbbct4.json

Next: `tejrouter learn` turns this run into routes your app can use.
```

"Clearly better" is only said when a paired test on the shared tasks supports it; otherwise the verdict says the run cannot separate the routers.

Keys are read from `.env.local` in the directory you run it in, or from the environment.

## Route your traffic

A benchmark tells you which model is right on what. These commands act on it, and feed the next one:

```
bench  →  learn  →  serve  →  usage
  ↑                   ↓
  └──── collect ──────┘
```

The output below comes from two simulated models, `acme/small` and `acme/large`, on the built-in tasks. `acme/small` was made cheap, good at most kinds of task and poor at code, math and reasoning.

### 1. Learn the routes

`learn` reads a saved run (the latest by default) and writes `tejrouter.routes.json`: for each kind of task, the cheapest router or model whose accuracy is within 2 points of the best one.

```bash
npm run bench -- --routers openrouter=acme/small,requesty=acme/large --preset standard --seed 1
npm run cli -- learn
```

```
Routing by kind of task got 96.0% right at $0.000661 per answer on prompts it had not seen.
Always using Requesty · acme/large gets 96.2% at $0.00216, so the routes cost 69% less for about the same accuracy.
Measured on 249 tasks, so the accuracy of the routes is likely between 2.1 points lower and 1.6 points higher than that of Requesty · acme/large.

Kind of task  Tasks  Send to                Right  Cost per answer  Most accurate
math             51  requesty=acme/large      96%        $0.000499  the same
reasoning        48  requesty=acme/large      98%         $0.00065  the same
knowledge        40  openrouter=acme/small    95%       $0.0000134  the same
code             32  requesty=acme/large      97%         $0.00165  the same
instruction      23  openrouter=acme/small   100%        $0.000026  the same
...
```

The kind is the `category` you give your tasks, or the task set for the built-in ones. The score comes from prompts that were set aside while learning and then sent where their text was classified, so a prompt taken for the wrong kind counts against it. When splitting by kind saves little, costs accuracy or rests on too few tasks, the file holds one route for everything and `learn` says which of these it was.

`--prefer speed` or `--prefer accuracy` changes the goal, and `--max-loss 5` allows five points of accuracy for a lower price. The file is plain JSON, so you can also write or edit it by hand:

```json
{
  "default": { "to": "requesty=policy/main", "fallbacks": ["openrouter"] },
  "routes": { "support": "openrouter=openai/gpt-4o-mini" }
}
```

With a file from `learn`, the kind is recognised from the prompt on your machine by word statistics, which adds under a millisecond and calls no model. In a handwritten file without a classifier, your app names the kind.

Running `learn` again replaces the routes it wrote before. When they are different, for instance because you edited them, the old file is kept as `tejrouter.routes.json.bak` (then `.bak.2` and so on). A file that `learn` did not write is never replaced: name another one with `--out`.

### 2. Serve them

```bash
npm run cli -- serve
```

Point any OpenAI client at it. Your router keys stay in `.env.local`, so the client's key can be any text:

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:4141/v1", api_key="unused")
client.chat.completions.create(model="tejrouter/auto", messages=[{"role": "user", "content": "What is 17% of 2340?"}])
```

```ts
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://127.0.0.1:4141/v1", apiKey: "unused" });
await client.chat.completions.create({ model: "tejrouter/auto", messages: [{ role: "user", content: "What is 17% of 2340?" }] });
```

| Model name | Where the request goes |
| --- | --- |
| `tejrouter/auto` | The route of the kind the prompt is recognised as, or the default route |
| `tejrouter/<kind>`, such as `tejrouter/support` | That kind's route, when your app already knows the kind |
| `router=model`, such as `openrouter=openai/gpt-4o-mini` | That router and model only, without fallbacks |

Streaming, tools, images and every other parameter are passed on as they came. Routers that TejRouter reaches through another API (Ramp Router) and the practice routers take plain text chats only, so requests with tools or images skip them.

You can also serve without a benchmark. `serve --routers openrouter,requesty` sends everything to the first and fails over to the second. In a routes file, a router without a key is skipped, and a kind of task with none left goes to the default route; `serve` says so when it starts.

**When a router fails.** A network error, a timeout, a rate limit, or any error status except 400 and 422 moves the request to the next router or model of the route. A 400 or 422 about the model, the context length, or the key or credits of the router does too, because your app chose none of them. Any other 400 or 422 means the request itself is wrong or was refused for its content, so it goes back to your app unchanged. Moving on happens before the first token reaches your app, streams included. A stream that breaks after it started ends with an error, because your app already has part of the reply.

A timeout is no first token within `--timeout` seconds (120 by default, 300 at most), or a gap this long later in the stream. Without streaming, the whole reply has to arrive within that time. A router or model that is rate limited is tried last for as long as it asks, up to a minute, and one that failed three times in a row is tried last for 30 seconds.

**What each reply tells you.** The headers `x-tejrouter-target`, `x-tejrouter-kind`, `x-tejrouter-reason` and `x-tejrouter-failed` say where the request went, its kind, why it went there, and how many routers or models failed first. `route` answers the first three without sending anything:

```bash
npm run cli -- route "What is 17% of 2340?"
```

**Spending.** `--max-spend 5` refuses new requests with a 402 once the session has cost five dollars. Requests already running still finish, so the total can end over the limit. A reply that is stopped or breaks off has no reported cost, so an estimate from list prices counts towards the limit instead. If the model has no list price either, it cannot be counted.

### 3. See what it cost

Each request is logged to `data/traffic/` with its kind, the router and model it went to, time, tokens and cost. Prompts and replies are left out unless you start `serve` with `--record`. Without it, an error message that repeats part of the prompt (about a dozen letters in a row, six in Chinese, Japanese or Korean, or a short prompt as a whole) is left out too.

```bash
npm run cli -- usage
```

```
60 requests in the last 30 days: $0.0292
60 answered, typically in 42 ms.
2 requests got an answer from a fallback after the first choice failed.

Kind of task   Requests        Cost  Typical time
anything else        30     $0.0178         42 ms
extraction           10    $0.00428         42 ms
knowledge            10   $0.000791         17 ms
math                  9    $0.00634         42 ms
trivial               1  $0.0000177         32 ms

Router or model        Replies  Failures        Cost  Typical time
requesty=acme/large         51         0     $0.0292         42 ms
openrouter=acme/small        9         2  $0.0000952         17 ms
```

`--reference openrouter=openai/gpt-4o` adds what the same tokens would have cost at that model's list price.

### 4. Turn traffic into the next benchmark

Built-in tasks look little like your app's prompts, so routes learned from them send much of your traffic to the default. Record some real traffic and learn from that:

```bash
npm run cli -- serve --record
npm run cli -- collect --reference openrouter=anthropic/claude-sonnet-4.5
npm run bench -- --routers openrouter=openai/gpt-4o-mini,openrouter=anthropic/claude-sonnet-4.5 --tasks traffic.jsonl
npm run cli -- learn
```

`collect` keeps the prompts whose reply can be checked without a judge (a number, a few words, a JSON object) and says why it left out the others. With `--reference`, a strong model writes the expected answers, in the wording of your app where that is shorter and means the same; without it they are the replies your app got, which favours the model that gave them. Read the file before you trust a score based on it. When you correct an answer that has a `grader` next to it, remove or change the grader too, because it was made from the old answer. Ctrl-C stops asking the strong model and keeps the answers it has given.

### Check the routes on new prompts

`learn` picks the routes and scores them on the same run, so the score leans a little high. For an independent check, benchmark the running endpoint as one more router, on prompts the routes were not learned from:

```bash
CUSTOM_ROUTER_BASE_URL=http://127.0.0.1:4141/v1 CUSTOM_ROUTER_API_KEY=unused CUSTOM_ROUTER_MODEL=tejrouter/auto \
  npm run bench -- --routers custom,openrouter=anthropic/claude-sonnet-4.5 --tasks new-prompts.jsonl
```

How the routes are chosen, and how often the choice is wrong in simulations, is in [section 30 of the methodology](docs/METHODOLOGY.md#30-learned-routes).

## Commands

`npm run bench -- <options>` in a clone, or `npx github:TCYTseven/TejRouter bench <options>` anywhere. The examples below use the first form.

```bash
# Compare two routers, and pin two models as baselines to see whether routing beats a single model
npm run bench -- --routers openrouter,requesty,openrouter=openai/gpt-4o-mini,openrouter=anthropic/claude-sonnet-4.5

# Only the hardest tasks, where routers actually differ
npm run bench -- --routers openrouter,enclave --preset hard

# Your own prompts (see below)
npm run bench -- --routers openrouter,requesty --tasks prompts.jsonl
```

| Command | What it does |
| --- | --- |
| `tejrouter init` | Write a starter `prompts.jsonl` and a `.env.local` with a line for every router's key; never overwrites a file |
| `tejrouter bench` | Run a benchmark and print which router to use |
| `tejrouter learn [run]` | Turn a run into `tejrouter.routes.json` ([more](#1-learn-the-routes)) |
| `tejrouter serve` | Start an OpenAI-compatible endpoint that follows the routes ([more](#2-serve-them)) |
| `tejrouter route "<prompt>"` | Show where a prompt would go and why, without sending it |
| `tejrouter usage` | What the traffic through `serve` cost, by kind of task and by router or model |
| `tejrouter collect` | Turn recorded traffic into a tasks file ([more](#4-turn-traffic-into-the-next-benchmark)) |
| `tejrouter report [run]` | Print the report for a saved run (default: the latest) |
| `tejrouter compare <before> <now>` | Compare two saved runs of the same routers |
| `tejrouter failures [run]` | List the tasks each router got wrong, with the reply and why it was marked wrong |
| `tejrouter routers [--test]` | List routers and whether each has a key; `--test` sends one prompt to each |
| `tejrouter suites` | List the built-in task sets |
| `tejrouter runs` | List saved runs |

Options for `bench`, `report` and `compare`:

| Option | Meaning |
| --- | --- |
| `--routers a,b=model` | Routers to compare. `id=model` pins a model. Default: every router with a key |
| `--tasks file` | Your own prompts and expected answers |
| `--suites a,b` | Built-in task sets to run |
| `--preset name` | `quick` (10 tasks per set, the default), `standard` (all), `thorough` (all, three times), `hard` (only the hardest) |
| `--reps`, `--max-tasks`, `--seed`, `--concurrency`, `--max-tokens`, `--temperature`, `--name` | Run settings |
| `--max-spend usd` | Stop once the routers have reported this much cost, print the report for what finished and exit `1`. Calls already in flight still finish, so the total can end a little over |
| `--dry-run` | Show the routers, task sets and number of calls, then stop before sending anything |
| `--baseline run` | Compare with an earlier run and fail on a clear accuracy drop |
| `--max-drop points` | Also fail when accuracy fell by more than this many points |
| `--max-cost-increase pct` | Also fail when cost per answer rose by more than this percentage |
| `--fail-under pct` | Fail when any router's accuracy is below this |
| `--md file` | Write the full report as Markdown (task types, head-to-head tests, changes since the baseline) |
| `--out file` | Write the run, with every call and answer, as JSON |
| `--csv file` | Write one row per call for a spreadsheet or notebook: task, whether it was correct, model served, latency, cost, tokens and the reply |
| `--json` | Print the summary as JSON instead of text |

Options for routing:

| Option | Command | Meaning |
| --- | --- | --- |
| `--prefer cost`, `speed` or `accuracy` | `learn` | What to optimise once accuracy is close enough (default `cost`) |
| `--max-loss points` | `learn` | Accuracy to give up for a cheaper or faster router or model, at most (default 2) |
| `--tasks file` | `learn` | The tasks file, for runs on your own prompts saved by an older version |
| `--routes file` | `serve`, `route` | Routes to follow (default `tejrouter.routes.json`) |
| `--routers a,b=model` | `serve` | No routes file: use the first and fail over to the rest |
| `--port n`, `--host address` | `serve` | Where to listen (default `127.0.0.1:4141`). Another host needs `TEJROUTER_SERVE_KEY` |
| `--timeout seconds` | `serve` | Move on when there is no first token within this time, or a gap this long later in the stream. Without streaming, the whole reply has to arrive in time (default 120, at most 300) |
| `--record` | `serve` | Keep prompts and replies in the log, for `collect` |
| `--max-spend usd` | `serve`, `collect` | Refuse new requests, or stop asking the `--reference` model, once this much was spent. Requests already running still finish, so the total can end over the limit |
| `--days n` | `usage`, `collect` | How far back to look (default 30) |
| `--reference router=model` | `usage`, `collect` | Compare with this model's list price, or let it write the expected answers |
| `--limit n` | `collect` | Tasks to keep (default 50) |
| `--out file` | `learn`, `collect` | Where to write the routes (default `tejrouter.routes.json`) or the tasks (default `traffic.jsonl`) |
| `--json` | `learn`, `route`, `usage`, `collect`, `suites`, `routers` | Print the result as JSON |

`failures` lists first the tasks the other routers got right, which is where a router is losing to its competitors rather than to a hard prompt:

```
Practice: Budget · sim/auto got 3 of 16 tasks wrong
Task                    Others right  Model      Why                                               Reply
math/comb-derangements  1 of 1        sim/small  answer line: 1713 vs 1854                         Working through the combinatorics task on sim/small. Answer…
knowledge/sci-godel     0 of 1        sim/small  none of "Kurt Gödel", "Gödel", "Godel", "Goedel"  Working through the science task on sim/small. Answer: ledö…
math/ms-multiples-3-5   0 of 1        sim/small  answer line: 83843 vs 84903                       Working through the multi-step task on sim/small. Answer: 8…

Practice: Smart · sim/auto got 3 of 16 tasks wrong
Task                    Others right  Model      Why                                                           Reply
knowledge/geo-mongolia  1 of 1        sim/large  none of "Ulaanbaatar", "Ulan Bator", "Ulan-Bator", "Ulaanba…  Working through the geography task on sim/large. Answer: un…
knowledge/sci-godel     0 of 1        sim/small  none of "Kurt Gödel", "Gödel", "Godel", "Goedel"              Working through the science task on sim/small. Answer: ledö…
math/ms-multiples-3-5   0 of 1        sim/large  answer line: 89714 vs 84903                                   Working through the multi-step task on sim/large. Answer: 8…
```

A run is `latest`, an id from `tejrouter runs`, or a path to a run's JSON file. Exit codes: `0` done, `1` a check failed or the run hit `--max-spend`, `2` the command or its input was wrong, `130` interrupted.

## Before you spend

A benchmark against paid routers is real calls on your keys. Two options keep that predictable:

```bash
# See the routers, the task sets and the number of calls. Nothing is sent
npm run bench -- --routers openrouter,requesty --tasks prompts.jsonl --dry-run

# Stop once the routers have reported 50 cents of cost
npm run bench -- --routers openrouter,requesty --tasks prompts.jsonl --max-spend 0.50
```

```
6 tasks × 2 routers = 12 calls (seed 788960867)
Practice: Budget vs Practice: Smart · sim/large on prompts.jsonl

Router            Model
Practice: Budget  its own choice
Practice: Smart   sim/large

Task set       Tasks  Hard
prompts.jsonl      6     1

Nothing was sent. Remove --dry-run to make the 12 calls.
```

A run stopped by `--max-spend` still prints the report for the calls that finished, saves the run and exits `1`. The default `quick` preset is 10 tasks per set, and `routers --test` checks every key with one short prompt each.

## Your own prompts

A generic benchmark says little about your workload. Put your prompts and the answers you expect in a JSONL file, one task per line:

```jsonl
{"prompt": "What is the capital of France?", "expected": "Paris"}
{"prompt": "How many days do customers have to return an item?", "system": "Policy: returns within 30 days.", "expected": 30}
{"prompt": "Extract the name and age: Ana is 31.", "expected": {"name": "Ana", "age": 31}}
{"prompt": "Which plan fits a team of 40? A) Starter B) Team C) Enterprise", "expected": "B", "choices": ["A", "B", "C"]}
{"id": "iso-date", "prompt": "Write March 5 2024 as an ISO date.", "expected": "2024-03-05", "grader": "exact", "category": "formatting", "difficulty": 0.3}
```

[`examples/prompts.jsonl`](examples/prompts.jsonl) has one task for each kind of grading, and `tejrouter init` copies it into your project. How a reply is graded is picked from the answer: a number is compared numerically, an object field by field, `choices` makes it multiple choice, and any other text must appear in the reply. Set `grader` to `contains`, `exact`, `numeric`, `regex`, `choice` or `json` to choose, or to a full grader object from [`lib/bench/types.ts`](lib/bench/types.ts) (for example `{"kind": "code", ...}` to run a JavaScript function against tests). `messages` replaces `prompt` for multi-turn tasks, and `category` and `difficulty` (0 to 1) feed the by-task-type and routing analysis. A JSON array works too.

With `--tasks`, every task in the file runs once. Add `--suites` to run built-in sets alongside.

## Catch a router getting worse

Routers change what they serve without telling you. Save a baseline once, then compare against it on a schedule:

```bash
npm run bench -- --routers openrouter --tasks prompts.jsonl --out router-baseline.json
npm run bench -- --routers openrouter --tasks prompts.jsonl --baseline router-baseline.json
```

The second command exits with `1` when a router's accuracy fell and McNemar's test on the shared tasks says the drop is real (p < 0.05), and shows what else changed: the model it uses most, and the cost per answer. `--max-drop 5` also fails on any drop over five points, `--max-cost-increase 20` fails when the cost per answer rose by more than a fifth, and `--fail-under 80` sets a floor.

In GitHub Actions ([`examples/router-check.yml`](examples/router-check.yml)):

```yaml
- run: npx --yes github:TCYTseven/TejRouter bench --routers openrouter --tasks prompts.jsonl --baseline router-baseline.json --max-spend 1
  env:
    OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
```

The report is added to the run's summary page without a further step, and `--max-spend 1` stops the job if the bill passes a dollar.

## From a coding agent

Any agent that can run a shell command can use TejRouter; there is nothing to install into the agent. `--json` prints one JSON object on stdout (the verdict sentences, each router's accuracy with its interval, cost, latency and models served, head-to-head tests, the baseline comparison and whether the checks passed), progress goes to stderr, and the exit code says whether a check failed.

```bash
npx github:TCYTseven/TejRouter bench --routers openrouter,requesty --tasks prompts.jsonl --json
```

`learn --json`, `route --json`, `usage --json` and `collect --json` work the same way.

## Web dashboard

The same runs open in a local dashboard with charts, per-sample answers and the full statistics. It is optional.

```bash
npm run dev   # http://localhost:3000
```

| Page | Route | What it does |
| --- | --- | --- |
| Compare | `/playground` | Send one prompt to several routers and read the answers side by side; vote for the best one |
| Benchmark | `/benchmarks` | Pick routers and a task set and watch the run fill in |
| Results | `/runs`, `/runs/[id]` | Saved runs (including ones from the command line) with the learned routes ready to download, and routing, task-type and full statistics in tabs |
| Leaderboard | `/arena` | Rankings from your blind votes on Compare |
| Routers | `/providers` | Which routers are connected, how to add one, and a one-click test |
| Settings | `/settings` | API keys saved in this browser only |
| How it works | `/methodology` | Every metric and formula, rendered from [`docs/METHODOLOGY.md`](docs/METHODOLOGY.md) |
| Connect a router | `/onboarding` | Three-step setup, no account |

## Routers

Each router is one entry in [`lib/providers/registry.ts`](lib/providers/registry.ts). Keys are read server-side from these variables (first match wins):

| Router | Key | Base URL | Default model |
| --- | --- | --- | --- |
| Ramp Router | `RAMP_ROUTER_API_KEY` (also `RAMP_ROUTER_KEY`, `RAMP_API_KEY`, `ROUTER_API_KEY`) | `https://api.router.com/v1` (Responses API: it has no `/chat/completions`) | `gpt-5.6-sol`, or `RAMP_ROUTER_MODEL`. That is one fixed model, so Ramp does not route; set `switchyard`, `auto-jev-routing` or a routing profile's slug to test its routing |
| Enclave Cyberouter | `ENCLAVE_ROUTER_API_KEY` (also `ENCLAVE_API_KEY`, `CYBEROUTER_API_KEY`, `CYBER_ROUTER_API_KEY`) | `https://router.enclave.ai/v1` | `cyberouter/auto` |
| OpenRouter | `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` | `openrouter/auto` |
| Requesty | `REQUESTY_API_KEY` | `https://router.requesty.ai/v1` | set `REQUESTY_MODEL` to a routing policy |
| FastLLM | `FASTLLM_API_KEY` | self-hosted: set `FASTLLM_BASE_URL` | `FASTLLM_MODEL` |
| Martian | `MARTIAN_API_KEY` | `https://api.withmartian.com/v1` (unverified) | `MARTIAN_MODEL` |
| Custom | `CUSTOM_ROUTER_API_KEY` | `CUSTOM_ROUTER_BASE_URL` | `CUSTOM_ROUTER_MODEL` |
| Practice: Budget, Practice: Smart | none | offline | `sim/auto` |

Every base URL and model can be overridden with the `*_BASE_URL` and `*_MODEL` variables in [`.env.example`](.env.example). Routers speak the OpenAI Chat Completions API unless their entry sets `api: "responses"`, in which case TejRouter calls `POST /responses` (the Responses API) and reads its streamed events; Ramp Router is one. Adding a router is one registry entry; the command line, the playground, benchmarks and reports pick it up automatically.

## Benchmarks

249 auto-graded tasks in nine suites: `trivial`, `knowledge`, `math`, `reasoning`, `code`, `instruction`, `extraction`, `long-context` and `hard` (exact big-number and calendar arithmetic, long chains of state changes, logic grids where every clue matters, aggregation over a long log, tricky code and writing under many rules at once). The **Hard** preset runs only tasks rated 0.6 or harder in each set: easy tasks every router gets right hide the differences, and they give a router no reason to pick a stronger model. Three more are off unless picked under Customize, and always run whole: `multilingual` (word problems in eight languages), `rephrase` (nine questions asked three ways each) and `edge` (empty and blank messages, noise, a 20,000-word prompt, prompt injection, harmless questions with alarming words). Every task has a difficulty in [0, 1] so the report can show whether a router escalates hard prompts to stronger models and keeps easy ones cheap. Grading is deterministic, with no LLM judge: exact and numeric matching, multiple choice, regex, JSON field checks, IFEval-style constraints, and JavaScript solutions executed against tests in a sandboxed `node:vm`. Math answers are generated and computed in code; puzzle answers are verified by brute force in the test suite.

The runner shuffles jobs with a seed, caps per-router concurrency so no router is favoured by rate limits, retries 429 and 5xx responses with backoff (recording each retried attempt), streams results as NDJSON and saves each run to `data/runs/` (gitignored).

**Arms.** An arm is a router plus an optional pinned model. Add a couple of pinned models (a cheap one and a strong one, e.g. through OpenRouter) as baselines and the report also computes an oracle router and each router's regret against the best single model.

## The report

The command line prints the verdict and `--md` writes the main tables; the dashboard's Results page shows everything below. Every number comes with an interval, and tasks (not samples) are the unit of analysis. Highlights:

- **Accuracy** with cluster-bootstrap BCa intervals and Wilson intervals; errors count as wrong.
- **Pairwise tests** on shared tasks: McNemar (exact and mid-p), paired permutation, Wilcoxon signed-rank and Cliff's delta on latency, Bayesian P(A > B), Holm and Benjamini-Hochberg corrections.
- **Routing analysis**: served-model distribution by category and difficulty, entropy, mutual information between task category and chosen model, easy-vs-hard Jensen-Shannon divergence, and a Firth logistic escalation curve whose slope measures how adaptive the router is.
- **Routing quality**: oracle accuracy and cost, regret vs the best fixed model, headroom captured, single models that beat the router on both accuracy and cost, and hindsight choices of the router's own models capped at its spend (one per task type, or one per task).
- **Cost vs quality**: Pareto frontier, convex hull and AIQ (after RouterBench, Hu et al. 2024).
- **Ratings**: Bradley-Terry Elo from per-task head-to-heads, with bootstrap intervals and win probabilities.
- **Power and reliability**: minimum detectable effect, tasks needed for a 5-point difference, ICC and self-consistency across repetitions.
- **TejScore**: a weighted 0–100 composite with adjustable weights. It ranks arms within one run only.
- **Advanced analysis** (a switch beside the report tabs, off by default): tail latency (p90/p95/p99, timeouts), router overhead against a direct call to the model it picked, failures, retries and failover, behaviour under concurrent load, JSON and code format compliance, instruction following by rule, unsupported answers on document tasks, an AI judge with a rubric checked against the grader and your own grades, cost spread and output-token inflation, cost per correct answer by difficulty, slices by input length, language and task set, edge cases, routing determinism across repeats and rephrasings, and drift against an earlier run.

Formulas, assumptions and references are in [`docs/METHODOLOGY.md`](docs/METHODOLOGY.md).

## Security

**The command line** reads keys from `.env.local` or the environment and sends them only to the router they belong to. Runs are saved under `data/runs/` in the directory you run it in (set `TEJROUTER_RUNS_DIR` to move them); a saved run holds replies and, for your own tasks, the prompts, never keys. Code tasks are graded in a `node:vm` context with no access to `process` or `require`.

**`tejrouter serve`** spends credits on your keys, so it listens on this machine only and turns away requests that a web page could send (a foreign `Origin` or `Host`, or a body that is not JSON). To listen on another address, set `TEJROUTER_SERVE_KEY`; callers then send it as their API key. The traffic log in `data/traffic/` (set `TEJROUTER_TRAFFIC_DIR` to move it) is readable by your user only and ignored by git. It holds prompts and replies only with `--record`; without it, an error message that repeats part of the prompt is left out as well.

**Files with your prompts in them.** A routes file learned from your tasks holds words from their prompts, a `collect` file holds whole prompts, and a saved run on your own tasks holds up to 4,000 characters of each: the start and the end of a longer one. Check them before you commit or share them.

**Keys saved in Settings** live in the browser's localStorage (`tejrouter:browser-keys:v1`). Any call that uses one goes straight from the browser to the router: Compare, the router test and model lists call it with the same client the server uses ([`lib/providers/openai.ts`](lib/providers/openai.ts)), and a benchmark that includes such a router runs in the tab ([`lib/client/local-bench.ts`](lib/client/local-bench.ts)), grading code tasks in a Web Worker with networking removed. Only the finished results, which carry no keys, are posted to `/api/runs`. When a router refuses requests from web pages (CORS), the call is retried through `/api/relay` ([`app/api/relay/route.ts`](app/api/relay/route.ts)), which forwards it to the router and stores and logs nothing; later calls to that router in the same tab use the relay from the start. The relay only forwards `/chat/completions`, `/responses` and `/models` calls from this app's own pages, and in production only to public HTTPS hosts. Set `TEJROUTER_PASSWORD` on a public deployment so it is not an open relay.

The API routes spend credits on your `.env.local` keys. For local use nothing extra is needed. If the app is reachable by anyone else, set `TEJROUTER_PASSWORD` and every page and API call requires HTTP Basic auth (see [`proxy.ts`](proxy.ts)). Keys are only read on the server; the browser sees which variable supplied a key and its last four characters.

## Development

```bash
npm run dev        # dev server
npm run cli -- --help   # build and run the command line tool
npm test           # vitest: stats, analysis, graders, suites, runner, practice routers, command line
npm run typecheck  # next typegen + tsc
npm run lint
npm run build
```

```
cli/             the tejrouter command: arguments, summary and checks, text and Markdown output
lib/providers/   registry, server-side key resolution, streaming client, practice routers
lib/bench/       task suites, your own tasks (custom.ts), graders, runner, run storage
lib/routes/      routes learned from a run: the rule, the held-out test, the prompt classifier, the file format
lib/gateway/     what tejrouter serve runs: failover, streaming, spend limit, traffic log, usage, collect
lib/stats/       dependency-free statistics (special functions, tests, bootstrap, ranking, information theory)
lib/analysis/    analyzeRun() -> RunReport, TejScore, arena leaderboard
app/api/         providers, chat (NDJSON), bench (NDJSON), runs, relay
app/(marketing)/ landing page
app/(app)/       playground, benchmarks, runs, arena, providers, settings, methodology, onboarding
components/      ui primitives, charts, playground, report, shell
```

Built with Next.js 16, React 19, Tailwind CSS 4 and Motion.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, adding a router or a task suite, the statistics rules and the design rules. Security problems go through [a private advisory](https://github.com/TCYTseven/TejRouter/security/advisories/new).

If TejRouter helped you pick a router, a star helps other people find it.

## License

[MIT](LICENSE) © Tejas Chakrapani
