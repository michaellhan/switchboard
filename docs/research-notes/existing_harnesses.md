# Existing multi-agent coding harnesses and orchestrators (Claude Code, Codex CLI, Gemini CLI and Antigravity), Dec 2026

Method note: about 17 searches and fetches on 2026-12-11. Most comparison pages are written by vendors of competing tools, which I flag where relevant. Star counts and versions come from the sources and were not independently checked. Unless a date is given, figures come from pages dated Oct to Dec 2026.

## Status of the named tools in late 2026

### Takeaway
The space is crowded and moving fast. The actively shipping desktop/daemon tools in Dec 2026 are T3 Code, Paseo, Orca, Zuse, Emdash, Parallel Code, Agent Deck, Nimbalyst and Conductor, each with releases in the past week. Several 2025 names are now dead or changed: Crystal (deprecated Feb 2026, replaced by Nimbalyst), Vibe Kanban (company shut down Apr 2026, now community-maintained), Omnara (pivoted to an agent API platform), and the Happy CLI (repo archived; development moved to the Happy desktop app). Claude Squad still works but releases slowly.

### Cited Findings

**Comparison table of the current tools (source: Zuse, 2026-12-10; vendor-authored, so claims are unverified)** — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- **T3 Code** (pingdotgg; MIT; v0.1.15, 8 Dec 2026). Desktop, web and mobile app. Supports Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi, and any ACP agent. One worktree per thread. Desktop app, web, iOS and Android, reachable over LAN, Tailscale or "T3 Connect". Still at 0.1.x, with no hosted machines. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
  - Its README says "one server" serves every client (desktop, web, phone) with the same threads, and that it does not resell tokens. Setup assumes the official CLIs with subscription logins (`claude auth login`, `codex login`). You can switch models mid-thread and hand a task from one agent to another. Diff review, commit, push and PR all happen in the app. Runs on macOS, Windows and Linux; the `t3` CLI starts the server plus a web app. About 96.2k stars, 16.4k forks, 18k commits. The trademark is not covered by the MIT license. — [T3 Code GitHub](https://github.com/pingdotgg/t3code)
- **Paseo** (Apache-2.0; v0.20.3, 9 Dec 2026). Architecture is a daemon plus clients: a local daemon with a WebSocket API and an MCP server, an optional end-to-end encrypted relay, an Electron desktop app, an Expo app for iOS, Android and web, a CLI, and a TypeScript SDK (`@getpaseo/client`). Supports Claude Code, Codex, Copilot, OpenCode, Pi, Antigravity and Muse Code; Cursor and Gemini CLI are "said to work". Drives the installed CLIs "configured with your credentials". Agents can run in worktrees and can launch other agents. Self-hosts via `npm i -g @getpaseo/cli` or Docker (web UI on port 6767). 27.8k stars. One main developer. Plugins run with full daemon access. The README does not mention ACP. — [Paseo GitHub](https://github.com/getpaseo/paseo); [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- **Orca** (stablyai; MIT; v1.4.304, 10 Dec 2026). GUI plus a real terminal, for 20+ CLI agents (Claude Code, Codex, Amp, Goose, Devin…). One worktree per task, optional cloud VM. Desktop, iOS and Android; connects over SSH, an Orca server, or your own cloud provider. Very fast release pace and a large feature surface. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- **Zuse** (AGPL-3.0; v0.27.19). 12 built-in agents plus ACP agents. `zuse serve`; optional paid Zuse Cloud. No task board and no phone apps in desktop releases yet. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- **Emdash** (Apache-2.0; Classic v1.2.18). Supports Claude Code, Codex, Cursor, OpenCode, Amp, Devin, Qwen, Droid and Copilot, with tracker integrations and SSH to your own machines. Development has moved to Emdash 2.0, and Classic gets fixes only. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators). Another source credits Emdash with Gemini plus about 28 other agents. — [web search summary of CodeOxi / Augment lists](https://codeoxi.com/blog/emdash-parallel-ai-coding-agents-2026)
- **Parallel Code** (johannesjo; MIT; v6.0.1, 7 Dec 2026). Supports Claude Code, Codex, OpenCode, Copilot CLI, Antigravity, and any terminal agent. Worktree per task, with node_modules and similar folders symlinked, a per-task port block, and an optional Docker mode. Phone UI over Wi-Fi or Tailscale. macOS and Linux only. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators); [Augment list](https://www.augmentcode.com/tools/open-source-agent-orchestrators)
- **Orchestrator.inc agent-orchestrator** (Apache-2.0; v0.15.10). A lead agent splits the work and sends CI and review failures back to worker agents. Claims 40+ agents. Desktop, iOS and Android apps. Telemetry is on by default. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- **Paradev** (formerly Superset; MIT; v2.0.16). Desktop app plus paid cloud workspaces. macOS only. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- **Synara** (MIT; v1.8.1). Desktop app for Codex, Claude Code, Cursor, Antigravity and others. Remote access is paid. Describes itself as "early-stage". — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- **Nimbalyst** (formerly Crystal; MIT; v0.85.2, 7 Dec 2026). Desktop app with a kanban board and markdown tools, plus a mobile companion. Supports Claude Code and Codex, with OpenCode and Copilot in alpha; the shortest agent list of the desktop apps. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators). Crystal itself was deprecated in Feb 2026. — [aq.dev](https://aq.dev/alternatives/crystal/)
- **Vibe Kanban** (BloopAI; Apache-2.0; 0.1.48, 5 Dec 2026). Kanban board for 10+ agents plus the ACP registry. Remote access needs a self-hosted server. Bloop shut down on 10 Apr 2026 and the project is now community-maintained. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators); [DEV: Vibe Kanban alternatives after Bloop shutdown](https://dev.to/agentverateam/vibe-kanban-alternatives-after-the-bloop-shutdown-2026-p80)
- **Agent Deck** (asheshgoplani; MIT; v1.16.44, 6 Dec 2026). tmux-based terminal dashboard for Claude Code, Codex, Gemini CLI, Antigravity CLI, OpenCode and more. Worktrees or a Docker sandbox. Supports remote machines and has a web UI. Windows only via WSL. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- **Claude Squad** (smtg-ai; AGPL-3.0; v1.0.20, 20 Aug 2026). tmux plus worktrees for Claude Code, Codex, Gemini, Aider, OpenCode and Amp. No remote UI. Releases are slow (the last one is about 4 months old, so possibly going stale). — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- **herdr** (Apache-2.0; v0.9.5 Oct 2026), **workmux** (MIT; tmux/Zellij worktree manager), and **cmux** (manaflow; GPL plus BUSL server; macOS native terminal that flags agents needing input; "a primitive, not a solution"). — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- **OpenHands** (MIT; v1.51.0, 8 Dec 2026). Self-hosted platform for unattended agents. Runs the OpenHands agent, plus Claude Code, Codex, Gemini CLI, Pi and OpenCode through ACP ("Agent Canvas"). Docker or VM isolation instead of worktrees. Browser UI. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators); [OpenHands ACP docs](https://docs.openhands.dev/openhands/usage/agent-canvas/acp-agents)
- The Zuse article says no tool in its table solves merge conflicts, shared ports or databases, or review load. Worktrees isolate files only. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)

**Conductor (Melty Labs, conductor.build)**
- The official site says it runs Claude Code, Codex and Cursor "on your Mac". Latest version is 0.104.0; no release date was visible. No Gemini. — [conductor.build/pricing](https://www.conductor.build/pricing)
- Closed source. The local app is free and uses your own subscriptions. The iPhone remote is experimental, local-only, and goes through an end-to-end encrypted relay. Mobile app, cloud workspaces and multiplayer need Pro at $50/mo. No Android app. Also supports OpenCode. — [Happy comparisons page, checked 2026-11-04](https://happy.engineering/docs/comparisons/alternatives/)
- Pro is $50/mo (Conductor Cloud, multiplayer up to 5, API, iOS app) per a review that checked the pricing page in Oct 2026; another source lists Teams at $60/user/mo. One aggregator lists conflicting tiers ("Megawatt $20/Gigawatt $200"), so this is unverified. — [aiignitions review](https://www.aiignitions.com/conductor-review); [AgentScout](https://agentscouthq.com/tools/conductor.html); [search summary](https://aicoolies.com/tools/conductor-build)

**Happy (happy.engineering)**
- The original `happy-cli` GitHub repo was archived on Feb 14, 2026. The npm CLI is in maintenance mode, and new features ship in the Happy desktop app. — [happy-cli GitHub](https://github.com/slopus/happy-cli); [Happy docs](https://happy.engineering/docs/comparisons/alternatives/)
- Current product: a desktop app for macOS, Windows and Linux. Agent support is Claude, Codex and Grok, with Gemini and ACP agents in beta. It reuses your existing subscriptions, and sessions run in the "Happy Agent" runtime, which survives closing the window. iOS and Android apps. The relay sees only ciphertext. MIT, free, with paid voice. No web client, and the host must stay on. — [Happy docs, checked 2026-11-04](https://happy.engineering/docs/comparisons/alternatives/)

**Omnara**: No longer a phone remote for Claude Code. It now calls itself an open-source API and platform for running agents ("open-source alternative to Claude Managed Agents"). — [Happy comparisons](https://happy.engineering/docs/comparisons/alternatives/); [SeaWork comparison](https://seawork.ai/en/blogs/omnara-vs-happy-vs-seawork/)

**First-party vendor features**
- **Claude Code Remote Control**: lets the Claude app or claude.ai/code drive a local Claude Code session. Claude Code only. Needs a claude.ai login (no API keys, Bedrock or custom base URLs). Closed source. Included in Pro, Max, Ultra, Team and Enterprise plans; cloud sessions can run without your laptop. — [Happy comparisons](https://happy.engineering/docs/comparisons/alternatives/)
- **Codex in the ChatGPT app**: pair the macOS or Windows ChatGPT app with your phone by QR code and control Codex from iOS or Android. Codex only. Host must stay awake. — [Happy comparisons](https://happy.engineering/docs/comparisons/alternatives/)
- **Claude Code Agent Teams**: an experimental feature, enabled by environment variable, that adds a shared task list, messaging between teammates, and file locking. **Codex Cloud** runs background tasks against GitHub repos. **Antigravity Manager View / "Mission Control"** runs several agents in parallel across the editor, terminal and Chromium browser. **Jules V2** is a "proactive, goal-driven" cloud async agent. All of this comes from secondary blogs. — [Addy Osmani](https://addyosmani.com/blog/code-agent-orchestra/); [D. Vaughan, post-I/O landscape, May 2026](https://codex.danielvaughan.com/2026/05/20/post-google-io-coding-agent-landscape-codex-antigravity-jules-claude-grok/); [D. Vaughan, Antigravity vs Codex](https://codex.danielvaughan.com/2026/05/13/google-antigravity-vs-codex-cli-multi-agent-ide-terminal-first-comparison/)
- One comparison says Codex's multi-agent "MultiAgentV2" is less mature than Antigravity's Manager View. — [D. Vaughan](https://codex.danielvaughan.com/2026/05/13/google-antigravity-vs-codex-cli-multi-agent-ide-terminal-first-comparison/)

**Single-vendor CLIs and agents (for context)**
- **OpenCode** (sst/anomalyco; MIT): the "OpenCode 2" line is the default, with v1.60.2 on Nov 20, 2026 and about 228k stars (another source says about 202k). — [morphllm](https://www.morphllm.com/comparisons/opencode-vs-goose); [search summary](https://agentpedia.codes/blog/best-open-source-terminal-coding-agents-2026). Note: the same summary gives Goose the identical version and date (v1.60.2, Nov 20), which looks like a data mix-up, so treat both version numbers as unverified.
- **Goose**: Block donated it to the Linux Foundation's Agentic AI Foundation, and the repo is now `aaif-goose/goose` (Apache-2.0). — [morphllm](https://www.morphllm.com/comparisons/opencode-vs-goose)
- **Crush** (Charm): FSL-1.1-MIT (source-available; each release becomes MIT after 2 years). v0.103.0 on Nov 26, 2026. — [search summary](https://builderai.tools/blog/terminal-coding-agents-opencode-crush-goose)
- **Kilo Code**: MIT, about 27k stars. A Roo fork (Roo is itself a Cline fork) whose CLI is built on OpenCode. v7.8.32 on Nov 20, 2026. Anaconda announced its acquisition in Jul 2026 (single source). — [search summary](https://agentpedia.codes/blog/best-open-source-terminal-coding-agents-2026)
- **Warp**: client released under AGPL-3.0 (UI crates MIT) in Apr 2026, with about 60k stars. The Warp Agent CLI is listed as proprietary. Sources conflict. — [Terminal Trove](https://terminaltrove.com/compare/ai-coding-agents/opencode-vs-warp-agent-cli/)
- **Amp**: proprietary. Ad-supported "Amp Free" launched Oct 2025. — [search summary](https://pinggy.io/blog/best_open_source_cli_coding_agents/)
- Native ACP agents include OpenCode, Goose, Cline, Kilo, Copilot CLI, cursor-agent, Junie and Antigravity. Amp only has a community adapter. — [AgentRQ, Oct 2026](https://agentrq.com/blog/which-coding-agents-support-acp-agent-client-protocol)

### Inferences
- For this user (Claude Max + ChatGPT Plus + Google AI Pro, MacBook plus Mac mini), T3 Code and Paseo are the closest off-the-shelf match to "a daemon on the mini, controlled from phone and web, driving the official CLIs on subscription logins". Both are open source, permissively licensed, very active, and self-hostable on macOS. Happy is similar but has no web client and only beta Gemini support.
- Conductor is polished but closed, Mac-only, and lacks Gemini; its remote and cloud features are paywalled at $50/mo.
- Treat Claude Squad and Vibe Kanban as maintenance-mode or legacy options.

### Gaps
- **Sculptor (Imbue)**, **Terragon**, **claude-code-router**, **Cline/Roo Code (current status)** and **Jules (Dec 2026 status)**: no Dec 2026 sources found in this pass. I could not confirm whether Terragon shut down or what Sculptor's status is, and I did not verify Roo Code's current status.
- Release dates for T3 Code and Paseo come from the Zuse article; the GitHub pages' release sections were empty in the fetched content.
- No independent benchmarks of reliability or memory use for any of these tools on 16 GB Macs. Electron apps (Paseo desktop, Orca, Emdash, Nimbalyst) each add RAM overhead, which is my inference and was not measured.

## New 2026 tools that orchestrate several vendors' coding agents

### Takeaway
2026 brought dozens of new multi-vendor orchestrators. Most are small MIT or Apache projects. The most significant newcomers are T3 Code, Paseo, Orca, Zuse, Orchestrator.inc, Synara, Multica, Scion (an unofficial GoogleCloudPlatform project) and OpenHands Agent Canvas. Nearly all run agents side by side in worktrees; few do real task routing between vendors.

### Cited Findings
- Curated list (Agent-Analytics/awesome-multi-agent-orchestrators, 212 stars). Notable 2026 entries that drive Claude Code, Codex and/or Gemini CLI: — [awesome list](https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators)
  - **Scion** (GoogleCloudPlatform; Apache-2.0; pre-1.0): Claude Code, Gemini CLI, Codex and OpenCode teams, with delegation and shared worktrees. "Not an officially supported Google product." — [Scion GitHub](https://github.com/GoogleCloudPlatform/scion)
  - **Crewly** (MIT): role-based team on Claude Code, Codex or Gemini CLI, with a dashboard of live terminals. — [GitHub](https://github.com/stevehuang0115/crewly)
  - **Crewplane** (Apache-2.0): resumable Markdown workflows over Claude Code, Codex and Gemini CLI. — [GitHub](https://github.com/crewplaneai/crewplane)
  - **zeroshot** (MIT): runs tasks through a team-defined graph over Claude Code, Codex, Copilot CLI or Pi. — [GitHub](https://github.com/the-open-engine/zeroshot)
  - **Olympus Coder** (Apache-2.0): desktop app plus headless server, where a lead agent steers Claude Code, Codex and ACP agents. — [GitHub](https://github.com/martianacademy/olympus-coder)
  - **Kraft** (Apache-2.0): one worktree per task. Claude Code is the default, with Codex and Gemini CLI as step runners. Attempts and spend are capped, and approvals happen in a web UI, on a phone, or via CLI. — [GitHub](https://github.com/itsOmidKarami/kraft)
  - **lpm** (MIT): desktop app for Claude Code, Codex, Gemini CLI, Cursor CLI and OpenCode, one worktree each, with iOS and Android companions. — [GitHub](https://github.com/gug007/lpm)
  - **Caprock** (Apache-2.0): local app for Claude Code, Codex, OpenCode and Gemini CLI. Shows cost per session and how close you are to plan limits, and has an iPhone companion for approvals. — [GitHub](https://github.com/dspv/caprock)
  - **agent-manager** (Apache-2.0): TUI with persistent tmux sessions for Claude Code, Codex, OpenCode and Gemini CLI. — [GitHub](https://github.com/YoanWai/agent-manager)
  - **Helmor** (Apache-2.0): local IDE orchestrating Claude Code and Codex across worktrees. **Ruflo** (MIT, formerly Claude Flow): Claude Code and Codex swarms. **ccswarm** (MIT, Rust). **handoff** (MIT): delegates from Claude Code or Codex to other models in the background. — [awesome list](https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators)
  - **Agentastic.dev** (closed source, free, macOS) and **Lanes** (macOS): Claude Code, Codex and Gemini CLI in worktrees with boards. — [awesome list](https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators)
- **Multica** (multica-ai): "team workspace for coding agents". Connects Antigravity, Claude Code, Codex and others to one shared board. Self-hostable. — [Multica GitHub](https://github.com/multica-ai/multica); [multica.ai](https://multica.ai/)
- **oh-my-claudecode** (teams-first orchestration inside Claude Code) and **oh-my-codex** (workflow layer for Codex only) are single-vendor workflow layers. — [oh-my-claudecode](https://github.com/yeachan-heo/oh-my-claudecode); [awesome list](https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators)
- **multi-agent-orchestrator-skill** (hyw007726): a skill plus Node runtime that splits one large job into supervised worker runs across Claude Code, Codex and Gemini CLI, with worktree isolation, validation and restarts. — [GitHub](https://github.com/hyw007726/multi-agent-orchestrator-skill)
- "No single open-source tool yet dynamically routes tasks between Claude, Codex, and Gemini by task type." — [search summary of Augment/zuse guides](https://www.augmentcode.com/tools/open-source-agent-orchestrators)
- Caution: some listings look like SEO or promotional repos. For example, "multi-model-dev-sync" has an unverifiable clone URL. — [search result](https://github.com/aaronbarca35-hub/multi-model-dev-sync)

### Inferences
- Most of the long tail are one-person projects, likely to churn. A power user should either adopt one of the high-star, high-cadence tools (T3 Code, Paseo, Orca, OpenHands) or build a thin custom harness. Small repos are best mined for ideas, such as Kraft's spend caps, Caprock's plan-limit display, and Orchestrator.inc's routing of CI failures back to workers.

### Gaps
- I did not search Hacker News, Reddit or X threads directly in this pass, so community sentiment and reliability reports are missing.
- Star counts and last-release dates for most awesome-list entries are not given in the list.

## Quota-aware routing between vendors; daemon plus phone or web UI

### Takeaway
Daemon plus phone/web control is now common (T3 Code, Paseo, Happy, Orca, Orchestrator.inc, Conductor Pro, Agent Deck web UI, OpenHands, Termote, Hub). True quota-aware cross-vendor failover exists only in small 2026 projects (Friday, Sno Station, Yardlet, AIWorks, Caprock as a display only). None of the major tools advertises automatic failover across vendors' subscription quotas.

### Cited Findings
- **Quota or limit-handling tools** — [awesome list](https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators):
  - **Friday** (MIT): Claude Code, Codex, Gemini CLI and others on a shared board. Hands work to another agent when one hits its usage limit. — [GitHub](https://github.com/splashxmoon/friday)
  - **Sno Station** (Apache-2.0): Codex, Claude Code, Cursor, Hermes and OpenClaw. When one agent is rate-limited, another resumes the task from shared memory. — [GitHub](https://github.com/sno-ai/sno-station)
  - **Yardlet** (MIT, macOS): Claude Code, Codex, OpenCode and Cursor Agent. Tracks usage limits across several accounts, and tasks can hand work to each other. — [GitHub](https://github.com/zzunkie/yardlet)
  - **AIWorks** (MIT, Windows, early preview): keeps going through usage limits. — [GitHub](https://github.com/netbka/aiworks)
  - **Caprock**: shows how close you are to plan limits per agent, without routing. — [GitHub](https://github.com/dspv/caprock)
  - **Brow** (GPL-3.0, macOS 26+): Claude-only switching between accounts, showing 5-hour and weekly limits. Multi-account switching like this may break Anthropic's terms (my inference). — [GitHub](https://github.com/efim0v/brow)
- **Daemon plus phone/web tools**: T3 Code (one server; desktop, web, iOS and Android; LAN, Tailscale or T3 Connect) — [GitHub](https://github.com/pingdotgg/t3code). Paseo (daemon, end-to-end encrypted relay, Expo mobile and web, CLI, SDK) — [GitHub](https://github.com/getpaseo/paseo). Happy (Happy Agent runtime plus encrypted relay; iOS and Android; no web) — [Happy](https://happy.engineering/docs/comparisons/alternatives/). Termote (Go binary streaming tmux panes to phone or browser), Hub by Icons8 (web plus Telegram bot, with a watchdog for loops and silent sessions), life (always-on Claude Code team over Tailscale), SpaceApp (Docker web workspace for Claude, Codex, OpenCode and Gemini panes), Coven (Rust daemon with PTY sessions, SQLite history and a socket API) — [awesome list](https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators).
- Conductor's mobile and cloud features need Pro ($50/mo); the iPhone remote is experimental. — [Happy comparisons](https://happy.engineering/docs/comparisons/alternatives/)

**Subscription-login policy (this decides which tools are viable on Max, Plus and AI Pro plans)**
- Anthropic: server-side blocking of subscription OAuth tokens in third-party tools such as OpenCode began on Jan 9, 2026. The ban was written into the docs around Feb 19, 2026. OpenCode removed its Anthropic OAuth code after legal requests (PR #18186, Mar 2026). Reports say Pro and Max stopped covering third-party tools (OpenClaw, OpenCode) from Apr 4, 2026. — [falcao.org](https://falcao.org/posts/anthropic-claude-access-crackdown-ecosystem-fallout/); [alternativeto, Feb 2026](https://alternativeto.net/news/2026/2/anthropic-officially-bans-using-subscription-authentication-for-third-party-claude-use); [zbuild](https://www.zbuild.io/resources/news/opencode-blocked-anthropic-2026); [Shareuhack](https://www.shareuhack.com/en/posts/opencode-anthropic-legal-controversy-2026)
- A Dec 2026 reseller page (checked 2026-12-06, unverified) quotes the Claude Code legal docs: "external tools and Agent SDK integrations must use API keys via Claude Console or a supported cloud provider". It also says the Usage Policy effective Nov 12, 2026 bars "resell, proxy, or otherwise provide access to Claude through unauthorized means". It claims Claude Code v2.1.337 blocks cross-boundary `CLAUDE_CODE_OAUTH_TOKEN` sessions at runtime. It does **not** say whether launching the unmodified `claude` binary from a wrapper (Conductor, Claude Squad, T3 Code style) is allowed. — [qcode.cc](https://qcode.cc/en/claude-pro-max-oauth-third-party-harness-ban-policy)
- Secondary sources disagree on the Agent SDK. One says subscription tokens are barred even in the Agent SDK; another says only third-party harnesses that reuse tokens are banned, while the official CLI keeps working on subscriptions. — [bswen](https://docs.bswen.com/blog/2026-03-09-claude-code-sdk-third-party-harness/); [creeta](https://news.creeta.com/en/claude-code-oauth-block-2026-third-party-tools/)
- OpenAI went the opposite way. At DevDay it announced "Sign in with ChatGPT", which lets Plus and Pro subscribers use their Codex allowance in third-party developer tools, with 16 launch partners including OpenCode (secondary write-up). — [daily.dev](https://daily.dev/posts/openai-makes-sign-in-with-chatgpt-a-way-to-use-your-subscription-in-third-party-developer-tools-7ewaoo6ze). Earlier, community plugins reused the Codex OAuth flow "for personal development use only". — [opencode-openai-codex-auth](https://github.com/cykonova/ai-opencode-openai-codex-auth)
- Tools that drive the official CLIs (T3 Code: "doesn't resell tokens; use the agents you're already signed in to"; Happy: "reusing subscriptions you already pay for") rely on each CLI's own login. — [T3 Code](https://github.com/pingdotgg/t3code); [Happy](https://happy.engineering/docs/comparisons/alternatives/)

### Inferences
- The safest design for this user is a harness that only spawns the unmodified official `claude`, `codex` and `gemini`/Antigravity CLIs on the same machine, each using its own login, and never extracts or forwards OAuth tokens. That is how T3 Code, Paseo, Happy, Conductor and Claude Squad work. Even so, Anthropic's wording ("unmodified Anthropic apps", "Agent SDK integrations must use API keys") leaves headless `claude -p` driven by a custom orchestrator in a gray zone. Anything that proxies Claude subscription traffic (claude-code-router-style proxies, OpenCode with Claude OAuth) is clearly out.
- Quota-aware routing will most likely have to be custom-built. Small projects (Friday, Sno Station, Yardlet) show it can be done: detect the limit-reached message, then hand the task to another vendor's CLI with a shared summary or memory.

### Gaps
- No primary Anthropic document was fetched. The exact Dec 2026 legal wording, and whether wrapper tools that spawn the CLI are explicitly allowed, still need checking at code.claude.com/docs legal and compliance pages.
- **Google AI Pro, Gemini CLI and Antigravity**: no sources found on whether Google allows its subscription logins in third-party harnesses, or on Gemini CLI and Antigravity quota specifics in Dec 2026.
- The exact OpenAI DevDay 2026 announcement date and partner list were not verified from a primary source.

## Is ACP supported by Claude Code, Codex and Gemini CLI? Can it be a uniform control layer?

### Takeaway
Yes, with caveats. As of Oct 2026, Gemini CLI (`gemini --acp`) and Antigravity have native ACP support, while Claude Code and Codex reach ACP only through adapters maintained by the ACP project (`@agentclientprotocol/claude-agent-acp`, `@agentclientprotocol/codex-acp`). Around 40 to 50 agents are in the ACP registry, and many orchestrators (T3 Code, Zuse, Vibe Kanban, OpenHands, Olympus) accept "any ACP agent". So ACP works as a uniform control layer. The big risk is the Claude adapter: it is built on the Claude Agent SDK, and Anthropic's terms say Agent SDK integrations must use API keys.

### Cited Findings
- ACP registry, as of Oct 2026: Claude Code is adapter-only (`npx @agentclientprotocol/claude-agent-acp`, id `claude-acp`; it does not support ACP "by itself"). Codex CLI is adapter-only (`npx @agentclientprotocol/codex-acp`). Gemini CLI is native (`gemini --acp`) and was "the first ACP agent". Google Antigravity is native (`agy_acp_server.par`, id `antigravity-acp`). Also native: OpenCode, Goose, Cline, Kilo, Copilot CLI, cursor-agent, Junie, Qwen, Kimi, Mistral Vibe, Auggie, Factory Droid, Devin and Grok Build. Amp and Pi use community adapters. The registry lists 41 agents, and the directory has 50+. — [AgentRQ, 2026-10-02](https://agentrq.com/blog/which-coding-agents-support-acp-agent-client-protocol)
- Adapter package names have changed: older listings use `@zed-industries/codex-acp`, and some docs give the Gemini flag as `--experimental-acp`. — [search summary](https://agentclientprotocol.com/get-started/agents); [CodeCompanion ACP docs](https://codecompanion.olimorris.dev/configuration/adapters-acp)
- ACP clients include Zed (which created the protocol), JetBrains IDEs, Neovim (CodeCompanion, avante.nvim), Emacs (agent-shell), AgentRQ's ACP Gateway (driven by a task board), acp-ui (desktop, mobile and web), acp-server (runs Claude Code, Codex and Gemini CLI from a browser), and OpenHands Agent Canvas. — [AgentRQ](https://agentrq.com/blog/which-coding-agents-support-acp-agent-client-protocol); [acp-ui](https://github.com/formulahendry/acp-ui); [acp-server](https://github.com/kinshuksarabhai/acp-server); [OpenHands](https://docs.openhands.dev/openhands/usage/agent-canvas/acp-agents)
- Orchestrators that accept any ACP agent: T3 Code, Zuse, Vibe Kanban (ACP registry), OpenHands, Olympus Coder, and Happy (ACP in beta). — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators); [Happy](https://happy.engineering/docs/comparisons/alternatives/)
- Anthropic's crackdown also hit Zed's ecosystem (the falcao.org article title covers "OpenCode, Zed, and the Wider Tooling Ecosystem"). — [falcao.org](https://falcao.org/posts/anthropic-claude-access-crackdown-ecosystem-fallout/)
- Claude Code docs, as quoted second-hand: "external tools and Agent SDK integrations must use API keys". — [qcode.cc](https://qcode.cc/en/claude-pro-max-oauth-third-party-harness-ban-policy)

### Inferences
- **For a custom harness**: ACP is the best common protocol for Gemini, Antigravity, OpenCode and many others. For Codex, the codex-acp adapter is viable. For Claude Code, the ACP adapter probably means API-key billing or a policy gray zone on a Max subscription. A safer Claude path is to drive the official `claude` CLI directly (in interactive tmux/PTY, or headless `claude -p --output-format stream-json` within whatever the terms allow), then wrap it behind an ACP-shaped interface in your own harness. This is inference; check the adapter's README for how it handles authentication.
- ACP standardizes sessions, prompts, tool-call and permission events, and diffs. It does not standardize worktrees, quotas or cross-agent review, so those remain harness responsibilities.

### Gaps
- I did not confirm whether `claude-agent-acp` can authenticate with a Claude Max login, or whether Anthropic forbids that. Its README needs checking.
- I did not confirm whether Anthropic or OpenAI plan native ACP support.
- The Codex `app-server` JSON-RPC protocol (Codex's own control API, used by the ChatGPT app and the VS Code extension) was not researched in this pass. It may be a better Codex integration point than ACP.

## Reusable components (libraries and protocols) vs end-user apps

### Takeaway
Most tools are end-user apps. The pieces worth reusing in a custom harness are the ACP protocol and its registry adapters; Paseo's daemon, WebSocket API, MCP server and TypeScript SDK (`@getpaseo/client`); T3 Code's MIT server; the Codex and Claude ACP adapters; Coven's Rust PTY daemon and socket API; and small terminal tools (workmux, cmux, Termote). All of these are permissively licensed except where noted.

### Cited Findings
- Paseo is split into packages: `packages/server` (agent process orchestration, WebSocket API, MCP server), `packages/relay` (end-to-end encrypted transport), plus a CLI and a TypeScript client SDK. Apache-2.0. — [Paseo GitHub](https://github.com/getpaseo/paseo)
- T3 Code is MIT, but the name and branding are excluded, so forks must rebrand. — [T3 Code GitHub](https://github.com/pingdotgg/t3code)
- Coven (MIT): Rust daemon and CLI running Codex and Claude Code as PTY sessions, with SQLite history and a local socket API. — [awesome list](https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators)
- ACP adapters: `@agentclientprotocol/claude-agent-acp`, `@agentclientprotocol/codex-acp`; the ACP registry lists the launch commands. — [AgentRQ](https://agentrq.com/blog/which-coding-agents-support-acp-agent-client-protocol)
- workmux (MIT): worktree plus window per task for tmux, Zellij, kitty and WezTerm. cmux calls itself "a primitive, not a solution". Its license is GPL for the app and BUSL-1.1 for the server, which limits reuse. — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
- Licenses that restrict reuse: Claude Squad and Zuse (AGPL-3.0), Crush (FSL), Isomux (BSL, free for teams up to 10), Conductor (closed). — [Zuse](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators); [awesome list](https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators)

### Inferences
- **Adopt instead of build**: T3 Code or Paseo running on the Mac mini as the daemon covers most needs: Claude Code, Codex and Antigravity on subscription logins, worktrees, and phone and web control. Gemini CLI is supported only via ACP in T3 Code and "said to work" in Paseo. Both lack quota-aware routing and structured cross-agent review.
- **Build**: a thin custom harness, possibly embedding Paseo's server or SDK or speaking ACP. It is justified mainly to add quota-aware routing across Max, Plus and AI Pro, automatic review by a second vendor (for example Codex reviewing Claude's diff), and policy-safe Claude invocation.
- **Memory on 16 GB Macs**: a headless daemon (Paseo CLI, `t3` server, tmux-based Agent Deck) is lighter than running several Electron apps. This is inference.

### Gaps
- No source compared the APIs of Paseo, T3 Code and Coven in depth.
- Built-in cross-agent review (one vendor's agent reviewing another's diff) is mentioned only for Orchestrator.inc (CI and review failures routed back to workers) and T3 Code (agent-to-agent handoff). I found no tool with a first-class "second-vendor review" feature.
