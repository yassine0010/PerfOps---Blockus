# PerfOps Blokus — Observability, Alerting & Runbooks Report

This document covers the **PerfOps Blokus** observability and alerting stack: the tools and runbooks used, how the components connect together, and all 31 alerting rules with their categorization and SLO math verification.

---

## 1. The Observability & Alerting Stack (Tools & Runbooks)

### 1.1 Core Stack Inventory

All monitoring, log aggregation, visualization, and alerting containers live under [`Observability/`](../) and run via [`Observability/docker-compose.yml`](../docker-compose.yml) using `network_mode: host` bound strictly to `127.0.0.1` so internal telemetry is never exposed publicly.

| Component / Tool | Loopback Address | Image / Source | Role & Configuration |
| :--- | :--- | :--- | :--- |
| **Blokus Node.js Backend** | `127.0.0.1:3001` (`blokus@<port>`) | [`server/src/server.ts`](../../server/src/server.ts) | Managed via `systemd` template `blokus@.service` (with optional `REDIS_URL` for cross-node Pub/Sub room relay + `sliAttemptTracker.ts` `GETDEL`); exposes Prometheus `GET /metrics` combining SLI-1..6 ([`sliMetrics.ts`](../../server/src/sliMetrics.ts)) and runtime / WS / room / rejection / Redis metrics ([`customMetrics.ts`](../../server/src/customMetrics.ts)). |
| **Redis** | `127.0.0.1:6379` | `redis:7-alpine` | Ephemeral room-ownership registry, cross-node WebSocket Pub/Sub relay, and SLI-1 `GETDEL` coordination for multi-instance (`:3001`/`:3002`) scaling. |
| **Nginx Proxy & Stub Status** | `:80`, `:443`, `127.0.0.1:8080` | [`nginx.conf`](../../nginx.conf) | `least_conn` upstream to `blokus_backend`, blocks public `/metrics` and `/api/debug/profile/` (`403`), logs JSON access logs + error logs to `/var/log/nginx/`, and exposes `/stub_status` on `127.0.0.1:8080`. |
| **Prometheus** | `127.0.0.1:9090` | `prom/prometheus:latest` | [`Observability/prometheus.yml`](../prometheus.yml) — `10s` scrape & evaluation intervals, `35d` TSDB retention (to cover `30d` SLO dashboards), `file_sd_configs` auto-discovering `blokus@<port>` targets via [`targets/blokus-app.json`](../prometheus/targets/blokus-app.json), and 5 rule files under [`Observability/prometheus/rules/`](../prometheus/rules/). |
| **Node Exporter** | `127.0.0.1:9100` | `prom/node-exporter:latest` | Runs with `pid: host`, reads `/proc`, `/sys`, `/` (`/rootfs`), exposes USE-method host metrics (CPU, PSI, memory/swap/OOM, disk I/O, filesystems, inodes, network/TCP). |
| **Process Exporter** | `127.0.0.1:9256` | `ncabatoff/process-exporter:latest` | [`Observability/process-exporter.yml`](../process-exporter.yml) — runs with `pid: host` + `SYS_PTRACE` and `DAC_READ_SEARCH` capabilities so `open_filedesc` works across host UIDs (`www-data`); groups `nginx`, `blokus-node`, `node`, `redis`, `prometheus`, `loki`, `alloy`, `grafana`, `fail2ban`, plus `{{.Comm}}`. |
| **Nginx Prometheus Exporter** | `127.0.0.1:9113` | `nginx/nginx-prometheus-exporter:latest` | Scrapes `http://127.0.0.1:8080/stub_status` and exposes `nginx_up`, `nginx_connections_active`, `nginx_connections_accepted`, `nginx_connections_handled`. |
| **Grafana Alloy** | `127.0.0.1:12345` | `grafana/alloy:latest` | [`Observability/config.alloy`](../config.alloy) — tails `/var/log/nginx/access.log` and `error.log`, strips query strings (`path`), enriches `remote_addr` using `/var/lib/geoip/GeoLite2-{Country,ASN}.mmdb` as Loki structured metadata, and pushes to Loki. |
| **Loki + Local Ruler** | `127.0.0.1:3100` | `grafana/loki:3.4.2` | [`Observability/loki/loki-config.yml`](../loki/loki-config.yml) — single-tenant (`auth_enabled: false`), TSDB `v13` filesystem store, local `ruler` reading `/loki/rules/fake/*.yml` (mounted from [`Observability/loki/rules/`](../loki/rules/)) and sending firing alerts to Alertmanager v2 API (`http://127.0.0.1:9093`). |
| **Alertmanager** | `127.0.0.1:9093` | `prom/alertmanager:v0.35.1` | [`Observability/alertmanager/alertmanager.yml`](../alertmanager/alertmanager.yml) — deduplicates, groups, throttles, and routes alerts from Prometheus and Loki to PagerDuty, Slack (`#blokus-alerts` / `#blokus-security`), and Healthchecks using file-mounted secrets in `Observability/secrets/`. |
| **Grafana** | `127.0.0.1:3000` | `grafana/grafana:latest` | Auto-provisions `Prometheus` (`http://127.0.0.1:9090`, default, `timeInterval: 10s`) and `Loki` (`http://127.0.0.1:3100`) via [`datasources.yml`](../grafana/provisioning/datasources/datasources.yml); visualizes the 5 dashboards in [`Dashboards/`](../../Dashboards/). |
| **External Notification Endpoints** | Outbound HTTPS | PagerDuty, Slack, Healthchecks.io | PagerDuty Events v2 (`severity="page"`), Slack `#blokus-alerts` (`warning` + `page`), Slack `#blokus-security` (`severity="security"`), and Healthchecks (`Watchdog` heartbeat). |

