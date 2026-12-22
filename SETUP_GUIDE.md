# PerfOps Blokus — Production VM Setup Guide

Step-by-step production setup on an **Ubuntu / Debian Linux VM**, organized into three chapters:

1. **[Chapter 1 — Production App & Nginx Setup](#chapter-1--production-app--nginx-setup):** Build the app, configure Nginx + TLS, understand and run backends via the `systemd` template (`blokus@.service`), and scale backends up/down.
2. **[Chapter 2 — Observability Stack & Dashboards Configuration](#chapter-2--observability-stack--dashboards-configuration):** Configure GeoLite2 enrichment, deploy Prometheus, Alertmanager, Exporters, Loki, Alloy, and Grafana (`Observability/`), import & tune all 5 dashboards in `Dashboards/`, and configure alerting secrets.
3. **[Chapter 3 — Security Setup](#chapter-3--security-setup):** Enable ModSecurity v3 + OWASP CRS WAF, configure `Fail2Ban` jails for SSH and JSON Nginx logs, enable Linux kernel auditing (`auditd`), and verify firewall rules.

---

## Chapter 1 — Production App & Nginx Setup

### 1.1 Install Node.js, Nginx, and Build the Application

1. Install **Node.js (>= 18)**, **Nginx**, and **Certbot** (adjust if Node.js is already installed):
   ```bash
   sudo apt-get update
   sudo apt-get install -y nginx certbot python3-certbot-nginx curl git
   ```
2. Deploy the repository to `/var/www/blokus` (or your target directory) and install dependencies:
   ```bash
   cd /var/www/blokus
   npm --prefix server install
   npm --prefix client ci
   ```
   *(Run `npm --prefix server install` after pulling `ioredis` updates, or `npm --prefix server ci` once `server/package-lock.json` is regenerated.)*
3. Build the production React SPA (`client/dist`) and verify TypeScript compilation on the server:
   ```bash
   npm run build
   npm --prefix server run build
   ```
   *(Ensure the runtime user owns `/var/www/blokus/server/data` so SQLite WAL writes to `server/data/blokus.db` succeed.)*

---

### 1.2 Deploy `nginx.conf` & Provision TLS

`nginx.conf` serves `client/dist`, proxies `/api/*` and `/ws` to `upstream blokus_backend`, blocks public `/metrics` and `/api/debug/profile/` with `403`, writes JSON access logs for Alloy/Loki, and exposes `http://127.0.0.1:8080/stub_status` for `nginx-prometheus-exporter`.

1. Back up the default Nginx config and copy `nginx.conf`:
   ```bash
   sudo cp /etc/nginx/nginx.conf /etc/nginx/nginx.conf.bak
   sudo cp /var/www/blokus/nginx.conf /etc/nginx/nginx.conf
   ```
2. Update `/etc/nginx/nginx.conf` for your environment:
   * Replace `blokus.example.com` with your domain name.
   * Confirm `root /var/www/blokus/client/dist;` matches your built frontend path.
   * **Single-instance note:** `nginx.conf` lists both `127.0.0.1:3001` and `127.0.0.1:3002` inside `upstream blokus_backend`. Because you are starting with a single backend (`blokus@3001` in Section 1.3), comment out `server 127.0.0.1:3002 ...;` now (otherwise Nginx will retry half of requests against `:3002` and log `111: Connection refused`).
   * **Before Chapter 3:** If you have not yet installed ModSecurity (see [Chapter 3](#chapter-3--security-setup)), temporarily comment out `load_module`, `modsecurity on;`, and `modsecurity_rules_file` in `/etc/nginx/nginx.conf` until you complete Section 3.1, or install ModSecurity first.
   * *(If your Ubuntu/Debian Nginx version is older than `1.25.1`, replace `http2 on;` with `http2` on the `listen 443 ssl` lines: `listen 443 ssl http2 reuseport;`.)*
3. Obtain TLS certificates (if not yet issued) and reload Nginx:
   ```bash
   sudo certbot certonly --nginx -d <YOUR_DOMAIN>
   sudo nginx -t && sudo systemctl reload nginx
   ```
4. Verify the internal Nginx `stub_status` endpoint on loopback:
   ```bash
   curl -s http://127.0.0.1:8080/stub_status
   ```

---

### 1.3 Understand & Create the `systemd` Template Service (`blokus@.service`)

#### What is a `systemd` template unit (`@`) and how does it work?

Normally, `/etc/systemd/system/blokus.service` defines **one** hardcoded process (for example, fixed to `PORT=3001`). If you later wanted a second backend on `3002`, you would have to duplicate the file as `blokus-3002.service` and edit it by hand.

A **`systemd` template unit** (`/etc/systemd/system/blokus@.service`, ending in `@.service`) is a **single reusable blueprint**:
* Whatever text you type after `@` when running `systemctl` becomes the **`%i` variable** inside the unit file. Here, we pass the port number:
  * `blokus@3001` → `%i` is `3001` → sets `Environment=PORT=3001`
  * `blokus@3002` → `%i` is `3002` → starts an independent second Node.js process with `Environment=PORT=3002`
* Each instance runs independently with its own PID, restart policy, and logs (`journalctl -u blokus@3001` vs. `journalctl -u blokus@3002`) — all managed by one file.

How the directives inside `blokus@.service` work together:

| Directive | What it does |
| :--- | :--- |
| `User=www-data` / `Group=www-data` | Runs the Node.js server unprivileged as `www-data` instead of `root`. |
| `WorkingDirectory=/var/www/blokus/server` | Matches `package.json` so `userStore.ts` writes SQLite (`WAL`) to `server/data/blokus.db`. |
| `Environment=PORT=%i` | Passes the port from `blokus@<port>` into `server/src/server.ts` so each instance listens on its own port (`3001`, `3002`, …). |
| `Environment=REDIS_URL=redis://127.0.0.1:6379` | Connects each backend to local Redis for cross-node room routing, WebSocket Pub/Sub relay, and SLI-1 `GETDEL` coordination (optional in local dev). |
| `ExecStartPost=+/.../sync-targets.sh` | Runs automatically right after any `blokus@<port>` starts. The `+` tells `systemd` to run *only this script* with root permissions (so it can write `blokus-app.json` while Node stays `www-data`). |
| `ExecStopPost=+/.../sync-targets.sh` | Runs automatically right after any `blokus@<port>` stops. |

**How `sync-targets.sh` keeps Prometheus accurate:** Whenever a `blokus@<port>` instance starts or stops, [`sync-targets.sh`](Observability/prometheus/sync-targets.sh) checks `systemd` for every `blokus@*.service` unit that is **enabled** (set to run on boot) **or currently active**, and atomically writes `host:port` targets (`"127.0.0.1:3001"`, etc.) into [`Observability/prometheus/targets/blokus-app.json`](Observability/prometheus/targets/blokus-app.json):
* **Crash detection preserved:** If an `enabled` backend (`blokus@3001`) crashes, it stays **enabled**, so `sync-targets.sh` keeps it in `blokus-app.json` → Prometheus scrapes it, gets `up == 0`, and **`AppDown` still pages**.
* **Clean scale-down:** When you stop and disable an extra backend (`systemctl disable --now blokus@3002`), it is neither enabled nor active, so `sync-targets.sh` removes it from `blokus-app.json` → Prometheus stops scraping it within `10s` with **no false `AppDown` alert**.

#### Create the unit file and start the primary backend (`:3001`)

1. Write `/etc/systemd/system/blokus@.service`:
   ```bash
   sudo tee /etc/systemd/system/blokus@.service > /dev/null <<'EOF'
   [Unit]
   Description=PerfOps Blokus Game & API Server (port %i)
   After=network.target

   [Service]
   Type=simple
   User=www-data
   Group=www-data
   WorkingDirectory=/var/www/blokus/server
   Environment=NODE_ENV=production
   Environment=PORT=%i
   Environment=REDIS_URL=redis://127.0.0.1:6379
   ExecStart=/var/www/blokus/server/node_modules/.bin/tsx src/server.ts
   ExecStartPost=+/var/www/blokus/Observability/prometheus/sync-targets.sh
   ExecStopPost=+/var/www/blokus/Observability/prometheus/sync-targets.sh
   Restart=always
   RestartSec=3
   LimitNOFILE=65535

   [Install]
   WantedBy=multi-user.target
   EOF
   ```
2. Set directory/script permissions, reload `systemd` once so it reads the new template file, and start `blokus@3001`:
   ```bash
   sudo install -d -m 750 -o www-data -g www-data /var/www/blokus/server/data
   sudo chown -R www-data:www-data /var/www/blokus/server/data
   sudo chmod +x /var/www/blokus/Observability/prometheus/sync-targets.sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now blokus@3001
   sudo systemctl status blokus@3001
   ```
3. Verify the Node.js process, generated Prometheus target file, and end-to-end Nginx proxy:
   ```bash
   curl -s http://127.0.0.1:3001/health
   curl -s http://127.0.0.1:3001/metrics | head -n 20
   cat /var/www/blokus/Observability/prometheus/targets/blokus-app.json
   curl -s https://<YOUR_DOMAIN>/health
   ```

---

### 1.4 Scaling Backends Up & Down (Same VM)

Use this procedure whenever you want to add or remove extra `blokus@<port>` workers (`:3002`, `:3003`, …) alongside `:3001`.

**What reloads automatically vs. what you reload manually:**

| Component | What happens during scaling | Reload / Restart needed? |
| :--- | :--- | :--- |
| **`systemd` (`blokus@.service`)** | `enable --now` / `disable --now` instantiates `%i` and runs `sync-targets.sh` | **No `daemon-reload`** (only needed if you edit `blokus@.service` itself) |
| **Prometheus (`blokus-app` job)** | Re-reads `Observability/prometheus/targets/blokus-app.json` via `file_sd_configs` every **10s** | **No reload or container restart** |
| **Grafana (`App_Layer_Dashboard.json`)** | Queries Prometheus for `instance` values and labels series by `{{instance}}` | **No reload** (refresh dashboard / use `Backend` dropdown) |
| **Nginx (`upstream blokus_backend`)** | Only routes player traffic to ports listed in `/etc/nginx/nginx.conf` | **Yes — edit `nginx.conf` + `sudo nginx -t && sudo systemctl reload nginx`** |

#### A. Scaling Up (Adding `:3002`)

Always **start & verify the backend first**, then send Nginx traffic to it:

1. **Start and enable the new backend instance:**
   ```bash
   sudo systemctl enable --now blokus@3002
   sudo systemctl status blokus@3002 --no-pager
   ```
2. **Verify `:3002` is healthy and automatically registered in `blokus-app.json`:**
   ```bash
   curl -fsS http://127.0.0.1:3002/health
   cat /var/www/blokus/Observability/prometheus/targets/blokus-app.json
   ```
3. **Add `:3002` to Nginx and reload gracefully:**
   Edit `/etc/nginx/nginx.conf` (`upstream blokus_backend`) to uncomment `server 127.0.0.1:3002 ...;` (or add new ports):
   ```nginx
   upstream blokus_backend {
       least_conn;
       server 127.0.0.1:3001 max_fails=3 fail_timeout=10s;
       server 127.0.0.1:3002 max_fails=3 fail_timeout=10s;
       keepalive 32;
   }
   ```
   *(With `REDIS_URL` active, `least_conn` balances new connections across both processes while cross-node players relay over Redis Pub/Sub. Keep the `redis` container running in both 1-instance and 2-instance benchmarks for an apples-to-apples comparison.)*
   Test configuration syntax and reload Nginx without dropping active workers:
   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```
4. **Confirm Prometheus & Grafana show `:3002` (no Prometheus restart needed):**
   Within `10s`, Prometheus scrapes `:3002` automatically:
   ```bash
   curl -s http://127.0.0.1:9090/api/v1/targets | python3 -m json.tool | grep -E '"job"|"instance"|"scrapeUrl"|"health"'
   ```
   In **App_Layer_Dashboard**, refresh or open the **Backend** (`$instance`) dropdown — `127.0.0.1:3002` appears automatically.

#### B. Scaling Down Cleanly (Removing `:3002`)

Always **remove Nginx traffic first, then disable + stop the unit** so players don't hit `502`/`Connection refused` and Prometheus doesn't fire a false `AppDown` page.

> **In-memory room note:** Because active `GameRoom` state lives in each Node process's RAM, stopping `blokus@3002` ends any match still running on `:3002`. Remove `:3002` from Nginx first, then wait until active rooms on `:3002` finish before stopping it.

1. **Remove `:3002` from Nginx and reload first:**
   Comment out `server 127.0.0.1:3002 ...;` in `/etc/nginx/nginx.conf` (`upstream blokus_backend`), then test and reload Nginx:
   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```
2. **Wait for active matches on `:3002` to finish:**
   Check **App_Layer_Dashboard** → **Active rooms by status** (filtered to `127.0.0.1:3002`) or check locally until `WAITING`/`IN_PROGRESS` counts reach `0`:
   ```bash
   curl -s http://127.0.0.1:3002/metrics | grep '^blokus_active_rooms'
   ```
3. **Disable AND stop the instance in one command:**
   ```bash
   sudo systemctl disable --now blokus@3002
   ```
   *(Running `disable --now` unlinks the boot symlink first and then stops the service, so `ExecStopPost=sync-targets.sh` removes `127.0.0.1:3002` from `blokus-app.json` cleanly. If you accidentally ran `systemctl stop` before `systemctl disable`, run `sudo /var/www/blokus/Observability/prometheus/sync-targets.sh` afterward to clear the disabled port.)*
4. **Verify `:3002` was removed from Prometheus targets:**
   ```bash
   cat /var/www/blokus/Observability/prometheus/targets/blokus-app.json
   ```

#### C. Crash vs. Rolling Restart (`AppDown`)
* **Rolling restart (`sudo systemctl restart blokus@3001`):** `blokus@3001` remains `enabled`, so `blokus-app.json` keeps `"127.0.0.1:3001"` and scrapes resume automatically (`AppDown` requires `2m` of downtime before paging).
* **Unexpected crash (`blokus@3002` fails repeatedly while enabled):** `"127.0.0.1:3002"` stays in `blokus-app.json`, `up{job="blokus-app",instance="127.0.0.1:3002"}` drops to `0`, and `AppDown` pages after `2m`.

---

## Chapter 2 — Observability Stack & Dashboards Configuration

All observability components live in [`Observability/`](Observability/) and run via Docker Compose with `network_mode: host`, binding strictly to `127.0.0.1`:

| Service | Loopback Address | Config / Purpose |
| :--- | :--- | :--- |
| **Redis** | `127.0.0.1:6379` | `redis:7-alpine` — ephemeral room registry, cross-node Pub/Sub relay, and SLI-1 `GETDEL` coordination |
| **Prometheus** | `127.0.0.1:9090` | [`Observability/prometheus.yml`](Observability/prometheus.yml) — 10s scrape interval, 35-day TSDB retention, alert rules |
| **Alertmanager** | `127.0.0.1:9093` | [`Observability/alertmanager/alertmanager.yml`](Observability/alertmanager/alertmanager.yml) — routes alerts to PagerDuty and Slack |
| **Node Exporter** | `127.0.0.1:9100` | Host CPU, PSI, memory, disk, filesystem, and network metrics |
| **Process Exporter** | `127.0.0.1:9256` | [`Observability/process-exporter.yml`](Observability/process-exporter.yml) — groups `nginx`, `blokus-node`, etc. |
| **Nginx Exporter** | `127.0.0.1:9113` | Scrapes `http://127.0.0.1:8080/stub_status` |
| **Loki** | `127.0.0.1:3100` | Log aggregation backend (`grafana/loki:3.4.2`) |
| **Grafana Alloy** | `127.0.0.1:12345` | [`Observability/config.alloy`](Observability/config.alloy) — tails `/var/log/nginx/*.log` + GeoIP/ASN enrichment |
| **Grafana** | `127.0.0.1:3000` | Auto-provisions `Prometheus` & `Loki` via [`datasources.yml`](Observability/grafana/provisioning/datasources/datasources.yml) |

---

### 2.1 GeoIP & ASN Enrichment Setup (MaxMind GeoLite2)

Grafana Alloy reads MaxMind `.mmdb` databases from `/var/lib/geoip` on the VM (mounted read-only into Alloy at `/etc/alloy/geoip`) before pushing logs to Loki.

1. Install `geoipupdate` and create `/var/lib/geoip`:
   ```bash
   sudo apt-get update
   sudo apt-get install -y geoipupdate
   sudo install -d -m 755 /var/lib/geoip
   ```
2. Create a free MaxMind account and license key at https://www.maxmind.com/en/geolite2/signup, then write `/etc/GeoIP.conf`:
   ```bash
   sudo tee /etc/GeoIP.conf > /dev/null <<'EOF'
   AccountID <ACCOUNT_ID>
   LicenseKey <LICENSE_KEY>
   EditionIDs GeoLite2-Country GeoLite2-ASN
   DatabaseDirectory /var/lib/geoip
   EOF
   sudo chmod 600 /etc/GeoIP.conf
   ```
3. Download the initial `.mmdb` databases before starting Alloy:
   ```bash
   sudo geoipupdate -v
   ls -lh /var/lib/geoip/
   ```
   Confirm both `GeoLite2-Country.mmdb` and `GeoLite2-ASN.mmdb` exist in `/var/lib/geoip/`.
4. Configure twice-weekly auto-updates via `/etc/cron.d/geoipupdate` (MaxMind publishes updates Tuesday/Friday; Alloy loads `.mmdb` files into memory at startup):
   ```bash
   cd /var/www/blokus/Observability
   sudo tee /etc/cron.d/geoipupdate > /dev/null <<EOF
   0 4 * * 3,6 root /usr/bin/geoipupdate && /usr/bin/docker compose -f "$(pwd)/docker-compose.yml" restart alloy
   EOF
   sudo chmod 644 /etc/cron.d/geoipupdate
   cat /etc/cron.d/geoipupdate
   ```

---

### 2.2 Start the Observability Stack

```bash
cd /var/www/blokus/Observability
docker compose up -d
docker compose ps
docker compose logs -f alloy
```

*(Prometheus automatically discovers additional `blokus@<port>` backends via `file_sd_configs` reading `Observability/prometheus/targets/blokus-app.json` every `10s` — no Prometheus edits or restarts needed when scaling with `systemctl enable --now blokus@3002`.)*

---

### 2.3 Verify Metrics Scraping & Log Ingestion

Run these checks directly on the VM:

```bash
# 1. Confirm all 6 Prometheus scrape jobs (blokus-app, node-exporter, process-exporter, nginx-exporter, alertmanager, loki) are UP
curl -s http://127.0.0.1:9090/api/v1/targets | grep -o '"health":"[^"]*"'

# 2. Verify Nginx & Process Exporter metrics used by Nginx/OS dashboards
curl -s http://127.0.0.1:9113/metrics | grep '^nginx_up'
curl -s http://127.0.0.1:9256/metrics | grep 'groupname="nginx"' | head -n 10

# 3. Verify Loki readiness
curl -s http://127.0.0.1:3100/ready
```

---

### 2.4 Access Grafana & Confirm Provisioned Datasources

Because Grafana binds to `127.0.0.1:3000`, open an SSH tunnel from your local machine:

```bash
ssh -N -L 3000:127.0.0.1:3000 <USER>@<VM_IP>
```

Then open `http://localhost:3000` in your browser (default initial credentials: `admin` / `admin`; change the password on first login).

Verify under **Connections → Data sources** that both **Prometheus** (`http://127.0.0.1:9090`, default) and **Loki** (`http://127.0.0.1:3100`) are provisioned and pass **Save & test**.

---

### 2.5 Import & Configure the 5 Grafana Dashboards

In Grafana, navigate to **Dashboards → New → Import** and import each JSON file from [`Dashboards/`](Dashboards/):

1. **[`PerfOps_SLI_SLO_Dashboard.json`](Dashboards/PerfOps_SLI_SLO_Dashboard.json)**
   * **Datasource:** Select **Prometheus** (`${datasource}`).
   * **What it shows:** Live 15m SLIs (SLI-1..6), rolling 30d SLO compliance, remaining 30d error budgets, latency quantiles (`p50`/`p95`/`p99`), and failure/rejection/disconnect rates.
   * **Notes:** Backed by Prometheus `--storage.tsdb.retention.time=35d` so `[30d]` queries remain complete.

2. **[`App_Layer_Dashboard.json`](Dashboards/App_Layer_Dashboard.json)**
   * **Datasource:** Select **Prometheus** (`${datasource}`).
   * **Variables:** **Backend** (`$instance`) defaults to `All` (`.*`) and supports multi-select filtering across `blokus@<port>` instances (`127.0.0.1:3001`, `:3002`, …). Every panel labels series by `{{instance}}`.
   * **What it shows:** Event loop lag (`p99`), V8 GC time, heap usage & RSS memory, single-core CPU saturation, open vs max FDs, active WS connections, WS close codes (`1000`/`1006`/`1008`), backpressure (`bufferedAmount`), active rooms by status, and move rejection reasons.

3. **[`OS_Layer_Dashboard.json`](Dashboards/OS_Layer_Dashboard.json)**
   * **Datasource:** Select **Prometheus** (`${datasource}`).
   * **Variables to tune for your VM hardware** (Dashboard **Settings → Variables**):
     * `max_iops`: Default `43000` — set to your VM disk's measured random 4k IOPS ceiling (`0` hides the limit line).
     * `max_disk_bw_mbps`: Default `1200` — set to your VM disk's sequential MB/s limit.
     * `max_nic_mbps`: Default `500` — set to your VM NIC bandwidth in Mbit/s.
   * **What it shows:** USE-method panels (CPU saturation/utilization, memory/swap/OOM kills, network drops/errors/retransmits, disk I/O latency/IOPS/throughput, filesystem capacity & inodes) plus Top 10 CPU/RAM process groups from `process-exporter`.

4. **[`nginx_layer_Dashboard.json`](Dashboards/nginx_layer_Dashboard.json)**
   * **Datasources:** Select **Prometheus** (`${datasource}`) **and** **Loki** (`${loki}`).
   * **Variables aligned with `nginx.conf`:**
     * `max_worker_connections`: `1024` (matches `worker_connections 1024;` in `nginx.conf`).
     * `max_nginx_fds`: `2048` (matches `worker_rlimit_nofile 2048;` in `nginx.conf`).
   * **What it shows:** Active connections vs WS connections, dropped connections, Nginx open FDs (from `process-exporter`), HTTP 2xx/3xx/4xx/5xx/429 rates, `request_time` & `upstream_response_time` quantiles, upstream balancing (`$upstream_addr`), and Nginx error log pattern counts.

5. **[`Security_WAF_Dashboard.json`](Dashboards/Security_WAF_Dashboard.json)**
   * **Datasource:** Select **Loki** (`${loki}`).
   * **Variables:** `$status_filter` lets you switch between `All 4xx/5xx`, `401/403 (Auth & WAF)`, `404 (Scanning)`, `429 (Rate Limit)`, and `5xx (Server Errors)`.
   * **Notes:** Private/LAN/k6 IPs (`127.0.0.1`, `192.168.x.x`, `10.x.x.x`) have no public country or ASN and appear as `private / unknown` in **Top 10 ASNs** and **Top 10 Countries**.

---

### 2.6 Alerting

Prometheus evaluates OS, application, availability, SLO, and WS security rules ([`Observability/prometheus/rules/`](Observability/prometheus/rules/)), Loki evaluates Nginx and WAF log rules ([`Observability/loki/rules/`](Observability/loki/rules/)), and **Alertmanager** (`127.0.0.1:9093`) routes firing alerts to PagerDuty (`severity="page"`), Slack (`slack-ops` / `slack-security`), and a Healthchecks dead-man's-switch heartbeat (`Watchdog`). Incident response steps for all 31 alerts live in [`Observability/docs/runbooks.md`](Observability/docs/runbooks.md).

#### B1. Create the secret files (not in Git)

`Observability/secrets/` is ignored by `.gitignore` and mounted read-only into Alertmanager at `/etc/alertmanager/secrets`. Because `prom/alertmanager` runs as UID/GID `65534:65534` (`nobody`), ensure `Observability/secrets/` has traversable ownership/permissions for UID `65534` and no trailing newlines (`echo -n`) in the four secret files:

```bash
cd /var/www/blokus/Observability
mkdir -p secrets && chmod 755 secrets
cd secrets

echo -n '<PAGERDUTY_INTEGRATION_KEY>' > pagerduty_key
echo -n '<SLACK_OPS_WEBHOOK_URL>'     > slack_ops_webhook
echo -n '<SLACK_SECURITY_WEBHOOK_URL>' > slack_security_webhook
echo -n '<HEALTHCHECKS_PING_URL>'      > healthchecks_url

sudo chown 65534:65534 . *
sudo chmod 750 .
sudo chmod 600 *
```

#### B2. Start Alertmanager and reload the others

*(Rule `runbook` annotations in `Observability/prometheus/rules/*.yml` and `Observability/loki/rules/*.yml` already point to `https://github.com/yassine0010/PerfOps---Blockus/blob/main/Observability/docs/runbooks.md#<alertname>`; update them if deploying from a fork or different branch.)*

1. Start Alertmanager and restart Prometheus and Loki so both pick up the mounted rule files and Alertmanager endpoint:
   ```bash
   cd /var/www/blokus/Observability
   docker compose up -d alertmanager
   docker compose restart prometheus loki
   ```
   > **Note:** If `prometheus` or `loki` were started before these `docker-compose.yml` mount and command updates, run `docker compose up -d alertmanager prometheus loki` instead so Compose recreates those containers with the new rule mounts and `-config.file=/etc/loki/loki-config.yml`.
2. Verify Alertmanager health, loaded rule groups, and active `Watchdog` heartbeat:
   ```bash
   curl -s http://127.0.0.1:9093/-/healthy
   curl -s http://127.0.0.1:9090/api/v1/rules | head -c 400
   curl -s http://127.0.0.1:3100/loki/api/v1/rules | head -c 400
   curl -s http://127.0.0.1:9090/api/v1/alerts
   ```
   Confirm `Watchdog` appears as `firing` in Prometheus and Alertmanager (`/api/v2/alerts`), and that your Healthchecks ping URL receives its first heartbeat within 1 minute.

---

## Chapter 3 — Security Setup

### 3.1 ModSecurity v3 & OWASP CRS WAF

#### 3.1.1 Install packages
```bash
sudo apt-get update
sudo apt-get install -y libnginx-mod-http-modsecurity modsecurity-crs
```

#### 3.1.2 Verify the Nginx dynamic module path
Check where `ngx_http_modsecurity_module.so` was installed:
```bash
ls -la /usr/lib/nginx/modules/ngx_http_modsecurity_module.so
```
Ensure your Nginx config (`nginx.conf`) points `load_module` to that exact path (or symlink it so `modules/ngx_http_modsecurity_module.so` resolves cleanly):
```bash
sudo install -d -m 755 /etc/nginx/modules
sudo ln -sf /usr/lib/nginx/modules/ngx_http_modsecurity_module.so /etc/nginx/modules/ngx_http_modsecurity_module.so
```
*(If Ubuntu/Debian created `/etc/nginx/modules-enabled/50-mod-http-modsecurity.conf`, our standalone `nginx.conf` does not include `modules-enabled/*.conf`, so keeping `load_module` in `nginx.conf` avoids loading it twice or missing it.)*

#### 3.1.3 Create directories and copy base ModSecurity files
```bash
sudo install -d -m 755 /etc/nginx/modsec
sudo install -d -m 750 -o www-data -g adm /var/log/modsec

sudo cp /etc/modsecurity/modsecurity.conf-recommended /etc/nginx/modsec/modsecurity.conf
sudo cp /etc/modsecurity/unicode.mapping /etc/nginx/modsec/unicode.mapping

if [ -f /etc/modsecurity/crs/crs-setup.conf ]; then
  sudo cp /etc/modsecurity/crs/crs-setup.conf /etc/nginx/modsec/crs-setup.conf
else
  sudo cp /usr/share/modsecurity-crs/crs-setup.conf.example /etc/nginx/modsec/crs-setup.conf
fi
```

#### 3.1.4 Create Blokus ModSecurity override & exclusion files
Instead of manually editing the 200-line `modsecurity.conf`, create a dedicated override file:
```bash
sudo tee /etc/nginx/modsec/blokus-override.conf > /dev/null <<'EOF'
# Start in DetectionOnly; switch to "On" after verifying gameplay + k6 logs
SecRuleEngine DetectionOnly

# Request body limit aligned with Nginx (client_max_body_size 16k)
SecRequestBodyAccess On
SecRequestBodyLimit 16384
SecRequestBodyNoFilesLimit 16384
SecRequestBodyInMemoryLimit 16384
SecRequestBodyLimitAction Reject

# Skip response body inspection to minimize API/SPA latency and RAM usage
SecResponseBodyAccess Off

# Audit only blocked/suspicious 4xx/5xx (excluding 404 scans) in JSON
SecAuditEngine RelevantOnly
SecAuditLogRelevantStatus "^(?:5|4(?!04))"
SecAuditLogParts ABIJDEFHZ
SecAuditLogType Serial
SecAuditLogFormat JSON
SecAuditLog /var/log/modsec/modsec_audit.log
EOF
```

Create the pre-CRS rules (HTTP `PATCH` support, `text/plain` telemetry JSON parsing, and credential masking in logs):
```bash
sudo tee /etc/nginx/modsec/blokus-before-crs.conf > /dev/null <<'EOF'
# Allow PATCH alongside GET HEAD POST OPTIONS (uses ID 100102 to avoid colliding with CRS 900200)
SecAction \
  "id:100102,\
  phase:1,\
  nolog,\
  pass,\
  t:none,\
  setvar:'tx.allowed_methods=GET HEAD POST OPTIONS PATCH'"

# Parse text/plain JSON telemetry beacons on /api/metrics/* as JSON
SecRule REQUEST_URI "@beginsWith /api/metrics/" \
  "id:100100,\
  phase:1,\
  pass,\
  nolog,\
  chain"
  SecRule REQUEST_HEADERS:Content-Type "@beginsWith text/plain" \
    "ctl:requestBodyProcessor=JSON"

# Mask passwords and Bearer tokens in modsec_audit.log
SecAction \
  "id:100101,\
  phase:1,\
  pass,\
  nolog,\
  sanitiseArg:password,\
  sanitiseArg:json.password,\
  sanitiseRequestHeader:Authorization"
EOF
```

Create the post-CRS exclusions (prevent false positives on password symbols and `text/plain` beacons):
```bash
sudo tee /etc/nginx/modsec/blokus-after-crs.conf > /dev/null <<'EOF'
# Exclude password fields on auth routes from SQLi/XSS pattern matching
SecRule REQUEST_URI "@rx ^/api/(login|register)$" \
  "id:100200,\
  phase:1,\
  pass,\
  nolog,\
  ctl:ruleRemoveTargetByTag=attack-sqli;ARGS:json.password,\
  ctl:ruleRemoveTargetByTag=attack-sqli;ARGS:password,\
  ctl:ruleRemoveTargetByTag=attack-xss;ARGS:json.password,\
  ctl:ruleRemoveTargetByTag=attack-xss;ARGS:password"

# Allow text/plain fallback Content-Type on /api/metrics/*
SecRule REQUEST_URI "@beginsWith /api/metrics/" \
  "id:100201,\
  phase:1,\
  pass,\
  nolog,\
  ctl:ruleRemoveById=920420"
EOF
```

Create `/etc/nginx/modsec/main.conf` to load everything in the correct order:
```bash
sudo tee /etc/nginx/modsec/main.conf > /dev/null <<'EOF'
Include /etc/nginx/modsec/modsecurity.conf
Include /etc/nginx/modsec/blokus-override.conf
Include /etc/nginx/modsec/blokus-before-crs.conf
Include /etc/nginx/modsec/crs-setup.conf
Include /usr/share/modsecurity-crs/rules/*.conf
Include /etc/nginx/modsec/blokus-after-crs.conf
EOF
```

#### 3.1.5 Add log rotation for ModSecurity audit logs
```bash
sudo tee /etc/logrotate.d/modsec > /dev/null <<'EOF'
/var/log/modsec/modsec_audit.log {
    daily
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    create 0640 www-data adm
}
EOF
```

#### 3.1.6 Enable ModSecurity in `DetectionOnly`, test, and switch to `On`
1. Ensure `load_module`, `modsecurity on;`, and `modsecurity_rules_file` are uncommented in `/etc/nginx/nginx.conf`, then validate and reload Nginx:
   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```
2. Run normal gameplay (register, login with special characters in passwords, WebSocket match, profile, leaderboard) and `npm run k6:smoke` while watching for ModSecurity matches:
   ```bash
   sudo tail -f /var/log/nginx/error.log | grep -i modsecurity
   ```
3. Once no legitimate traffic triggers false positives, enable blocking in `/etc/nginx/modsec/blokus-override.conf`:
   ```bash
   sudo sed -i 's/^SecRuleEngine DetectionOnly/SecRuleEngine On/' /etc/nginx/modsec/blokus-override.conf
   sudo nginx -t && sudo systemctl reload nginx
   ```
4. Verify blocking with a test SQLi query:
   ```bash
   curl -i "https://<YOUR_DOMAIN>/?test=1%27%20OR%20%271%27=%271"
   ```
   Expect `403 Forbidden`, a ModSecurity entry in `/var/log/nginx/error.log`, and a spike in `401/403` on the Nginx and Security dashboards.

---

### 3.2 Host Intrusion Prevention (`Fail2Ban`)

Fail2Ban monitors SSH and Nginx logs (`/var/log/nginx/error.log` and `/var/log/nginx/access.log`) and automatically bans abusive source IPs at the firewall level.

> **Important (`json_analytics` format):** `nginx.conf` writes `/var/log/nginx/access.log` as JSON rather than Nginx combined format, so stock `nginx-botsearch` / `nginx-http-auth` filters will not match it. The custom filters below match `json_analytics` directly.

#### 3.2.1 Install Fail2Ban
```bash
sudo apt-get update
sudo apt-get install -y fail2ban python3-systemd
```
*(Installing `python3-systemd` lets Fail2Ban read SSH logs from the systemd journal on Ubuntu 22.04/24.04+ even when `/var/log/auth.log` is not present.)*

#### 3.2.2 Create custom Nginx / ModSecurity filters

1. **ModSecurity 403 block filter** (`/etc/fail2ban/filter.d/blokus-modsec.conf`, reads `/var/log/nginx/error.log`):
   ```bash
   sudo tee /etc/fail2ban/filter.d/blokus-modsec.conf > /dev/null <<'EOF'
   [Definition]
   failregex = ^.*\[(?:error|warn)\] \d+#\d+: \*\d+ \[client <HOST>\] ModSecurity: Access denied with code (?:403|400|406)\b
   ignoreregex =
   EOF
   ```

2. **Auth brute-force / 429 burst filter** (`/etc/fail2ban/filter.d/blokus-json-auth.conf`, reads JSON `/var/log/nginx/access.log`):
   ```bash
   sudo tee /etc/fail2ban/filter.d/blokus-json-auth.conf > /dev/null <<'EOF'
   [Definition]
   datepattern = "time_local":"%%d/%%b/%%Y:%%H:%%M:%%S %%z"
   failregex = "remote_addr":"<HOST>","request_method":"POST","request_uri":"/api/(?:login|register)(?:\?[^"]*)?","status":"(?:401|429)"
   ignoreregex =
   EOF
   ```

3. **Vulnerability scanner filter** (`/etc/fail2ban/filter.d/blokus-json-scanner.conf`, reads JSON `/var/log/nginx/access.log` while excluding legitimate unknown `/api/profile/:id` 404 lookups):
   ```bash
   sudo tee /etc/fail2ban/filter.d/blokus-json-scanner.conf > /dev/null <<'EOF'
   [Definition]
   datepattern = "time_local":"%%d/%%b/%%Y:%%H:%%M:%%S %%z"
   failregex = "remote_addr":"<HOST>","request_method":"(?:GET|POST|HEAD)","request_uri":"[^"]*","status":"(?:403|404)"
   ignoreregex = "request_uri":"/api/profile/[^"]*","status":"404"
   EOF
   ```

#### 3.2.3 Configure `/etc/fail2ban/jail.local`
Never edit `/etc/fail2ban/jail.conf` directly; put overrides in `/etc/fail2ban/jail.local`.

> **Before enabling:** Add your admin IP (and any remote k6 load-generator IP) to `ignoreip` so you do not ban yourself during load tests or troubleshooting. If your VM uses UFW instead of plain iptables/nftables, set `banaction = ufw` under `[DEFAULT]`.

```bash
sudo tee /etc/fail2ban/jail.local > /dev/null <<'EOF'
[DEFAULT]
ignoreip = 127.0.0.1/8 ::1
bantime = 1h
findtime = 10m
maxretry = 5
bantime.increment = true
bantime.factor = 2
bantime.maxtime = 24h

[sshd]
enabled = true
port = ssh
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h

# Built-in filter matching nginx.conf `limit_req_log_level error;`
[nginx-limit-req]
enabled = true
port = http,https
logpath = /var/log/nginx/error.log
findtime = 2m
maxretry = 10
bantime = 30m

[blokus-modsec]
enabled = true
port = http,https
logpath = /var/log/nginx/error.log
findtime = 10m
maxretry = 3
bantime = 2h

[blokus-json-auth]
enabled = true
port = http,https
logpath = /var/log/nginx/access.log
findtime = 10m
maxretry = 10
bantime = 1h

[blokus-json-scanner]
enabled = true
port = http,https
logpath = /var/log/nginx/access.log
findtime = 5m
maxretry = 25
bantime = 1h
EOF
```

#### 3.2.4 Validate filters, enable, and verify Fail2Ban
```bash
# Test filter regexes against live logs before starting
sudo fail2ban-regex /var/log/nginx/error.log /etc/fail2ban/filter.d/blokus-modsec.conf
sudo fail2ban-regex /var/log/nginx/access.log /etc/fail2ban/filter.d/blokus-json-auth.conf
sudo fail2ban-regex /var/log/nginx/access.log /etc/fail2ban/filter.d/blokus-json-scanner.conf

# Enable and start service
sudo systemctl enable --now fail2ban
sudo fail2ban-client status
sudo fail2ban-client status sshd
sudo fail2ban-client status blokus-modsec
```
To unban a test IP manually:
```bash
sudo fail2ban-client set <JAIL_NAME> unbanip <IP_ADDRESS>
```

---

### 3.3 Linux Kernel Auditing (`auditd`)

`auditd` records kernel-level file modifications and privileged syscalls to `/var/log/audit/audit.log` for tampering, privilege escalation, and persistence detection.

#### 3.3.1 Install and enable `auditd`
```bash
sudo apt-get update
sudo apt-get install -y auditd audispd-plugins
sudo systemctl enable --now auditd
```

#### 3.3.2 Ensure watched directories exist
`augenrules --load` expects every watched directory path (`-w`) to exist on disk. Create `/root/.ssh/` and `/var/spool/cron/` if not already initialized:
```bash
sudo install -d -m 700 /root/.ssh
sudo install -d -m 755 /var/spool/cron
```

#### 3.3.3 Deploy Blokus `auditd` rules
Save the rules to `/etc/audit/rules.d/10-blokus-security.rules` (check `ls -la /etc/audit/rules.d/` first to confirm no conflicting `.rules` files are needed, since `-D` clears prior rules):
```bash
sudo tee /etc/audit/rules.d/10-blokus-security.rules > /dev/null <<'EOF'
-D
-b 8192

## 1. Someone changed accounts or sudo rights
-w /etc/passwd -p wa -k identity
-w /etc/shadow -p wa -k identity
-w /etc/sudoers -p wa -k identity
-w /etc/sudoers.d/ -p wa -k identity

## 2. SSH keys or SSH config changed (backdoor access)
-w /etc/ssh/sshd_config -p wa -k ssh_change
-w /root/.ssh/ -p wa -k ssh_change

## 3. Persistence via scheduled jobs or services
-w /etc/crontab -p wa -k persistence
-w /etc/cron.d/ -p wa -k persistence
-w /var/spool/cron/ -p wa -k persistence
-w /etc/systemd/system/ -p wa -k persistence

## 4. Kernel module loaded (rootkit sign)
-a always,exit -F arch=b64 -S init_module,finit_module -k modules

## 5. Someone touching the audit system itself
-w /etc/audit/ -p wa -k audit_tamper
EOF
```

#### 3.3.4 Load and verify active kernel rules
```bash
sudo augenrules --load
sudo auditctl -l
sudo auditctl -s
```
Confirm `auditctl -l` prints all 12 rules (`identity`, `ssh_change`, `persistence`, `modules`, `audit_tamper`) and `auditctl -s` reports `enabled 1` and `backlog_limit 8192`.

#### 3.3.5 Query audit events by key
```bash
sudo ausearch -k identity -i
sudo ausearch -k ssh_change -i
sudo ausearch -k persistence -i
sudo ausearch -k modules -i
sudo ausearch -k audit_tamper -i
```

---

### 3.4 Host Firewall (`UFW`) Verification

Because Node.js (`:3001`), Nginx `stub_status` (`:8080`), Prometheus (`:9090`), Alertmanager (`:9093`), Exporters (`:9100`, `:9256`, `:9113`), Loki (`:3100`), Alloy (`:12345`), and Grafana (`:3000`) bind to loopback (`127.0.0.1`) or sit behind Nginx, only SSH (`22`), HTTP (`80`), and HTTPS (`443`) need public ingress:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
sudo ufw status verbose
```
