# ModSecurity v3 & OWASP CRS Setup Guide for PerfOps Blokus

This guide explains how to install and configure **ModSecurity v3 (`libmodsecurity` + `ModSecurity-nginx`)** with the **OWASP Core Rule Set (CRS)** alongside your Nginx configuration, without breaking WebSockets (`/ws`), JSON APIs, Prometheus scraping, or k6 load tests.

---

## 1. Installation on Linux VM (Ubuntu / Debian)

Install the Nginx ModSecurity module and OWASP Core Rule Set (CRS) packages:
```bash
sudo apt-get update
sudo apt-get install -y libnginx-mod-http-modsecurity modsecurity-crs
```
Verify the module path on disk (on Debian/Ubuntu it typically lives under `/usr/lib/nginx/modules/ngx_http_modsecurity_module.so` and may auto-load via `/etc/nginx/modules-enabled/*.conf`):
```bash
ls -la /usr/lib/nginx/modules/ngx_http_modsecurity_module.so /etc/nginx/modules-enabled/
```
If Nginx already loads it via `/etc/nginx/modules-enabled/` (or if `modules/` points elsewhere), update `load_module` in your Nginx config to the exact `.so` path or remove the duplicate `load_module` line so it is not loaded twice.

---

## 2. Configure `/etc/nginx/modsec/`

Create the ModSecurity directory and copy the recommended config from the `apt` package:
```bash
sudo mkdir -p /etc/nginx/modsec /var/log/modsec
sudo chown www-data:www-data /var/log/modsec
sudo cp /etc/modsecurity/modsecurity.conf-recommended /etc/nginx/modsec/modsecurity.conf
sudo cp /etc/modsecurity/unicode.mapping /etc/nginx/modsec/unicode.mapping
```

### 2.1 Create `/etc/nginx/modsec/main.conf`
Check where `modsecurity-crs` installed `crs-setup.conf` and `rules/` on your distro (`dpkg -L modsecurity-crs`), then wire them in:
```apache
# Base ModSecurity engine configuration
Include /etc/nginx/modsec/modsecurity.conf

# Pre-CRS Blokus exclusions (run before CRS rules)
Include /etc/nginx/modsec/blokus-before-crs.conf

# OWASP Core Rule Set (CRS) configuration & rules
Include /etc/modsecurity/crs/crs-setup.conf
Include /usr/share/modsecurity-crs/rules/*.conf

# Post-CRS Blokus exclusions (run after CRS rules are defined)
Include /etc/nginx/modsec/blokus-after-crs.conf
```

### 2.2 Tune `/etc/nginx/modsec/modsecurity.conf`
Edit these key directives in `/etc/nginx/modsec/modsecurity.conf` to match PerfOps Blokus (`16k` max request body, low-latency JSON APIs, and safe credential logging):

```apache
# 1. Start in DetectionOnly to catch false positives before blocking traffic!
#    Switch to "On" only after running browser + k6 checks cleanly.
SecRuleEngine DetectionOnly

# 2. Request body inspection aligned with Nginx (client_max_body_size 16k)
SecRequestBodyAccess On
SecRequestBodyLimit 16384
SecRequestBodyNoFilesLimit 16384
SecRequestBodyInMemoryLimit 16384
SecRequestBodyLimitAction Reject

# 3. Disable response body inspection (saves RAM & CPU on SPA/JSON responses)
SecResponseBodyAccess Off

# 4. Audit logging: log only blocked/suspicious 4xx/5xx (excluding 404 scans)
SecAuditEngine RelevantOnly
SecAuditLogRelevantStatus "^(?:5|4(?!04))"
SecAuditLogParts ABIJDEFHZ
SecAuditLogType Serial
SecAuditLogFormat JSON
SecAuditLog /var/log/modsec/modsec_audit.log
```

### 2.3 Configure Blokus Exclusions
#### `/etc/nginx/modsec/blokus-before-crs.conf`
1. **Allow `PATCH` alongside `GET HEAD POST OPTIONS`** (matching the backend CORS settings; uses custom ID `100102` so it never collides with `900200` in `crs-setup.conf`):
   ```apache
   SecAction \
     "id:100102,\
     phase:1,\
     nolog,\
     pass,\
     t:none,\
     setvar:'tx.allowed_methods=GET HEAD POST OPTIONS PATCH'"
   ```
