# PerfOps Blokus — Alert Runbooks

Operational runbooks for all 31 Prometheus and Loki alert rules in [`Observability/prometheus/rules/`](../prometheus/rules/) and [`Observability/loki/rules/`](../loki/rules/).

> **Incident Policy for `page`-Severity Alerts:** Restore player-facing service **first** and capture minimal volatile evidence only if safe to do so without delaying recovery; perform deep root-cause diagnosis **second** once availability is restored.

## Quick Index

- **Availability & Heartbeat (`availability.yml`):** [`Watchdog`](#watchdog) · [`AppDown`](#appdown) *(page)* · [`NginxDown`](#nginxdown) *(page)* · [`MonitoringTargetDown`](#monitoringtargetdown)
- **OS & Host Resources (`os.yml`):** [`MemoryLow`](#memorylow) *(page)* · [`OOMKill`](#oomkill) *(page)* · [`DiskFull`](#diskfull) *(page)* · [`DiskFullSoon`](#diskfullsoon) *(page)* · [`InodesLow`](#inodeslow) *(page)* · [`SwapOutActive`](#swapoutactive) · [`CPUPressure`](#cpupressure)
- **Node.js, WebSocket & Game Engine (`app.yml`):** [`EventLoopLag`](#eventlooplag) · [`NodeCPUSaturated`](#nodecpusaturated) · [`RSSGrowing`](#rssgrowing) · [`HeapFloorGrowing`](#heapfloorgrowing) · [`WSBufferGrowing`](#wsbuffergrowing) · [`RoomsNotReleased`](#roomsnotreleased)
- **SLOs (`slo.yml`):** [`SLO1FailuresDaily`](#slo1failuresdaily) · [`SLO4MoveRejected`](#slo4moverejected) · [`SLO3SlowMoves`](#slo3slowmoves) · [`SLO2SlowJoins`](#slo2slowjoins) · [`SLO6SlowPages`](#slo6slowpages)
- **App Security (`prometheus/rules/security.yml`):** [`WSKicksSpike`](#wskicksspike) · [`RejectedMovesSpike`](#rejectedmovesspike)
- **Nginx Proxy & Upstreams (`loki/rules/nginx.yml`):** [`NoLiveUpstreams`](#noliveupstreams) *(page)* · [`NginxUpstreamErrors`](#nginxupstreamerrors) · [`Nginx5xx`](#nginx5xx)
- **WAF & Edge Security (`loki/rules/security.yml`):** [`LoginFailuresSpike`](#loginfailuresspike) · [`ScannerSpike`](#scannerspike) · [`RateLimitSpike`](#ratelimitspike) · [`ModSecBlocksSpike`](#modsecblocksspike)

---

## Watchdog

- **Severity:** `none` (routed exclusively by `alertname="Watchdog"` to the `heartbeat` receiver)
- **What it means:** Synthetic always-firing (`vector(1)`) dead-man's-switch alert sent every minute from Prometheus to Alertmanager to the external Healthchecks ping URL (`/etc/alertmanager/secrets/healthchecks_url`). When Healthchecks stops receiving pings, the monitoring or alerting pipeline itself has failed (Prometheus down, Alertmanager down, secret missing/unreadable, or outbound internet blocked).
- **Check first:** If you are alerted by Healthchecks (missed ping), check Alertmanager (`curl -s http://127.0.0.1:9093/-/healthy`), Prometheus (`curl -s http://127.0.0.1:9090/-/ready`), and **Grafana → Explore** (query `ALERTS{alertname="Watchdog"}`), plus `docker compose -f /var/www/blokus/Observability/docker-compose.yml ps` and `logs alertmanager`.
- **Likely causes:**
  1. `alertmanager` or `prometheus` container stopped or crashed.
  2. `/etc/alertmanager/secrets/healthchecks_url` missing, empty, or unreadable by UID `65534` (`nobody`).
  3. Trailing newline or malformed URL in `Observability/secrets/healthchecks_url`.
  4. VM outbound HTTPS egress blocked or DNS resolution failing inside Alertmanager.
- **First action:** SSH to the VM and inspect container health and Alertmanager logs:
  ```bash
  cd /var/www/blokus/Observability
  docker compose ps
  docker compose logs --tail=50 alertmanager prometheus
  curl -fsS http://127.0.0.1:9093/api/v2/alerts | grep -i Watchdog
  ```
  If `alertmanager` or `prometheus` is stopped, restart it (`docker compose up -d alertmanager prometheus`); if permissions on `Observability/secrets/` fail for UID `65534`, fix directory traversal (`chmod 750` with `chown 65534:65534`) and secret permissions (`chmod 600`), then restart `alertmanager`.
- **Escalate if:** `Watchdog` is `firing` in Prometheus and Alertmanager `/api/v2/alerts` shows it active, yet Healthchecks still does not receive pings after verifying outbound `curl -fsS "$(cat /var/www/blokus/Observability/secrets/healthchecks_url)"`.

---

## AppDown

- **Severity:** `page`
- **What it means:** Prometheus cannot scrape `job="blokus-app"` (`up{job="blokus-app"} == 0` for 2 minutes). The Node.js Blokus backend instance (`{{ $labels.instance }}`, e.g., `127.0.0.1:3001` or `:3002`) is crashed, frozen, or unreachable; players routed to it cannot create/join rooms, play WebSocket matches, or authenticate.
- **Check first:** Immediately verify whether the `blokus@<port>` systemd unit and local HTTP health endpoint are up on the VM, and check **App_Layer_Dashboard** (`Active WebSocket connections`) and **PerfOps_SLI_SLO_Dashboard** (`SLI-1 App Availability`).
- **Likely causes:**
  1. `blokus@3001` (or the alerted `blokus@<port>` unit) crashed (uncaught exception, V8 OOM, or `better-sqlite3` write failure on `server/data/blokus.db`).
  2. The `blokus@<port>` unit stopped unexpectedly or hung during a manual restart/deploy (intentional scale-downs should use `systemctl disable --now blokus@<port>`).
  3. Port conflict or broken TypeScript/dependency change in `/var/www/blokus/server`.
- **First action:** **Restore service first, diagnose second.** Restart the alerted backend instance (`blokus@3001`, or matching port from `instance`) immediately and confirm `/health` responds, then inspect logs:
  ```bash
  # 1. Restore service first (replace 3001 with the alerted port if scaled out)
  sudo systemctl restart blokus@3001
  curl -fsS http://127.0.0.1:3001/health

  # 2. Diagnose second (after /health is 200 OK)
  sudo systemctl status blokus@3001 --no-pager
  sudo journalctl -u blokus@3001 -n 100 --no-pager
  ```
  If a recent deploy broke startup, roll back the commit or restore the previous build and restart `blokus@<port>`. Note that active in-memory matches are lost on process restart (`GameRoom` state lives in RAM).
- **Escalate if:** `blokus@<port>` fails to stay healthy after restart, `journalctl -u blokus@3001` shows repeated crashes or SQLite corruption in `/var/www/blokus/server/data/blokus.db`, or `/health` stays unreachable.

---

## NginxDown

- **Severity:** `page`
- **What it means:** `nginx_up == 0` for 2 minutes. Either Nginx itself is down/unresponsive on `127.0.0.1:8080/stub_status` (complete site outage for players), or `nginx-prometheus-exporter` (`127.0.0.1:9113`) stopped scraping `stub_status`.
- **Check first:** Verify whether Nginx is actually serving traffic first, then check **nginx_layer_Dashboard** (`Active connections vs limit`).
- **Likely causes:**
  1. `nginx.service` crashed or failed to reload after an invalid edit to `/etc/nginx/nginx.conf` or `/etc/nginx/modsec/`.
  2. Port `80`/`443`/`8080` binding conflict or `worker_rlimit_nofile` exhaustion.
  3. `nginx-exporter` container stopped while Nginx itself is still healthy.
- **First action:** **Restore service first, diagnose second.** Check and restore Nginx before debugging exporter/config issues:
  ```bash
  # 1. Restore public Nginx ingress first
  curl -fsS http://127.0.0.1:8080/stub_status || (sudo nginx -t && sudo systemctl restart nginx)
  sudo systemctl status nginx --no-pager

  # 2. If Nginx is healthy, check/restore nginx-exporter and logs second
  cd /var/www/blokus/Observability && docker compose ps nginx-exporter
  sudo journalctl -u nginx -n 80 --no-pager
  sudo tail -n 50 /var/log/nginx/error.log
  ```
  If `sudo nginx -t` fails after a recent change, restore `/etc/nginx/nginx.conf.bak` (or disable the broken ModSecurity include) so `nginx -t` passes and `systemctl restart nginx` succeeds.
- **Escalate if:** `nginx -t` passes yet `nginx.service` refuses to bind `:80`/`:443`/`:8080`, or TLS certificates in `/etc/letsencrypt/live/` are missing/corrupt.

---

## MonitoringTargetDown

- **Severity:** `warning`
- **What it means:** One or more non-app Prometheus scrape targets (`up{job!="blokus-app"} == 0` for 5 minutes) is down: `node-exporter` (`:9100`), `process-exporter` (`:9256`), `nginx-exporter` (`:9113`), `alertmanager` (`:9093`), or `loki` (`:3100`). Player gameplay is unaffected, but visibility or alerting for that component is degraded.
- **Check first:** Open **Prometheus → Status → Targets** (`http://127.0.0.1:9090/targets` via SSH tunnel) or check `docker compose ps` in `/var/www/blokus/Observability` to identify which `job` has `health: down`.
- **Likely causes:**
  1. Target container (`node-exporter`, `process-exporter`, `nginx-exporter`, `alertmanager`, or `loki`) exited or is restarting.
  2. For `nginx-exporter`: `http://127.0.0.1:8080/stub_status` is unreachable because Nginx is down or `stub_status` server block was altered.
  3. For `alertmanager`: secret file permissions/syntax error preventing startup.
- **First action:** Restart the failing container and inspect its logs:
  ```bash
  cd /var/www/blokus/Observability
  docker compose ps
  docker compose logs --tail=60 <service_name>
  docker compose up -d <service_name>
  curl -s http://127.0.0.1:9090/api/v1/targets | grep -E '"job"|"health"|"lastError"'
  ```
- **Escalate if:** A container enters a crash loop (especially `loki` storage/WAL error or `prometheus`/`alertmanager` config panic) or stays `down` after restart.

---

## MemoryLow

- **Severity:** `page`
- **What it means:** Host available RAM (`MemAvailable` / `MemTotal`) has been below 10% for 5 minutes (`node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes < 0.10`). The Linux kernel is close to invoking the OOM killer, which can terminate `blokus`, `nginx`, `prometheus`, or `loki` and drop all active matches.
- **Check first:** Inspect **OS_Layer_Dashboard** (`U · available (free -m)` and `U · Top 10 RAM usage (processes)`), and run `free -m` and `ps aux --sort=-%mem | head -n 15` on the VM.
- **Likely causes:**
  1. `blokus` Node.js RSS leak or unbounded WebSocket backpressure/room growth.
  2. Observability container (`prometheus` TSDB compaction, `loki`, or `alloy`) consuming excessive memory on a small VM.
  3. External spike/attack causing `nginx` or ModSecurity memory growth, or an ad-hoc process (e.g., `npm run build`, `k6`, `apt`) running on the production VM.
- **First action:** **Restore service headroom first, diagnose second.** Stop non-critical memory consumers or restart the leaking service cleanly if `MemAvailable` is critically low (`< 150 MB`):
  ```bash
  # 1. Inspect immediately and free safe headroom / stop non-essential jobs first
  free -m
  ps aux --sort=-%mem | head -n 15
  docker stats --no-stream

  # If Prometheus/Loki/Alloy is starving the game server, restart the offending container;
  # if blokus RSS is runaway and OOM is imminent, restart the instance cleanly:
  # sudo systemctl restart blokus@3001
  ```
  After stabilizing available RAM above 15%, check **App_Layer_Dashboard** (`RSS vs heap`, `Buffered amount (slow clients)`, `Active rooms by status`) and `dmesg -T | grep -i oom` to diagnose what drove the growth.
- **Escalate if:** Available memory continues dropping after restarting the top consumer, or the VM simply lacks enough physical RAM for the combined Blokus + Observability + ModSecurity footprint and needs vertical scaling or swap/memory limits tuned.

---

## OOMKill

- **Severity:** `page`
- **What it means:** The Linux kernel OOM killer terminated at least one process in the last 5 minutes (`increase(node_vmstat_oom_kill[5m]) > 0`). Even if `systemd` or Docker restarted the killed process, active matches, scrapes, or logs may have been interrupted.
- **Check first:** Check which process was killed using `dmesg -T | grep -iE 'killed process|oom'` and verify service health (`blokus`, `nginx`, and `docker compose ps`), plus **OS_Layer_Dashboard** (`E · OOM kills (dmesg | grep -i killed)` and `U · Top 10 RAM usage (processes)`).
- **Likely causes:**
  1. Unbounded RAM growth in `blokus` (`RSSGrowing` / `WSBufferGrowing`) or `prometheus`/`loki` query spike.
  2. Running heavy builds (`vite build`) or load tests (`k6`) directly on the production VM without sufficient RAM.
  3. Sudden connection flood exhausting per-process memory.
- **First action:** **Restore service first, diagnose second.** Immediately verify all critical services are running and restart any killed service before digging into forensics:
  ```bash
  # 1. Restore affected services first
  sudo systemctl is-active blokus@3001 nginx || sudo systemctl restart blokus@3001 nginx
  cd /var/www/blokus/Observability && docker compose ps
  curl -fsS http://127.0.0.1:3001/health

  # 2. Identify the OOM victim and memory state second
  sudo dmesg -T | grep -iE 'out of memory|killed process|oom-killer' | tail -n 20
  free -m
  ```
- **Escalate if:** Repeated OOM kills occur within an hour, `blokus` is repeatedly killed despite normal traffic, or SQLite (`server/data/blokus.db`) shows errors after an ungraceful kill.

---

## DiskFull

- **Severity:** `page`
- **What it means:** A mounted filesystem matching `fstype!~"tmpfs|overlay"` has less than 10% free space for 5 minutes (`node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"} / node_filesystem_size_bytes < 0.10`). If a writable host partition like `/` or `/var` fills up, SQLite (`server/data/blokus.db` WAL), Nginx logs, ModSecurity audit logs, Prometheus TSDB, and Loki chunks will fail to write.
- **Check first:** **First verify whether the firing mount is a read-only `squashfs`/snap mount vs. a writable host partition.** Note that `OS_Layer_Dashboard.json` (`U · Use% (df -h) per partition`) explicitly filters `fstype!~"tmpfs|overlay|squashfs|ramfs|devtmpfs",mountpoint!~"/(sys|proc|dev|run)(/.*)?"`, whereas the `DiskFull` alert rule only excludes `tmpfs|overlay` — so Ubuntu `/snap/*` (`squashfs`) mounts always report 0% free and can fire this alert even when real disks have plenty of space.
- **Likely causes:**
  1. **False positive from read-only `squashfs`/snap mount** (`/snap/...` on Ubuntu).
  2. Unrotated or overgrown logs in `/var/log/nginx/`, `/var/log/modsec/modsec_audit.log`, or Docker container JSON logs.
  3. Prometheus (`35d` retention) or Loki (`loki-data`) volume growth exceeding disk budget.
  4. Large V8 `.cpuprofile` captures in `/var/www/blokus/profiles/`.
- **First action:** **Restore writable disk capacity first (if a real host partition is full), diagnose second:**
  ```bash
  # 1. Verify mount fstype (squashfs/snap vs writable ext4/xfs host partition)
  df -Th
  findmnt -T <MOUNTPOINT_FROM_ALERT>
  ```
  - **If `fstype` is `squashfs` (or a read-only `/snap/*` mount):** Confirm writable partitions (`/`, `/var`) are healthy in `df -Th` and **OS_Layer_Dashboard** (`U · Use% (df -h) per partition`). No emergency cleanup is needed; silence the specific `mountpoint` instance or refine the rule matcher in a follow-up PR.
  - **If a writable host partition (`/`, `/var`) is `>= 90%` used — restore space first:**
    ```bash
    sudo journalctl --vacuum-time=3d
    sudo logrotate -f /etc/logrotate.d/modsec || true
    sudo du -xhd2 /var /var/lib/docker /var/log | sort -hr | head -n 20
    ```
    Clear old rotated `.gz` logs or unused Docker images (`docker image prune -f`) before trimming active logs (`truncate -s 0` only as a last resort on runaway logs).
- **Escalate if:** Disk usage on `/` or `/var` remains above 90% after log/Docker cleanup, or Prometheus/Loki/SQLite stops accepting writes due to `ENOSPC`.

---

## DiskFullSoon

- **Severity:** `page`
- **What it means:** Based on the past 1 hour of consumption, `predict_linear(node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"}[1h], 4*3600) < 0` has been true for 15 minutes — the filesystem is projected to run completely out of space within 4 hours.
- **Check first:** Check **OS_Layer_Dashboard** (`S · Hours until full (6 h trend)` and `U · Use% (df -h) per partition`) and run `df -Th` on the VM to confirm the growing mountpoint.
- **Likely causes:**
  1. Flood of Nginx access/error logs or ModSecurity `modsec_audit.log` entries during an attack or `DetectionOnly` noise burst.
  2. High-volume Loki ingestion or Prometheus TSDB growth during heavy load testing (`k6:stress`).
  3. Runaway application logging to `journald` or repeated `.cpuprofile` captures.
- **First action:** **Restore disk growth headroom first, diagnose second.** Identify which directory grew in the last hour and stop/rotate the growth source before the disk hits 100%:
  ```bash
  df -Th
  sudo du -xhd2 /var /var/log /var/lib/docker | sort -hr | head -n 20
  sudo ls -lh /var/log/nginx/ /var/log/modsec/
  sudo journalctl --disk-usage
  ```
  If `journald` or rotated logs are growing fast, run `sudo journalctl --vacuum-size=200M` and `sudo logrotate -f /etc/logrotate.d/modsec`; if a runaway load test or debug profiler is running, stop it. Then diagnose what caused the write surge (check **nginx_layer_Dashboard** `Requests per second by status class` and **Security_WAF_Dashboard**).
- **Escalate if:** Available space continues dropping rapidly and you cannot identify the growing file/volume (check for deleted-but-open files with `sudo lsof +L1`).

---

## InodesLow

- **Severity:** `page`
- **What it means:** Free inodes on a mounted filesystem dropped below 10% for 5 minutes (`node_filesystem_files_free / node_filesystem_files < 0.10`). Once a writable partition runs out of inodes, no new files, SQLite WAL journals, Nginx temp files, or Certbot renewals can be created even if `df -h` shows free gigabytes.
- **Check first:** **First verify whether the firing mount is a read-only `squashfs`/snap mount vs. a writable host partition.** Note that `OS_Layer_Dashboard.json` (`U · Inodes (df -i) used per partition`) filters `fstype!~"tmpfs|overlay|squashfs|ramfs|devtmpfs",mountpoint!~"/(sys|proc|dev|run)(/.*)?"`, whereas `InodesLow` has no `fstype` exclusion — so read-only `squashfs`/snap mounts or virtual filesystems can fire even when host partitions are fine.
- **Likely causes:**
  1. **False positive from read-only `squashfs`/snap** or virtual pseudo-filesystem.
  2. Millions of tiny files (e.g., Loki TSDB index/chunk files, Docker overlay layers, `/tmp` temp files, or mail/spool queues).
- **First action:** **Verify mount type first; if writable, restore inode headroom first and diagnose second:**
  ```bash
  # 1. Check inode usage and fstype together
  df -ih
  df -Th
  findmnt -T <MOUNTPOINT_FROM_ALERT>
  ```
  - **If `fstype` is `squashfs` (or `/snap/*`, `tmpfs`, `devtmpfs`, `ramfs`):** Confirm writable partitions (`/`, `/var`) are healthy in `df -ih` and **OS_Layer_Dashboard** (`U · Inodes (df -i) used per partition`). No emergency action needed.
  - **If a writable host partition is `>= 90%` IUse% — restore inode headroom first:**
    ```bash
    # Locate directories with highest file counts
    sudo find /var /tmp -xdev -printf '%h\n' | sort | uniq -c | sort -nr | head -n 20
    docker system df
    ```
    Prune unused Docker build cache/images (`docker image prune -f`) or stale temp files, then investigate what created excessive small files.
- **Escalate if:** Inode exhaustion is on `/` or `/var` inside active `loki-data` or `prometheus-data` volumes and cleaning unused Docker/temp files does not restore free inodes above 15%.

---

## SwapOutActive

- **Severity:** `warning`
- **What it means:** The kernel is actively paging memory out to swap (`rate(node_vmstat_pswpout[5m]) > 0` for 10 minutes). Even if RAM isn't yet exhausted, active swapping causes severe latency jitter on the Node.js event loop, Nginx, and SQLite.
- **Check first:** Open **OS_Layer_Dashboard** (`S · si / so`, `U · Swap used (free -m)`, `U · available (free -m)`, and `U · Top 10 RAM usage (processes)`), and correlate with **PerfOps_SLI_SLO_Dashboard** (`SLI-3 Move Speed` / `SLI-2 Join Speed`).
- **Likely causes:**
  1. Memory pressure from `blokus`, `prometheus`, `loki`, or `alloy` pushing inactive pages to swap.
  2. Transient spike (e.g., `k6` load test or Prometheus compaction) without enough physical RAM.
- **First action:** Inspect current memory and swap pressure on the VM:
  ```bash
  free -m
  vmstat 1 5
  ps aux --sort=-%mem | head -n 15
  ```
  Identify the largest RSS consumer; if `blokus` RSS is abnormally high without matching load, correlate with `RSSGrowing` / `HeapFloorGrowing`.
- **Escalate if:** Swap-out continues steadily for > 30 minutes, `MemAvailable` trends toward `< 15%`, or `SLI-3 Move Speed` / `SLI-6 Pages Speed` degrades.

---

## CPUPressure

- **Severity:** `warning`
- **What it means:** Linux PSI CPU contention (`rate(node_pressure_cpu_waiting_seconds_total[5m]) > 0.2` for 10 minutes) shows tasks are waiting > 20% of the time for CPU scheduling across the VM.
- **Check first:** Check **OS_Layer_Dashboard** (`S · PSI (/proc/pressure/cpu)`, `U · %usr per core`, `U · %sys per core`, `U · %steal per core`, and `U · Top 10 CPU usage (processes)`).
- **Likely causes:**
  1. `blokus` Node.js worker saturating CPU (`findBotLegalMove` / `isValidPlacement` under high match concurrency).
  2. `nginx` TLS/gzip/ModSecurity CRS inspection surge under load or attack.
  3. Cloud VM CPU steal (`%steal`) or noisy neighbor throttling (burstable vCPU credit exhaustion).
  4. Heavy PromQL/LogQL queries or Prometheus/Loki compaction.
- **First action:** Identify the top CPU consumers and check whether `%steal` or a specific process group is responsible:
  ```bash
  mpstat -P ALL 1 3 || top -b -n 1 | head -n 25
  ```
  If `blokus-node` dominates, follow [`NodeCPUSaturated`](#nodecpusaturated); if `nginx` dominates during high 4xx/429 traffic, check **nginx_layer_Dashboard** and **Security_WAF_Dashboard**.
- **Escalate if:** `%steal` is elevated (host/hypervisor issue), CPU pressure persists above `0.2` during normal traffic, or SLI latencies (`SLI-2`, `SLI-3`, `SLI-6`) breach SLO targets.

---

## EventLoopLag

- **Severity:** `warning`
- **What it means:** Node.js `nodejs_eventloop_lag_p99_seconds > 0.1` (100 ms) for 10 minutes. Because Node.js is single-threaded, an event loop lag above 100 ms directly delays WebSocket `PLACE_PIECE` broadcasts, HTTP auth/profile responses, and the 15s WS ping heartbeat.
- **Check first:** Open **App_Layer_Dashboard** (`Event loop lag p99`, `Connections vs event loop lag`, `GC time`, and `Process CPU (1 core = 100%)`), plus **PerfOps_SLI_SLO_Dashboard** (`SLI-3 Move Speed`).
- **Likely causes:**
  1. Synchronous CPU-bound solver work (`findBotLegalMove` in `shared/validator.ts` or synchronous `better-sqlite3` transactions on `onGameEnd`).
  2. Heavy V8 garbage collection pauses (`GC time` spike alongside high `Heap used / heap total`).
  3. Single-core CPU saturation under high WebSocket connection/room count.
- **First action:** Capture an on-demand V8 CPU flamegraph during the lag window (on loopback only, per `server/src/profiler.ts` and `Custom_App_metrics_Measurement_Guide.md`):
  ```bash
  curl -fsS -X POST http://127.0.0.1:3001/api/debug/profile/start
  sleep 15
  curl -fsS -X POST http://127.0.0.1:3001/api/debug/profile/stop
  ```
  Inspect the resulting `.cpuprofile` in Speedscope or Chrome DevTools (`npm run flamegraph`) to pinpoint the blocking function, and check whether scaling out another Node.js worker (`sudo systemctl enable --now blokus@3002`, plus enabling `127.0.0.1:3002` in `nginx.conf`) is needed.
- **Escalate if:** `p99` lag stays above 100 ms outside peak load tests, or causes `SLI-3 Move Speed` (< 200 ms) or `SLI-5 Connection Stability` (heartbeat timeouts) to degrade.

---

## NodeCPUSaturated

- **Severity:** `warning`
- **What it means:** `rate(process_cpu_seconds_total{job="blokus-app"}[5m]) > 0.8` for 10 minutes. The single-threaded Node.js process is using more than 80% of one full CPU core and has minimal headroom before queueing moves and heartbeats.
- **Check first:** Check **App_Layer_Dashboard** (`Process CPU (1 core = 100%)`, `Event loop lag p99`, `Messages received per second`, and `Active rooms by status`).
- **Likely causes:**
  1. High concurrent active matches (`IN_PROGRESS`) with bot turns (`findBotLegalMove`) or frequent JSON serialization.
  2. WebSocket spam/flooding before rate-limit disconnect (`1008`) triggers.
  3. Heavy `scrypt` password hashing burst on `/api/register` or `/api/login`.
- **First action:** Verify whether traffic matches active rooms/connections or an HTTP/WS flood (`nginx_layer_Dashboard`), and capture a 15-second loopback V8 CPU profile if the cause is unclear:
  ```bash
  curl -fsS http://127.0.0.1:3001/api/debug/profile/status
  curl -fsS -X POST http://127.0.0.1:3001/api/debug/profile/start && sleep 15 && curl -fsS -X POST http://127.0.0.1:3001/api/debug/profile/stop
  ```
  If legitimate player concurrency exceeds one Node.js core, enable a second backend instance (`sudo systemctl enable --now blokus@3002`, with `REDIS_URL=redis://127.0.0.1:6379` active) and uncomment `server 127.0.0.1:3002` in `nginx.conf` `upstream blokus_backend` (`least_conn`); Prometheus discovers `:3002` automatically via `file_sd_configs`.
- **Escalate if:** CPU stays > 80% with low active rooms/connections (indicating a hot loop bug) or CPU saturation is causing `EventLoopLag` / `SLO3SlowMoves`.

---

## RSSGrowing

- **Severity:** `warning`
- **What it means:** Linear regression over the last 6 hours projects `blokus-app` resident set size (`process_resident_memory_bytes`) will exceed 80% of total VM RAM (`node_memory_MemTotal_bytes`) within the next 6 hours (`for: 30m`).
- **Check first:** Open **App_Layer_Dashboard** (`RSS vs heap`, `Heap used / heap total`, `Buffered amount (slow clients)`, and `Active rooms by status`).
- **Likely causes:**
  1. Native/off-heap memory growth (V8 external buffers, `ws` send buffers from slow clients, or `better-sqlite3` handles).
  2. JS heap leak dragging RSS upward (`HeapFloorGrowing` also firing).
  3. Leaked rooms/timers or `pendingAttempts` entries in `server.ts` / `roomManager.ts`.
- **First action:** Compare RSS vs V8 Heap in **App_Layer_Dashboard** (`RSS vs heap`):
  - If Heap is flat while RSS grows, inspect `Buffered amount (slow clients)` and `Open file descriptors vs limit` for lingering sockets or native buffers.
  - If Heap is also growing, follow [`HeapFloorGrowing`](#heapfloorgrowing).
  Schedule a graceful `sudo systemctl restart blokus@3001` (or the affected `blokus@<port>` instance) during a low-traffic window before RSS threatens `MemoryLow`.
- **Escalate if:** RSS climbs monotonically across restarts under steady traffic, requiring heap/native memory profiling.

---

## HeapFloorGrowing

- **Severity:** `warning`
- **What it means:** The 1-hour minimum V8 heap used (`min_over_time(nodejs_heap_size_used_bytes[1h])`) is more than 30% higher than 6 hours ago (`for: 30m`). Because the *minimum* (post-GC floor) is rising, garbage collection is no longer reclaiming allocated objects — classic JS memory leak signature.
- **Check first:** Open **App_Layer_Dashboard** (`Heap used / heap total`, `RSS vs heap`, `GC time`, and `Active rooms by status`).
- **Likely causes:**
  1. Unbounded map/array retention in `RoomManager`, `GameRoom`, `pendingAttempts`, or `ACTION_COOLDOWNS` / rate-limit tracking.
  2. Event listener or timer closures retained after WebSocket disconnects.
- **First action:** Compare `Active rooms by status` and `Active WebSocket connections` against `Heap used / heap total`:
  - If active rooms/connections grew proportionally over those 6 hours, verify whether load simply increased; if rooms/connections returned to baseline yet the heap floor stayed elevated, a leak exists.
  - Check `journalctl -u blokus@3001 -n 100` for any cleanup errors and plan a controlled `sudo systemctl restart blokus@3001` during low traffic if heap nears `heap_size_total`.
- **Escalate if:** The post-GC heap floor continues rising > 30% per 6h after traffic returns to baseline (requires heap snapshot analysis and code fix).

---

## WSBufferGrowing

- **Severity:** `warning`
- **What it means:** Total queued outbound WebSocket bytes across all connected sockets (`blokus_ws_buffered_amount_bytes`) exceeds 5 MB (`5e6`) and its derivative over 15 minutes is positive (`for: 15m`). Node.js is buffering `ROOM_STATE_SYNC` / `MOVE_ACCEPTED` payloads faster than slow or half-open clients are draining them.
- **Check first:** Open **App_Layer_Dashboard** (`Buffered amount (slow clients)`, `Active WebSocket connections`, and `Messages received per second`), plus **nginx_layer_Dashboard** (`Active connections vs limit`).
- **Likely causes:**
  1. One or more clients on stalled mobile/congested networks not ACKing TCP writes until the 60s Nginx `proxy_read_timeout` or 15s WS ping timeout closes them.
  2. Large or high-frequency broadcast fan-out (e.g., load test or chat/room spam) hitting slow consumers.
- **First action:** Watch `Buffered amount (slow clients)` over 5–10 minutes to see if the 15s WS heartbeat timeout (terminates after 2 missed pongs = ~45s) clears the stalled socket(s). Check `journalctl -u blokus@3001` and `/var/log/nginx/error.log` for WS disconnect/timeout patterns.
- **Escalate if:** `blokus_ws_buffered_amount_bytes` keeps climbing past 20–50 MB without dropping (meaning slow sockets are not being terminated promptly and risk OOM).

---

## RoomsNotReleased

- **Severity:** `warning`
- **What it means:** `sum(blokus_active_rooms) > 0` while `sum(blokus_active_ws_connections) == 0` continuously for 30 minutes. Rooms exist in server RAM even though zero WebSocket clients are connected.
- **Check first:** Check **App_Layer_Dashboard** (`Active rooms by status` and `Active WebSocket connections`) to see whether the retained rooms are `WAITING`, `IN_PROGRESS`, or `FINISHED`.
- **Likely causes:**
  1. Normal TTL window in `RoomManager` (`WAITING` idle TTL is 30m, `FINISHED` TTL is 10m, reconnect grace is 3m) just slightly overlapping the 30m window — or a broken cleanup sweep (`cleanupExpiredRooms` every 60s).
  2. An `IN_PROGRESS` room stuck with bot-only/ghost players or an uncleaned turn timer preventing transition to `FINISHED`.
- **First action:** Monitor `Active rooms by status` for one more 5-minute cycle:
  - If `WAITING` rooms drop to 0 after the 30m idle TTL expires, no bug exists.
  - If `IN_PROGRESS` or `FINISHED` rooms remain stuck at `> 0` with `0` connections for > 40 minutes, inspect `sudo journalctl -u blokus@3001 -n 100` for exceptions inside `RoomManager` / `GameRoom` cleanup and restart `blokus@3001` during a zero-connection window (`sudo systemctl restart blokus@3001`).
- **Escalate if:** `FINISHED` or `IN_PROGRESS` rooms persist indefinitely at `0` WS connections (indicates a room lifecycle / timer leak in `server/src/roomManager.ts` or `gameRoom.ts`).

---

## SLO1FailuresDaily

- **Severity:** `warning` (`cadence: daily`)
- **What it means:** Over the past 24 hours, 20 or more primary player actions (Host Room, Join Room, Login, Register, Profile, Leaderboard) failed (`sum(increase(blokus_app_actions_total[24h])) - sum(increase(blokus_app_actions_success_total[24h])) >= 20`). Evaluated against the 30-day SLO-1 target of `>= 99.0%` availability.
- **Check first:** Open **PerfOps_SLI_SLO_Dashboard** (`SLI-1 App Availability`, `Bad events per minute`, and `Error budget remaining (30 d)`), and cross-check **nginx_layer_Dashboard** (`5xx per second by status code`).
- **Likely causes:**
  1. Intermittent `5xx` errors from `blokus` or `nginx` upstream errors (`Connection refused` to `:3002` if single-instance `nginx.conf` was not edited).
  2. Client network disconnects / tab closes triggering the 15s backend `pendingAttempts` watchdog in `server/src/server.ts`.
  3. Earlier `AppDown` or `NginxDown` blip during the 24h window.
- **First action:** Inspect the timestamps of `Bad events per minute` on **PerfOps_SLI_SLO_Dashboard** and correlate with `/var/log/nginx/error.log`, `journalctl -u 'blokus@*'`, and Loki (`{job="nginx", log_type="access"} | json | status=~"5.."`). Check if `Error budget remaining (30 d)` for SLO-1 is still healthy.
- **Escalate if:** Failures are ongoing right now (`Bad events per minute > 0`) or the 30-day SLO-1 error budget is below 25%.

---

## SLO4MoveRejected

- **Severity:** `warning`
- **What it means:** One or more non-`not_your_turn` human move rejections occurred in the last 5 minutes (`sum by (reason) (increase(blokus_moves_rejected_by_reason_total{reason!~"not_your_turn"}[5m])) > 0`). Because client and server share the exact `shared/validator.ts` engine, a legitimate human move should never be rejected (SLO-4 target `>= 99.9%`).
- **Check first:** Check the `reason` label on the alert, then inspect **PerfOps_SLI_SLO_Dashboard** (`SLI-4 Move Accepted`) and **App_Layer_Dashboard** (`Rejected moves per second by reason`).
- **Likely causes:**
  1. `anti_replay`: Player double-clicked or tapped fast within the 200 ms same-turn anti-replay window.
  2. `touching_edge`, `no_corner_contact`, `starting_corner`, `cell_occupied`, `out_of_bounds`, or `piece_already_placed`: Client/server state desync or a tampered WebSocket `PLACE_PIECE` payload (e.g., from k6 or manual script).
  3. `not_in_room` / `not_in_progress` / `invalid_input`: Stale client UI state or malformed WS message.
- **First action:** Identify the `reason` label in **App_Layer_Dashboard** (`Rejected moves per second by reason`):
  - If `anti_replay` or tampered client testing, verify no UI regression exists and check `WSKicksSpike`.
  - If geometry validation (`touching_edge`, `no_corner_contact`, `starting_corner`, `illegal_placement`) fired from a real browser session, inspect `journalctl -u 'blokus@*'` around that timestamp to check for a `shared/validator.ts` vs client preview desync.
- **Escalate if:** Geometry or `piece_already_placed` rejections occur repeatedly during normal browser gameplay (client/server desync bug) or SLO-4 (`>= 99.9%`) error budget drops significantly.

---

## SLO3SlowMoves

- **Severity:** `warning` (`cadence: daily`)
- **What it means:** Over the past 24 hours, 20 or more confirmed human moves took `>= 200 ms` client round-trip (`blokus_move_duration_ms_count - blokus_move_duration_ms_bucket{le="200"} >= 20`). Evaluated against the SLO-3 target of `>= 95.0%` under 200 ms.
- **Check first:** Open **PerfOps_SLI_SLO_Dashboard** (`SLI-3 Move Speed`, `Move confirmation latency (client round-trip)`, and `Error budget remaining (30 d)`) and compare with **App_Layer_Dashboard** (`Event loop lag p99`).
- **Likely causes:**
  1. `EventLoopLag` or `NodeCPUSaturated` delaying server-side `isValidPlacement()` / broadcast.
  2. Client-side RTT spikes (high-latency mobile/Wi-Fi players, since `blokus_move_duration_ms` is client-measured round-trip).
  3. Host CPU contention (`CPUPressure`) or swap activity (`SwapOutActive`).
- **First action:** Compare `Move confirmation latency (client round-trip)` against server `Event loop lag p99` and **nginx_layer_Dashboard** (`$upstream_response_time p50 / p95 / p99`):
  - If server event loop lag was low (`< 20 ms`), the slow moves were client network RTT.
  - If server event loop lag or CPU spiked at the same timestamps, investigate `EventLoopLag` / `NodeCPUSaturated`.
- **Escalate if:** Server-side processing/event-loop lag caused the slow moves or SLO-3 30-day compliance drops below `95.0%`.

---

## SLO2SlowJoins

- **Severity:** `warning` (`cadence: daily`)
- **What it means:** Over the past 24 hours, 5 or more successful room joins (`Host` / `Join`) took `>= 1000 ms` (`blokus_join_duration_ms_count - blokus_join_duration_ms_bucket{le="1000"} >= 5`). Evaluated against SLO-2 (`>= 95.0%` under 1 s).
- **Check first:** Open **PerfOps_SLI_SLO_Dashboard** (`SLI-2 Join Speed`, `Join latency (click → room visible)`, and `Error budget remaining (30 d)`).
- **Likely causes:**
  1. Slow TLS / WebSocket `/ws` handshake under Nginx connection pressure or client mobile network latency.
  2. `blokus` event loop blocking during `CREATE_ROOM` / `JOIN_ROOM` or `nginx` upstream retry against dead `:3002` when running single-instance.
- **First action:** Check **nginx_layer_Dashboard** (`$upstream_response_time p50 / p95 / p99`, `Error log events by pattern`) and **App_Layer_Dashboard** (`Event loop lag p99`):
  - Confirm `server 127.0.0.1:3002` is commented out in `/etc/nginx/nginx.conf` if only `:3001` is running (per `SETUP_GUIDE.md` §1.2).
  - Check if slow joins coincide with `EventLoopLag` or `NginxUpstreamErrors`.
- **Escalate if:** Slow joins are caused by Nginx upstream timeouts or server event-loop stalls, or SLO-2 30-day compliance falls below `95.0%`.

---

## SLO6SlowPages

- **Severity:** `warning` (`cadence: daily`)
- **What it means:** Over the past 24 hours, 10 or more successful client-observed page actions (`login`, `register`, `profile`, `leaderboard`) took `> 1000 ms` (`blokus_page_response_ms_count - blokus_page_response_ms_bucket{le="1000"} >= 10`), exceeding the 1000 ms (1 s) SLO-6 target (`>= 95.0%` under 1 s).
- **Check first:** Open **PerfOps_SLI_SLO_Dashboard** (`SLI-6 Pages Speed`, `Page latency (login, register, profile, leaderboard — client-observed)`) and **nginx_layer_Dashboard** (`$request_time p50 / p95 / p99` and `$upstream_response_time p50 / p95 / p99`).
- **Likely causes:**
  1. `crypto.scrypt` CPU work on `/api/login` or `/api/register` queuing behind another heavy request on the single Node.js thread.
  2. SQLite read latency on `/api/leaderboard` or `/api/profile/:id`, or disk I/O contention (`OS_Layer_Dashboard` `S · await`).
  3. Nginx upstream retry delay (`111: Connection refused` to `:3002` in single-instance setup) or ModSecurity inspection overhead.
- **First action:** Compare client-observed `Page latency` with Nginx `$upstream_response_time` (`p95: Nginx vs backend` in **nginx_layer_Dashboard**):
  - If `$upstream_response_time` is high, inspect `EventLoopLag`, SQLite disk `S · await`, and Nginx `error.log` for retries.
  - If `$upstream_response_time` is fast (`< 50 ms`) while client latency is `> 1000 ms`, the delay is client network / TLS / browser side.
- **Escalate if:** Backend `$upstream_response_time p95` exceeds 300 ms or SLO-6 (`< 1000 ms`) 30-day compliance drops below `95.0%`.

---

## WSKicksSpike

- **Severity:** `security`
- **What it means:** More than 20 WebSocket connections were closed with RFC code `1008` (Policy Violation) in the last 10 minutes (`sum(increase(blokus_ws_disconnects_total{code="1008"}[10m])) > 20`). In `server/src/server.ts`, code `1008` is triggered when a client exceeds the 20 msg/s WebSocket rate limit for 3 consecutive violation windows (or violates WS policy).
- **Check first:** Open **App_Layer_Dashboard** (`Disconnects per second by close code` and `Messages received per second`), and check `journalctl -u 'blokus@*'` + **Security_WAF_Dashboard** (`Top 10 IPs (failed requests)`).
- **Likely causes:**
  1. Automated spam/flood bot connecting to `/ws` and exceeding the 20 msg/s limit.
  2. Misconfigured load-test script (`load-test/`) or buggy client loop failing to honor `ACTION_COOLDOWNS`.
- **First action:** Inspect Node.js and Nginx logs for the source IPs opening `/ws` connections and verify whether `nginx.conf` `limit_conn conn_per_ip 20;` and `general_limit` are curbing the flood:
  ```bash
  sudo journalctl -u 'blokus@*' --since "15 minutes ago" | grep -E "1008|rate|limit|kick" | tail -n 50
  sudo grep '"request_uri":"/ws"' /var/log/nginx/access.log | tail -n 50
  ```
  If an abusive IP is hammering `/ws`, verify Fail2Ban status (`sudo fail2ban-client status`) or block the IP via UFW/Nginx if needed.
- **Escalate if:** `NodeCPUSaturated` or `EventLoopLag` degrades alongside the `1008` spike, indicating the flood is impacting legitimate matches before `1008` disconnects fire.

---

## RejectedMovesSpike

- **Severity:** `security`
- **What it means:** More than 20 human `PLACE_PIECE` attempts were rejected for `anti_replay` or `not_your_turn` in the last 10 minutes (`sum(increase(blokus_moves_rejected_by_reason_total{reason=~"anti_replay|not_your_turn"}[10m])) > 20`).
- **Check first:** Open **App_Layer_Dashboard** (`Rejected moves per second by reason`) and **PerfOps_SLI_SLO_Dashboard** (`SLI-4 Move Accepted`) to see whether the spike is `anti_replay` (`< 200ms` duplicate move) or `not_your_turn`.
- **Likely causes:**
  1. Modified client / automated script trying to replay `PLACE_PIECE` messages rapidly or play out of turn.
  2. Client UI bug failing to disable placement while waiting for `MOVE_ACCEPTED`, or stale turn state after reconnect.
- **First action:** Inspect recent `journalctl -u 'blokus@*'` logs and `App_Layer_Dashboard` (`Messages received per second`, `Disconnects per second by close code`) to distinguish a single abusive script from a widespread client UI issue.
- **Escalate if:** The spike accompanies `WSKicksSpike` or unauthorized script traffic in production, or affects multiple legitimate browser users (UI turn-lock bug).

---

## NoLiveUpstreams

- **Severity:** `page`
- **What it means:** Loki detected `"no live upstreams"` in Nginx error logs (`{job="nginx", log_type="error"} |= "no live upstreams"`) within the last 5 minutes. Nginx marked **every** backend server in `upstream blokus_backend` (`127.0.0.1:3001` and `127.0.0.1:3002`) as down (`max_fails=3 fail_timeout=10s`) and is returning `502 Bad Gateway` to all API and WebSocket traffic.
- **Check first:** Immediately check `blokus` service status and `/health` on `:3001` (and `:3002` if configured), plus **nginx_layer_Dashboard** (`Error log events by pattern` and `Recent error log lines`).
- **Likely causes:**
  1. `blokus@3001` (or all configured `blokus@<port>` instances) crashed, stopped, or is unresponsive (`AppDown` may also fire).
  2. `blokus@3001` is alive (or slow/saturated), while `:3002` is unconfigured/not running and `:3001` hit `max_fails=3` within 10s (e.g., slow request or brief restart).
  3. Nginx `proxy_connect_timeout 5s` / `proxy_read_timeout 15s` tripped during a Node.js event-loop stall.
- **First action:** **Restore upstream availability first, diagnose second.**
  ```bash
  # 1. Restore backend service and verify Nginx can reach it immediately
  curl -fsS http://127.0.0.1:3001/health || sudo systemctl restart blokus@3001
  sudo systemctl status 'blokus@*' --no-pager

  # 2. Diagnose second: check Nginx error log and upstream config
  sudo tail -n 50 /var/log/nginx/error.log
  sudo grep -A5 "upstream blokus_backend" /etc/nginx/nginx.conf
  ```
  If running a single instance on `:3001`, ensure `server 127.0.0.1:3002 ...;` is commented out in `/etc/nginx/nginx.conf` (per `SETUP_GUIDE.md` §1.2) and reload Nginx (`sudo nginx -t && sudo systemctl reload nginx`).
- **Escalate if:** `blokus@3001` is running and responds on `127.0.0.1:3001/health`, yet Nginx still logs `no live upstreams` or `502` errors after reloading Nginx.

---

## NginxUpstreamErrors

- **Severity:** `warning`
- **What it means:** Loki counted more than 5 `"upstream timed out"` or `"Connection refused"` lines in `/var/log/nginx/error.log` over 5 minutes (`{job="nginx", log_type="error"} |~ "upstream timed out|Connection refused"`). Players are experiencing `502`/`504` errors or upstream failover retries.
- **Check first:** Open **nginx_layer_Dashboard** (`Error log events by pattern`, `Recent error log lines`, and `$upstream_response_time p50 / p95 / p99`), and inspect `/var/log/nginx/error.log`.
- **Likely causes:**
  1. **Single-instance `nginx.conf` pitfall (`SETUP_GUIDE.md` §1.2):** `upstream blokus_backend` still lists `127.0.0.1:3002` when only `:3001` is running, causing `111: Connection refused` on half of requests before retrying `:3001`.
  2. `blokus` restarting briefly or hanging past Nginx's `proxy_read_timeout 15s` / `proxy_connect_timeout 5s` (or `60s` on `/ws`).
- **First action:** Check the exact error lines in `/var/log/nginx/error.log`:
  ```bash
  sudo grep -E "upstream timed out|Connection refused" /var/log/nginx/error.log | tail -n 30
  ```
  - If errors point to `127.0.0.1:3002` and you only run one `blokus` instance, comment out `server 127.0.0.1:3002` in `/etc/nginx/nginx.conf`, test with `sudo nginx -t`, and run `sudo systemctl reload nginx`.
  - If errors are `upstream timed out` against `127.0.0.1:3001`, check `blokus` logs (`journalctl -u blokus@3001`) and **App_Layer_Dashboard** (`Event loop lag p99`).
- **Escalate if:** Timeouts continue on `127.0.0.1:3001` while `blokus` CPU and event loop look healthy, or if it escalates to `NoLiveUpstreams`.

---

## Nginx5xx

- **Severity:** `warning`
- **What it means:** The rate of HTTP `5xx` responses in Nginx JSON access logs exceeded `0.05 req/s` (3+ per minute) over a 5-minute window for 2 minutes (`sum(rate({job="nginx", log_type="access"} | json | status =~ "5.." [5m])) > 0.05`).
- **Check first:** Open **nginx_layer_Dashboard** (`5xx per second by status code`, `Requests per second by status class`, and `Recent error log lines`), and **Security_WAF_Dashboard** (filter `$status_filter` = `5xx (Server Errors)`).
- **Likely causes:**
  1. `502 Bad Gateway` / `504 Gateway Timeout` from unhealthy or slow `blokus` upstream (`:3001`/`:3002`).
  2. `500 Internal Server Error` returned by Express (`server/src/server.ts` or `userStore.ts` SQLite issue).
  3. Nginx `503` if any unmapped condition occurs outside `limit_req_status 429`.
- **First action:** Inspect recent `5xx` access log entries and corresponding Nginx/App logs:
  ```bash
  sudo grep -E '"status":"5[0-9]{2}"' /var/log/nginx/access.log | tail -n 30
  sudo tail -n 40 /var/log/nginx/error.log
  sudo journalctl -u blokus@3001 -n 50 --no-pager
  ```
  Verify `curl -fsS http://127.0.0.1:3001/health` and fix the failing endpoint or upstream.
- **Escalate if:** `500` errors originate inside Express/SQLite routes (`userStore.ts`) or `502`/`504` persists without upstream recovery.

---

## LoginFailuresSpike

- **Severity:** `security`
- **What it means:** More than 50 `401` or `403` responses on `/api/login` occurred in the last 10 minutes (`` sum(count_over_time({job="nginx", log_type="access"} | json | request_uri =~ `^/api/login(\?.*)?$` | status =~ "401|403" [10m])) > 50 ``). Indicates credential stuffing, password brute-forcing, or a WAF rule blocking legitimate logins.
- **Check first:** Open **Security_WAF_Dashboard** (`Top 10 IPs (failed requests)`, `Top 10 Paths (failed requests)`, `Top 10 User Agents (failed requests)`) with `$status_filter` set to `401/403 (Auth & WAF)`.
- **Likely causes:**
  1. Automated brute-force / credential-stuffing attempt against `/api/login` from one or a few source IPs (check `401`).
  2. ModSecurity CRS blocking passwords containing special characters if `/etc/nginx/modsec/blokus-after-crs.conf` rule `100200` is missing (check `403` + `error.log`).
- **First action:** Verify Fail2Ban (`blokus-json-auth` jail from `SETUP_GUIDE.md` §3.2) and inspect whether failures are `401` (bad password) or `403` (WAF block):
  ```bash
  sudo fail2ban-client status blokus-json-auth
  sudo grep '/api/login' /var/log/nginx/access.log | grep -E '"status":"(401|403)"' | tail -n 30
  ```
  - If `401` from attacker IP(s) and Fail2Ban did not ban them (e.g., distributed IPs or jail disabled), ensure `blokus-json-auth` is active or block offending CIDRs.
  - If `403` from ModSecurity on normal logins, check `/var/log/nginx/error.log` and confirm `/etc/nginx/modsec/blokus-after-crs.conf` is included in `/etc/nginx/modsec/main.conf`.
- **Escalate if:** Distributed credential stuffing bypasses per-IP `login_limit` (`2r/m`, `burst=8`) and `Fail2Ban`, or legitimate users are getting `403` blocks from ModSecurity.

---

## ScannerSpike

- **Severity:** `security`
- **What it means:** More than 100 HTTP `404` responses occurred in 5 minutes (`sum(count_over_time({job="nginx", log_type="access"} | json | status="404" [5m])) > 100`). Typically caused by automated vulnerability/directory scanners probing `.env`, `wp-login.php`, `/admin`, etc.
- **Check first:** Open **Security_WAF_Dashboard** (`Top 10 Paths (failed requests)`, `Top 10 IPs (failed requests)`, `Top 10 User Agents (failed requests)`) with `$status_filter` = `404 (Scanning)`, and **nginx_layer_Dashboard** (`4xx per second by status code`).
- **Likely causes:**
  1. Automated internet scanner probing non-existent API/CMS paths.
  2. Broken frontend asset reference after a partial deploy (missing `/assets/*` hashed files).
- **First action:** Confirm the `404` paths are scanner probes rather than missing `/assets/*` SPA files, and check Fail2Ban's `blokus-json-scanner` jail:
  ```bash
  sudo grep '"status":"404"' /var/log/nginx/access.log | tail -n 30
  sudo fail2ban-client status blokus-json-scanner
  ```
  If missing `/assets/*` files appear after a deploy, rebuild `client/dist` (`npm run build`) and verify Nginx `root /var/www/blokus/client/dist;`.
- **Escalate if:** A scanner flood causes high Nginx CPU (`CPUPressure`) or Fail2Ban `blokus-json-scanner` fails to ban persistent single-IP scanners.

---

## RateLimitSpike

- **Severity:** `security`
- **What it means:** More than 50 rate-limit events (`status="429"` in Nginx access logs or `"limiting requests"` in Nginx error logs) occurred within 5 minutes. Nginx's `limit_req` (`register_limit`, `login_limit`, `read_api_limit`, `general_limit`) or `limit_conn` (`conn_per_ip`) is actively throttling traffic.
- **Check first:** Open **Security_WAF_Dashboard** (`Top 10 IPs (failed requests)`, `Top 10 Paths (failed requests)`) with `$status_filter` = `429 (Rate Limit)` and **nginx_layer_Dashboard** (`4xx per second by status code`).
- **Likely causes:**
  1. Flood or DoS/brute-force burst against `/api/login`, `/api/register`, `/api/leaderboard`, `/api/profile/`, or `/ws`.
  2. Legitimate k6 load test (`k6:run` / `k6:stress`) hitting `nginx.conf` per-IP limits from a single load-generator IP.
  3. Frontend retry loop hammering `/api/*` or `/api/metrics/*`.
- **First action:** Identify which IP(s) and `request_uri` triggered `429`:
  ```bash
  sudo grep '"status":"429"' /var/log/nginx/access.log | tail -n 30
  sudo fail2ban-client status nginx-limit-req
  ```
  - Confirm whether the IP is a known k6 generator (add to `ignoreip` in `/etc/fail2ban/jail.local` if intended) or an attacker (verify `nginx-limit-req` banned it).
  - Verify legitimate gameplay paths (`/api/metrics/`, `/ws`) are not accidentally starved.
- **Escalate if:** Legitimate players behind shared NAT are getting `429` during normal gameplay (zones in `nginx.conf` may need tuning) or an unmitigated DDoS saturates Nginx worker connections.

---

## ModSecBlocksSpike

- **Severity:** `security`
- **What it means:** More than 20 `"ModSecurity: Access denied"` entries appeared in `/var/log/nginx/error.log` over 10 minutes. OWASP CRS is actively blocking requests with `403` (or `400`/`406`).
- **Check first:** Open **Security_WAF_Dashboard** (`Top 10 IPs (failed requests)`, `Top 10 Paths (failed requests)`) with `$status_filter` = `401/403 (Auth & WAF)` and **nginx_layer_Dashboard** (`Recent error log lines`).
- **Likely causes:**
  1. Automated SQLi, XSS, LFI, or RCE exploit scan blocked by ModSecurity v3 + OWASP CRS.
  2. False positive on legitimate traffic (e.g., missing `/etc/nginx/modsec/blokus-before-crs.conf` or `blokus-after-crs.conf` exclusions for `PATCH`, `/api/metrics/*` `text/plain`, or auth passwords).
- **First action:** Inspect the matched CRS rule IDs and URIs in `/var/log/nginx/error.log` and `/var/log/modsec/modsec_audit.log`, and check Fail2Ban's `blokus-modsec` jail:
  ```bash
  sudo grep "ModSecurity: Access denied" /var/log/nginx/error.log | tail -n 30
  sudo fail2ban-client status blokus-modsec
  ```
  - If an attacker is probing exploit payloads, confirm `blokus-modsec` is banning the IP(s).
  - If legitimate `/api/metrics/*` beacons or `/api/login` / `/api/register` requests are blocked (e.g., CRS rule `920420` or SQLi/XSS on `password`), verify `/etc/nginx/modsec/main.conf` includes `blokus-before-crs.conf` and `blokus-after-crs.conf` (per `SETUP_GUIDE.md` §3.1.4).
- **Escalate if:** Legitimate gameplay or telemetry is blocked in `SecRuleEngine On` mode and requires a new CRS exclusion rule, or an attack volume degrades Nginx performance.
