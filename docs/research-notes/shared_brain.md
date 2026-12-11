# Shared brain across Claude Code, Codex CLI, Gemini CLI / Antigravity (as of Dec 2026)

Big context finding up front: **Gemini CLI is being replaced by Antigravity CLI (`agy`)**. Google announced it 2026-05-19 and cut consumer access around 2026-06-18. So "Gemini CLI + Antigravity" now mostly means one product family, with an IDE and a CLI that keep separate config trees under `~/.gemini/`. Sources are listed per question below.

## Q1. Rule/config sync: Ruler, rulesync, AGENTS.md, Agent Skills, MCP config locations, hooks

### Takeaway
rulesync is the more complete sync tool. It covers rules, MCP, commands, subagents, skills, hooks and permissions for Claude Code, Codex and Antigravity (IDE + CLI), with a global mode and import from existing configs. Ruler is simpler and project-scoped: it covers rules, MCP and skills, has no hooks, and writes no Antigravity MCP output. All four tools now accept AGENTS.md in some form, and all of them read SKILL.md skill folders. So one source tree of `AGENTS.md` + `skills/` + an MCP manifest plus a generator is a workable design. The paths differ per tool, and Antigravity's paths are still moving.

### Cited Findings

**Antigravity CLI replaced Gemini CLI**
- Google announced Antigravity CLI (`agy`) on 2026-05-19. Gemini CLI ended for consumer accounts around 2026-06-18. Gemini Code Assist Standard/Enterprise users and paid Gemini API keys keep Gemini CLI. — [botmonster](https://botmonster.com/coding/gemini-cli-dead-migrate-antigravity-cli-2026/); [geminicli.com "Gemini CLI is moving to Antigravity"](https://geminicli.com/); [gemini-cli discussion #27274](https://github.com/google-gemini/gemini-cli/discussions/27274)
- `agy plugin import gemini` converts Gemini CLI extensions to Antigravity plugins. agy reads GEMINI.md unchanged and also reads AGENTS.md. — [pasqualepillitteri.it migration guide](https://pasqualepillitteri.it/en/news/3422/antigravity-cli-agy-install-migrate-gemini-cli); [Antigravity gcli-migration doc](https://www.antigravity.google/docs/cli/gcli-migration)
- Antigravity CLI is a closed-source binary, while Gemini CLI was open-source TypeScript. One source says it can run Gemini, Claude and gpt-oss models. — [tecadmin](https://tecadmin.net/install-antigravity-cli-on-linux/); [aq.dev](https://aq.dev/agents/antigravity/)
- rulesync says Antigravity 2.0 splits into an IDE and a CLI (`agy`) with separate global config trees, and that in global mode both write the root rule to `~/.gemini/GEMINI.md`. — [rulesync README](https://github.com/dyoshikawa/rulesync)

**AGENTS.md adoption**
- **Codex** (official docs): global instructions in `~/.codex/AGENTS.md`, repo instructions in `AGENTS.md` at the root or in nested directories. — [Codex customization docs](https://developers.openai.com/codex/concepts/customization)
- **Claude Code**: several third-party write-ups say native AGENTS.md support shipped in v2.1.277 (2026-09-18) as a fallback. AGENTS.md is read only when no CLAUDE.md applies to the directory or any parent. A setting, `claude-md-and-agents-md`, loads both, and CLAUDE.md wins on overlaps. The same sources say it does not read AGENTS.local.md, AGENTS.override.md or `.agents/`, and that it is reportedly not yet available on Bedrock/Vertex/Foundry. — [devops.com](https://devops.com/claude-code-adds-agents-md-fallback-cutting-instruction-file-sprawl); [dev.to/valyuai](https://dev.to/valyuai/claude-code-now-supports-agentsmd-natively-heres-how-it-actually-works-5nl); [kuberneteslab.dev](https://kuberneteslab.dev/en/blog/agents-md-native/)
  - A CLAUDE.local.md counts as a CLAUDE.md, so adding one silently disables the AGENTS.md fallback. — [rohitraj.tech](https://rohitraj.tech/notes/claude-code-agents-md-vs-claude-md-precedence-2026)
  - Conflicting source: a gist that checked the docs on 2026-06-03 says Claude Code reads only CLAUDE.md and recommends an `@AGENTS.md` import or a symlink. It predates 2.1.277. — [yurukusa gist](https://gist.github.com/yurukusa/d36197848911f025add142abefcde685)
  - An unverified claim says a later update put loading behind a remote feature flag until 2.1.280. — [omidsaffari.com](https://omidsaffari.com/blog/how-to-make-claude-code-read-agents-md-2-1-277)
  - The robust portable pattern is `@AGENTS.md` inside CLAUDE.md, which works on all versions. — [yurukusa gist](https://gist.github.com/yurukusa/d36197848911f025add142abefcde685)
- **Antigravity / agy**: reads AGENTS.md and GEMINI.md. — [pasqualepillitteri.it](https://pasqualepillitteri.it/en/news/3422/antigravity-cli-agy-install-migrate-gemini-cli)
- **Gemini CLI**: Ruler writes Gemini CLI rules to `AGENTS.md`. — [Ruler README](https://github.com/intellectronica/ruler)

**Agent Skills (SKILL.md)**
- **Codex** (official docs): skill folders live in `$HOME/.agents/skills` and repo `.agents/skills`. Codex loads only the metadata up front and reads SKILL.md when a skill is chosen. `skills.config` in config.toml enables or disables skills per path. — [Codex customization](https://developers.openai.com/codex/concepts/customization); [Codex config reference](https://developers.openai.com/codex/config-reference)
- **Claude Code**: user skills in `~/.claude/skills/`, project skills in `.claude/skills/`. — [Claude Code settings docs](https://code.claude.com/docs/en/settings); [Ruler README](https://github.com/intellectronica/ruler)
- **Antigravity**: reportedly shipped Agent Skills in v1.14.2 (2026-01-13). Workspace skills go in `.agents/skills/`, with legacy `.agent/skills/` still read. — [mcp.directory cross-agent skills](https://mcp.directory/blog/cross-agent-skills-cursor-codex-cline-antigravity-gemini-mastra-portability)
  - The global skills path conflicts between sources: `~/.gemini/config/skills/`, `~/.gemini/antigravity/skills/` (IDE) and `~/.gemini/antigravity-cli/skills/` (CLI, "global shared path" per the CLI docs). A forum thread says the official docs lag the product. — [dev.to/gde Antigravity MCP+skills](https://dev.to/gde/configuring-mcp-servers-and-skills-for-antigravity-cli-and-ide-2bh0); [Antigravity CLI plugins doc](https://antigravity.google/docs/cli/plugins); [Google AI dev forum](https://discuss.ai.google.dev/t/global-skills-location-for-antigravity-ide/172509)
- **Gemini CLI**: conflicting. Some lists call it a native SKILL.md reader using `.gemini/skills/` or `.agents/skills/`. One blog says its frontmatter parser keeps only `name` and `description` and drops every other key. — [blog.serghei.pl](https://blog.serghei.pl/posts/agent-skills-101/); [mcp.directory](https://mcp.directory/blog/cross-agent-skills-cursor-codex-cline-antigravity-gemini-mastra-portability)
- `.agents/skills/` (repo) and `~/.agents/skills` (Codex) are converging as the vendor-neutral location. Claude Code still uses `.claude/skills/`. — sources above

**MCP config formats and locations**
- **Claude Code**: `.mcp.json` at the project root (project scope), `~/.claude.json` (user and local scope). `claude mcp add` defaults to local scope; pass `--scope project|user` to change that. — [Claude Code MCP docs](https://code.claude.com/docs/en/mcp); [MCP quickstart](https://code.claude.com/docs/en/mcp-quickstart)
  - A GitHub issue reports `--scope user` entries being written under per-project keys in one version. — [anthropics/claude-code#16728](https://github.com/anthropics/claude-code/issues/16728)
- **Codex**: TOML `[mcp_servers.<name>]` tables in `~/.codex/config.toml`, plus project `.codex/config.toml`, which loads only for trusted projects. Profiles live in `~/.codex/<profile>.config.toml`. `-c mcp_servers.x.enabled=false` gives one-off overrides. — [Codex config-advanced](https://developers.openai.com/codex/config-advanced.md); [Codex config reference](https://developers.openai.com/codex/config-reference)
- **Gemini CLI**: `mcpServers` in `.gemini/settings.json`, or `~/.gemini/settings.json` globally. — [Ruler README](https://github.com/intellectronica/ruler)
- **Antigravity**: current docs say `~/.gemini/config/mcp_config.json` globally and `.agents/mcp_config.json` per workspace. Older guides, and the IDE's "View raw config" button, point to `~/.gemini/antigravity/mcp_config.json`. Plugins bundle MCP config under `~/.gemini/antigravity-cli/plugins/<name>/`. — [dev.to/gde](https://dev.to/gde/configuring-mcp-servers-and-skills-for-antigravity-cli-and-ide-2bh0); [CoinGecko Antigravity guide](https://docs.coingecko.com/docs/ai-agent-hub/antigravity); [Antigravity IDE MCP doc](https://www.antigravity.google/docs/ide/mcp)

**Hooks**
- **Claude Code**: hooks are configured in `settings.json` at user (`~/.claude/settings.json`), project (`.claude/settings.json`) and local (`.claude/settings.local.json`) scope. — [Claude Code settings docs](https://code.claude.com/docs/en/settings)
- **Codex** (official): lifecycle hooks come from `hooks.json` files or inline `[hooks]` / `[[hooks.PreToolUse]]` tables in `~/.codex/hooks.json`, `~/.codex/config.toml`, `<repo>/.codex/hooks.json` or `<repo>/.codex/config.toml`. Project hooks load only for trusted projects. A third-party page saying "Codex has no hooks" is outdated. — [Codex config-advanced](https://developers.openai.com/codex/config-advanced.md)
- **Antigravity**: hooks go in `hooks.json` inside `.agents/` or `~/.gemini/config/`. For the CLI they can also come from a plugin's `hooks.json` or the primary `settings.json`. — [Antigravity customization discovery](https://antigravity.google/docs/customization-discovery?tab=cli); [dev.to/gde](https://dev.to/gde/configuring-mcp-servers-and-skills-for-antigravity-cli-and-ide-2bh0)

**Ruler (intellectronica/ruler)**
- Marked "Beta Research Preview". It concatenates `.ruler/*.md` into each agent's rules file across about 33 agents. MCP config comes from `ruler.toml`. Skills (experimental, on by default) are copied from `.ruler/skills/<name>/SKILL.md`. Subagents are experimental and off by default. It has `.gitignore` management, `.bak` backups and a `revert` command. Hooks are not mentioned. — [Ruler README](https://github.com/intellectronica/ruler)
- Per-agent outputs:
  - Claude: `CLAUDE.md`, `.mcp.json`, `.claude/skills/`, `.claude/agents/`
  - Codex: `AGENTS.md`, `.codex/config.toml` (requires `CODEX_HOME` set to the project's `.codex`), `.agents/skills/`, `.codex/agents/*.toml`
  - Gemini CLI: `AGENTS.md`, `.gemini/settings.json`, `.gemini/skills/`
  - Antigravity: `.agent/rules/ruler.md`, `.agent/skills/`, with no MCP output
  — [Ruler README](https://github.com/intellectronica/ruler)
- Ruler never writes MCP config outside the project root. Its "global" mode only means it falls back to a global source directory, `~/.config/ruler`; it does not write to `~/.claude.json` or `~/.codex/config.toml`. — [Ruler README](https://github.com/intellectronica/ruler)

**rulesync (dyoshikawa/rulesync)**
- MIT licensed, about 1.7k stars, version 44.x or later as of late 2026. It covers about 80 tools and targets. — [rulesync README](https://github.com/dyoshikawa/rulesync)
  - Claude Code: rules, ignore, MCP, commands, subagents, skills, hooks, permissions, plus a Claude Code plugin target.
  - Codex: rules, MCP, commands, subagents, skills, hooks, permissions.
  - Antigravity: separate IDE, CLI and plugin targets.
  - Gemini CLI is not listed as its own target in the current matrix.
- `--global` writes to user-level paths such as `~/.gemini`. `rulesync import` pulls existing CLAUDE.md and other configs into `.rulesync/`. `rulesync convert` translates one tool's config directly into another's. — [rulesync README](https://github.com/dyoshikawa/rulesync)

### Inferences
- For a personal setup across all tools, rulesync with `--global` fits better than Ruler. It writes user-level paths, covers hooks and has targets for both Antigravity surfaces. Ruler suits per-repo rules but would leave global MCP and Antigravity MCP to custom code.
- The fewest-moving-parts option: keep a canonical `~/.agents/AGENTS.md` and `~/.agents/skills/`, then symlink or generate the rest:
  - `~/.claude/CLAUDE.md` containing `@AGENTS.md`
  - `~/.codex/AGENTS.md`
  - `~/.gemini/GEMINI.md`
  - skill symlinks into `~/.claude/skills` and `~/.gemini/antigravity-cli/skills`
  - a small generator that renders one MCP manifest into JSON for Claude, TOML for Codex and JSON for Antigravity

  That is a viable alternative to adopting rulesync wholesale.
- Antigravity's paths (`config/` vs `antigravity/` vs `antigravity-cli/`) are unstable, so any sync tool should look up the live paths on the machine rather than hardcode them.

### Gaps
- I did not fetch agentskills.io or the agents.md site directly, so the official spec text and the canonical adopter list are unverified.
- I could not confirm Claude Code's native AGENTS.md support against Anthropic's own changelog. It rests only on third-party write-ups.
- I could not confirm the current Gemini CLI hooks and skills behaviour from official docs. That matters less now that the product is being retired for consumer accounts.
- I did not check the exact rulesync version, release date, or its global-mode coverage of Codex `~/.codex/config.toml`.

## Q2. Memory systems: which expose MCP, local vs cloud, quality, footprint

### Takeaway
The local, MCP-accessible candidates are claude-mem, Basic Memory, Cognee, the official MCP memory server, Supermemory (local mode), hippo and agentmemory. Mem0's local OpenMemory has reportedly been removed, and its MCP is hosted-only. Letta and Graphiti/Zep are frameworks or engines rather than drop-in shared memory. No source reports RAM footprint, and no independent head-to-head quality benchmark exists.

### Cited Findings
- **claude-mem**:
  - Local by default (SQLite plus Chroma); cloud sync is opt-in, but the Cursor install defaults to the hosted CMEM Pro.
  - Captures automatically: hooks feed an observer model that writes notes, and that model can run on Ollama, LM Studio or an OpenAI-compatible endpoint.
  - Hosts: Claude Code, Cursor and Codex CLI.
  - Apache-2.0, about 119k stars.

  — [dev.to/kitfunso, Nov 2026 comparison](https://dev.to/kitfunso/memory-for-claude-code-codex-and-cursor-7-tools-compared-november-2026-50d4)
  - CMEM Pro is listed at $30/month. — [vectorize.io memory MCP comparison](https://vectorize.io/articles/memory-mcp)
- **Basic Memory**:
  - Stores Markdown files in `~/basic-memory` with a local SQLite index; embeddings run locally with fastembed by default.
  - Writes are manual (`bm_write`); the Claude Code plugin adds session briefings, and auto-capture is opt-in.
  - Setup guides exist for Claude Code, Codex and Cursor.
  - AGPL-3.0, about 4.7k stars, with optional paid cloud sync.

  — [dev.to/kitfunso](https://dev.to/kitfunso/memory-for-claude-code-codex-and-cursor-7-tools-compared-november-2026-50d4); [vectorize.io](https://vectorize.io/articles/memory-mcp)
- **Mem0 / OpenMemory**:
  - The hosted MCP needs a Mem0 account. The OSS library defaults to OpenAI models (`gpt-5-mini`, `text-embedding-3-small`).
  - Reportedly the local Docker OpenMemory was deleted from the monorepo on 2026-07-29, and the mem0-mcp repo was archived in March 2026. Mem0's local answer is now the OSS Mem0 server.
  - One older page still lists OpenMemory as local, which conflicts with the removal reports.

  — [dev.to/kitfunso](https://dev.to/kitfunso/memory-for-claude-code-codex-and-cursor-7-tools-compared-november-2026-50d4); [vectorize.io](https://vectorize.io/articles/memory-mcp); [mnemoverse comparison](https://mnemoverse.com/docs/library/memory-mcp-servers-compared)
- **Cognee**: local knowledge graph by default with optional cloud. It can run free with local models and no API key. It has plugins for Claude Code and Codex and works in Cursor via MCP. Apache-2.0, about 33k stars. — [dev.to/kitfunso](https://dev.to/kitfunso/memory-for-claude-code-codex-and-cursor-7-tools-compared-november-2026-50d4)
- **Supermemory**:
  - The Claude Code plugin is hosted by default; a local option stores data in `~/.supermemory`, with fact extraction via Ollama. URL ingestion still uses a hosted reader.
  - Plugins exist for Claude Code, Codex and Cursor, and Codex shares memory with Claude Code, Cursor and OpenCode.
  - MIT, about 32k stars.

  — [dev.to/kitfunso](https://dev.to/kitfunso/memory-for-claude-code-codex-and-cursor-7-tools-compared-november-2026-50d4)
- **Official MCP memory server**: a reference knowledge graph stored in one local JSONL file. The model writes to it manually through `create_entities` and `add_observations`. — [dev.to/kitfunso](https://dev.to/kitfunso/memory-for-claude-code-codex-and-cursor-7-tools-compared-november-2026-50d4)
- **hippo** (the comparison author's own tool): local SQLite per repo plus a global store. Auto hooks for Claude Code and Codex, and MCP for Cursor. MIT, about 794 stars. Its eval is self-reported. — [dev.to/kitfunso](https://dev.to/kitfunso/memory-for-claude-code-codex-and-cursor-7-tools-compared-november-2026-50d4)
- **agentmemory**: 12 auto-capture hooks for Claude Code, 6 for Codex CLI, and an MCP server for other clients. It self-reports R@5 of 95.2% against mem0 at 68.5% and Letta at 83.2%. This is a single review and is unverified. — [dev.to/andrew-ooo agentmemory review](https://dev.to/andrew-ooo/agentmemory-review-persistent-memory-for-ai-coding-agents-55g2)
- **Graphiti (Zep)**: an open-source temporal knowledge-graph engine with an MCP implementation. Using it directly means building your own user, conversation and storage layers. — [braintrust.dev best agent memory 2026](https://www.braintrust.dev/articles/best-ai-agent-memory-tools-2026); [hackernoon](https://hackernoon.com/agent-memory-is-an-architecture-decision-from-mcp-servers-to-stateful-agents)
- **Letta** (formerly MemGPT): a stateful agent runtime plus memory, rated "High lock-in (must use Letta)". It is not a passive memory layer that CLIs share over MCP. — [dev.to/andrew-ooo](https://dev.to/andrew-ooo/agentmemory-review-persistent-memory-for-ai-coding-agents-55g2); [Letta forum comparison](https://forum.letta.com/t/agent-memory-solutions-letta-vs-mem0-vs-zep-vs-cognee/85)
- **ByteRover**: a memory layer and context tree for coding agents that integrates via MCP. It has a CLI with optional cloud sync and is Elastic-licensed. — [powerdrill best free memory layers](https://chat.powerdrill.ai/blog/best-free-memory-layer-for-coding-agents); [slashdot ByteRover vs Letta](https://slashdot.org/software/comparison/ByteRover-vs-Letta)
- None of the 7 tools in the November 2026 comparison mention Gemini or Antigravity, and none state RAM footprint or pricing. — [dev.to/kitfunso](https://dev.to/kitfunso/memory-for-claude-code-codex-and-cursor-7-tools-compared-november-2026-50d4)

### Inferences
- Any stdio MCP server can be registered in all of Claude Code, Codex and agy, so "MCP-exposed" is the real cross-tool criterion. The plugins and hooks these tools advertise mostly target Claude Code and Codex. On Antigravity they would run as MCP-only (manual recall) unless someone writes Antigravity hooks.
- On a 16 GB Mac, the lightest robust picks are:
  - Basic Memory: Markdown + SQLite + fastembed, human-editable, AGPL.
  - claude-mem in local mode, though Chroma plus an observer LLM is heavier and may want `heavy` for the observer.

  Graph systems (Cognee, Graphiti) need an LLM for extraction, which on local models means more RAM.
- "Curated memory" (facts and notes) and "transcript recall" (Q3) are separate layers. The transcript-search tools in Q3 may cover most of the "unified long-term memory over all transcripts" need without an LLM-extraction memory system.

### Gaps
- I found no source on Serena or Memento in a 2026 memory context. (Serena is primarily a code-symbol/LSP MCP toolkit, not a memory store, but I did not verify this with a 2026 source.)
- No measured RAM or CPU figures for any memory tool.
- No independent quality benchmark; every retrieval score found is self-reported.
- I did not verify Zep's current hosted/self-hosted status or Supermemory's local-mode completeness.

## Q3. Transcript formats/locations and existing cross-agent session search tools

### Takeaway
**cass** (coding_agent_session_search) is the leading off-the-shelf indexer. It is Rust, MIT, v0.12.0, reads 35 connectors including Claude Code, Codex, Gemini CLI, Antigravity and the ChatGPT desktop app, runs hybrid BM25 plus local MiniLM search, and exposes an MCP server. That makes it close to a ready-made "transcript memory" any CLI can query. **Agent Sessions** (a macOS app) and **pond-db** (a Rust crate) are alternatives. Antigravity is the awkward source: its readable log is `transcript_full.jsonl` under the brain folder, and the canonical store is protobuf inside SQLite or encrypted `.pb` files.

### Cited Findings

**Formats and locations**
- **Claude Code**: `~/.claude/projects` (JSONL). **Codex**: `~/.codex/sessions` (rollout JSONL). **Gemini CLI**: `~/.gemini/tmp` (JSON). — [cass search-result summary / cass-tool.com](https://cass-tool.com/)
- **Gemini CLI detail**:
  - Per-project folder under `~/.gemini/tmp/`, named either by a SHA-256 hash of the project path or by a friendly slug mapped in `~/.gemini/projects.json`.
  - Files are named `session-{date}-{short-hash}.json`.
  - Format changed: older files are a JSON array (leading `[`), newer ones are JSONL, so a parser should handle both.
  - Top-level fields: `sessionId`, `projectHash`, `startTime`, `lastUpdated`, `messages`.

  — [Gemini CLI session-management docs](https://geminicli.com/docs/cli/session-management/); [toolpath-gemini paths.rs](https://docs.rs/toolpath-gemini/0.4.0/src/toolpath_gemini/paths.rs.html); [llm-memory-research schema](https://lin-guanguo.github.io/llm-memory-research/agent-cli/gemini-session-file-schema/); [sidecar geminicli adapter](https://pkg.go.dev/github.com/marcus/sidecar@v0.74.1/internal/adapter/geminicli)
- **Antigravity CLI transcripts**:
  - Location: `~/.gemini/antigravity-cli/brain/<conversation-uuid>/.system_generated/logs/transcript.jsonl`, plus `transcript_full.jsonl` in the same folder with untruncated fields.
  - Each line is one step, with fields `step_index`, `source` (USER_EXPLICIT / MODEL / SYSTEM), `type`, `status`, `created_at`, `content`, `tool_calls`, `thinking` and `truncated_fields`.
  - `type` values include USER_INPUT, PLANNER_RESPONSE, RUN_COMMAND, VIEW_FILE, GREP_SEARCH, SEARCH_WEB and CODE_ACTION.
  - Prompts are wrapped in `<USER_REQUEST>`. Tool results link to their calls only by position.
  - No working directory or version is recorded; the model must be inferred from a "Model Selection" line.

  — [Agent Sessions Antigravity guide](https://jazzyalex.github.io/agent-sessions/guides/antigravity-cli-local-history.html)
- **Antigravity IDE (editor) brain folders**:
  - `~/.gemini/antigravity/brain/<id>/` holds only Markdown artifacts (`task.md`, `implementation_plan.md`, `walkthrough.md`), each with `.metadata.json` / `.resolved` siblings, plus screenshots. There is no message log.
  - `~/.gemini/antigravity-ide/brain` and `~/.gemini/antigravity-backup/brain` may hold duplicates.

  — [Agent Sessions Antigravity guide](https://jazzyalex.github.io/agent-sessions/guides/antigravity-cli-local-history.html)
- **Antigravity canonical store**: protobuf inside SQLite `.db` files, with older sessions in encrypted `.pb` files under `~/.gemini/`. There is no built-in export, and a feature request for chat-history export is open on the antigravity-cli repo. — [antigravity-conversation-exporter](https://github.com/mehdawimohamed/antigravity-conversation-exporter); [antigravity-session-export](https://github.com/deveduar/antigravity-session-export); [antigravity-cli issue #672](https://github.com/google-antigravity/antigravity-cli/issues/672)
  - Exporters: agy-reader, agy-conversation-export (Markdown, clipboard or JSONL, with "0-token hooks"), antigravity-session-export (Python, read-only, dedups across surfaces, `cryptography` optional for offline `.pb`). — [agy-reader](https://github.com/mjacobs/agy-reader); [agy-conversation-export](https://github.com/WesleyXuZzz/agy-conversation-export); [antigravity-session-export](https://github.com/deveduar/antigravity-session-export)

**cass**
- Searches 35 connectors, including Antigravity at `~/.gemini/antigravity` and the ChatGPT desktop app at `Application Support/com.openai.chat`. It does not mention ChatGPT web or claude.ai web exports. — [cass-tool.com](https://cass-tool.com/)
- Search engine is "frankensearch": Quill BM25 lexical search (prefix, phrase, boolean, wildcard), an f16 vector index and RRF fusion (k=60). Semantic search uses local MiniLM (about a 90 MB download via `cass models install`), or a hash embedder needing no download. Hybrid is the default. — [cass-tool.com](https://cass-tool.com/)
- `cass serve --stdio --mcp` exposes 9 MCP tools (search, status, reload, unload and others). Robot mode `--robot`/`--json` has stable exit codes. Bare `cass` launches a TUI, so agents must never run it without flags. — [cass-tool.com](https://cass-tool.com/); [cass SKILL.md](https://github.com/Dicklesworthstone/coding_agent_session_search/blob/main/SKILL.md)
- Local-only: the only network use is the model download, hourly update checks (disable with `CASS_SKIP_UPDATE=1`), opt-in external embedders and optional SSH sync from other machines. MIT with an OpenAI/Anthropic rider. Installs via Homebrew (`dicklesworthstone/tap/cass`). — [cass-tool.com](https://cass-tool.com/)
- About 1.3k stars and about 7.9k commits. Rust. — [GitHub repo](https://github.com/dicklesworthstone/coding_agent_session_search)
- HN Show HN thread exists. — [HN 46130481](https://news.ycombinator.com/item?id=46130481)

**Agent Sessions (jazzyalex)**
- A macOS app indexing Antigravity, Codex, Claude Code, Copilot, Cursor, OpenCode and more. It is read-only and uploads nothing.
- It scans `antigravity/brain` and `antigravity-cli/brain` but not `transcript_full.jsonl`.
- It builds `agy` resume commands.
- Format support is verified through Antigravity 1.1.14 and re-checked weekly.

— [Agent Sessions guide](https://jazzyalex.github.io/agent-sessions/guides/antigravity-cli-local-history.html)

**pond-db**
- A Rust crate, "Lossless storage and hybrid search for sessions from any AI agent client". It includes a claude.ai export adapter. — [pond claude_ai_export.rs](https://docs.rs/pond-db/0.3.2/src/pond/adapter/claude_ai_export.rs.html)

**Others**
- agentgrep has an Antigravity CLI backend. — [agentgrep docs](https://agentgrep.org/backends/antigravity-cli/)

### Inferences
- cass already covers the local-transcript half of the "unified long-term memory" goal and is MCP-accessible from all three CLIs, with a small footprint (a Rust binary plus a 90 MB MiniLM model). The missing piece is ChatGPT web and claude.ai export ingestion. Two options:
  - Use pond-db, which has a claude.ai adapter.
  - Convert the exports into a format cass already reads, or into a separate FTS5/sqlite-vec index served by a small custom MCP.
- cass's SSH sync suggests it could merge transcripts from the Mac mini as well.
- For Antigravity, index `transcript_full.jsonl` rather than decoding protobuf. Dedup across `antigravity`, `antigravity-cli`, `antigravity-ide` and `antigravity-backup`.

### Gaps
- Codex's state SQLite (the thread index) is not documented in anything I found. The rollout JSONL record schema (event types) was not fetched.
- Claude Code's JSONL record schema was not fetched. It is well known locally, but I have no 2026 source.
- I did not confirm whether cass reads Antigravity's `antigravity-cli/brain/.../transcript_full.jsonl` or only `~/.gemini/antigravity`.
- I did not check cass's indexing RAM use on large histories.

## Q4. Export formats: ChatGPT and claude.ai, plus importers

### Takeaway
A ChatGPT export is a `conversations.json` array of conversations. Each conversation holds a `mapping` tree of nodes (with `parent` and `children`) and a `current_node` pointer, so a parser walks from `current_node` up through the parents and reverses the result. A claude.ai export is a `conversations.json` with `uuid`, `name`, `created_at`, `updated_at`, `account` and `chat_messages`. Each message has `uuid`, `sender` (human/assistant), `created_at`, `text` and/or a `content` block array, plus `attachments` and `files`. Sources disagree on whether `text` or `content` is the reliable field, so read both.

### Cited Findings
- **ChatGPT export structure**:
  - Top level is an array of conversations with `id`, `title`, `create_time`, `update_time`, `mapping` and `current_node`.
  - Each `mapping` node has `id`, `message`, `parent` and `children`.
  - A `message` has `id`, `author.role`, `create_time`, `content.content_type`, `content.parts[]` and `metadata.model_slug`.

  — [llm-conversations-viewer formats doc](https://tomzxcode.github.io/llm-conversations-viewer/docs/formats)
- **ChatGPT parsing gotchas**:
  - The root node has `message: null`; skip it.
  - `parent` can point at a node missing from partial exports; treat that as a second root.
  - `weight: 0` marks deprioritized or superseded branches; usually drop them.
  - Some exports use a flat `messages` array instead of `mapping`.
  - Content can sit in parts, text, result or thoughts; fall back through them in that order.

  — [dev.to mapping-tree parser](https://dev.to/_0db220eb1b87373faff664/parsing-chatgpts-nested-mapping-tree-and-export-zips-in-zero-dependency-browser-js-31cb); [levelup "your ChatGPT history is a tree"](https://levelup.gitconnected.com/your-chatgpt-history-is-a-tree-not-a-transcript-2026-5660ceb301d4)
- The ChatGPT export format has changed over time, so older scripts break. — [OpenAI community thread](https://community.openai.com/t/decoding-exported-data-by-parsing-conversations-json-and-or-chat-html/403144)
- ChatGPT importers: getaifs/chatgpt-export (an agent SKILL that parses exports), DarkIlluminatus web viewer and splitter, wingedpig Go-to-Markdown. — [getaifs/chatgpt-export](https://github.com/getaifs/chatgpt-export); [DarkIlluminatus](https://github.com/DarkIlluminatus/ChatGPT-Exported-conversations.json-parser-viewer-and-splitter-web-frontend); [wingedpig](https://wingedpig.com/2023/04/23/chatgpt-parse-export/)
- **claude.ai export as read by pond-db's adapter**:
  - Conversation fields: `uuid` (required), `account.uuid`, `created_at`, `updated_at`, `name`, `summary`, `chat_messages`.
  - Message fields: `uuid`, `sender` ("human"/"assistant"), `created_at`, a `content` block array, `attachments` and `files`. Attachment bytes are not included.
  - Block types: `text`, `thinking`, `tool_use` (`id`/`name`/`input`) and `tool_result` (`name`/`is_error`/`content`, with no tool_use_id).
  - The adapter accepts a `.zip`, a folder or a bare file, and does not handle branches.

  — [pond-db claude_ai_export.rs](https://docs.rs/pond-db/0.3.2/src/pond/adapter/claude_ai_export.rs.html)
  - Conflict: the llm-conversations-viewer docs show claude.ai messages with a `text` field instead of `content`, and describe a single-conversation object rather than an array. — [llm-conversations-viewer formats](https://tomzxcode.github.io/llm-conversations-viewer/docs/formats)
- **claude.ai export access**: Settings > Privacy, for Free, Pro and Max users. Team and Enterprise members depend on their org owner. — [Claude support: export your data](https://support.claude.com/en/articles/9450526-export-your-claude-data.md)
  - A third-party guide says projects and memory are not in the standard export. — [takeoutday.org](https://takeoutday.org/guides/how-to-export-claude-data)
  - A browser extension claims its own JSON export includes all message versions and branches. — [Claude Exporter (Firefox)](https://addons.mozilla.org/addon/claude-exporter/)

### Inferences
- A robust claude.ai importer should read `content[]` blocks first, fall back to `text`, accept either an array or a single object, and keep `attachments[].extracted_content` where present (attachment field names unverified). Dedup on `uuid` plus `updated_at` so incremental re-imports work. pond-db uses `updated_at` as a watermark.
- ChatGPT's `current_node` walk gives only the final branch. To index everything, index every node with a non-null message and tag branches.

### Gaps
- I found no official schema from OpenAI or Anthropic. Whether claude.ai exports today carry branch info (`parent_message_uuid`) is unverified.
- I did not check the exact attachment field names in claude.ai exports or the contents of `projects.json` and `users.json`.

## Q5. Local search stack options: FTS5 + sqlite-vec, LanceDB, local embeddings vs hosted

### Takeaway
The established local-first pattern is one SQLite file holding FTS5 (BM25) plus sqlite-vec vectors, merged by reciprocal rank fusion. For embeddings on Apple Silicon:

- EmbeddingGemma (2), about 270M parameters and about 0.5 GB of unified memory, is the small, fast pick.
- Qwen3-Embedding-0.6B gives a little more recall at about 2x the latency.
- Qwen3-Embedding-8B is most accurate but large.

All the benchmarks are small and self-reported.

### Cited Findings
- **The pattern**: one SQLite file with sqlite-vec for vector search and FTS5 for keywords, fused with RRF. FTS5 ships in virtually every CPython SQLite build, and sqlite-vec ships prebuilt binaries via pip. — [ScrollKeeper PR #19](https://github.com/Heathton/ScrollKeeper/pull/19); [izyuumi/everything #21](https://github.com/izyuumi/everything/issues/21)
- Academic support: "SQLite is Enough", on lexical, semantic and hybrid search with scrydb. — [arXiv 2608.24060](https://arxiv.org/pdf/2608.24060). See also "1vstash: Local-First Hybrid Retrieval with Adaptive Fusion for LLM Agents". — [arXiv 2604.15484](https://arxiv.org/html/2604.15484v1)
- **EmbeddingGemma 2 vs Qwen3-Embedding** (M1 Ultra, vendor benchmark):
  - EmbeddingGemma 2's 270M text tower uses 542 MB of unified memory.
  - Recall@5: 92.22% for EmbeddingGemma 2 vs 98.33% for Qwen3-Embedding-0.6B.
  - Adding a Qwen3-Reranker-4B stage lifts EmbeddingGemma to 95.56%.
  - Qwen3-Embedding-8B was most accurate.

  — [regolo.ai](https://regolo.ai/embeddinggemma-2-vs-qwen3-embedding-benchmarks/)
- **M3 Max on-device spike**:
  - Qwen3-Embedding-0.6B: Recall@5 0.809 at 256-d int8, against 0.517 for BM25.
  - A later scratch test: EmbeddingGemma at Recall@5 about 0.80 with p95 60 ms, vs Qwen3 at 120 ms with a larger download.

  — [joeblau/voice PR #113](https://github.com/joeblau/voice/pull/113)
- **Hybrid on modest hardware**: EmbeddingGemma 2 plus FTS5 BM25 fused, indexed on a MacBook Air M4 and queried on an 8 GB NAS. Results: hit@1 78%, hit@3 100%, MRR 0.891, p50 146 ms, on only 23 queries. — [dev.to EmbeddingGemma 2 NAS](https://dev.to/harshil1712/local-document-search-on-an-8-gb-nas-with-embeddinggemma-2-403k)
- **cass** reaches comparable hybrid results with an even smaller model, MiniLM (about 90 MB), or a hash embedder, using BM25 plus an f16 vector index plus RRF. — [cass-tool.com](https://cass-tool.com/)
- **Basic Memory** uses local fastembed by default. **Mem0 OSS** defaults to OpenAI `text-embedding-3-small`, which is hosted. — [dev.to/kitfunso](https://dev.to/kitfunso/memory-for-claude-code-codex-and-cursor-7-tools-compared-november-2026-50d4)

### Inferences
- For a 16 GB Mac, FTS5 + sqlite-vec + EmbeddingGemma (or MiniLM/bge-small for minimum footprint) gives one portable file with sub-GB model memory. Initial embedding of the full history should run under `heavy`. Later incremental updates are cheap.
- Hosted embeddings mainly buy convenience. BM25 alone is a strong baseline on code and transcript text, with exact identifiers and error strings, and hybrid adds paraphrase recall.
- An optional reranker (Qwen3-Reranker) improves precision but costs GBs of RAM. Treat it as an on-demand step, not always-on.

### Gaps
- I found no 2026 source directly comparing LanceDB with sqlite-vec for this use case. LanceDB is not covered with citations here.
- I found no independent, large-sample benchmark of local embedding models on chat or transcript retrieval. Every number above comes from small or vendor-run tests.
- I did not check sqlite-vec's current version or ANN status (it has historically been brute-force or flat search; confirm before scaling past roughly 1M chunks).
