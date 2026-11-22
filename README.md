# LoreEngine AI

Context-aware GraphRAG assistant for TTRPG Game Masters in Obsidian (Pre-session Prep & Worldbuilding).

## Core Features

- **On-Demand Knowledge Graph & Vector Index**: Indexes Markdown notes, links, frontmatter, nested status tags, `.loreignore` rules, and section splits (`##`) on user sync, caching rebuildable graph/vector data locally in IndexedDB (`lore-engine-ai:<vaultName>`).
- **Session Event Extraction & Dynamic State Tracking**: Extracts structured `SessionEvent` logs from session notes via LLM, supports GM review/editing, persists canonical history atomically in `events.json`, and tracks updated entity states (`ACTIVE`, `INACTIVE`, `TERMINATED`, `UNKNOWN`).
- **Intent-Driven GraphRAG Context Assembly (`src/core/`)**:
  - Multilingual (`uk` / `ru` / `en`) intent routing (`AUTO`, `PLOT_DEEP`, `PLOT_LIGHT`, `MECHANICS`, `CUSTOM`).
  - Hybrid anchor search (deterministic Cyrillic BM25 + embeddings, degrading gracefully to BM25-only).
  - Multi-factor scoring with hub damping for `META`/index notes, temporal stratification (`[БАЗОВИЙ ЛОР]` / `[АКТУАЛЬНІ ПОДІЇ]`), token-budget packing, and full `RetrievalTrace` inspection.
- **GM Chat Sidebar & LRU Entity Pool**: Right-sidebar streaming chat (`LoreChatView`), active entity chips with automatic LRU eviction/wake-up, wikilink navigation (`[[Note]]`), custom multi-note selection mode, and ablation flags (`experiment.*`) with optional `traces.jsonl` logging.

## Commands

- **Open LoreEngine AI chat** (`open-chat`)
- **Sync knowledge graph** (`sync-graph`)
- **Parse session events** (`parse-session`, available inside the configured sessions folder)
- **Context inspector** (`assemble-context`, `inspect-context`)
- **Find anchors for query (Top-5)** (`find-anchors`)
- **Edit note class and status** (`edit-note-metadata`)
- **Show graph statistics** (`show-graph-stats`)
- **Open onboarding wizard** (`open-onboarding`)
- **Ping LLM connection** (`ping-llm`)

## Session & Persistence Behaviour

- The active **LRU Entity Pool**, recent **chat history** (`savedChatHistory`, trimmed to `historyTurns`), and **`CUSTOM` mode note selections** (`customSelectedNodeIds`) are debounced and saved locally in `data.json` so your prep session resumes seamlessly after restarting Obsidian.

## Development

```bash
npm install
npm run dev      # watch build
npm run build    # typecheck + production main.js bundle
npm test         # Vitest unit tests for pure core & parsers
npm run lint     # eslint-plugin-obsidianmd checks
```

## Network Use and Privacy

- **Local-first by default**: Out of the box, LoreEngine AI uses a local **Ollama** endpoint (`http://localhost:11434`). When Ollama is selected, no campaign data leaves your machine.
- **Explicit opt-in for cloud APIs**: Cloud providers (**OpenAI**, **Anthropic**, **Google Gemini**) are disabled until you explicitly confirm the Cloud Consent dialog (`cloudConsentGiven: true` in settings). You can revoke consent at any time in **Settings → LoreEngine AI**.
- **What data is sent**: When querying chat, session extraction, or generating embeddings, only the assembled context snippets, your prompt text, and (for embeddings) note text chunks are sent directly to your configured provider endpoint using your own API key (BYOK).
- **Where data is stored locally**:
  - **API keys & settings**: stored in plain text inside your vault's `.obsidian/plugins/lore-engine-ai/data.json` (do not share `data.json` or commit it to public repositories).
  - **Session events & entity states**: `.obsidian/plugins/lore-engine-ai/events.json`.
  - **Retrieval traces (disabled by default)**: when `experiment.logRetrievalTraces` is enabled, JSONL logs are written locally to `.obsidian/plugins/lore-engine-ai/traces.jsonl` (these logs contain queries, note paths, titles, and retrieval metadata).
  - **Rebuildable caches**: graph snapshots and `Float32Array` embeddings are cached locally in browser IndexedDB (`lore-engine-ai:<vaultName>`).
- **No telemetry**: The plugin sends zero hidden analytics, crash reports, or third-party telemetry, and never reads or writes files outside your vault.
