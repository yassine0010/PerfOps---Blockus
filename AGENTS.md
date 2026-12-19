# 🤖 AGENTS.md — PerfOps Blokus AI Context & Architecture Hub

> **For AI Assistants & LLMs:** Read this file first. It reflects the current architecture, directory structure, shared game engine rules, WebSocket/HTTP protocols, security controls, PerfOps observability stack, and developer workflows across the repository.

---

## 📌 1. Project Overview & Core Mission

**PerfOps Blokus** is both a real-time multiplayer implementation of the strategy board game **Blokus** and a **PerfOps / SRE observability & load-testing sandbox**:

- **Frontend (`client/`):** React 19, TypeScript 5.7, Vite 6.1, Vanilla CSS (warm light mobile-first layout, `max-width: 480px`), `lucide-react`, `canvas-confetti`, and procedural Web Audio API sound effects.
- **Backend (`server/`):** Node.js, Express 4.21, `ws` 8.18 (WebSockets), `better-sqlite3` 13.0, `prom-client` 15.1, and `tsx` 4.19.
- **Shared Engine (`shared/`):** Isomorphic TypeScript rules engine imported by the React client, Node.js server, and k6 load tests.
- **Observability, WAF & Load Testing:** 6 client/server SLIs & SLOs, custom Prometheus metrics (`/metrics`), Nginx + ModSecurity v3 + OWASP CRS (`nginx.conf`), Prometheus/Alertmanager/Exporters + Loki + Grafana Alloy GeoIP/ASN + Grafana (`Observability/`), 5 Grafana dashboards (`Dashboards/`), 31 alert runbooks (`docs/runbooks.md`), k6 WebSocket/HTTP load tests (`load-test/`), and on-demand V8 CPU profiling (`server/src/profiler.ts`).

### Core Architectural Decisions:
1. **Decoupled Client-Server:** WebSockets (`/ws` on port `3001`, proxied by Vite in dev on `:3000` and Nginx in production) drive real-time game state; Express HTTP REST handles authentication, profiles, leaderboards, client telemetry beacons (`/api/metrics/*`), Prometheus `/metrics`, and guarded V8 profiling (`/api/debug/profile/*`).
2. **In-Memory Live Gameplay:** Active rooms, board state, turn timers, and reconnect sessions live strictly in server RAM (`RoomManager` & `GameRoom`) for zero database overhead during active matches.
3. **Post-Match Durable Persistence:** Match records (`game_records`, `game_record_players`) and user stats (`users`) are written to SQLite (`server/data/blokus.db` in WAL mode) via a synchronous `better-sqlite3` transaction only when a match finishes (`GameRoom.onGameEnd` -> `userStore.recordGame`).
4. **Authoritative Validation:** The server validates every move using [`shared/validator.ts`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/shared/validator.ts). The client uses the exact same shared engine for instant placement previews and legal-move detection.

---

## 🗂️ 2. Repository Directory Map

