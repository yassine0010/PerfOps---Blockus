# 🤖 AGENTS.md — PerfOps Blokus AI Context & Architecture Hub

> **For AI Assistants & LLMs:** Read this file first. It reflects the current architecture, directory structure, shared game engine rules, WebSocket/HTTP protocols, security controls, PerfOps observability stack, and developer workflows across the repository. Always keep this file and all affected `.md` documentation in sync with every code, config, metric, alert, or workflow change.

---

## 📌 1. Project Overview & Core Mission

**PerfOps Blokus** is both a real-time multiplayer implementation of the strategy board game **Blokus** and a **PerfOps / SRE observability & load-testing sandbox**:

- **Frontend (`client/`):** React 19, TypeScript 5.7, Vite 6.1, Vanilla CSS (warm light mobile-first layout, `max-width: 480px`), `lucide-react`, `canvas-confetti`, and procedural Web Audio API sound effects.
- **Backend (`server/`):** Node.js, Express 4.21, `ws` 8.18 (WebSockets), `ioredis` 5.4 (optional Redis room registry & cross-node Pub/Sub relay via `REDIS_URL`), `better-sqlite3` 13.0, `prom-client` 15.1, and `tsx` 4.19.
- **Shared Engine (`shared/`):** Isomorphic TypeScript rules engine imported by the React client, Node.js server, and k6 load tests.
- **Observability, WAF & Load Testing:** 6 client/server SLIs & SLOs, custom Prometheus metrics (`/metrics`), Nginx + ModSecurity v3 + OWASP CRS (`nginx.conf`), Prometheus/Alertmanager/Exporters + Loki + Grafana Alloy GeoIP/ASN + Grafana (`Observability/`), 5 Grafana dashboards (`Dashboards/`), 31 alert runbooks (`Observability/docs/runbooks.md`), k6 WebSocket/HTTP load tests (`load-test/`), and on-demand V8 CPU profiling (`server/src/profiler.ts`).

### Core Architectural Decisions:
1. **Decoupled Client-Server:** WebSockets (`/ws` on port `3001`, proxied by Vite in dev on `:3000` and Nginx in production) drive real-time game state; Express HTTP REST handles authentication, profiles, leaderboards, client telemetry beacons (`/api/metrics/*`), Prometheus `/metrics`, and guarded V8 profiling (`/api/debug/profile/*`).
2. **In-Memory Live Gameplay + Cross-Node Redis Relay:** Active rooms, board state, turn timers, and reconnect sessions live in server RAM on their owning node (`RoomManager` & `GameRoom`) for zero database overhead during active matches. When `REDIS_URL` is configured, [`redisCluster.ts`](server/src/redisCluster.ts) coordinates a shared Redis room-ownership registry and Pub/Sub relay ([`remoteRoomSocket.ts`](server/src/remoteRoomSocket.ts)) so players on any backend instance can join/play any room seamlessly; when `REDIS_URL` is unset, the server falls back to single-instance mode.
3. **Post-Match Durable Persistence:** Match records (`game_records`, `game_record_players`) and user stats (`users`) are written to SQLite (`server/data/blokus.db` in WAL mode with `busy_timeout = 5000`) via a synchronous `better-sqlite3` transaction only when a match finishes (`GameRoom.onGameEnd` -> `userStore.recordGame`).
4. **Authoritative Validation:** The server validates every move using [`shared/validator.ts`](shared/validator.ts). The client uses the exact same shared engine for instant placement previews and legal-move detection.

---

## 🗂️ 2. Repository Directory Map