### 1.2 Runbooks Explanation (`Observability/docs/runbooks.md`)

[`Observability/docs/runbooks.md`](runbooks.md) contains **31 incident response sections** — one for every Prometheus (24) and Loki (7) alert rule.

* **1:1 Anchor Linking:** Every rule's `runbook` annotation points to `https://github.com/yassine0010/PerfOps---Blockus/blob/main/Observability/docs/runbooks.md#<alertname-in-lowercase>`. Because every section heading is `## <AlertName>` (matching GitHub's lowercase anchor generation), clicking `Runbook` in PagerDuty or Slack jumps directly to that exact alert's procedure.
* **Standardized 5-Field Template:** Every section follows:
  1. `**What it means:**` — Plain-language meaning and user impact.
  2. `**Check first:**` — Exact Grafana dashboard & panel names to inspect immediately.
  3. `**Likely causes:**` — Ranked causes grounded in this codebase (e.g., `RoomManager` TTLs, single-instance `:3002` mismatch in `nginx.conf`, ModSecurity CRS false positives, `squashfs`/snap mounts).
  4. `**First action:**` — Copy-pasteable VM commands (`systemctl`, `curl`, `docker compose`, `fail2ban-client`, `df`, `journalctl`).
  5. `**Escalate if:**` — Explicit criteria for deeper code debugging, rollback, or scaling.
* **Restore-First Policy on `page` Alerts:** All 8 `severity: page` alerts (`AppDown`, `NginxDown`, `MemoryLow`, `OOMKill`, `DiskFull`, `DiskFullSoon`, `InodesLow`, `NoLiveUpstreams`) instruct the responder to **restore player-facing service or capacity first** before performing deep root-cause diagnosis.

---

## 2. How Everything Connects Together

### 2.1 End-to-End Architecture & Routing Diagram

