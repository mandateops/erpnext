#!/usr/bin/env bash
set -euo pipefail

cd /home/frappe/frappe-bench

echo "[audit-erpnext] waiting for mariadb and redis..."
python3 - <<'PY'
import socket, time
for host, port in [("mariadb", 3306), ("redis", 6379)]:
    for _ in range(90):
        try:
            with socket.create_connection((host, port), timeout=1):
                break
        except OSError:
            time.sleep(1)
    else:
        raise SystemExit(f"timed out waiting for {host}:{port}")
PY

cat > sites/common_site_config.json <<'JSON'
{
  "db_host": "mariadb",
  "db_port": 3306,
  "redis_cache": "redis://redis:6379/0",
  "redis_queue": "redis://redis:6379/1",
  "redis_socketio": "redis://redis:6379/2",
  "dns_multitenant": false,
  "default_site": "audit.localhost"
}
JSON
echo "audit.localhost" > sites/currentsite.txt

if [ ! -d sites/audit.localhost ]; then
  echo "[audit-erpnext] creating site audit.localhost with erpnext..."
  bench new-site audit.localhost \
    --mariadb-root-password admin \
    --admin-password admin \
    --db-root-username root \
    --install-app erpnext \
    --no-mariadb-socket \
    --force
fi

echo "[audit-erpnext] seeding company, customer, item..."
/home/frappe/frappe-bench/env/bin/python - <<'PY'
import os, frappe
os.chdir("/home/frappe/frappe-bench/sites")
frappe.init(site="audit.localhost")
frappe.connect()
frappe.set_user("Administrator")

from erpnext.setup.setup_wizard.setup_wizard import setup_complete

if not frappe.db.exists("Company", "Audit Co"):
    args = frappe._dict({
        "company_name": "Audit Co",
        "company_abbr": "AC",
        "currency": "USD",
        "country": "United States",
        "fy_start_date": "2026-01-01",
        "fy_end_date": "2026-12-31",
        "chart_of_accounts": "Standard",
        "language": "en",
        "timezone": "UTC",
        "enable_telemetry": 0,
    })
    setup_complete(args)
    frappe.db.commit()

if not frappe.db.exists("Customer", "Audit Customer"):
    cg = frappe.db.get_value("Customer Group", {"is_group": 0}) or "All Customer Groups"
    terr = frappe.db.get_value("Territory", {"is_group": 0}) or "All Territories"
    frappe.get_doc({
        "doctype": "Customer",
        "customer_name": "Audit Customer",
        "customer_type": "Company",
        "customer_group": cg,
        "territory": terr,
    }).insert(ignore_permissions=True)
    frappe.db.commit()

if not frappe.db.exists("Item", "AUDIT-SVC"):
    ig = "Services" if frappe.db.exists("Item Group", "Services") else (frappe.db.get_value("Item Group", {"is_group": 0}) or "All Item Groups")
    frappe.get_doc({
        "doctype": "Item",
        "item_code": "AUDIT-SVC",
        "item_name": "Audit Service",
        "item_group": ig,
        "stock_uom": "Nos",
        "is_stock_item": 0,
        "standard_rate": 100.0,
    }).insert(ignore_permissions=True)
    frappe.db.commit()

print("SEED_OK")
frappe.destroy()
PY

echo "[audit-erpnext] starting gunicorn on :8000 (4 workers)..."
exec /home/frappe/frappe-bench/env/bin/gunicorn \
  --chdir=/home/frappe/frappe-bench/sites \
  --bind=0.0.0.0:8000 \
  --workers=4 \
  --threads=2 \
  --worker-class=gthread \
  --worker-tmp-dir=/dev/shm \
  --timeout=120 \
  frappe.app:application