```text
PerfOps - Blockus/
├── AGENTS.md                        # THIS FILE: AI context & architecture hub
├── GEMINI.md                        # Assistant directives pointing to AGENTS.md
├── README.md                        # Setup, mobile LAN play, controls & rules overview
├── ARCHITECTURE.md                  # System layers & Mermaid data flow diagram
├── blokus-online-architecture.md    # SRE scaling notes (Redis, WS, k6, backpressure)
├── SLIs.md                          # Definitions for SLI-1 through SLI-6
├── SLOs.md                          # 30-day SLO targets and error budgets
├── SLI_MEASUREMENT_GUIDE.md         # End-to-end SLI instrumentation & PromQL guide
├── Custom_App_metrics_Measurement_Guide.md # Non-SLI runtime, WS, engine & client metrics
├── SETUP_GUIDE.md                   # Production VM setup: App/Nginx, Observability & Security
├── nginx.conf                       # Production Nginx proxy, TLS, WAF, rate limits, /stub_status
├── package.json                     # Root scripts (dev, build, k6, flamegraph)
│
├── Dashboards/                      # Exported Grafana dashboard JSON definitions
│   ├── PerfOps_SLI_SLO_Dashboard.json   # SLI-1..SLI-6 compliance & error budgets
│   ├── App_Layer_Dashboard.json         # Node.js runtime, WebSocket & game engine metrics
│   ├── nginx_layer_Dashboard.json       # Nginx proxy traffic, 429s, latencies & stub_status
│   ├── OS_Layer_Dashboard.json          # Host OS layer (USE Method)
│   └── Security_WAF_Dashboard.json      # ModSecurity/WAF attribution via Loki + GeoIP
│
├── Observability/                   # Containerized metrics, logs, alerting & visualization
│   ├── alertmanager/alertmanager.yml    # Routing (PagerDuty, Slack Ops/Security, Watchdog)
│   ├── docs/
│   │   ├── observability-alerting-report.md # Observability, alerting & SLO math report
│   │   └── runbooks.md                      # Runbooks for all 31 Prometheus & Loki alerts
│   ├── grafana/provisioning/datasources/ # Auto-provisioned Prometheus & Loki datasources
│   ├── loki/
│   │   ├── loki-config.yml              # Loki 3.4.2 single-tenant config + local Ruler -> :9093
│   │   └── rules/{nginx,security}.yml   # LogQL proxy, upstream, auth, scanner, 429 & WAF rules
│   ├── prometheus/
│   │   ├── rules/                       # availability, os, app, slo & security PromQL alerts
│   │   ├── targets/blokus-app.json      # file_sd target list auto-synced by blokus@.service
│   │   └── sync-targets.sh              # Syncs enabled/active blokus@<port> units for Prom
│   ├── config.alloy                     # Grafana Alloy pipeline (Nginx logs + GeoLite2)
│   ├── docker-compose.yml               # Prometheus, Alertmanager, Exporters, Loki, Alloy & Grafana
│   ├── process-exporter.yml             # Process groups (nginx, blokus-node, observability)
│   └── prometheus.yml                   # Scrape config (file_sd blokus-app + exporters + Loki + AM)
│
├── profiles/                        # Captured V8 .cpuprofile outputs
│
├── client/                          # Frontend Single Page Application (React 19 + Vite)
│   ├── src/
│   │   ├── components/              # Board, PieceRenderer, PieceTray, MatchScreen, LobbyScreen,
│   │   │                            # SplashScreen, GameOverModal, ProfileScreen,
│   │   │                            # LeaderboardScreen, SettingsModal, RulesScreen, BottomNav
│   │   ├── hooks/
│   │   │   ├── useGameSocket.ts     # Lazy WS lifecycle, sessionStorage reconnect, PING/PONG
│   │   │   └── useAuth.ts           # Bearer token persistence (localStorage) & auth actions
│   │   ├── utils/
│   │   │   ├── apiConfig.ts         # Same-origin /api & /ws URL resolution + VITE_API_BASE
│   │   │   ├── joinMetrics.ts       # SLI-1/2/3/6 & client-event beacons + offline queue
│   │   │   └── sound.ts             # Web Audio API procedural SFX (zero audio files)
│   │   ├── App.tsx                  # Screen router & connection/error toast banners
│   │   ├── index.css                # Warm light theme tokens & responsive mobile styles
│   │   └── main.tsx                 # React StrictMode entrypoint
│   ├── index.html, package.json, tsconfig.json
│   └── vite.config.ts               # Host 0.0.0.0, port 3000, proxy for /api and /ws
│
├── server/                          # Backend Real-time WebSocket & REST Server
│   ├── src/
│   │   ├── server.ts                # HTTP + WS entrypoint, timeouts, rate limits, metrics, debug
│   │   ├── gameRoom.ts              # Authoritative match state, 90s timer, 2P/3P/4P rules, bots
│   │   ├── roomManager.ts           # Room directory (6-char codes), 24h session tokens, TTLs
│   │   ├── redisCluster.ts          # Optional Redis room registry, heartbeats & Pub/Sub relay
│   │   ├── remoteRoomSocket.ts      # Remote RoomSocket proxy + ClusterEnvelope definitions
│   │   ├── sliAttemptTracker.ts     # SLI-1 15s watchdog + Redis GETDEL cross-node claiming
│   │   ├── userStore.ts             # SQLite store (scrypt auth, 30d tokens, stats, history)
│   │   ├── sliMetrics.ts            # In-memory O(1) histograms & counters for SLIs 2-6
│   │   ├── customMetrics.ts         # prom-client Node runtime + WS + engine + client metrics
│   │   └── profiler.ts              # On-demand node:inspector V8 CPU profiler
│   ├── data/                        # Local SQLite database (blokus.db, WAL/SHM files)
│   ├── dist/                        # Compiled TypeScript output (`npm --prefix server run build`)
│   └── package.json, tsconfig.json  # Server dependencies & NodeNext TypeScript config
│
├── shared/                          # Isomorphic Rules Engine (Client, Server, k6)
│   ├── index.ts                     # Barrel re-exports
│   ├── board.ts                     # BOARD_SIZE (20), STARTING_CORNERS, transforms, sanitizer
│   ├── pieces.ts                    # All 21 Blokus polyominoes (O1..Z5, 89 squares)
│   ├── types.ts                     # RoomState, Move, ClientMessage, ServerMessage contracts
│   └── validator.ts                 # isValidPlacement, findFirstLegalMove, findBotLegalMove
│
├── tests/                           # Automated unit & integration tests (`node --test`)
│   ├── shared.test.ts               # Rules engine, pieces, transforms, sanitizer & solver tests
│   ├── sliMetrics.test.ts           # SLI cumulative histograms & counters tests
│   ├── sliAttemptTracker.test.ts    # SLI-1 local & cross-instance GETDEL tracker tests
│   ├── remoteRoomSocket.test.ts     # RemoteRoomSocket relay & close semantics tests
│   ├── profiler.test.ts             # V8 CPU profiler status, validation & capture tests
│   ├── joinMetrics.test.ts          # Client SLI beacons & localStorage offline queue tests
│   ├── apiConfig.test.ts            # Same-origin / WS URL resolution & overrides tests
│   └── server/                      # Server unit & HTTP/WS/cross-node integration suites
│       ├── gameRoom.test.ts         # 2P/3P/4P rules, timers, grace, bonuses & kicks
│       ├── roomManager.test.ts      # Room codes, 24h session TTL & inactivity sweeps
│       ├── userStore.test.ts        # SQLite auth, SHA-256 upgrade, history & leaderboard
│       ├── customMetrics.test.ts    # Bounded label allowlists & gauge exposition
│       └── server.integration.test.ts # REST, WS, rate limits & 2-node relay integration
│
└── load-test/                       # k6 Load Testing Suite
    ├── k6/
    │   ├── k6-blokus-workload.ts    # k6 VU scenario (HTTP pages/SLI-1 + WS room + 3 bots)
    │   └── k6-cross-node.ts         # Multi-connection 2P cross-node relay k6 scenario
    ├── build-k6.ts                  # esbuild bundler compiling TS tests to ESM JS
    ├── dist/                        # Compiled standalone k6 workload bundles
    └── README.md                    # k6 usage and environment variable guide
```