```text
PerfOps - Blockus/
├── AGENTS.md                                # <── THIS FILE: Current AI context & architecture hub
├── GEMINI.md                                # High-level assistant directives pointing to AGENTS.md
├── README.md                                # Setup, mobile LAN play, controls, and rules overview
├── ARCHITECTURE.md                          # High-level system layers and Mermaid data flow diagram
├── blokus-online-architecture.md            # SRE scaling design notes (Redis, WS, k6, backpressure)
├── SLIs.md                                  # Definitions for SLI-1 through SLI-6
├── SLOs.md                                  # 30-day SLO targets and error budgets
├── SLI_MEASUREMENT_GUIDE.md                 # End-to-end SLI instrumentation & PromQL guide
├── Custom_App_metrics_Measurement_Guide.md  # Non-SLI runtime, WS, game engine, and client metrics
├── SETUP_GUIDE.md                           # Production VM setup: App/Nginx, Observability/Dashboards & Security
├── nginx.conf                               # Production Nginx proxy, TLS, WAF, rate limits, /stub_status
├── package.json                             # Root orchestration scripts (dev, build, k6, flamegraph)
│
├── Dashboards/                              # Exported Grafana dashboard JSON definitions
│   ├── PerfOps_SLI_SLO_Dashboard.json       # SLI-1..SLI-6 compliance & error budgets
│   ├── App_Layer_Dashboard.json             # Node.js runtime, WebSocket layer & game engine metrics
│   ├── nginx_layer_Dashboard.json           # Nginx proxy traffic, 429s, latencies & stub_status
│   ├── OS_Layer_Dashboard.json              # Host OS layer (USE Method)
│   └── Security_WAF_Dashboard.json          # ModSecurity/WAF attack attribution via Loki + GeoIP
│
├── docs/
│   ├── observability-alerting-report.md     # Full observability, alerting, architecture & checklist report
│   └── runbooks.md                          # Incident response runbooks for all 31 Prometheus & Loki alerts
│
├── Observability/                           # Containerized metrics, logs, alerting & visualization stack
│   ├── alertmanager/
│   │   └── alertmanager.yml                 # Alert routing (PagerDuty, Slack Ops/Security, Watchdog)
│   ├── grafana/provisioning/datasources/    # Auto-provisioned Prometheus & Loki Grafana datasources
│   ├── loki/
│   │   ├── loki-config.yml                  # Loki 3.4.2 single-tenant config with local Ruler -> :9093
│   │   └── rules/
│   │       ├── nginx.yml                    # LogQL proxy & upstream rules (NoLiveUpstreams, 5xx, etc.)
│   │       └── security.yml                 # LogQL auth, scanner, rate-limit & ModSecurity WAF rules
│   ├── prometheus/
│   │   └── rules/
│   │       ├── availability.yml             # Watchdog, AppDown, NginxDown, MonitoringTargetDown
│   │       ├── os.yml                       # Host memory, OOM, disk, inode, swap & CPU pressure rules
│   │       ├── app.yml                      # Event loop, CPU, RSS, heap, WS buffer & room leak rules
│   │       ├── slo.yml                      # SLO-1..SLO-4 & SLO-6 burn/threshold alert rules
│   │       └── security.yml                 # WS 1008 kicks & anti_replay/not_your_turn spike rules
│   ├── config.alloy                         # Grafana Alloy pipeline (Nginx logs + GeoLite2 Country/ASN)
│   ├── docker-compose.yml                   # Prometheus, Alertmanager, Exporters, Loki 3.4.2, Alloy & Grafana
│   ├── process-exporter.yml                 # Process grouping rules (nginx, blokus-node, observability)
│   └── prometheus.yml                       # Scrape targets (Blokus, Exporters, Alertmanager, Loki) + rules
│
├── profiles/                                # Output directory for captured V8 .cpuprofile files
│
├── client/                                  # Frontend Single Page Application
│   ├── src/
│   │   ├── components/
│   │   │   ├── Board.tsx                    # 20x20 CSS Grid board, touch magnifier loupe, drag/drop
│   │   │   ├── PieceRenderer.tsx            # SVG polyomino renderer with shared gradient <defs>
│   │   │   ├── PieceTray.tsx                # Remaining pieces tray, rotate/flip/nudge, 2P color tabs
│   │   │   ├── MatchScreen.tsx              # In-game HUD, drift-compensated 90s timer, pass/forfeit
│   │   │   ├── LobbyScreen.tsx              # 6-char room code, share/copy, bot controls, host kick
│   │   │   ├── SplashScreen.tsx             # Landing screen, Host/Join party modals, rules link
│   │   │   ├── GameOverModal.tsx            # Final rankings, bonuses, confetti, rematch/lobby/exit
│   │   │   ├── ProfileScreen.tsx            # Login/Register auth form, career stats, match history
│   │   │   ├── LeaderboardScreen.tsx        # Top 25 players ranked by wins & win rate
│   │   │   ├── SettingsModal.tsx            # Placement modes, magnifier loupe & audio toggles
│   │   │   ├── RulesScreen.tsx              # 8-slide interactive rules walkthrough
│   │   │   └── BottomNav.tsx                # Play / Rankings / Profile bottom navigation bar
│   │   ├── hooks/
│   │   │   ├── useGameSocket.ts             # Lazy WS lifecycle, sessionStorage reconnect, PING/PONG
│   │   │   └── useAuth.ts                   # Bearer token persistence (localStorage) & auth actions
│   │   ├── utils/
│   │   │   ├── apiConfig.ts                 # Same-origin /api & /ws URL resolution + VITE_API_BASE
│   │   │   ├── joinMetrics.ts               # SLI-1/2/3/6 & client-event beacons + offline queue
│   │   │   └── sound.ts                     # Web Audio API procedural SFX (zero audio files)
│   │   ├── App.tsx                          # Screen router & connection/error toast banners
│   │   ├── index.css                        # Warm light theme tokens & responsive mobile styles
│   │   └── main.tsx                         # React StrictMode entrypoint
│   ├── index.html                           # HTML shell & Google Fonts (Outfit, Plus Jakarta Sans)
│   ├── package.json                         # Client dependencies (React 19, Lucide, Canvas Confetti)
│   ├── tsconfig.json                        # Client TypeScript config (@shared/* alias)
│   └── vite.config.ts                       # Host 0.0.0.0, port 3000, proxy for /api and /ws
│
├── server/                                  # Backend Real-time WebSocket & REST Server
│   ├── src/
│   │   ├── server.ts                        # HTTP + WS entrypoint, timeouts, rate limits, metrics, debug
│   │   ├── gameRoom.ts                      # Authoritative match state, 90s timer, 2P/3P/4P rules, bots
│   │   ├── roomManager.ts                   # Room directory (6-char codes), 24h session tokens, TTLs
│   │   ├── userStore.ts                     # SQLite store (scrypt auth, 30d tokens, stats, history)
│   │   ├── sliMetrics.ts                    # In-memory O(1) histograms & counters for SLIs 2-6
│   │   ├── customMetrics.ts                 # prom-client Node runtime + WS + engine + client metrics
│   │   └── profiler.ts                      # On-demand node:inspector V8 CPU profiler
│   ├── data/                                # Local SQLite database (blokus.db, WAL/SHM files)
│   ├── dist/                                # Compiled TypeScript output (`npm --prefix server run build`)
│   ├── package.json                         # Server dependencies (express, ws, better-sqlite3, prom-client)
│   └── tsconfig.json                        # Server TypeScript config (NodeNext)
│
├── shared/                                  # Isomorphic Rules Engine (Client, Server, k6)
│   ├── index.ts                             # Barrel re-exports for types, pieces, board, validator
│   ├── board.ts                             # BOARD_SIZE (20), STARTING_CORNERS, transforms, sanitizer
│   ├── pieces.ts                            # All 21 Blokus polyominoes (O1 through Z5, 89 squares)
│   ├── types.ts                             # RoomState, Move, ClientMessage, ServerMessage contracts
│   └── validator.ts                         # isValidPlacement, findFirstLegalMove, findBotLegalMove
│
└── load-test/                               # k6 Load Testing Suite
    ├── k6/
    │   └── k6-blokus-workload.ts            # k6 VU scenario (HTTP pages + WS room + 3 bots + profiler)
    ├── build-k6.ts                          # esbuild bundler compiling TS test to ESM JS
    ├── dist/
    │   └── k6-blokus-workload.js            # Compiled standalone k6 workload bundle
    └── README.md                            # k6 usage and environment variable guide
```

