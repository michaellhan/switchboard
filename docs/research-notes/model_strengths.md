# Frontier coding models (Dec 2026): strengths, speed, cost across Claude Max, ChatGPT Plus (Codex), Google AI Pro (Antigravity)

Research date: 2026-12-11. About 17 tool calls. Many secondary sources are SEO-style blogs; the primary sources are Anthropic's model docs, OpenAI's Codex model page, the Antigravity changelog, METR, The Decoder (which reports AA, Epoch and Vals numbers), and Plotly's measured comparison. The brief assumed a "GPT-5.x" lineup. That is out of date: OpenAI's current Codex models are GPT-6.x (Astra, Sol, Terra, Luna). Google's current models are Gemini 4 (Carbon, Neon, Hydrogen, Argon), not Gemini 3.x.

## Which models are current in each subscription/tool

### Takeaway
Anthropic: Fable 5.2 (Nov 9, 2026), Opus 5.5 (Sept 2026), Sonnet 5.5, Haiku 5.5. OpenAI Codex: GPT-6.2 Astra and GPT-6.2 Sol (Nov 17, 2026), plus GPT-6.1 Sol, GPT-6.1 Terra and GPT-6 Luna. Google Antigravity: Gemini 4 Carbon (Nov 10), Hydrogen (Nov 12) and Neon (Nov 18, now the default on AI Pro). Gemini CLI has been superseded by Antigravity CLI.