```mermaid
flowchart LR
    subgraph VM["Ubuntu / Debian Production VM"]
        App["Blokus Node.js blokus@3001+ (/metrics)"]
        Sync["sync-targets.sh -> targets/blokus-app.json"]
        Nginx["Nginx :80/:443 + :8080/stub_status"]
        NginxLogs["/var/log/nginx/access.log & error.log"]
        GeoDB["/var/lib/geoip/GeoLite2-*.mmdb"]
        Kernel["Linux /proc, /sys, /"]
    end

    subgraph Obs["Observability Docker Stack (network_mode: host, 127.0.0.1)"]
        NodeExp["node-exporter :9100"]
        ProcExp["process-exporter :9256"]
        NginxExp["nginx-exporter :9113"]
        Prom["Prometheus :9090 (10s scrape, 35d)"]
        Alloy["Grafana Alloy :12345"]
        Loki["Loki + Ruler :3100"]
        AM["Alertmanager :9093"]
        Secrets["Observability/secrets/ (ro, UID 65534)"]
        Grafana["Grafana :3000"]
    end

    subgraph Docs["GitHub Runbooks (Observability/docs/runbooks.md)"]
        Runbooks["31 Alert Runbooks (#alertname-in-lowercase)"]
    end

    subgraph Notify["External Notification Channels"]
        HC["Healthchecks.io (Watchdog)"]
        PD["PagerDuty Events v2"]
        SlackOps["Slack #blokus-alerts"]
        SlackSec["Slack #blokus-security"]
    end

    Kernel --> NodeExp
    Kernel --> ProcExp
    Nginx --> NginxExp

    App -.->|"ExecStartPost / StopPost"| Sync
    Sync -.->|"file_sd (10s)"| Prom
    App -->|"scrape /metrics"| Prom
    NodeExp -->|"scrape :9100"| Prom
    ProcExp -->|"scrape :9256"| Prom
    NginxExp -->|"scrape :9113"| Prom
    Loki -->|"/metrics"| Prom
    AM -->|"/metrics"| Prom

    NginxLogs --> Alloy
    GeoDB --> Alloy
    Alloy -->|"JSON + GeoIP push"| Loki

    Prom -->|"PromQL"| Grafana
    Loki -->|"LogQL"| Grafana

    Prom -->|"24 rules + runbook URL"| AM
    Loki -->|"7 rules + runbook URL"| AM
    Secrets -.-> AM

    AM -->|"Watchdog"| HC
    AM -->|"severity=page (continue) + Runbook link"| PD
    AM -->|"severity=page & warning + Runbook URL"| SlackOps
    AM -->|"severity=security + Runbook URL"| SlackSec

    PD -.->|"Responder opens Runbook"| Runbooks
    SlackOps -.->|"Responder opens Runbook"| Runbooks
    SlackSec -.->|"Responder opens Runbook"| Runbooks
```

### 2.2 Critical Connection Design Details

1. **Host Loopback Isolation (`127.0.0.1` + `network_mode: host`):**
   * `nginx.conf` exposes `/stub_status` strictly on `127.0.0.1:8080` (`allow 127.0.0.1; deny all;`) and blocks public `/metrics` (`403`).
   * Running all 8 containers in `Observability/docker-compose.yml` with `network_mode: host` bound to `127.0.0.1` allows `nginx-exporter` to scrape `127.0.0.1:8080`, `prometheus` to scrape every `blokus@<port>` backend discovered via [`Observability/prometheus/targets/blokus-app.json`](../prometheus/targets/blokus-app.json), `config.alloy` to push to `http://127.0.0.1:3100/loki/api/v1/push`, and `loki` / `prometheus` to fire alerts to `127.0.0.1:9093` — while keeping every monitoring port unreachable from the internet (UFW only opens `22`, `80`, `443`).
   * `blokus@.service` runs [`Observability/prometheus/sync-targets.sh`](../prometheus/sync-targets.sh) on start/stop to sync enabled or active `blokus@*.service` ports into `blokus-app.json` (mounted as the `./prometheus/targets` directory so atomic renames remain visible inside Docker, preserving `AppDown` on crashes while removing clean `disable --now` scale-downs). [`Dashboards/App_Layer_Dashboard.json`](../../Dashboards/App_Layer_Dashboard.json) labels each backend (`{{instance}}`) and provides a `Backend` (`$instance`) selector.
