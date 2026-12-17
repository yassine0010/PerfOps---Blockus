# PerfOps Blokus — Security Setup Guide (ModSecurity + OWASP CRS + GeoIP + Fail2Ban + auditd)

Step-by-step setup on an **Ubuntu / Debian Linux VM** for:
1. **Nginx WAF:** ModSecurity v3 + OWASP Core Rule Set (CRS)
2. **GeoIP / ASN Enrichment:** MaxMind GeoLite2 + `geoipupdate` auto-updates → Grafana Alloy → Loki
3. **Host Intrusion Prevention (`Fail2Ban`):** SSH brute-force protection + automatic IP banning for Nginx rate limits, ModSecurity WAF blocks, and JSON access-log auth/scanner abuse
4. **Linux Kernel Auditing (`auditd`):** File integrity & syscall monitoring for identity changes, SSH tampering, persistence, kernel modules, and audit tampering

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

---

## Part 5: Intrusion Prevention (`Fail2Ban`)

Fail2Ban monitors SSH and Nginx logs (`/var/log/nginx/error.log` and `/var/log/nginx/access.log`) and automatically bans abusive source IPs at the firewall level.

> **Important (`json_analytics` format):** `nginx.conf` writes `/var/log/nginx/access.log` as JSON rather than Nginx combined format, so stock `nginx-botsearch` / `nginx-http-auth` filters will not match it. The custom filters below match `json_analytics` directly.

### 5.1 Install Fail2Ban
```bash
sudo apt-get update
sudo apt-get install -y fail2ban python3-systemd
```
*(Installing `python3-systemd` lets Fail2Ban read SSH logs from the systemd journal on Ubuntu 22.04/24.04+ even when `/var/log/auth.log` is not present.)*

### 5.2 Create custom Nginx / ModSecurity filters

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

### 5.3 Configure `/etc/fail2ban/jail.local`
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

### 5.4 Validate filters, enable, and verify Fail2Ban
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

## Part 6: Linux Kernel Auditing (`auditd`)

`auditd` records kernel-level file modifications and privileged syscalls to `/var/log/audit/audit.log` for tampering, privilege escalation, and persistence detection.

### 6.1 Install and enable `auditd`
```bash
sudo apt-get update
sudo apt-get install -y auditd audispd-plugins
sudo systemctl enable --now auditd
```

### 6.2 Ensure watched directories exist
`augenrules --load` expects every watched directory path (`-w`) to exist on disk. Create `/root/.ssh/` and `/var/spool/cron/` if not already initialized:
```bash
sudo install -d -m 700 /root/.ssh
sudo install -d -m 755 /var/spool/cron
```

### 6.3 Deploy Blokus `auditd` rules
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

### 6.4 Load and verify active kernel rules
```bash
sudo augenrules --load
sudo auditctl -l
sudo auditctl -s
```
Confirm `auditctl -l` prints all 12 rules (`identity`, `ssh_change`, `persistence`, `modules`, `audit_tamper`) and `auditctl -s` reports `enabled 1` and `backlog_limit 8192`.

### 6.5 Query audit events by key
```bash
sudo ausearch -k identity -i
sudo ausearch -k ssh_change -i
sudo ausearch -k persistence -i
sudo ausearch -k modules -i
sudo ausearch -k audit_tamper -i
```