### Cited Findings
**Anthropic (primary: Claude docs models overview)**
- Current lineup: Claude Fable 5.2 ("demanding reasoning and long-horizon agentic work"), Opus 5.5 ("long-running agentic coding and knowledge work"), Sonnet 5.5 ("best combination of speed and intelligence"), Haiku 5.5 ("high-volume, latency-sensitive"). Anthropic's advice is to start with Opus 5.5 for most workloads and to use Fable 5.2 when Opus at higher effort still falls short. — [Claude docs: Models overview](https://platform.claude.com/docs/en/about-claude/models/overview)
- All four have a 1M-token context, 128K max output and a Jun 2026 knowledge cutoff. Comparative latency: Fable and Opus "Moderate", Sonnet "Fast", Haiku "Fastest". Default effort: Fable high, Opus medium, Sonnet high, Haiku medium. — [Claude docs](https://platform.claude.com/docs/en/about-claude/models/overview)
- Claude Mythos 5.2 ($8/$40) exists but has limited availability (verification programs only), so it is not a practical routing target. — [Claude docs](https://platform.claude.com/docs/en/about-claude/models/overview)
- Fable 5.2 and Mythos 5.2 were announced Nov 9, 2026. Opus 5.5 launched around Sept 23, 2026. — [explainx.ai](https://www.explainx.ai/blog/claude-fable-5-2-vs-opus-5-5-benchmarks-cost-routing-which-model-2026) (secondary)

**OpenAI Codex (primary: Codex models page)**
- Current Codex models, as listed:
  - GPT-6.2 Astra: "hardest end-to-end work". Default context 272K, settable to 1M.
  - GPT-6.2 Sol: "everyday coding". Default context 500K, settable to 1M.
  - GPT-6 Astra: reasoning plus computer use.
  - GPT-6.1 Sol: "near GPT-6 Astra performance at lower cost for long-running work". 500K context.
  - GPT-6.1 Terra: fast, efficient. Needs CLI 0.159.0+.
  - GPT-6 Luna: "most efficient, for focused, high-volume tasks".
  - Reasoning levels: Light/Low, Medium, High, Extra High, Max, and Ultra (Ultra splits work across subagents; Luna lacks it).
  - — [Codex docs: Models](https://learn.chatgpt.com/docs/models)
- Retirements: GPT-5.6 Sol and Terra left the picker Dec 2, 2026, with auto-migration from Dec 23. GPT-5.5 retired from ChatGPT-sign-in Codex on Oct 14, 2026 (replaced by GPT-6.1 Sol on Plus). GPT-5.3-Codex-Spark retired Sept 14, 2026. GPT-5.4 retired Aug 31, 2026. — [Codex docs: Models](https://learn.chatgpt.com/docs/models)
- GPT-6.2 Astra and Sol (Nov 17, 2026) are "available to Plus, Pro, Enterprise, and Edu users in ChatGPT Work and Codex". Ultrafast mode is limited to Pro tiers (Pro-500 for both models; Pro-200 starting with Sol), so Plus users do not get it. — [The Decoder, Nov 17 2026](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/)
- The Codex models page has no per-plan quota matrix. It says Astra costs more credits per token than Sol. — [Codex docs](https://learn.chatgpt.com/docs/models)

**Google (primary: Antigravity changelog)**
- Gemini 4 Carbon launched in Antigravity on Nov 10, 2026: "strongest model for long-horizon software engineering… cybersecurity". Gemini 4 Hydrogen launched Nov 12 with four reasoning levels. Gemini 4 Neon launched Nov 18, 2026 on Google AI Pro, Ultra and Enterprise, and is "the default when no model is chosen". "Orchestrator (Neon)" plans with Neon and implements with Hydrogen. Neon was extended to more paid consumer plans on Nov 20. On Nov 23, default Orchestrator/Executor models changed to start at High effort rather than max. On Dec 8, personal Gemini API keys became usable. — [Antigravity changelog](https://antigravity.google/docs/changelog/)
- Gemini 4 Argon was released Oct 13, 2026. Google describes Hydrogen as its "daily driver for agentic workflows" and Neon as "built for complex coding". — [Plotly, Nov 25 / upd. Dec 8 2026](https://plotly.com/blog/gemini-4-neon-vs-carbon-vs-hydrogen/)
- Gemini CLI stopped serving free, Pro and Ultra requests on June 18, 2026. Antigravity CLI (`agy`) is its successor. — [Codersera](https://codersera.com/blog/gemini-cli-complete-guide-2026/) (secondary; not confirmed against a Google source)

### Inferences
- A harness targeting "Gemini CLI" should target Antigravity CLI instead. On Google AI Pro, Neon is the main model and Hydrogen the fast one. Whether Carbon is in the Pro tier is unconfirmed (see Gaps).
- On Plus, the Codex routing targets are GPT-6.2 Astra (hard), GPT-6.2 Sol (default), and Terra/Luna (fast).

### Gaps
- Per-plan usage limits (Claude Max 5x/20x weekly caps per model; Codex Plus credits for Astra vs Sol; Google AI Pro quotas for Neon/Carbon/Hydrogen) were not found in any primary source.
- I could not confirm whether Google AI Pro includes Gemini 4 Carbon. The changelog states plan availability only for Neon.
- I could not confirm whether Antigravity still offers third-party models (Claude, GPT). The changelog section I read did not mention them.
- No release date found for Sonnet 5.5 or Haiku 5.5. Their retirement dates (Sept 28 and Oct 7, 2027) suggest a late-Sept/early-Oct 2026 launch, but that is only an inference.

## Benchmarks (latest numbers, dated, self-reported vs independent)

### Takeaway
The benchmark set has moved on. SWE-bench Verified and Aider are no longer the headline numbers; current comparisons use FrontierCode 2.0, FrontierSWE v2, Terminal-Bench 4.x, SWE-Atlas-QnA and the Artificial Analysis (AA) Coding Agent Index. On AA's independent Coding Agent Index, Gemini 4 Neon (59), Fable 5.2 (58) and Opus 5.5 (58) are effectively tied at the top, followed by Sonnet 5.5 (56), Carbon (55), GPT-6.2 Astra (53) and GPT-6.2 Sol (50). On the general AA Intelligence Index, Fable 5.2 leads at 65.

### Cited Findings
**Independent: Artificial Analysis**
- AA Intelligence Index (as reported Nov 17, 2026): Fable 5.2 65, GPT-6.2 Astra 62, Gemini 4 Carbon 60, Opus 5.5 59, GPT-6.2 Sol 57. OpenAI models hold the cost-performance Pareto frontier. — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/)
- AA Coding Agent Index (the average of FrontierCode-AA 2.0, Terminal-Bench 4.1 and SWE-Atlas-QnA-AA): Neon 59 (xhigh), Fable 5.2 58 (high), Opus 5.5 58 (max), Sonnet 5.5 56 (max), Carbon 55 (high), GPT-6.2 Astra 53 (max), Hydrogen 52 (xhigh), GPT-6.2 Sol 50 (xhigh), Argon 45 (high). Neon's AA Intelligence Index is 61 and Hydrogen's 54. — [Plotly, upd. Dec 8 2026](https://plotly.com/blog/gemini-4-neon-vs-carbon-vs-hydrogen/)
- AA found GPT-6.2 coding flat: Astra's Coding Agent Index equals GPT-6 Astra's. Sol fell 3 points from GPT-6.1 Sol, driven by a 14-point drop on SWE-Atlas-QnA-AA. — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/)
- AA-Omniscience hallucination rate at max effort: GPT-6.2 Astra 59%, Sol 55% (on very hard questions). — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/)

**Self-reported: Anthropic launch table, Nov 9 2026 (Fable 5.2 / Opus 5.5 / Fable 5.1)**
- FrontierCode 2.0: 49.1 / 45.5 / 32.4. At matched High effort, Fable is 45.3 vs Opus 45.5, a tie.
- FrontierSWE v2: 69.9 / 62.3 / 56.3.
- Terminal-Bench-Science 0.1: 74.6 / 58.7.
- OSWorld 2.1: 89.3 / 87.2.
- WANDR (agentic search): 82.1 / 72.3.
- HLE with tools: 74.2 / 67.7.
- Remote Labor Index: 41.3 / 21.3.
- AA-Briefcase Elo: 1785 / 1800, the only row Opus wins.
- — [explainx.ai summary of Anthropic table](https://www.explainx.ai/blog/claude-fable-5-2-vs-opus-5-5-benchmarks-cost-routing-which-model-2026)
- Other reported results: Opus 5.5 wins ProgramBench 91.2% vs 85.6%, and the two tie on Terminal-Bench 4.0. — [Bito/search summary](https://bito.ai/blog/claude-fable-5-2-vs-opus-5-5-sonnet-haiku/) (secondary, unverified)

**Independent hands-on (third party)**
- KingBench-style coding test: Fable 5.2 83.1% overall vs Opus 5.5 85.0%, and 81% vs 84% on the hardest sessions. Fable cost about 50% more per session and made more than twice as many wrong claims. — [MindStudio](https://www.mindstudio.ai/blog/claude-fable-5-2-kingbench-coding-test) (search-snippet level; not fetched)

**Self-reported: OpenAI, Nov 17 2026**
- FrontierCode 2.0: Sol trails Astra by 0.5 points at one-fifth the cost. "Fable 5.2 has the highest peak score but costs several times more."
- AA-3D Elo: Astra 1318, Fable 5.2 1271, Sol 1259.
- Terminal-Bench-Science: Astra up 9 points over GPT-6 Astra.
- — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/)

**Self-reported: Google (Gemini 4 Carbon, Oct 2026)**
- Terminal-Bench 4.0: Carbon 65.2%, Opus 5.5 59.6%, GPT-6 Astra 59.1%, Argon 57.1%. Kimi K3.1 Pro reportedly hit 67% on AA (Oct 27).
- FrontierSWE 2: Carbon 61.2% vs GPT-6 Astra 65.5%.
- SWE-sweep: Carbon 9.6%, Astra 9.5%.
- — [search summary of Carbon launch coverage](https://cellcog.ai/blog/gemini-4-carbon/) (secondary)
- Terminal-Bench 4.1: Neon 61.2% vs Hydrogen 56.4% (shared-source table). — [benchlm.ai](https://benchlm.ai/compare/gemini-4-hydrogen-vs-gemini-4-neon) (secondary)

**Independent: Epoch AI, Vals**
- Epoch ECI: GPT-6.2 Astra 174, tied with Fable 5.2. On Epoch's real-work tasks, Astra averaged 65%, 17 points below Fable 5.2. — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/); [Epoch AI](https://epoch.ai/publications/how-good-are-fable-5-2-and-gpt-6-2-astra-at-real-work)
- Vals Index: Astra 7th and Sol 9th. Cost per task is $10.68 for Astra and $3.18 for Sol. — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/)

**Independent: METR time horizons (Nov 20, 2026)**
- 50% time horizon: GPT-6 Astra 40 h (95% CI 13 to 2645 h), Opus 5.5 39 h (12 to 1253 h). Fable 5.2 and GPT-6.2 have not been measured yet. The doubling time is about 3.6 months. METR's TH1.1 suite has saturated and the confidence intervals are very wide. — [METR Q4 2026 update](https://metr.org/blog/2026-11-20-q4-2026-capability-update/)

**Independent: LMArena / Code Arena WebDev**
- Claude Opus 5.5 (Max) was #1 at 1,817 on Dec 3, 2026, one point above #2 (about 1.08M votes, 165 models). It was also #1 on Oct 17 (1807). — [arena.ai WebDev](https://arena.ai/leaderboard/code/webdev); [Developers Digest](https://www.developersdigest.tech/benchmarks/lmarena) (from search snippets)

**Legacy benchmarks**
- Terminal-Bench 2.0: GPT-5.5 + Codex CLI scored 82.2% on the leaderboard (Apr 2026). This is outdated. — [tbench.ai](https://www.tbench.ai/?version=2.0)
- Scale's SWE-Bench Pro leaderboard did not yet list the Gemini 4, Fable 5.2 or GPT-6.2 models. — [Plotly](https://plotly.com/blog/gemini-4-neon-vs-carbon-vs-hydrogen/)
- One blog claims SWE-bench Verified scores of 84.2% (Astra) and 79.8% (Sol). The source looks unreliable, so do not use these numbers. — [apivale](https://apivale.com/blog/6-2-astra-vs-6-2-sol-pricing-benchmarks-guide/)

### Inferences
- On independent coding-agent measures, the three labs' top models sit within about 6 points of each other (50 to 59), and the Claude family occupies three of the top four slots. Fable 5.2's large self-reported coding lead mostly disappears at matched effort and in independent tests.
- GPT-6.2's gains are in science, 3D and reasoning, not coding. OpenAI's advantage is cost per task, not peak coding score.
- Gemini 4 Neon is the surprise: it tops AA's coding index at a mid-tier price.

### Gaps
- No current numbers found for Aider polyglot, LiveCodeBench or MRCR (long-context) for these models. These benchmarks seem to have fallen out of use.
- No benchmark numbers for Haiku 5.5, GPT-6.1 Terra or GPT-6 Luna, apart from AA time-per-task: Terra 1.3 min, Luna 0.5 min, Hydrogen 1.3 min.
- Did not get per-component numbers for the Coding Agent Index.

## Speed (tokens/sec, latency)

### Takeaway
The GPT-6.2 models give the fastest wall-clock answers. Hydrogen and Neon are fast Gemini options. Gemini 4 Carbon is slow (about 34 tok/s effective). Among Claude models, Sonnet 5.5 is the fastest frontier-quality option. Fable 5.2 has a paid fast mode (2x price, up to 2.5x speed).

### Cited Findings
- Plotly-measured effective output tok/s: Hydrogen 104, Neon 96 (159 pure generation), Carbon 34. — [Plotly](https://plotly.com/blog/gemini-4-neon-vs-carbon-vs-hydrogen/)
- Median seconds per question on Plotly's data-analysis exam (same harness for all; lower is faster): GPT-6.2 Sol 10.5, GPT-6.2 Astra 12.4, Sonnet 5.5 18.0, Argon 22.8, Opus 5.5 26.7, Hydrogen 32.2, Fable 5.2 40.3, Neon 46.0, Carbon 93.4. — [Plotly](https://plotly.com/blog/gemini-4-neon-vs-carbon-vs-hydrogen/)
- Another source reports Hydrogen at 170 tok/s (xhigh) and Neon at 110 tok/s (xhigh). — [search summary](https://www.valyu.ai/blogs/gemini-4-neon-vs-carbon-vs-hydrogen-vs-argon) (secondary)
- Fable 5.2 fast mode (`speed: "fast"`) costs $16/$80 for up to 2.5x output speed. — [explainx.ai](https://www.explainx.ai/blog/claude-fable-5-2-vs-opus-5-5-benchmarks-cost-routing-which-model-2026)
- Fable 5.1 measured 53.5 tok/s in an AA-derived table. — [OneInfer](https://oneinfer.ai/benchmarks) (date unclear)
- Anthropic's own latency labels: Fable and Opus "Moderate", Sonnet "Fast", Haiku "Fastest". — [Claude docs](https://platform.claude.com/docs/en/about-claude/models/overview)
- Codex Ultrafast mode is limited to Pro tiers, not Plus. — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/)

### Inferences
- For fast, interactive quick edits, the order is GPT-6.2 Sol (or Terra/Luna), then Sonnet 5.5 or Haiku 5.5, then Hydrogen. Carbon is a poor fit for interactive loops.

### Gaps
- Did not get AA's per-model tok/s or TTFT pages for Opus 5.5, Sonnet 5.5, Haiku 5.5 or GPT-6.2. The AA coding-index page did not render those values.

## Practitioner consensus by task type

### Takeaway
Practitioner evidence is thin and mostly blog-grade, and it largely concerns tools rather than specific model versions. The recurring pattern: Claude (Code) for careful multi-file refactors, architecture and reasoning depth; Codex for long, unattended async jobs that come back as reviewable diffs; Antigravity/Gemini for fast UI work verified in a real browser, though it drifts from instructions. The reports split Claude models this way: Fable to plan, search and decide; Opus to execute well-scoped steps.

### Cited Findings
- **Fable 5.2 vs Opus 5.5:** Fable for long-horizon agent runs, agentic search/research, very large parallel jobs, robotics, and CAD/electronics. Opus for well-scoped code changes and high-volume routine agent loops. "Use Fable 5.2 to plan, search, and decide. Use Opus 5.5 to execute." Start Fable at Medium effort. — [explainx.ai](https://www.explainx.ai/blog/claude-fable-5-2-vs-opus-5-5-benchmarks-cost-routing-which-model-2026)
- Several comparisons recommend Opus 5.5 as the default for everyday coding, given Fable's 2x price. — [Bito](https://bito.ai/blog/claude-fable-5-2-vs-opus-5-5-sonnet-haiku/); [Lindy](https://www.lindy.ai/blog/fable-5-2-vs-opus-5-5) (snippet level)
- **Refactors:** Claude Code is favored for large multi-file changes and reasoning depth; one test had Claude Code catch a race condition Codex missed. Codex is used for overnight/background refactors and bulk test generation. — [daily.dev](https://daily.dev/posts/antigravity-excels-at-one-task-but-claude-code-and-codex-dominate-everywhere-else-1eelmnpze); [growwstacks](https://growwstacks.com/blog/google-antigravity-vs-claude-code-vs-codex) (snippet level, dates uncertain)
- **Frontend/UI:** Antigravity is good at browser-verified UI work, but made unrequested CSS and middleware changes. Claude Code stays narrower. — [brhanegiday substack](https://brhanegiday.substack.com/p/i-built-the-same-app-in-antigravity) (snippet level). Opus 5.5 (Max) tops Code Arena WebDev (human-preference UI generation). — [arena.ai](https://arena.ai/leaderboard/code/webdev)
- **Antigravity:** strongest on speed and parallel agent orchestration, weakest on instruction-following. — [daily.dev](https://daily.dev/posts/antigravity-excels-at-one-task-but-claude-code-and-codex-dominate-everywhere-else-1eelmnpze) (snippet level)
- **Research/web search:** Fable 5.2 scores 82.1% on WANDR agentic search (self-reported), vs 72.3% for Opus 5.5. — [explainx.ai](https://www.explainx.ai/blog/claude-fable-5-2-vs-opus-5-5-benchmarks-cost-routing-which-model-2026)
- **Real work and research:** Epoch found Fable 5.2 17 points ahead of GPT-6.2 Astra on real-work tasks. — [Epoch AI](https://epoch.ai/publications/how-good-are-fable-5-2-and-gpt-6-2-astra-at-real-work)
- **Math/algorithms:** GPT-6.2 Astra set a FrontierMath Erdős record (7 of 68 vs the previous 3) and leads Vals Science. Epoch says Astra reached 12.3 serial reasoning steps. — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/)
- **Data/analytics scripts:** Plotly DataAnalyticsBench (out of 43): Neon, Hydrogen and Fable 5.2 43; Carbon 42; Opus 5.5, Astra and Argon 41; Sol 40; Sonnet 5.5 38. The benchmark is near saturation. — [Plotly](https://plotly.com/blog/gemini-4-neon-vs-carbon-vs-hydrogen/)
- **Reliability:** Fable 5.2 made more than twice as many wrong claims as Opus 5.5 in one hands-on test. — [MindStudio](https://www.mindstudio.ai/blog/claude-fable-5-2-kingbench-coding-test). GPT-6.2 hallucinates heavily on AA-Omniscience. — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/)

### Inferences (draft routing table; synthesis, not a sourced consensus)
| Task | Best | Fast/cheap fallback | Why |
|---|---|---|---|
| Large refactors / long agentic builds | Opus 5.5 (Fable 5.2 for the longest, most ambiguous runs) | GPT-6.2 Sol in Codex (async/background) | Tied at the top of the AA Coding Agent Index. Opus has a 39 h METR horizon. Fable leads FrontierSWE v2 (self-reported) at 2x the price. Codex is favored for unattended runs. |
| UI / frontend design | Opus 5.5 | Gemini 4 Neon/Hydrogen in Antigravity (browser-verified) | Opus 5.5 (Max) is #1 on Code Arena WebDev (Dec 3). Antigravity's browser loop helps, but it drifts from instructions. |
| Code review / bug finding | Fable 5.2 or Opus 5.5, cross-checked by GPT-6.2 Astra | GPT-6.2 Sol | Different vendors catch different bugs (anecdote: Claude caught a race condition Codex missed). Watch Fable's false claims. |
| Debugging | Opus 5.5 | Sonnet 5.5 | Reasoning depth plus tool-use reliability. Thin direct evidence. |
| Research / web search | Fable 5.2 | Gemini 4 Neon (native Google grounding is an assumption) | WANDR 82.1% (self-reported). Epoch real-work lead. |
| Huge-context codebase reading | Any 1M-context model. GPT-6.2 Sol has a 500K default (1M configurable). Gemini Neon is cheap per token. | Hydrogen ($1.50/$7.50) | No current MRCR data found. Pick by cost. |
| Quick edits | GPT-6.2 Sol / Terra / Luna, or Haiku 5.5 / Sonnet 5.5 | Hydrogen | Fastest wall clock (Sol 10.5 s/question). |
| Writing tests | Sonnet 5.5 or GPT-6.2 Sol (bulk async in Codex) | Haiku 5.5 / Luna | Cheap, high volume. Codex is recommended for bulk test generation. |
| iOS / Swift | No evidence found | — | Gap. |
| Data / ML scripts | Neon or Fable 5.2 (both 43/43 on Plotly) | Hydrogen | Plotly DataAnalyticsBench. |
| Math / algorithms (e.g. poker solvers) | GPT-6.2 Astra (high/max), cross-checked by Fable 5.2 | GPT-6.2 Sol | Astra holds the FrontierMath Erdős record, leads Vals Science and is ECI-tied with Fable. |

### Gaps
- No Oct to Dec 2026 HN or Reddit threads were retrieved; practitioner claims come from blog posts, several of uncertain date.
- No source specifically on iOS/Swift performance by model.
- Little direct evidence on code review as its own task, or on debugging.

## API price per million tokens (for overflow budgeting)

### Takeaway
List prices (input/output per MTok): Fable 5.2 $8/$40, Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 from $0.10/$0.50, GPT-6.2 Astra $8/$40, GPT-6.2 Sol $2/$10, Gemini 4 Carbon $4/$20 (since Dec 1), Argon $4/$20, Neon $3/$15, Hydrogen $1.50/$7.50.

### Cited Findings
- **Claude (official):** Fable 5.2 $8/$40, Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 "from" $0.10/$0.50. Batch is 50% off. Cache reads cost 2.5% of input on Fable 5.2 and 5% on Opus 5.5 and Sonnet 5.5. — [Claude docs](https://platform.claude.com/docs/en/about-claude/models/overview)
- **Fable 5.2 fast mode:** $16/$80. — [explainx.ai](https://www.explainx.ai/blog/claude-fable-5-2-vs-opus-5-5-benchmarks-cost-routing-which-model-2026)
- **GPT-6.2:** Astra $8 / $0.40 cached / $40 (20% cheaper than GPT-6 Astra). Sol $2 / $0.10 cached / $10. — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/)
- **Gemini 4:** Carbon $4/$20 (introductory $2/$10 through Nov 30), Argon $4/$20 (doubled Dec 1), Neon $3/$15, Hydrogen $1.50/$7.50. Hydrogen is the only Gemini 4 model on the free API tier. — [Plotly](https://plotly.com/blog/gemini-4-neon-vs-carbon-vs-hydrogen/)
- **Cost per task (independent):** Vals: Astra $10.68 and Sol $3.18. Google-reported cost per task at xhigh: Neon $6.44 vs Hydrogen $3.16. — [The Decoder](https://the-decoder.com/openai-launches-gpt-6-2-astra-and-sol-with-lower-api-prices-and-some-benchmark-gains/); [search summary](https://benchlm.ai/compare/gemini-4-hydrogen-vs-gemini-4-neon)
- Anthropic claims Fable 5.2 costs about half as much per task as Opus 5.5 on FrontierCode at matched High effort, despite the 2x token price. One independent test found Fable about 50% more expensive per session. — [explainx.ai](https://www.explainx.ai/blog/claude-fable-5-2-vs-opus-5-5-benchmarks-cost-routing-which-model-2026); [MindStudio](https://www.mindstudio.ai/blog/claude-fable-5-2-kingbench-coding-test)

### Inferences
- For API overflow, the best coding value per dollar is Gemini 4 Neon ($3/$15, AA Coding Agent Index 59) or Sonnet 5.5 ($2/$10, 56). GPT-6.2 Sol ($2/$10, 50) is cheap and fast but scores lower on coding.
- Prompt caching changes the math sharply for agent loops. Fable's 2.5% cache-read rate narrows the gap to Opus on repeated-context workloads.

### Gaps
- Haiku 5.5 pricing is "from" $0.10/$0.50; the full tier structure was not retrieved.
- API prices for GPT-6.1 Terra and GPT-6 Luna were not found.
- Long-context surcharges (above 200K) for each vendor were not checked.