2. **Loki Single-Tenant Ruler Path (`fake`):**
   * `Observability/loki/loki-config.yml` sets `auth_enabled: false` and `ruler.storage.local.directory: /loki/rules`. In unauthenticated mode, Loki uses tenant ID `fake`, so `docker-compose.yml` mounts `./loki/rules:/loki/rules/fake:ro`.
3. **Alertmanager & Runbook Routing Flow (`Observability/alertmanager/alertmanager.yml`):**
   * **Alert routing:** Grouping uses `group_by: [alertname]`, `group_wait: 30s`, `group_interval: 5m`, default `repeat_interval: 4h`:
     * `alertname="Watchdog"` → `heartbeat` (`group_wait: 0s`, `group_interval: 1m`, `repeat_interval: 1m`, `send_resolved: false`).
     * `severity="page"` → `pagerduty` (`group_wait: 10s`, `repeat_interval: 1h`, `continue: true`, `send_resolved: true`) **and** falls through to `slack-ops` (`#blokus-alerts`).
     * `severity="security"` → `slack-security` (`#blokus-security`, `repeat_interval: 12h`, `send_resolved: false`).
     * `severity="warning", cadence="daily"` → `slack-ops` (`repeat_interval: 24h`, `send_resolved: true`).
     * `severity="warning"` → `slack-ops` (`repeat_interval: 4h`, `send_resolved: true`).
   * **Runbook injection & resolution:** Every rule in `Observability/prometheus/rules/*.yml` and `Observability/loki/rules/*.yml` attaches `annotations.runbook` (`https://github.com/yassine0010/PerfOps---Blockus/blob/main/Observability/docs/runbooks.md#<alertname-in-lowercase>`) to the alert payload sent to Alertmanager. Alertmanager then injects that link into outgoing notifications — as a `Runbook` action link (`{{ .CommonAnnotations.runbook }}`) in PagerDuty and as `Runbook: {{ .Annotations.runbook }}` in `slack-ops` / `slack-security` messages — taking the responder directly to the matching `## <AlertName>` section in [`Observability/docs/runbooks.md`](runbooks.md).

---

## 3. All 31 Alerting Rules & Categorization

### 3.1 Categorization Overview

The 31 rules are categorized along two axes: **Severity / Notification Tier** (who gets notified and how urgently) and **Layer / Rule File** (which subsystem is failing).

| Severity Tier | Count | Destination & Repeat Cadence | Policy |
| :--- | :---: | :--- | :--- |
| **`none` (Heartbeat)** | **1** | Healthchecks.io (`1m` repeat) | Dead-man's switch confirming Prometheus → Alertmanager → outbound internet works. |
| **`page` (Critical)** | **8** | PagerDuty (`10s` wait, `1h` repeat) + Slack `#blokus-alerts` | Immediate user-facing outage or imminent crash/disk exhaustion; **restore first, diagnose second**. |
| **`warning` (Standard)** | **11** | Slack `#blokus-alerts` (`4h` repeat) | Service degradation, saturation trends, leaks, or monitoring blind spots; investigate proactively. |
| **`warning` (`cadence="daily"`)** | **4** | Slack `#blokus-alerts` (`24h` repeat) | 24h daily count summaries for SLO-1, SLO-2, SLO-3, and SLO-6 slow/failed events. |
| **`security`** | **7** | Slack `#blokus-security` (`12h` repeat) | Distributed abuse, brute-force, scanning, rate-limit bursts, WAF blocks, and WS/move abuse. |
| **Total** | **31** | **24 Prometheus rules + 7 Loki rules** | Every alert has a matching `## <AlertName>` runbook in `Observability/docs/runbooks.md`. |