---

## 🎮 3. Game Rules & Mechanics

The game uses a **20×20 grid** with **4 colors** (`BLUE`, `YELLOW`, `RED`, `GREEN`). Each color has **21 unique polyomino pieces** (`O1` through `Z5`, totaling **89 squares**).

### Placement Rules ([`shared/board.ts`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/shared/board.ts) & [`shared/validator.ts`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/shared/validator.ts)):
1. **First Move:** Must cover the color's assigned starting corner (`STARTING_CORNERS`):
   - `YELLOW`: `(0, 0)` (Top-Left)
   - `RED`: `(19, 0)` (Top-Right)
   - `GREEN`: `(19, 19)` (Bottom-Right)
   - `BLUE`: `(0, 19)` (Bottom-Left)
2. **Subsequent Moves:**
   - Must touch at least one **corner** (diagonal) of an existing piece of the **same color**.
   - Must **NEVER** touch an **edge** (orthogonal) of an existing piece of the **same color**.
   - May touch opposing colors along edges without restriction.
3. **Turn Order:** `BLUE ➔ YELLOW ➔ RED ➔ GREEN`.
4. **2-Player Mode:** Opposite-corner pairs: Player 1 controls `BLUE + RED`; Player 2 controls `YELLOW + GREEN` (178 total squares each, preserving chosen lobby colors where possible).
5. **3-Player Mode:** Players control `BLUE`, `YELLOW`, and `RED`; `GREEN` is a shared neutral color whose controller rotates across non-forfeited players (`rotateSharedGreenController`).
6. **4-Player Mode:** Each player controls 1 color.
7. **Timers, Reconnects & Scoring ([`server/src/gameRoom.ts`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/server/src/gameRoom.ts)):**
   - **Turn Timer:** `90` seconds (`turnDurationSeconds = 90`). Timeout auto-passes connected players (or skips offline / shared-Green turns when legal moves remain, up to a limit).
   - **Disconnect Grace Period:** Unexpected in-game disconnects get `RECONNECT_GRACE_MS` (`180_000` ms / 3 minutes by default, overridable via env); if expired, the player converts to a bot (`<name> (Bot)`).
   - **Explicit Leave:** Leaving an in-progress match is an immediate forfeit; if ≤1 active non-forfeited player remains, the game ends immediately.
   - **End-Game Scoring:** Lowest `netScore = squaresRemaining - bonus` wins (`+15` bonus if all owned pieces are placed; `+20` if the player's final placement among owned colors was the `O1` monomino).

> **CRITICAL CODE RULE:** Never duplicate board geometry, piece shapes, or placement validation logic in `client/`, `server/`, or `load-test/`. Always implement and export rule changes from [`shared/`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/shared).

---

## ⚡ 4. Real-time Protocol, REST API & Security

### WebSocket Protocol ([`shared/types.ts`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/shared/types.ts)):
- **Client ➔ Server (`ClientMessage`):**
  `CREATE_ROOM`, `JOIN_ROOM`, `LEAVE_ROOM`, `TOGGLE_READY`, `CHANGE_COLOR`, `ADD_BOT`, `REMOVE_BOT`, `KICK_PLAYER`, `START_GAME`, `RETURN_TO_LOBBY`, `PLACE_PIECE`, `PASS_TURN`, `CHAT`, `PING`.
- **Server ➔ Client (`ServerMessage`):**
  `ROOM_CREATED`, `ROOM_JOINED`, `ROOM_STATE_SYNC`, `MOVE_ACCEPTED`, `MOVE_REJECTED`, `PLAYER_PASSED`, `PLAYER_DISCONNECTED`, `PLAYER_RECONNECTED`, `CHAT_MESSAGE`, `GAME_OVER`, `ERROR`, `PONG`.

### HTTP REST API ([`server/src/server.ts`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/server/src/server.ts)):
- **Health & Observability:** `GET /health`, `GET /metrics` (Prometheus text format `0.0.4`)
- **Accounts & Stats:** `POST /api/register`, `POST /api/login`, `POST /api/logout`, `GET /api/me`, `GET /api/profile/:id`, `GET /api/leaderboard`
- **Client SLI / Telemetry Ingestion:** `POST /api/metrics/attempt-start`, `POST /api/metrics/attempt-finish`, `POST /api/metrics/join-duration`, `POST /api/metrics/move-duration`, `POST /api/metrics/page-duration`, `POST /api/metrics/join`, `POST /api/metrics/client-events`
- **V8 CPU Profiler (guarded by `requireProfilerAccess`):** `POST /api/debug/profile/start`, `POST /api/debug/profile/stop`, `GET /api/debug/profile/status`

### Security Protections & Rate Limits:
- **HTTP Hardening (`server.ts`):** `headersTimeout: 6000` (6s), `requestTimeout: 15000` (15s), `keepAliveTimeout: 5000` (5s), `10kb` JSON/text body cap.
- **Auth & Input Safety (`userStore.ts`, `board.ts`):** `crypto.scrypt` password hashing with timing-safe comparison (auto-upgrading legacy SHA-256 hashes on login), 30-day auth tokens, and `sanitizeDisplayText` stripping HTML tags on names, avatar seeds, and chat.
- **WebSocket Protections (`server.ts` & `gameRoom.ts`):**
  - `maxPayload: 4096` bytes per WS frame.
  - 15s server WS `ping` heartbeat (terminates after 2 missed `pong` responses); 15m idle disconnect if a socket never joins a room.
  - Global rate limit: `20` messages/sec per connection (terminates with close code `1008` on `3` consecutive violation windows).
  - Same-turn anti-replay in `gameRoom.ts`: rejects duplicate moves within `200ms` for the same `(playerId, round, currentTurn)`.
  - `ACTION_COOLDOWNS` (enforced per connection in `server.ts`, with `PLACE_PIECE` and `PASS_TURN` scoped per turnKey):
    - `PLACE_PIECE`: `500ms`
    - `PASS_TURN`: `1000ms`
    - `ADD_BOT` / `REMOVE_BOT`: `1000ms`
    - `CREATE_ROOM`: `5000ms`
    - `JOIN_ROOM`: `2000ms`
    - `START_GAME`: `3000ms`
    - `RETURN_TO_LOBBY`: `2000ms`
- **Room Lifecycle TTLs (`roomManager.ts`):** Cleanup sweeps every `60s` (`WAITING` idle TTL: `30m`; `FINISHED` TTL: `10m`; session reconnect tokens: `24h`).
- **Nginx & WAF (`nginx.conf`):** `ip_hash` upstream (`:3001`, `:3002`), TLS 1.2/1.3, ModSecurity v3 + OWASP CRS, HTTP `429` rate/connection limiting zones, `60s` `/ws` proxy read/send timeouts, explicit `403` deny on public `/metrics` and `/api/debug/profile/`, JSON access logs, and `127.0.0.1:8080/stub_status`.

---

## 📊 5. PerfOps Observability (SLIs, SLOs & Telemetry)

| SLI | 30-Day SLO Target | Prometheus Metrics | Measurement Source |
| :--- | :--- | :--- | :--- |
| **SLI-1 Availability** | `>= 99.0%` | `blokus_app_actions_total`, `blokus_app_actions_success_total` | Client beacons (`joinMetrics.ts`) + 15s server watchdog (`server.ts`) |
| **SLI-2 Join Speed** | `>= 95.0%` `< 1s` | `blokus_join_duration_ms` (histogram) | Client (`joinMetrics.ts`) & k6 |
| **SLI-3 Move Speed** | `>= 95.0%` `< 200ms` | `blokus_move_duration_ms` (histogram) | Client (`useGameSocket.ts`) & k6 |
| **SLI-4 Move Accepted** | `>= 99.9%` | `blokus_moves_accepted_total`, `blokus_moves_rejected_total` | Server (`gameRoom.ts` -> `sliMetrics.ts`) |
| **SLI-5 Connection Stability** | `>= 99.0%` | `blokus_players_entered_match_total`, `blokus_unexpected_disconnects_total` | Server (`gameRoom.ts` -> `sliMetrics.ts`) |
| **SLI-6 Pages Speed** | `>= 95.0%` `< 1s` | `blokus_page_response_ms` (histogram) | Client (`joinMetrics.startAction()`) & k6 |

Non-SLI diagnostics (Node.js runtime metrics, `blokus_active_ws_connections`, `blokus_ws_disconnects_total{code}`, `blokus_ws_buffered_amount_bytes`, `blokus_messages_received_total`, `blokus_active_rooms{status}`, `blokus_moves_rejected_by_reason_total{reason}`, and `blokus_client_*` counters) are intentionally separated in [`server/src/customMetrics.ts`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/server/src/customMetrics.ts).

### Alerting & Runbooks:
- **Alertmanager (`127.0.0.1:9093`):** Configured in [`Observability/alertmanager/alertmanager.yml`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/Observability/alertmanager/alertmanager.yml) using file-mounted secrets in `Observability/secrets/` (gitignored; provisioned on the VM per [`SETUP_GUIDE.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/SETUP_GUIDE.md) Section 2.6). Routes `Watchdog` to Healthchecks, `severity="page"` to PagerDuty + Slack (`#ops`), `severity="security"` to Slack (`#security`), and `severity="warning"` (with `cadence="daily"` at 24h repeat) to Slack (`#ops`).
- **Rule Suites:** 24 PromQL rules in [`Observability/prometheus/rules/`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/Observability/prometheus/rules) and 7 LogQL rules in [`Observability/loki/rules/`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/Observability/loki/rules) (evaluated by Loki's local ruler in [`Observability/loki/loki-config.yml`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/Observability/loki/loki-config.yml)).
- **Runbooks:** Every alert links to its dedicated section (`## <AlertName>`) in [`docs/runbooks.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/docs/runbooks.md).

---

## 🚀 6. Developer Commands & Workflows

### Running Locally (`package.json`):
```bash
# Start both backend (:3001) and frontend (:3000)
npm run dev

# Or run separately:
npm run dev:server   # tsx watch server/src/server.ts
npm run dev:client   # Vite dev server on 0.0.0.0:3000 (proxies /api and /ws -> :3001)

# Production client build & server start:
npm run build        # builds client/dist via tsc && vite build
npm run start        # NODE_ENV=production tsx server/src/server.ts
```

### k6 Load Testing & CPU Profiling:
```bash
# 1. Bundle load-test/k6/k6-blokus-workload.ts -> load-test/dist/k6-blokus-workload.js
npm run build:k6

# 2. Run load test profiles
npm run k6:smoke     # 1 VU, 30s
npm run k6:run       # default ramping stages (up to TARGET_VUS=10 / 40 players)
npm run k6:stress    # 25 VUs / 100 players, 2m

# 3. Profile server CPU during load test & open flamegraph
npm run k6:profile   # builds bundle + runs k6 with PROFILE=true (10 VUs, 30s)
npm run flamegraph   # opens load-test.cpuprofile in speedscope
```

### Observability Stack (Prometheus, Alertmanager, Exporters, Loki, Alloy & Grafana):
```bash
cd Observability && docker compose up -d
```

### Freeing Stale Dev Ports (3000 / 3001):
```bash
lsof -ti:3000 | xargs kill -9
lsof -ti:3001 | xargs kill -9
```

---

## 🎯 7. Instructions for AI Coding Assistants

1. **Read `AGENTS.md` first** before scanning the codebase unnecessarily.
2. **Preserve the shared engine invariant:** Put all board geometry, piece shapes, text sanitization, and move validation/solver logic inside [`shared/`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/shared).
3. **Respect WS protections & cooldowns:** Any bot, test client, or script interacting with `/ws` must honor `ACTION_COOLDOWNS`, the 200ms same-turn anti-replay window, the 20 msg/s rate limit, and `maxPayload: 4096`.
4. **Keep SLI & custom metrics decoupled:** Authoritative SLIs live in [`server/src/sliMetrics.ts`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/server/src/sliMetrics.ts) (plus `appCounters` in `server.ts`); internal/runtime/diagnostic metrics live in [`server/src/customMetrics.ts`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/server/src/customMetrics.ts).
5. **Keep all `.md` documentation in sync:** Preserve unrelated comments and specs, and **always update every relevant `.md` file whenever its related code, rules, protocol, metrics, security config, or workflow changes** — including [`AGENTS.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/AGENTS.md), [`README.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/README.md), [`ARCHITECTURE.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/ARCHITECTURE.md), [`SLIs.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/SLIs.md), [`SLOs.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/SLOs.md), [`SLI_MEASUREMENT_GUIDE.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/SLI_MEASUREMENT_GUIDE.md), [`Custom_App_metrics_Measurement_Guide.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/Custom_App_metrics_Measurement_Guide.md), [`SETUP_GUIDE.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/SETUP_GUIDE.md), and [`load-test/README.md`](file:///Users/yassinebenayed/Desktop/Si%20Yessine/devops/projects/PerfOps%20-%20Blockus/load-test/README.md).

> **Documentation Maintenance Rule:** Never leave `.md` documentation stale after a change. Whenever you modify architecture, directory layout, game rules, endpoints, metrics/SLIs, Nginx/WAF rules, or scripts, update all corresponding `.md` files in the same change.