---

## 🎮 3. Game Rules & Mechanics

The game uses a **20×20 grid** with **4 colors** (`BLUE`, `YELLOW`, `RED`, `GREEN`). Each color has **21 unique polyomino pieces** (`O1` through `Z5`, totaling **89 squares**).

### Placement Rules ([`shared/board.ts`](shared/board.ts) & [`shared/validator.ts`](shared/validator.ts)):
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
7. **Timers, Reconnects & Scoring ([`server/src/gameRoom.ts`](server/src/gameRoom.ts)):**
   - **Turn Timer:** `90` seconds (`turnDurationSeconds = 90`). Timeout auto-passes connected players (or skips offline / shared-Green turns when legal moves remain, up to a limit).
   - **Disconnect Grace Period:** Unexpected in-game disconnects get `RECONNECT_GRACE_MS` (`180_000` ms / 3 minutes by default, overridable via env); if expired, the player converts to a bot (`<name> (Bot)`).
   - **Explicit Leave:** Leaving an in-progress match is an immediate forfeit; if ≤1 active non-forfeited player remains, the game ends immediately.
   - **End-Game Scoring:** Lowest `netScore = squaresRemaining - bonus` wins (`+15` bonus if all owned pieces are placed; `+20` if the player's final placement among owned colors was the `O1` monomino).

> **CRITICAL CODE RULE:** Never duplicate board geometry, piece shapes, or placement validation logic in `client/`, `server/`, or `load-test/`. Always implement and export rule changes from [`shared/`](shared).

---

## ⚡ 4. Real-time Protocol, REST API & Security

### WebSocket Protocol ([`shared/types.ts`](shared/types.ts)):
- **Client ➔ Server (`ClientMessage`):** `CREATE_ROOM`, `JOIN_ROOM`, `LEAVE_ROOM`, `TOGGLE_READY`, `CHANGE_COLOR`, `ADD_BOT`, `REMOVE_BOT`, `KICK_PLAYER`, `START_GAME`, `RETURN_TO_LOBBY`, `PLACE_PIECE`, `PASS_TURN`, `CHAT`, `PING`.
- **Server ➔ Client (`ServerMessage`):** `ROOM_CREATED`, `ROOM_JOINED`, `ROOM_STATE_SYNC`, `MOVE_ACCEPTED`, `MOVE_REJECTED`, `PLAYER_PASSED`, `PLAYER_DISCONNECTED`, `PLAYER_RECONNECTED`, `CHAT_MESSAGE`, `GAME_OVER`, `ERROR`, `PONG`.

### HTTP REST API ([`server/src/server.ts`](server/src/server.ts)):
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
  - `ACTION_COOLDOWNS` (enforced per connection in `server.ts`, with `PLACE_PIECE` and `PASS_TURN` scoped per `turnKey`): `PLACE_PIECE` `500ms`, `PASS_TURN` `1000ms`, `ADD_BOT`/`REMOVE_BOT` `1000ms`, `CREATE_ROOM` `5000ms`, `JOIN_ROOM` `2000ms`, `START_GAME` `3000ms`, `RETURN_TO_LOBBY` `2000ms`.
- **Room Lifecycle TTLs (`roomManager.ts`):** Cleanup sweeps every `60s` (`WAITING` idle TTL: `30m`; `FINISHED` TTL: `10m`; session reconnect tokens: `24h`).
- **Nginx & WAF (`nginx.conf`):** `least_conn` upstream (`:3001`, `:3002`), TLS 1.2/1.3, ModSecurity v3 + OWASP CRS, HTTP `429` rate/connection limiting zones, `60s` `/ws` proxy read/send timeouts, explicit `403` deny on public `/metrics` and `/api/debug/profile/`, JSON access logs, and `127.0.0.1:8080/stub_status`.

---

## 📊 5. PerfOps Observability (SLIs, SLOs & Telemetry)

| SLI | 30-Day SLO Target | Prometheus Metrics | Measurement Source |
| :--- | :--- | :--- | :--- |
| **SLI-1 Availability** | `>= 99.0%` | `blokus_app_actions_total`, `blokus_app_actions_success_total` | Client beacons (`joinMetrics.ts`) + 15s watchdog (`sliAttemptTracker.ts` + Redis `GETDEL`) |
| **SLI-2 Join Speed** | `>= 95.0%` `< 1s` | `blokus_join_duration_ms` (histogram) | Client (`joinMetrics.ts`) & k6 |
| **SLI-3 Move Speed** | `>= 95.0%` `< 200ms` | `blokus_move_duration_ms` (histogram) | Client (`useGameSocket.ts`) & k6 |
| **SLI-4 Move Accepted** | `>= 99.9%` | `blokus_moves_accepted_total`, `blokus_moves_rejected_total` | Server (`gameRoom.ts` -> `sliMetrics.ts`) |
| **SLI-5 Connection Stability** | `>= 99.0%` | `blokus_players_entered_match_total`, `blokus_unexpected_disconnects_total` | Server (`gameRoom.ts` -> `sliMetrics.ts`) |
| **SLI-6 Pages Speed** | `>= 95.0%` `< 1s` | `blokus_page_response_ms` (histogram) | Client (`joinMetrics.startAction()`) & k6 |

Non-SLI diagnostics (Node.js runtime metrics, `blokus_active_ws_connections`, `blokus_ws_disconnects_total{code}`, `blokus_ws_buffered_amount_bytes`, `blokus_messages_received_total`, `blokus_active_rooms{status}`, `blokus_moves_rejected_by_reason_total{reason}`, and `blokus_client_*` counters) are intentionally separated in [`server/src/customMetrics.ts`](server/src/customMetrics.ts).

### Alerting & Runbooks:
- **Alertmanager (`127.0.0.1:9093`):** Configured in [`Observability/alertmanager/alertmanager.yml`](Observability/alertmanager/alertmanager.yml) using file-mounted secrets in `Observability/secrets/` (gitignored; provisioned on the VM per [`SETUP_GUIDE.md`](SETUP_GUIDE.md) Section 2.6). Routes `Watchdog` to Healthchecks, `severity="page"` to PagerDuty + Slack (`#blokus-alerts` via `slack-ops`), `severity="security"` to Slack (`#blokus-security` via `slack-security`), and `severity="warning"` (with `cadence="daily"` at 24h repeat) to Slack (`#blokus-alerts` via `slack-ops`).
- **Rule Suites:** 24 PromQL rules in [`Observability/prometheus/rules/`](Observability/prometheus/rules) and 7 LogQL rules in [`Observability/loki/rules/`](Observability/loki/rules) (evaluated by Loki's local ruler in [`Observability/loki/loki-config.yml`](Observability/loki/loki-config.yml)).
- **Runbooks:** Every alert links to its dedicated section (`## <AlertName>`) in [`Observability/docs/runbooks.md`](Observability/docs/runbooks.md).

---

## 🚀 6. Developer Commands & Workflows

```bash
# Local development (:3001 backend, :3000 frontend proxy)
npm run dev
npm run dev:server   # tsx watch server/src/server.ts
npm run dev:client   # Vite dev server on 0.0.0.0:3000

# Production client build, server start & automated tests
npm run build        # builds client/dist via tsc && vite build
npm run start        # NODE_ENV=production tsx server/src/server.ts
npm test             # runs all unit & integration tests (`tests/*.test.ts` + `tests/server/*.test.ts`)
npm run test:unit    # runs zero-dependency core/client tests (`tests/*.test.ts`)
npm run test:server  # runs server unit & integration tests (`tests/server/*.test.ts`)
npm run test:types   # runs TypeScript typechecking (`tsc -p server/tsconfig.json --noEmit`)

# k6 load testing & V8 CPU profiling
npm run build:k6
npm run k6:smoke     # 1 VU, 30s
npm run k6:run       # default ramping stages (TARGET_VUS=10 / 40 players)
npm run k6:stress    # 25 VUs / 100 players, 2m
npm run k6:cross-node # Host + Joiner 2P cross-node relay test
npm run k6:profile   # builds bundle + runs k6 with PROFILE=true (10 VUs, 30s)
npm run flamegraph   # opens load-test.cpuprofile in speedscope

# Observability stack (Prometheus, Alertmanager, Exporters, Loki, Alloy & Grafana)
cd Observability && docker compose up -d

# Free stale dev ports (3000 / 3001)
lsof -ti:3000 | xargs kill -9
lsof -ti:3001 | xargs kill -9
```

---

## 🎯 7. Instructions for AI Coding Assistants

1. **Read `AGENTS.md` first** before scanning the codebase unnecessarily.
2. **Preserve the shared engine invariant:** Put all board geometry, piece shapes, text sanitization, and move validation/solver logic inside [`shared/`](shared).
3. **Respect WS protections & cooldowns:** Any bot, test client, or script interacting with `/ws` must honor `ACTION_COOLDOWNS`, the 200ms same-turn anti-replay window, the 20 msg/s rate limit, and `maxPayload: 4096`.
4. **Keep SLI & custom metrics decoupled:** Authoritative SLIs live in [`server/src/sliMetrics.ts`](server/src/sliMetrics.ts) (plus `sliAttemptTracker` in `server.ts`); internal/runtime/diagnostic metrics live in [`server/src/customMetrics.ts`](server/src/customMetrics.ts).
5. **Keep all `.md` documentation in sync:** Preserve unrelated comments and specs, and **always update every relevant `.md` file whenever its related code, rules, protocol, metrics, alert rules, security config, or workflow changes** — including [`AGENTS.md`](AGENTS.md), [`GEMINI.md`](GEMINI.md), [`README.md`](README.md), [`ARCHITECTURE.md`](ARCHITECTURE.md), [`SLIs.md`](SLIs.md), [`SLOs.md`](SLOs.md), [`SLI_MEASUREMENT_GUIDE.md`](SLI_MEASUREMENT_GUIDE.md), [`Custom_App_metrics_Measurement_Guide.md`](Custom_App_metrics_Measurement_Guide.md), [`SETUP_GUIDE.md`](SETUP_GUIDE.md), [`Observability/docs/runbooks.md`](Observability/docs/runbooks.md), [`Observability/docs/observability-alerting-report.md`](Observability/docs/observability-alerting-report.md), and [`load-test/README.md`](load-test/README.md).

> **Documentation Maintenance Rule:** Never leave `.md` documentation stale after a change. Whenever you modify architecture, directory layout, game rules, endpoints, metrics/SLIs/SLOs, alert rules/runbooks, Nginx/WAF rules, or scripts, update all corresponding `.md` files in the same change.