---

### 3.2 Availability & Heartbeat (`Observability/prometheus/rules/availability.yml` — 4 rules)

* **`Watchdog`** *(Severity: `none` — Heartbeat route)*: A synthetic, permanently active dead-man's-switch alert sent from Prometheus through Alertmanager to Healthchecks every minute. Instead of notifying on firing, Healthchecks alerts you if the ping stops arriving, proving the entire alerting pipeline is healthy.
* **`AppDown`** *(Severity: `page`)*: Fires when Prometheus cannot scrape metrics from the Blokus Node.js backend (`blokus-app`), indicating the game and API server is down or completely unresponsive to scrapes.
* **`NginxDown`** *(Severity: `page`)*: Fires when the Nginx exporter reports Nginx is unreachable, signaling that the public HTTP/HTTPS and WebSocket reverse proxy is down.
* **`MonitoringTargetDown`** *(Severity: `warning`)*: Fires when any non-app scrape target (`node-exporter`, `process-exporter`, `nginx-exporter`, `alertmanager`, or `loki`) cannot be scraped, warning you of a blind spot in host, proxy, or alerting telemetry.

### 3.3 OS & Host Resources (`Observability/prometheus/rules/os.yml` — 7 rules)

* **`MemoryLow`** *(Severity: `page`)*: Fires when host available RAM falls below 10% of total memory, indicating the VM is nearing memory exhaustion.
* **`OOMKill`** *(Severity: `page`)*: Fires when the Linux kernel Out-Of-Memory killer terminates one or more processes on the host.
* **`DiskFull`** *(Severity: `page`)*: Fires when a mounted non-tmpfs/overlay filesystem drops below 10% free byte space.
* **`DiskFullSoon`** *(Severity: `page`)*: Fires when recent disk usage trends predict a filesystem will run completely out of space within the next 4 hours.
* **`InodesLow`** *(Severity: `page`)*: Fires when free filesystem inodes drop below 10%, preventing new file, socket, or database journal creation even if byte capacity remains.
* **`SwapOutActive`** *(Severity: `warning`)*: Fires when the kernel continuously writes memory pages out to disk swap, signaling sustained RAM pressure.
* **`CPUPressure`** *(Severity: `warning`)*: Fires when Linux CPU Pressure Stall Information (PSI) indicates runnable tasks are stalling for over 20% of the time waiting for CPU scheduling.

### 3.4 Application, Node.js & WebSockets (`Observability/prometheus/rules/app.yml` — 6 rules)

* **`EventLoopLag`** *(Severity: `warning`)*: Fires when the Node.js `p99` event loop lag exceeds 100 ms, meaning the single-threaded JS runtime is struggling to keep up with incoming events and timers.
* **`NodeCPUSaturated`** *(Severity: `warning`)*: Fires when the Blokus Node.js process consumes over 80% of a single CPU core, leaving little headroom before queuing and latency spikes begin.
* **`RSSGrowing`** *(Severity: `warning`)*: Fires when a multi-hour linear trend projects the Node.js process's resident memory (RSS) will exceed 80% of total host RAM within 6 hours.
* **`HeapFloorGrowing`** *(Severity: `warning`)*: Fires when the post-garbage-collection V8 heap minimum rises more than 30% over 6 hours, signaling retained memory across GC cycles.
* **`WSBufferGrowing`** *(Severity: `warning`)*: Fires when outbound queued WebSocket bytes in Node.js exceed 5 MB and continue climbing, indicating outbound send backpressure.
* **`RoomsNotReleased`** *(Severity: `warning`)*: Fires when active Blokus game rooms remain in server RAM while zero WebSocket connections are open.

### 3.5 SLIs & SLO Thresholds (`Observability/prometheus/rules/slo.yml` — 5 rules)

