# Loki & Grafana Alloy Setup (with GeoIP / ASN Enrichment)

This stack collects Nginx access and error logs using **Grafana Alloy**, enriches access logs with Country, ASN, and normalized paths, and pushes them to **Loki** for the Proxy and Security Grafana dashboards.

---

## 1. Download MaxMind GeoLite2 Databases (Required Before Starting Alloy)

`config.alloy` runs two `stage.geoip` lookups on `remote_addr`. **Alloy will fail to start if these two `.mmdb` files are missing** from `Loki Configuration/geoip/`:

- `GeoLite2-Country.mmdb`
- `GeoLite2-ASN.mmdb`

### Option A: Official MaxMind Account (Recommended)
1. Create a free MaxMind account at https://www.maxmind.com/en/geolite2/signup and generate a license key.
2. Download `GeoLite2-Country` and `GeoLite2-ASN` (tar.gz format), extract the `.mmdb` files, and place them in `Loki Configuration/geoip/`:
   ```bash
   ls -lh "Loki Configuration/geoip/"
   # GeoLite2-ASN.mmdb
   # GeoLite2-Country.mmdb
   ```
   *(Or use MaxMind's `geoipupdate` tool on the Linux VM to keep them updated automatically.)*

### Option B: DB-IP / Mirror `.mmdb` Files
Any MaxMind-compatible `.mmdb` Country and ASN databases work as long as they are named `GeoLite2-Country.mmdb` and `GeoLite2-ASN.mmdb` inside `Loki Configuration/geoip/`.

---

## 2. Start the Stack

```bash
cd "Loki Configuration"
docker compose up -d
docker compose logs -f alloy
```

Confirm Alloy starts cleanly without `.mmdb` file errors.

---

## 3. Verify Enrichment in Grafana

1. Import **Security & Attack Attribution** (`Dashboards/Security_WAF_Dashboard.json`) into Grafana alongside the other dashboards.
2. Note on local/LAN traffic: Private IP addresses (`127.0.0.1`, `192.168.x.x`, `10.x.x.x`) have no ASN or country in MaxMind databases, so they will show as `private / unknown` in the **Top 10 ASNs** and **Top 10 Countries** panels until public internet traffic (or test requests) hits Nginx.
3. All GeoIP (`country`, `country_name`, `asn`, `as_org`) and normalized `path` fields are stored as **Loki 3.x structured metadata** rather than indexed stream labels to prevent high-cardinality stream explosion.