2. **Ensure JSON & `text/plain` beacons work on `/api/metrics/*`** (the backend accepts `text/plain` in addition to `application/json` for client telemetry beacons):
   ```apache
   # Parse text/plain JSON beacons on telemetry endpoints with the JSON processor
   SecRule REQUEST_URI "@beginsWith /api/metrics/" \
     "id:100100,\
     phase:1,\
     pass,\
     nolog,\
     chain"
     SecRule REQUEST_HEADERS:Content-Type "@beginsWith text/plain" \
       "ctl:requestBodyProcessor=JSON"
   ```
   *(If a client sends `Content-Type: text/plain` to `/api/metrics/*` and CRS rule `920420` triggers, either add `text/plain` to `tx.allowed_request_content_type` in `crs-setup.conf` or disable `920420` for `/api/metrics/` in `blokus-after-crs.conf`.)*

3. **Prevent logging raw passwords or Bearer tokens in `modsec_audit.log`:**
   ```apache
   SecAction \
     "id:100101,\
     phase:1,\
     pass,\
     nolog,\
     sanitiseArg:password,\
     sanitiseArg:json.password,\
     sanitiseRequestHeader:Authorization"
   ```

#### `/etc/nginx/modsec/blokus-after-crs.conf`
Passwords on `/api/login` and `/api/register` frequently contain symbols (`'`, `"`, `--`, `;`, `<`, `>`, `=`) that trigger CRS SQLi (`942xxx`) and XSS (`941xxx`) rules. Since the backend hashes passwords and uses parameterized SQLite queries, exclude `password` fields from those checks:

```apache
# Do not run SQLi/XSS pattern matching against password fields on auth routes
SecRule REQUEST_URI "@rx ^/api/(login|register)$" \
  "id:100200,\
  phase:1,\
  pass,\
  nolog,\
  ctl:ruleRemoveTargetByTag=attack-sqli;ARGS:json.password,\
  ctl:ruleRemoveTargetByTag=attack-sqli;ARGS:password,\
  ctl:ruleRemoveTargetByTag=attack-xss;ARGS:json.password,\
  ctl:ruleRemoveTargetByTag=attack-xss;ARGS:password"

# Allow text/plain fallback beacon Content-Type on /api/metrics/* if used
SecRule REQUEST_URI "@beginsWith /api/metrics/" \
  "id:100201,\
  phase:1,\
  pass,\
  nolog,\
  ctl:ruleRemoveById=920420"
```

*(Note: Keep `tx.inbound_anomaly_score_threshold` at CRS default `5` initially while in `DetectionOnly`, and inspect `/var/log/nginx/error.log` for any rule IDs before enabling blocking.)*

---

## 3. Validate, Test in `DetectionOnly`, and Enable Blocking

1. **Test Nginx + ModSecurity syntax:**
   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```

2. **Run real gameplay + k6 while watching logs (`DetectionOnly`):**
   - Test register, login (including passwords with special characters), leaderboard, profile, playing a match over `/ws`, and running `npm run k6:smoke` / `npm run k6:run`.
   - Watch ModSecurity findings in `/var/log/nginx/error.log`:
     ```bash
     sudo tail -f /var/log/nginx/error.log | grep -i modsecurity
     ```
   - Add any legitimate false-positive rule IDs to `/etc/nginx/modsec/blokus-after-crs.conf` (never disable entire tags globally if a single rule exclusion on a specific URI/parameter solves it).

3. **Switch from `DetectionOnly` to blocking (`On`):**
   In `/etc/nginx/modsec/modsecurity.conf`:
   ```apache
   SecRuleEngine On
   ```
   Reload Nginx:
   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```

4. **Verify blocking & Grafana visibility:**
   Send a benign test SQLi probe against your HTTPS endpoint:
   ```bash
   curl -i "https://blokus.example.com/?test=1%27%20OR%20%271%27=%271"
   ```
   Expected result:
   - Nginx returns **`HTTP/2 403`**.
   - `/var/log/nginx/error.log` records the ModSecurity block (shipped to Loki by Grafana Alloy).
   - Your **Nginx Grafana dashboard** shows the spike in **`4xx per second by status code`** (`401/403`) and the matching ModSecurity line in **`Recent error log lines`**.

---

## 4. Log Rotation & Performance Notes

- **Logrotate for `/var/log/modsec/modsec_audit.log`:** Ensure `/etc/logrotate.d/modsec` rotates `modsec_audit.log` daily/weekly so audit logs don't fill the VM disk under scanning traffic.
- **k6 Load Testing:** If running heavy k6 runs against HTTPS, watch Nginx CPU in the **OS Grafana dashboard** and `$request_time` vs `$upstream_response_time` in the **Nginx Grafana dashboard** to measure the WAF latency overhead added by ModSecurity before the request reaches Node.js.
