# PerfOps Blokus — Security Setup Guide (ModSecurity + OWASP CRS + GeoIP)

Step-by-step setup on an **Ubuntu / Debian Linux VM** for:
1. **Nginx WAF:** ModSecurity v3 + OWASP Core Rule Set (CRS)
2. **GeoIP / ASN Enrichment:** MaxMind GeoLite2 + `geoipupdate` auto-updates → Grafana Alloy → Loki

---

## Part 1: Install ModSecurity & OWASP CRS

### 1.1 Install packages
```bash
sudo apt-get update
sudo apt-get install -y libnginx-mod-http-modsecurity modsecurity-crs
```

### 1.2 Verify the Nginx dynamic module path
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

### 1.3 Create directories and copy base ModSecurity files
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

### 1.4 Create Blokus ModSecurity override & exclusion files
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

### 1.5 Add log rotation for ModSecurity audit logs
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

---

## Part 2: Deploy Nginx Config & Test in `DetectionOnly`

1. Copy `nginx.conf` from the repo to `/etc/nginx/nginx.conf`, replacing `blokus.example.com` with your domain and `/var/www/blokus/client/dist` with your built frontend path:
   ```bash
   sudo cp /etc/nginx/nginx.conf /etc/nginx/nginx.conf.bak
   sudo cp nginx.conf /etc/nginx/nginx.conf
   ```
   *(If your Ubuntu/Debian Nginx version is older than `1.25.1`, replace `http2 on;` with `http2` on the `listen 443 ssl` lines: `listen 443 ssl http2 reuseport;`.)*
2. Validate and reload Nginx:
   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```
3. Run normal gameplay (register, login with special characters in passwords, WebSocket match, profile, leaderboard) and `npm run k6:smoke` while watching for ModSecurity matches:
   ```bash
   sudo tail -f /var/log/nginx/error.log | grep -i modsecurity
   ```
4. Once no legitimate traffic triggers false positives, enable blocking in `/etc/nginx/modsec/blokus-override.conf`:
   ```bash
   sudo sed -i 's/^SecRuleEngine DetectionOnly/SecRuleEngine On/' /etc/nginx/modsec/blokus-override.conf
   sudo nginx -t && sudo systemctl reload nginx
   ```
5. Verify blocking with a test SQLi query:
   ```bash
   curl -i "https://<YOUR_DOMAIN>/?test=1%27%20OR%20%271%27=%271"
   ```
   Expect `403 Forbidden`, a ModSecurity entry in `/var/log/nginx/error.log`, and a spike in `401/403` on the Proxy dashboard.

---

## Part 3: GeoIP & ASN Enrichment (Grafana Alloy + Loki)

Grafana Alloy reads MaxMind `.mmdb` databases from `/var/lib/geoip` on the VM (mounted read-only into the Alloy container at `/etc/alloy/geoip`).

### 3.1 Install `geoipupdate` and create `/var/lib/geoip`
```bash
sudo apt-get update
sudo apt-get install -y geoipupdate
sudo install -d -m 755 /var/lib/geoip
```

### 3.2 Configure MaxMind credentials
1. Create a free MaxMind account and license key at https://www.maxmind.com/en/geolite2/signup.
2. Write `/etc/GeoIP.conf` (replace `<ACCOUNT_ID>` and `<LICENSE_KEY>`):
   ```bash
   sudo tee /etc/GeoIP.conf > /dev/null <<'EOF'
   AccountID <ACCOUNT_ID>
   LicenseKey <LICENSE_KEY>
   EditionIDs GeoLite2-Country GeoLite2-ASN
   DatabaseDirectory /var/lib/geoip
   EOF
   sudo chmod 600 /etc/GeoIP.conf
   ```
3. Download the initial `.mmdb` files before starting Alloy:
   ```bash
   sudo geoipupdate -v
   ls -lh /var/lib/geoip/
   ```
   Confirm both `GeoLite2-Country.mmdb` and `GeoLite2-ASN.mmdb` exist in `/var/lib/geoip/`.

### 3.3 Start Loki, Alloy, and Grafana
```bash
cd "Loki Configuration"
docker compose up -d
docker compose logs -f alloy
```

### 3.4 Configure twice-weekly auto-updates (Cron)
MaxMind updates GeoLite2 every Tuesday and Friday, and Alloy loads `.mmdb` files into memory at startup. Run this once from inside `Loki Configuration` to create `/etc/cron.d/geoipupdate` (runs every Wednesday & Saturday at 04:00, updates `/var/lib/geoip`, and restarts Alloy):
```bash
cd "Loki Configuration"
sudo tee /etc/cron.d/geoipupdate > /dev/null <<EOF
0 4 * * 3,6 root /usr/bin/geoipupdate && /usr/bin/docker compose -f "$(pwd)/docker-compose.yml" restart alloy
EOF
sudo chmod 644 /etc/cron.d/geoipupdate
```
Verify the saved cron file:
```bash
cat /etc/cron.d/geoipupdate
```

---

## Part 4: Import the Security Dashboard

1. In Grafana, import the Security & Attack Attribution dashboard from `Dashboards/`.
2. Select your Loki datasource (`${loki}`).
3. Note: Private/LAN/k6 IPs (`127.0.0.1`, `192.168.x.x`, `10.x.x.x`) have no public country or ASN and will show as `private / unknown` in **Top 10 ASNs** and **Top 10 Countries**.
