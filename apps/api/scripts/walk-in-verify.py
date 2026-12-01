import json, os, subprocess, sys, urllib.request, uuid, zlib, struct, datetime, time

DB = os.environ["DATABASE_URL"]
B = os.environ.get("API", "http://localhost:4111/api")
H = {"x-tenant-slug": "city-storage-kebon-jeruk"}
ok = fail = 0


def sql(q):
    return subprocess.run(["psql", DB, "-Atc", q], capture_output=True, text=True).stdout.strip()


def call(path, tok=None, body=None, files=None, raw=False, method=None):
    hdr = {**H, **({"Authorization": "Bearer " + tok} if tok else {})}
    if files is not None:
        bd = "----x" + uuid.uuid4().hex
        parts = [f'--{bd}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in (body or {}).items()]
        for k, (fn, ct, d) in files.items():
            parts.append(f'--{bd}\r\nContent-Disposition: form-data; name="{k}"; filename="{fn}"\r\nContent-Type: {ct}\r\n\r\n'.encode() + d + b"\r\n")
        data = b"".join(parts) + f"--{bd}--\r\n".encode()
        hdr["Content-Type"] = "multipart/form-data; boundary=" + bd
    else:
        data = json.dumps(body).encode() if body is not None else None
        hdr["Content-Type"] = "application/json"
    try:
        with urllib.request.urlopen(urllib.request.Request(B + path, data=data, headers=hdr, method=method), timeout=60) as r:
            b = r.read()
            return r.status, (b if raw else (json.loads(b) if b else None))
    except urllib.error.HTTPError as e:
        return e.code, e.read()[:400].decode(errors="replace")


def check(name, cond, extra=""):
    global ok, fail
    ok += bool(cond)
    fail += not cond
    print(("ok  " if cond else "FAIL"), name, extra)


def login(e):
    return call("/auth/console/login", body={"email": e, "password": "RentOS!Demo2026"})[1]["accessToken"]


def png():
    raw = b"".join(b"\x00" + bytes([200, 200, 200, 255] * 20) for _ in range(10))
    ch = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", struct.pack(">IIBBBBB", 20, 10, 8, 6, 0, 0, 0)) + ch(b"IDAT", zlib.compress(raw)) + ch(b"IEND", b"")


def rand_phone():
    return "0812" + str(uuid.uuid4().int)[:8]


sa, st, spv, fin = (login(f"{u}@citystorage.test") for u in ("superadmin", "staff", "spv", "finance"))
today = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=7))).date().isoformat()
medium = sql("select id from asset_types where slug='medium-storage'")
small = sql("select id from asset_types where slug='small-storage'")
unit = lambda code: sql(f"select id from assets where code='{code}'")

# ── units endpoint ──
c, r = call(f"/bookings/walk-in/units?assetTypeId={medium}&startDate={today}&termMonths=1", sa)
codes = [u["code"] for u in r["units"]] if c == 200 else r
check("free units for medium", c == 200 and "DEMO-914" in codes, codes)
c, r = call(f"/bookings/walk-in/units?assetTypeId={medium}&startDate={today}&termMonths=1", None)
check("units: no session -> 401", c == 401, c)

# ── (1) super admin does the whole walk-in alone ──
phone1 = rand_phone()
c, b1 = call("/bookings/walk-in", sa, body={"customerPhone": phone1, "customerFullName": "Uji Loket Satu", "customerType": "INDIVIDUAL", "assetTypeId": medium, "assetId": unit("DEMO-914"), "startDate": today, "termMonths": 1})
check("SA creates walk-in -> APPROVED at once", c in (200, 201) and b1.get("approved") is True and b1.get("status") == "APPROVED", str(b1)[:200])
bid1 = b1["id"]
cid1 = b1["customerId"]
row = sql(f"select channel, created_by_user_id is not null, asset_id=(select id from assets where code='DEMO-914'), approved_by_user_id=created_by_user_id from bookings where id='{bid1}'")
check("booking channel WALK_IN, createdBy, picked unit, approved by creator", row == "WALK_IN|t|t|t", row)
check("customer +62 phone, createdBy recorded", sql(f"select phone, created_by_user_id is not null from customers where id='{cid1}'") == f"+62{phone1[1:]}|t", sql(f"select phone, created_by_user_id is not null from customers where id='{cid1}'"))
audits = sql(f"select action from audit_log where entity_id='{bid1}' order by created_at")
check("one audit row 'created and approved by'", audits.splitlines() == ["BOOKING_WALK_IN_CREATED_AND_APPROVED"], audits)
check("customer told: booking_approved", sql(f"select template_key||'/'||status from notifications where customer_id='{cid1}' order by created_at limit 1") == "booking_approved/SENT", sql(f"select template_key||'/'||status from notifications where customer_id='{cid1}'"))
check("unit held (RESERVED)", sql("select status from assets where code='DEMO-914'") == "RESERVED")