* **`SLO1FailuresDaily`** *(Severity: `warning`, `cadence: daily`)*: Daily summary alert firing when 20 or more primary player actions (Host/Join, Login, Register, Profile, Leaderboard) fail within 24 hours against the `>= 99.0%` SLO-1 availability target.
* **`SLO4MoveRejected`** *(Severity: `warning`)*: Immediate per-reason alert firing whenever one or more human `PLACE_PIECE` attempts are rejected for any reason other than `not_your_turn` against the `>= 99.9%` SLO-4 move-acceptance target.
* **`SLO3SlowMoves`** *(Severity: `warning`, `cadence: daily`)*: Daily summary alert firing when 20 or more confirmed human moves take longer than 200 ms client round-trip within 24 hours against the `>= 95.0%` SLO-3 speed target.
* **`SLO2SlowJoins`** *(Severity: `warning`, `cadence: daily`)*: Daily summary alert firing when 5 or more successful Host/Join room entrances take longer than 1 second (`1000 ms`) within 24 hours against the `>= 95.0%` SLO-2 speed target.
* **`SLO6SlowPages`** *(Severity: `warning`, `cadence: daily`)*: Daily summary alert firing when 10 or more successful client-observed page actions (`login`, `register`, `profile`, `leaderboard`) take longer than 1 second (`1000 ms`) within 24 hours against the `>= 95.0%` SLO-6 speed target.

### 3.6 App / WebSocket Security (`Observability/prometheus/rules/security.yml` — 2 rules)

* **`WSKicksSpike`** *(Severity: `security`)*: Fires when more than 20 WebSocket connections are terminated with RFC policy-violation code `1008` in a short window, signaling rate-limit or protocol abuse.
* **`RejectedMovesSpike`** *(Severity: `security`)*: Fires when more than 20 human moves are rejected for `anti_replay` or `not_your_turn`, distinguishing high-volume scripted replay/out-of-turn bursts from single bugs.

### 3.7 Nginx Proxy & Upstreams (`Observability/loki/rules/nginx.yml` — 3 rules)

* **`NoLiveUpstreams`** *(Severity: `page`)*: Fires immediately when Nginx logs `"no live upstreams"`, meaning every backend instance in the upstream pool is marked down and user requests are failing with `502` errors.
* **`NginxUpstreamErrors`** *(Severity: `warning`)*: Fires when Nginx logs repeated `"upstream timed out"` or `"Connection refused"` errors while communicating with the backend.
* **`Nginx5xx`** *(Severity: `warning`)*: Fires when Nginx serves a sustained rate of HTTP `5xx` server errors (`500`–`504`) above the normal baseline.

### 3.8 WAF & Edge Security (`Observability/loki/rules/security.yml` — 4 rules)

* **`LoginFailuresSpike`** *(Severity: `security`)*: Fires when failed or blocked `/api/login` responses (`401`/`403`) exceed 50 across all IPs, catching distributed login abuse or widespread auth blocking.
* **`ScannerSpike`** *(Severity: `security`)*: Fires when HTTP `404` responses exceed 100 across all IPs, flagging automated vulnerability or path scanning.
* **`RateLimitSpike`** *(Severity: `security`)*: Fires when HTTP `429` rejections or Nginx `"limiting requests"` events exceed 50 across all IPs.
* **`ModSecBlocksSpike`** *(Severity: `security`)*: Fires when ModSecurity OWASP CRS access-denied blocks exceed 20 across all IPs, signaling active exploit probing or widespread WAF blocks.

---

### 3.9 SLO Traffic Baseline & Rules 3–5 Math Fact-Check

Below is a factual verification of your 100 DAU / 15k monthly traffic model and Rules 3, 4, and 5 against [`SLOs.md`](../../SLOs.md), [`server/src/sliMetrics.ts`](../../server/src/sliMetrics.ts), [`server/src/gameRoom.ts`](../../server/src/gameRoom.ts), and [`Observability/prometheus/rules/slo.yml`](../prometheus/rules/slo.yml):