for t in ("KTP", "SELFIE"):
    c, r = call(f"/kyc/customers/{cid1}/documents", sa, body={"documentType": t, "bookingId": bid1}, files={"file": ("x.png", "image/png", png())})
    check(f"staff-upload {t} at the counter", c in (200, 201), c)
c, r = call(f"/kyc/customers/{cid1}/verify", sa, body={"bookingId": bid1})
check("KYC verified at the counter", c in (200, 201), str(r)[:120])
c, g = call(f"/bookings/{bid1}/generate-contract", sa, body={})
check("contract generated with no method given -> OFFLINE (walk-in default)", c in (200, 201) and g.get("signMethod") == "OFFLINE", str(g)[:200])
c, r = call(f"/contracts/by-booking/{bid1}/sign", sa, body={"signedByName": "Uji Loket Satu"}, files={"file": ("signed.pdf", "application/pdf", b"%PDF-1.4 scan")})
check("signed scan uploaded", c in (200, 201), str(r)[:120])
inv = g["proformaInvoiceId"]
c, p = call("/payments/manual", sa, body={"invoiceId": inv, "method": "CASH"}, files={"file": ("proof.png", "image/png", png())})
check("cash recorded by super admin", c in (200, 201), str(p)[:160])
c, r = call(f"/payments/{p['id']}/verify", sa, body={})
check("recorder cannot verify own payment (maker-checker)", c in (403, 409), c)
c, r = call(f"/payments/{p['id']}/verify", fin, body={})
check("finance verifies", c in (200, 201), str(r)[:160])
state = sql(f"select b.status||'/'||a.status from bookings b join assets a on a.id=b.asset_id where b.id='{bid1}'")
check("checked in: booking ACTIVE, unit OCCUPIED", state == "ACTIVE/OCCUPIED", state)
appr = sql(f"select count(distinct actor_id) from booking_events where booking_id='{bid1}' and actor_type='USER'")
check("only the super admin acted on the booking (no second approver)", appr == "1", appr)

# ── (2) staff walk-in waits in Persetujuan with the unit pre-selected ──
phone2 = rand_phone()
c, b2 = call("/bookings/walk-in", st, body={"customerPhone": phone2, "customerFullName": "Uji Loket Dua", "assetTypeId": medium, "assetId": unit("DEMO-915"), "startDate": today, "termMonths": 3})
check("STAFF creates walk-in -> PENDING_APPROVAL", c in (200, 201) and b2.get("approved") is False and b2.get("status") == "PENDING_APPROVAL", str(b2)[:200])
bid2 = b2["id"]
c, pipe = call("/bookings/pipeline", st)
card = next((x for x in pipe if x["id"] == bid2), None) if c == 200 else None
check("in Persetujuan (APPROVAL) with DEMO-915 and channel WALK_IN", card and card["pipelineStage"] == "APPROVAL" and card["asset"]["code"] == "DEMO-915" and card["channel"] == "WALK_IN", str(card)[:160])
check("audit: created (not approved)", sql(f"select action from audit_log where entity_id='{bid2}'") == "BOOKING_WALK_IN_CREATED")
c, r = call(f"/bookings/{bid2}/approve", st, body={})
check("staff cannot approve", c == 403, c)
c, r = call(f"/bookings/{bid2}/approve", spv, body={})
check("supervisor approves with one click", c in (200, 201), str(r)[:120])
check("approved, same unit kept", sql(f"select b.status||'/'||a.code from bookings b join assets a on a.id=b.asset_id where b.id='{bid2}'") == "APPROVED/DEMO-915")