1. **100 DAU Traffic & Overall Budget Math — True:**
   * `100` daily active players × `5` key requests/day = **`500` requests/day**.
   * `500` requests/day × `30` days = **`15,000` requests/month**.
   * **SLO-1 (`1%` failure budget):** `1%` of `15,000` = **`150` failures/month**, or **`5` failures/day**.
   * **Slow requests (`5%` latency budget for SLO-2/3/6):** `5%` of `15,000` = **`750` slow requests/month**, or **`25` slow requests/day**.

2. **Rule 3 (`SLO1FailuresDaily >= 20`) — Verified Intentional Margin:**
   * While the strict daily SLO-1 allowance is `~5` failures/day, firing on `5` (or `10`) at a `500 req/day` volume would create daily alert fatigue from minor client drops or abandoned tabs.
   * Setting the threshold at **`>= 20`** equals **`4×` the daily budget** (`13.3%` of the monthly `150`-failure budget burned in one day), which catches real degradation without constant noise.

3. **Rule 4 (`SLO4MoveRejected`) — Verified Against Server Code:**
   * Your reasoning matches [`SLOs.md`](../../SLOs.md) and [`shared/validator.ts`](../../shared/validator.ts): because client and server use identical validation rules, legitimate human moves should never be rejected (`99.9%` target).
   * Two codebase details matter here:
     * `blokus_moves_rejected_total` itself has no `reason` label, so the rule queries `blokus_moves_rejected_by_reason_total{reason}` (which already excludes bot moves in [`gameRoom.ts`](../../server/src/gameRoom.ts)).
     * When the 90-second turn timer expires and advances the turn, a player submitting right on that boundary receives `reason="not_your_turn"`, so excluding `not_your_turn` ignores that rare timer race while still alerting on the first occurrence of any other rejection reason.
   * *Behavior on "every time":* Prometheus alerts are stateful (`firing` vs `resolved`). You get one notification when a rejection starts; if the 5-minute window clears back to `0` (`resolved`) and another rejection occurs later, a new notification fires, whereas continuous rejections inside one active firing window follow Alertmanager's `4h` `repeat_interval`.

4. **Rule 5 (`SLO3SlowMoves`, `SLO2SlowJoins`, `SLO6SlowPages`) — Arithmetic True, `SLO6` Updated to `1000 ms`:**
   * Using the `2×` daily budget rule on your illustrative daily volumes:
     * **SLO-3 Moves (`> 200 ms`):** `5%` of `200` moves/day = `10` allowed → `2×` alert threshold = **`20`**. *(True)*
     * **SLO-2 Join (`> 1000 ms`):** `5%` of `50` joins/day = `2.5` allowed (`2` or `3`) → `2×` alert threshold = **`5`**. *(True)*
     * **SLO-6 Pages (`> 1000 ms`):** `5%` of `100` page requests/day = `5` allowed → `2×` alert threshold = **`10`**. *(True)*
   * **Important correction applied:** Your Rule 5 table checked SLO-6 at `over 500 ms`, whereas [`SLOs.md`](../../SLOs.md) defines SLO-6 as `< 1 s (1000 ms)`. Per your decision, `SLO6SlowPages` in [`slo.yml`](../prometheus/rules/slo.yml) and [`Observability/docs/runbooks.md`](runbooks.md) is now aligned to **`1000 ms`** (`le="1000"`).
   * **Traffic-volume caveat to keep in mind:** Notice `200 + 50 + 100 = 350` requests/day (an illustrative low-traffic launch split rather than literally 100 players completing full ~20-piece matches, which would generate ~1,500–2,000 moves/day). As traffic grows well past these numbers, switch fixed daily counts (`20`, `5`, `10`) to percentage/burn-rate thresholds so normal growth does not trigger false alerts.