# ── (3) don't-message customer ──
phone3 = rand_phone()
c, b3 = call("/bookings/walk-in", sa, body={"customerPhone": phone3, "customerFullName": "Uji Jangan Kirim", "doNotMessage": True, "assetTypeId": small, "assetId": unit("DEMO-901"), "startDate": today, "termMonths": 1})
check("walk-in with don't-message", c in (200, 201), str(b3)[:160])
cid3 = b3["customerId"]
c, r = call(f"/kyc/customers/{cid3}/request-missing", sa, body={"bookingId": b3["id"]})
rows = sql(f"select template_key||'/'||status||'/'||coalesce(suppression_code,'') from notifications where customer_id='{cid3}' order by created_at")
check("no WhatsApp sent: every row SUPPRESSED / CUSTOMER_OPTED_OUT", rows and all(x.endswith("/SUPPRESSED/CUSTOMER_OPTED_OUT") for x in rows.splitlines()), rows)
check("…and at least two messages were held back", len(rows.splitlines()) >= 2, rows)

# ── refusals and the existing-customer path ──
c, r = call("/bookings/walk-in", sa, body={"customerId": cid1, "assetTypeId": small, "assetId": unit("DEMO-902"), "startDate": today, "termMonths": 1})
check("occupied unit -> 409 UNIT_NOT_FREE", c == 409 and "UNIT_NOT_FREE" in str(r), str(r)[:160])
c, r = call("/bookings/walk-in", sa, body={"customerPhone": "12", "customerFullName": "X", "assetTypeId": small, "assetId": unit("DEMO-901"), "startDate": today, "termMonths": 1})
check("bad phone -> 400", c == 400, c)
c, r = call("/bookings/walk-in", sa, body={"assetTypeId": small, "assetId": unit("DEMO-901"), "startDate": today, "termMonths": 1})
check("no customer -> 400", c == 400, c)
c, r = call("/bookings/walk-in", sa, body={"customerId": cid1, "assetTypeId": small, "assetId": unit("DEMO-914"), "startDate": today, "termMonths": 1})
check("unit of another size -> 400", c == 400, str(r)[:120])
c, r = call("/bookings/walk-in", None, body={"customerId": cid1, "assetTypeId": small, "assetId": unit("DEMO-901"), "startDate": today, "termMonths": 1})
check("no session -> 401", c == 401, c)
nxt = (datetime.date.fromisoformat(today) + datetime.timedelta(days=100)).isoformat()
c, r = call("/bookings/walk-in", spv, body={"customerId": cid1, "assetTypeId": small, "assetId": unit("DEMO-901"), "startDate": nxt, "termMonths": 1})
check("existing customer, supervisor -> approved, no new customer", c in (200, 201) and r.get("approved") is True and r.get("customerId") == cid1, str(r)[:160])

# ── §14.4 channel in reports ──
c, s = call(f"/reports/sales?from={today}&to={today}&channel=WALK_IN", fin)
check("sales report filtered to WALK_IN has the cash payment", c == 200 and any(t["invoiceId"] == inv and t["channel"] == "WALK_IN" for t in s["transactions"]), str(s)[:200] if c != 200 else len(s["transactions"]))
c, s2 = call(f"/reports/sales?from={today}&to={today}&channel=STOREFRONT", fin)
check("…and not under STOREFRONT", c == 200 and not any(t["invoiceId"] == inv for t in s2["transactions"]))
check("sales summary splits started rentals by channel", c == 200 and isinstance(s["summary"].get("rentalsStartedByChannel"), list), s["summary"].get("rentalsStartedByChannel"))
c, r = call(f"/reports/sales?from={today}&to={today}&channel=NOPE", fin)
check("bad channel -> 400", c == 400, c)
c, csv = call(f"/reports/export/contracts.csv?from={today}&to={today}", fin, raw=True)
lines = csv.decode("utf-8-sig").splitlines() if c == 200 else []
check("contracts.csv has a channel column with WALK_IN", c == 200 and "channel" in lines[0].split(",") and any(",WALK_IN," in l for l in lines[1:]), lines[:2])
c, csv = call(f"/reports/export/sales-transactions.csv?from={today}&to={today}&channel=WALK_IN", fin, raw=True)
check("sales-transactions.csv filtered by channel, with the column", c == 200 and "channel" in csv.decode("utf-8-sig").splitlines()[0], c)
print(f"\n{ok} ok, {fail} failed")
