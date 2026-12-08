"""The Tanning Co. Coventry - salon management system.

Security model
--------------
* Staff sign in at /login. Every /api route is closed by default and needs a
  signed-in staff member; a few routes also need the "admin" role.
* Customers can only reach the public sign-up form and their own account
  (phone number + their own PIN). They never see the staff system.
* Sessions are random tokens in HttpOnly cookies; only a hash is stored.
* Passwords and PINs are hashed with scrypt.
* Logins and sign-ups are rate limited; important actions are written to an
  activity log.
"""
from fastapi import FastAPI, HTTPException, UploadFile, File, Request
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, HTMLResponse, StreamingResponse, PlainTextResponse, Response
from pydantic import BaseModel, Field
from typing import List, Optional
from contextlib import contextmanager
from datetime import datetime, timedelta, date, timezone
import base64
import hashlib
import html
import io
import json
import logging
import os
import re
import secrets
import smtplib
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart
from email.mime.application import MIMEApplication

from security import hash_secret, verify_secret, new_token, token_hash, RateLimiter

app = FastAPI(
    title="The Tanning Co. Coventry",
    # The automatic API documentation pages listed every endpoint publicly.
    docs_url=None, redoc_url=None, openapi_url=None,
)

# ---------------------------------------------------------------------------
# Paths and settings
# ---------------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(BASE_DIR)
STATIC_DIR = os.path.join(PROJECT_ROOT, "static")
FRONTEND_DIR = os.path.join(PROJECT_ROOT, "frontend")
DB_PATH = os.environ.get("DATABASE_PATH", os.path.join(BASE_DIR, "glowboard.db"))

STAFF_COOKIE = "ttc_staff"
CUSTOMER_COOKIE = "ttc_customer"
STAFF_SESSION_HOURS = int(os.environ.get("STAFF_SESSION_HOURS", "12"))
CUSTOMER_SESSION_MINUTES = 30
MIN_PASSWORD_LENGTH = 10
SHOPS = ("Wyken", "Earlsdon")       # replaced from the shops table at start-up (open salons only)
ALL_SHOPS = SHOPS                   # every salon, including closed ones (for old records)
DEFAULT_SHOPS = [("Wyken", "50 Torcross Ave, CV2 3NQ", "024 7665 9966", "Mon–Sat 9–9 · Sun 10–3"),
                 ("Earlsdon", "116 Albany Rd, CV5 6NG", "024 7667 4922", "Mon–Fri 9–9 · Sat 9–7 · Sun 10–3")]
MAX_SESSION_MINUTES = 30            # longest single session; managers can change it
SKIN_TYPES = ("1", "2", "3", "4", "5", "6")
ID_TYPES = ("Driving licence", "Passport", "PASS card", "Other")

staff_login_limiter = RateLimiter(max_failures=5, window_seconds=900, lockout_seconds=900)
staff_login_ip_limiter = RateLimiter(max_failures=20, window_seconds=900, lockout_seconds=900)
customer_login_limiter = RateLimiter(max_failures=5, window_seconds=900, lockout_seconds=900)
customer_login_ip_limiter = RateLimiter(max_failures=20, window_seconds=900, lockout_seconds=900)
signup_limiter = RateLimiter(max_failures=10, window_seconds=3600, lockout_seconds=3600)


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------
@contextmanager
def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def add_column(c, table, column, coltype):
    cols = [r[1] for r in c.execute(f"PRAGMA table_info({table})").fetchall()]
    if column not in cols:
        c.execute(f"ALTER TABLE {table} ADD COLUMN {column} {coltype}")


# code, name, price, category, minutes added, note for staff, shown by default
PRICE_LIST = [
    ("OFFER_120_45", "Special Offer: 120 mins for £45", 45.00, "offer", 120, None, 1),
    ("OFFER_60_25", "Special Offer: 60 mins for £25", 25.00, "offer", 60, None, 1),
    ("OFFER_120_CREAM", "Special Offer: 120 mins + FREE cream", 61.00, "offer", 120,
     "Give the customer a FREE bottle of cream (worth £19.95)", 1),
    ("MIN_3", "3 MIN", 7.00, "session", 3, None, 1),
    ("MIN_6", "6 MIN", 8.00, "session", 6, None, 1),
    ("MIN_9", "9 MIN", 10.00, "session", 9, None, 1),
    ("MIN_12", "12 MIN", 13.00, "session", 12, None, 1),
    ("MIN_15", "15 MIN", 18.00, "session", 15, None, 1),
    ("PACK_30", "30 MIN Pack", 30.00, "package", 30, None, 1),
    ("PACK_60", "60 MIN Pack", 39.00, "package", 60, None, 1),
    ("PACK_100", "100 MIN Pack", 56.00, "package", 100, None, 1),
    ("PACK_120", "120 MIN Pack", 61.00, "package", 120, None, 1),
    ("UNL_WEEK", "Unlimited Weekly", 46.00, "unlimited", 0, None, 1),     # 15 min a day for 7 days
    ("UNL_MONTH", "Unlimited Monthly", 79.00, "unlimited", 0, None, 1),   # 15 min a day for 1 month
]


def init_db():
    os.makedirs(os.path.dirname(DB_PATH) or ".", exist_ok=True)
    with db() as conn:
        c = conn.cursor()
        c.execute("PRAGMA journal_mode=WAL")

        c.execute('''CREATE TABLE IF NOT EXISTS customers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            phone TEXT UNIQUE,
            email TEXT,
            orders INTEGER DEFAULT 0,
            visits INTEGER DEFAULT 0,
            avg_spend REAL DEFAULT 0,
            remaining_minutes INTEGER DEFAULT 0,
            pin TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )''')
        for col, typ in [
            ("postcode", "TEXT"), ("shop", "TEXT"), ("customer_number", "INTEGER"),
            ("package_type", "TEXT"), ("package_expires", "TEXT"),
            ("pin_hash", "TEXT"),            # hashed customer PIN (old plain 'pin' column is no longer used)
            ("dob", "TEXT"), ("skin_type", "TEXT"),
            ("declaration_at", "TEXT"),       # customer confirmed the health declaration
            ("marketing_email", "INTEGER"),   # 1 = opted in, 0 = opted out, NULL = not asked
            ("marketing_sms", "INTEGER"),
            ("consent_updated_at", "TEXT"),
            ("source", "TEXT"),               # staff / self / import
            ("id_checked_at", "TEXT"), ("id_checked_by", "TEXT"),
            ("auto_approved_at", "TEXT"),     # sign-up approved without a manager (in store / automatic)
            ("auto_approved_by", "TEXT"),     # "In store" or "Automatic"
            ("unsubscribe_token", "TEXT"),
        ]:
            add_column(c, "customers", col, typ)
        add_column(c, "customers", "id_type", "TEXT")
        add_column(c, "customers", "owed_minutes", "INTEGER DEFAULT 0")   # minutes used on credit (up to 30)
        # Loyalty points have been withdrawn: remove the column and every stored balance
        if "loyalty" in [r[1] for r in c.execute("PRAGMA table_info(customers)").fetchall()]:
            try:
                c.execute("ALTER TABLE customers DROP COLUMN loyalty")
            except sqlite3.OperationalError:      # very old SQLite without DROP COLUMN
                c.execute("UPDATE customers SET loyalty = NULL")
        # Minutes are kept in lots so each purchase can expire 12 months after it was bought
        c.execute('''CREATE TABLE IF NOT EXISTS minute_batches (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id INTEGER NOT NULL,
            minutes_added INTEGER NOT NULL,
            minutes_left INTEGER NOT NULL,
            bought_on TEXT NOT NULL,
            expires_on TEXT NOT NULL,
            source TEXT,
            order_id INTEGER,
            expired_minutes INTEGER DEFAULT 0,
            expired_at TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )''')
        c.execute("CREATE INDEX IF NOT EXISTS idx_batches_customer ON minute_batches (customer_id)")
        c.execute("CREATE INDEX IF NOT EXISTS idx_batches_expiry ON minute_batches (expires_on)")
        add_column(c, "minute_batches", "paid_owed", "INTEGER DEFAULT 0")   # minutes of this lot that cleared a minus balance
        # Balances from before expiry tracking: carried over, expiring 12 months from the upgrade
        for row in c.execute("""SELECT id, remaining_minutes FROM customers WHERE remaining_minutes > 0
                                AND id NOT IN (SELECT DISTINCT customer_id FROM minute_batches)""").fetchall():
            c.execute("""INSERT INTO minute_batches (customer_id, minutes_added, minutes_left, bought_on, expires_on, source)
                         VALUES (?, ?, ?, ?, ?, 'carried over')""",
                      (row["id"], row["remaining_minutes"], row["remaining_minutes"], today().isoformat(),
                       add_months(today(), MINUTES_VALID_MONTHS).isoformat()))
        # Old default PINs ('1234') were stored in plain text - stop using them.
        c.execute("UPDATE customers SET pin = NULL WHERE pin IS NOT NULL")

        c.execute('''CREATE TABLE IF NOT EXISTS rooms (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            type TEXT,
            status TEXT DEFAULT 'available',
            customer_name TEXT,
            remaining_minutes INTEGER DEFAULT 0,
            started_at TIMESTAMP
        )''')
        add_column(c, "rooms", "customer_id", "INTEGER")
        add_column(c, "rooms", "prepaid", "INTEGER DEFAULT 0")

        c.execute('''CREATE TABLE IF NOT EXISTS products (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL, price REAL NOT NULL, category TEXT, image TEXT
        )''')
        c.execute('''CREATE TABLE IF NOT EXISTS orders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id INTEGER, total REAL, discount INTEGER DEFAULT 0,
            payment_method TEXT, items TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )''')
        add_column(c, "orders", "shop", "TEXT")
        add_column(c, "orders", "staff", "TEXT")
        c.execute('''CREATE TABLE IF NOT EXISTS sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_name TEXT, room_name TEXT, shop TEXT,
            minutes INTEGER, amount REAL DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )''')
        add_column(c, "sessions", "customer_id", "INTEGER")
        c.execute('''CREATE TABLE IF NOT EXISTS queue (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id INTEGER, customer_name TEXT, items TEXT,
            total REAL, payment_method TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )''')
        c.execute('''CREATE TABLE IF NOT EXISTS waitlist (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            room_id INTEGER, customer_id INTEGER, customer_name TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )''')
        add_column(c, "waitlist", "shop", "TEXT")
        add_column(c, "waitlist", "minutes", "INTEGER")
        add_column(c, "waitlist", "use_package", "INTEGER DEFAULT 0")
        add_column(c, "orders", "expires_on", "TEXT")
        add_column(c, "rooms", "paid_with", "TEXT")
        add_column(c, "sessions", "paid_with", "TEXT")
        c.execute('''CREATE TABLE IF NOT EXISTS package_uses (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id INTEGER NOT NULL,
            used_on TEXT NOT NULL,
            minutes INTEGER NOT NULL,
            room_name TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )''')
        c.execute("CREATE INDEX IF NOT EXISTS idx_package_uses ON package_uses (customer_id, used_on)")
        # Wages: one timesheet per salon per week, read from a photo of the hours sheet
        c.execute('''CREATE TABLE IF NOT EXISTS timesheets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            shop TEXT NOT NULL, week_start TEXT NOT NULL,
            photo TEXT, rate REAL, status TEXT DEFAULT 'draft',
            read_by_ai INTEGER DEFAULT 0, ai_notes TEXT,
            created_by TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            approved_by TEXT, approved_at TEXT,
            UNIQUE (shop, week_start)
        )''')
        c.execute('''CREATE TABLE IF NOT EXISTS timesheet_lines (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timesheet_id INTEGER NOT NULL,
            staff_name TEXT NOT NULL, day INTEGER NOT NULL, hours REAL NOT NULL,
            times TEXT, unsure INTEGER DEFAULT 0, note TEXT
        )''')
        c.execute("CREATE INDEX IF NOT EXISTS idx_ts_lines ON timesheet_lines (timesheet_id)")
        # Lines entered from an offline log (so the same line can never be entered twice)
        c.execute('''CREATE TABLE IF NOT EXISTS offline_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            fingerprint TEXT UNIQUE NOT NULL,
            kind TEXT, customer_id INTEGER, happened_at TEXT, detail TEXT, staff TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )''')
        add_column(c, "sessions", "paid_with", "TEXT")
        # Beds are no longer marked for cleaning
        c.execute("""UPDATE rooms SET status = 'available', customer_name = NULL, customer_id = NULL,
                     remaining_minutes = 0, started_at = NULL, prepaid = 0 WHERE status = 'cleaning'""")
        # Unlimited packages no longer add minutes: remove minutes they added in earlier versions
        old = c.execute("""SELECT DISTINCT customer_id FROM minute_batches
                           WHERE source IN ('Unlimited Weekly', 'Unlimited Monthly') AND minutes_left > 0""").fetchall()
        c.execute("""UPDATE minute_batches SET minutes_left = 0, expired_at = ?
                     WHERE source IN ('Unlimited Weekly', 'Unlimited Monthly') AND minutes_left > 0""", (now_str(),))
        for r in old:
            recalc_minutes(c, r["customer_id"])
        # Expiry date shown against each purchase
        c.execute("""UPDATE orders SET expires_on = (SELECT MAX(expires_on) FROM minute_batches WHERE order_id = orders.id)
                     WHERE expires_on IS NULL""")
        c.execute('''CREATE TABLE IF NOT EXISTS sms_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            account_sid TEXT, auth_token TEXT, from_number TEXT
        )''')
        # This table was used by the email code but never created before.
        c.execute('''CREATE TABLE IF NOT EXISTS email_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            smtp_host TEXT, smtp_port INTEGER, smtp_user TEXT, smtp_password TEXT,
            from_email TEXT, from_name TEXT
        )''')

        c.execute("CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT)")
        c.execute("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('backup_email_to', ?)",
                  (os.environ.get("BACKUP_EMAIL_TO", DEFAULT_BACKUP_EMAIL),))

        # Staff accounts, sessions and the activity log
        c.execute('''CREATE TABLE IF NOT EXISTS staff_users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL COLLATE NOCASE,
            display_name TEXT,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'staff',
            active INTEGER NOT NULL DEFAULT 1,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            last_login_at TEXT
        )''')
        c.execute('''CREATE TABLE IF NOT EXISTS staff_sessions (
            token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
            expires_at TEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )''')
        c.execute('''CREATE TABLE IF NOT EXISTS customer_sessions (
            token_hash TEXT PRIMARY KEY, customer_id INTEGER NOT NULL,
            expires_at TEXT NOT NULL
        )''')
        c.execute('''CREATE TABLE IF NOT EXISTS audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            username TEXT, action TEXT, detail TEXT, ip TEXT
        )''')

        # Salons (managers can add, rename and close them)
        c.execute('''CREATE TABLE IF NOT EXISTS shops (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT UNIQUE NOT NULL COLLATE NOCASE,
            address TEXT, phone TEXT, hours TEXT,
            active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0
        )''')
        if c.execute("SELECT COUNT(*) FROM shops").fetchone()[0] == 0:
            for i, (n, a, ph, h) in enumerate(DEFAULT_SHOPS):
                c.execute("INSERT INTO shops (name, address, phone, hours, sort) VALUES (?, ?, ?, ?, ?)", (n, a, ph, h, i))
        shop_names = [r[0] for r in c.execute("SELECT name FROM shops ORDER BY sort, id").fetchall()]

        # Beds: Wyken 1-6, Earlsdon 7-12 to start with; managers can add, rename and remove them
        add_column(c, "rooms", "shop", "TEXT")
        add_column(c, "rooms", "active", "INTEGER NOT NULL DEFAULT 1")
        add_column(c, "rooms", "sort", "INTEGER NOT NULL DEFAULT 0")
        if c.execute("SELECT COUNT(*) FROM rooms").fetchone()[0] == 0:
            for i in range(1, 4):
                c.execute("INSERT INTO rooms (id, name, type) VALUES (?, ?, 'Stand-up')", (i, f"Wyken Stand-up {i}"))
            for i in range(4, 7):
                c.execute("INSERT INTO rooms (id, name, type) VALUES (?, ?, 'Lay-down')", (i, f"Wyken Lay-down {i}"))
            for i in range(7, 10):
                c.execute("INSERT INTO rooms (id, name, type) VALUES (?, ?, 'Stand-up')", (i, f"Earlsdon Stand-up {i-6}"))
            for i in range(10, 13):
                c.execute("INSERT INTO rooms (id, name, type) VALUES (?, ?, 'Lay-down')", (i, f"Earlsdon Lay-down {i-6}"))
        for r in c.execute("SELECT id, name FROM rooms WHERE shop IS NULL OR shop = ''").fetchall():
            shop = next((n for n in shop_names if r["name"].startswith(n + " ")), None)
            c.execute("UPDATE rooms SET shop = ?, sort = ? WHERE id = ?", (shop or (shop_names[0] if shop_names else ""), r["id"], r["id"]))

        # Rename lie-down beds to lay-down on existing databases (and in past session records)
        c.execute("UPDATE rooms SET name = REPLACE(name, 'Lie-down', 'Lay-down'), type = REPLACE(type, 'Lie-down', 'Lay-down')")
        c.execute("UPDATE sessions SET room_name = REPLACE(room_name, 'Lie-down', 'Lay-down') WHERE room_name LIKE '%Lie-down%'")

        # Price list. The built-in list is only used to fill an empty price list (and once more on systems
        # from before the manager settings existed). After that the managers' own prices are kept.
        for col, typ in [("code", "TEXT"), ("minutes", "INTEGER DEFAULT 0"), ("active", "INTEGER DEFAULT 1"),
                         ("note", "TEXT"), ("sort", "INTEGER DEFAULT 0"), ("archived", "INTEGER NOT NULL DEFAULT 0"),
                         ("period_unit", "TEXT"), ("period_count", "INTEGER")]:
            add_column(c, "products", col, typ)
        seeded = c.execute("SELECT value FROM app_settings WHERE key = 'price_list_seeded'").fetchone()
        if not seeded:
            c.execute("DELETE FROM products WHERE code IS NULL")   # old-style rows from before this version
            for sort, (code, name, price, cat, mins, note, default_active) in enumerate(PRICE_LIST):
                row = c.execute("SELECT id FROM products WHERE code = ?", (code,)).fetchone()
                if row:
                    c.execute("UPDATE products SET name = ?, price = ?, category = ?, minutes = ?, note = ?, sort = ? WHERE id = ?",
                              (name, price, cat, mins, note, sort, row["id"]))
                else:
                    c.execute("""INSERT INTO products (code, name, price, category, minutes, note, active, sort, image)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, '/static/images/minutes.jpg')""",
                              (code, name, price, cat, mins, note, default_active, sort))
            c.execute(f"DELETE FROM products WHERE code NOT IN ({','.join('?' * len(PRICE_LIST))})", [p[0] for p in PRICE_LIST])
            c.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('price_list_seeded', '1')")
        c.execute("UPDATE products SET period_unit = 'day', period_count = 7 WHERE code = 'UNL_WEEK' AND period_unit IS NULL")
        c.execute("UPDATE products SET period_unit = 'month', period_count = 1 WHERE code = 'UNL_MONTH' AND period_unit IS NULL")

        # Give every customer an unsubscribe token for email links
        for row in c.execute("SELECT id FROM customers WHERE unsubscribe_token IS NULL").fetchall():
            c.execute("UPDATE customers SET unsubscribe_token = ? WHERE id = ?", (secrets.token_urlsafe(16), row["id"]))

        # Demo customers only when explicitly asked for (never on the live system)
        if os.environ.get("SEED_DEMO_DATA") == "1" and c.execute("SELECT COUNT(*) FROM customers").fetchone()[0] == 0:
            c.executemany("""INSERT INTO customers (name, phone, email, visits, remaining_minutes, source, unsubscribe_token)
                             VALUES (?, ?, ?, ?, ?, 'staff', ?)""", [
                ("Demo Customer", "07700900001", "demo1@example.com", 3, 0, secrets.token_urlsafe(16)),
                ("Sample Person", "07700900002", "", 1, 0, secrets.token_urlsafe(16)),
            ])
            add_minutes(c, 1, 24, today(), add_months(today(), MINUTES_VALID_MONTHS), "demo")

        # First admin account, from environment variables (only if there are no staff yet)
        if c.execute("SELECT COUNT(*) FROM staff_users").fetchone()[0] == 0:
            admin_user = os.environ.get("ADMIN_USERNAME", "").strip()
            admin_pass = os.environ.get("ADMIN_PASSWORD", "")
            if admin_user and len(admin_pass) >= MIN_PASSWORD_LENGTH:
                c.execute("INSERT INTO staff_users (username, display_name, password_hash, role) VALUES (?, ?, ?, 'admin')",
                          (admin_user, admin_user, hash_secret(admin_pass)))
                print(f"Created admin account '{admin_user}'.")
            else:
                print("WARNING: no staff accounts exist. Set ADMIN_USERNAME and ADMIN_PASSWORD "
                      f"(at least {MIN_PASSWORD_LENGTH} characters) and restart.")

        c.execute("DELETE FROM staff_sessions WHERE expires_at < ?", (now_str(),))
        c.execute("DELETE FROM customer_sessions WHERE expires_at < ?", (now_str(),))
        load_shops(c)
        load_rules(c)


# ---------------------------------------------------------------------------
# Settings managers can change: salons and rules (prices live in the products table)
# ---------------------------------------------------------------------------
RULES = {  # key: (default, min, max, description)
    "max_owed_minutes": (30, 0, 120, "How far a customer can go into minus (minutes)"),
    "package_daily_minutes": (15, 1, 60, "Minutes a day on an unlimited package"),
    "minutes_valid_months": (12, 1, 60, "Months before bought minutes expire"),
    "max_session_minutes": (30, 5, 60, "Longest single session (minutes)"),
}


def load_shops(c):
    global SHOPS, ALL_SHOPS
    rows = c.execute("SELECT name, active FROM shops ORDER BY sort, id").fetchall()
    ALL_SHOPS = tuple(r["name"] for r in rows) or ALL_SHOPS
    SHOPS = tuple(r["name"] for r in rows if r["active"]) or SHOPS


def load_rules(c):
    global MAX_OWED_MINUTES, PACKAGE_DAILY_MINUTES, MINUTES_VALID_MONTHS, MAX_SESSION_MINUTES
    vals = {}
    for key, (default, lo, hi, _) in RULES.items():
        row = c.execute("SELECT value FROM app_settings WHERE key = ?", ("rule_" + key,)).fetchone()
        try:
            v = int(row[0]) if row else default
        except (TypeError, ValueError):
            v = default
        vals[key] = max(lo, min(hi, v))
    MAX_OWED_MINUTES = vals["max_owed_minutes"]
    PACKAGE_DAILY_MINUTES = vals["package_daily_minutes"]
    MINUTES_VALID_MONTHS = vals["minutes_valid_months"]
    MAX_SESSION_MINUTES = vals["max_session_minutes"]
    return vals


def package_end(start: date, product, qty: int = 1) -> date:
    """When an unlimited package bought on `start` ends."""
    unit = product["period_unit"] or ("month" if product["code"] == "UNL_MONTH" else "day")
    count = product["period_count"] or (1 if unit == "month" else 7)
    return add_months(start, count * qty) if unit == "month" else start + timedelta(days=count * qty)


def package_label(product) -> str:
    unit = product["period_unit"] or ("month" if product["code"] == "UNL_MONTH" else "day")
    count = product["period_count"] or (1 if unit == "month" else 7)
    if unit == "day" and count == 7:
        return "weekly"
    if unit == "month" and count == 1:
        return "monthly"
    if unit == "day" and count % 7 == 0:
        return f"{count // 7}-week"
    return f"{count}-{'month' if unit == 'month' else 'day'}"


def now_str():
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


MINUTES_VALID_MONTHS = 12
DEFAULT_BACKUP_EMAIL = "wkinsella1908@gmail.com"   # weekly backups are emailed here (changeable in Backups)


def get_setting(key, default=None):
    with db() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row and row["value"] is not None else default


def set_setting(key, value):
    with db() as conn:
        conn.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)", (key, value))


def smtp_connect(settings):
    """Open an SMTP connection using the saved email settings (SSL on 465, STARTTLS otherwise)."""
    port = settings["smtp_port"] or 587
    if port == 465:
        server = smtplib.SMTP_SSL(settings["smtp_host"], port, timeout=30)
    else:
        server = smtplib.SMTP(settings["smtp_host"], port, timeout=30)
        server.ehlo()
        if server.has_extn("starttls"):
            server.starttls()
            server.ehlo()
    password = os.environ.get("SMTP_PASSWORD") or settings["smtp_password"]
    if settings["smtp_user"]:
        server.login(settings["smtp_user"], password)
    return server
try:
    from zoneinfo import ZoneInfo
    _UK = ZoneInfo("Europe/London")
except Exception:          # tz database missing
    _UK = None


def today() -> date:
    """Today's date in the UK (the server itself runs on UTC)."""
    return datetime.now(_UK).date() if _UK else date.today()


def add_months(d: date, months: int) -> date:
    y, m = divmod(d.month - 1 + months, 12)
    year, month = d.year + y, m + 1
    for day in (d.day, 30, 29, 28):
        try:
            return date(year, month, day)
        except ValueError:
            continue


MAX_OWED_MINUTES = 30   # customers can go up to 30 minutes into minus; it comes off their next purchase


def recalc_minutes(c, customer_id):
    """Balance = minutes in date lots minus any minutes owed (can be negative, down to -30)."""
    c.execute("""UPDATE customers SET remaining_minutes =
                   (SELECT COALESCE(SUM(minutes_left), 0) FROM minute_batches WHERE customer_id = ? AND minutes_left > 0)
                   - COALESCE(owed_minutes, 0)
                 WHERE id = ?""", (customer_id, customer_id))


def lot_minutes(c, customer_id) -> int:
    return c.execute("SELECT COALESCE(SUM(minutes_left), 0) FROM minute_batches WHERE customer_id = ? AND minutes_left > 0",
                     (customer_id,)).fetchone()[0]


def owed_minutes(c, customer_id) -> int:
    row = c.execute("SELECT COALESCE(owed_minutes, 0) FROM customers WHERE id = ?", (customer_id,)).fetchone()
    return row[0] if row else 0


def add_minutes(c, customer_id, minutes, bought_on: date, expires_on: date, source, order_id=None):
    """Add a lot of minutes. Anything owed (minus balance) is paid back from it first. Returns minutes paid back."""
    owed = owed_minutes(c, customer_id)
    pay_back = min(owed, minutes)
    c.execute("""INSERT INTO minute_batches (customer_id, minutes_added, minutes_left, bought_on, expires_on, source, order_id, paid_owed)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
              (customer_id, minutes, minutes - pay_back, bought_on.isoformat(), expires_on.isoformat(), source, order_id, pay_back))
    if pay_back:
        c.execute("UPDATE customers SET owed_minutes = owed_minutes - ? WHERE id = ?", (pay_back, customer_id))
    recalc_minutes(c, customer_id)
    return pay_back


def minutes_available(c, customer_id, allow_minus=True) -> int:
    """How many minutes can be used now: the balance plus what's left of the 30-minute minus allowance."""
    lots = lot_minutes(c, customer_id)
    if not allow_minus:
        return max(0, lots - owed_minutes(c, customer_id))
    return lots + MAX_OWED_MINUTES - owed_minutes(c, customer_id)


def not_enough_minutes(name, balance, available, allow_minus=True):
    if allow_minus:
        return HTTPException(400, f"Not enough minutes - {name} has {balance} min and can only go to -{MAX_OWED_MINUTES}. "
                                  f"The most they can use now is {max(0, available)} min - add courses first")
    return HTTPException(400, f"Not enough minutes - {name} has {max(0, balance)} min (customers with an unlimited package "
                              f"can't go into minus)")


def minus_note(c, customer_id, name) -> str:
    bal = c.execute("SELECT remaining_minutes FROM customers WHERE id = ?", (customer_id,)).fetchone()[0] or 0
    return f" - {name} is now on {bal} min (owes {-bal}, taken off their next purchase)" if bal < 0 else ""


def take_minutes(c, customer_id, minutes, allow_minus=False):
    """Use minutes, soonest-expiring first. With allow_minus, any shortfall is added to what they owe.
    Returns how many were taken from their lots."""
    need = minutes
    for b in c.execute("""SELECT id, minutes_left FROM minute_batches WHERE customer_id = ? AND minutes_left > 0
                          AND expires_on > ? ORDER BY expires_on, id""", (customer_id, today().isoformat())).fetchall():
        if need <= 0:
            break
        use = min(need, b["minutes_left"])
        c.execute("UPDATE minute_batches SET minutes_left = minutes_left - ? WHERE id = ?", (use, b["id"]))
        need -= use
    if need > 0 and allow_minus:
        c.execute("UPDATE customers SET owed_minutes = COALESCE(owed_minutes, 0) + ? WHERE id = ?", (need, customer_id))
    recalc_minutes(c, customer_id)
    return minutes - need


def expire_due(c, customer_id=None):
    """Expire any minutes whose 12 months are up. Returns the number of minutes expired."""
    sql = "SELECT id, customer_id, minutes_left FROM minute_batches WHERE minutes_left > 0 AND expires_on <= ?"
    args = [today().isoformat()]
    if customer_id is not None:
        sql += " AND customer_id = ?"
        args.append(customer_id)
    rows = c.execute(sql, args).fetchall()
    touched = {}
    for b in rows:
        c.execute("""UPDATE minute_batches SET expired_minutes = minutes_left, minutes_left = 0, expired_at = ?
                     WHERE id = ?""", (now_str(), b["id"]))
        touched[b["customer_id"]] = touched.get(b["customer_id"], 0) + b["minutes_left"]
    for cid, mins in touched.items():
        recalc_minutes(c, cid)
        c.execute("INSERT INTO audit_log (username, action, detail, ip) VALUES (NULL, 'minutes_expired', ?, 'system')",
                  (f"customer #{cid}: {mins} min",))
    return sum(touched.values())


PACKAGE_DAILY_MINUTES = 15


def package_status(c, customer_id):
    """Unlimited weekly/monthly package: active until its expiry date, up to 15 minutes a day."""
    row = c.execute("SELECT package_type, package_expires FROM customers WHERE id = ?", (customer_id,)).fetchone()
    t = today().isoformat()
    active = bool(row and row["package_type"] and row["package_expires"] and row["package_expires"] > t)
    used = 0
    if active:
        used = c.execute("SELECT COALESCE(SUM(minutes), 0) FROM package_uses WHERE customer_id = ? AND used_on = ?",
                         (customer_id, t)).fetchone()[0]
    return {"package_active": active,
            "package_type": row["package_type"] if active else None,
            "package_expires": row["package_expires"] if active else None,
            "package_used_today": used if active else 0,
            "package_left_today": max(0, PACKAGE_DAILY_MINUTES - used) if active else 0}


def check_age_before_session(c, customer, id_type=None, who=""):
    """By law under-18s must not use a sunbed. Before a customer's first session a member of
    staff confirms they've seen photo ID showing 18+ (recorded once, with their name)."""
    if customer["dob"]:
        try:
            if age_on(date.fromisoformat(str(customer["dob"])[:10]), date.today()) < 18:
                raise HTTPException(400, f"{customer['name']}'s date of birth shows they're under 18 - by law they can't use a sunbed")
        except ValueError:
            pass
    if customer["id_checked_at"]:
        return None
    if not id_type:
        raise HTTPException(409, {"code": "id_check_needed",
                                  "message": f"First session for {customer['name']} - check their photo ID shows they're 18 or over",
                                  "customer_id": customer["id"], "name": customer["name"], "dob": customer["dob"]})
    id_type = id_type if id_type in ID_TYPES else "Other"
    c.execute("UPDATE customers SET id_checked_at = ?, id_checked_by = ?, id_type = ? WHERE id = ?",
              (now_str(), who or "staff", id_type, customer["id"]))
    return id_type


def start_session(c, customer_id, room_id, minutes, use_package=None, who="", id_type=None):
    """Start a customer on a free bed, paid from their unlimited package (15 min a day) or their minutes."""
    if minutes < 1 or minutes > MAX_SESSION_MINUTES:
        raise HTTPException(400, "Minutes must be between 1 and 30")
    expire_due(c, customer_id)
    customer = c.execute("SELECT * FROM customers WHERE id = ?", (customer_id,)).fetchone()
    if not customer:
        raise HTTPException(404, "Customer not found")
    room = c.execute("SELECT * FROM rooms WHERE id = ?", (room_id,)).fetchone()
    if not room or room["status"] != "available":
        raise HTTPException(400, "That bed isn't free")
    check_age_before_session(c, customer, id_type, who)
    pkg = package_status(c, customer_id)
    if use_package is None:
        use_package = pkg["package_active"] and pkg["package_left_today"] > 0
    if use_package:
        if not pkg["package_active"]:
            raise HTTPException(400, f"{customer['name']} doesn't have an unlimited package running")
        if minutes > pkg["package_left_today"]:
            raise HTTPException(400, f"Unlimited package: {PACKAGE_DAILY_MINUTES} min a day. "
                                     f"{customer['name']} has {pkg['package_left_today']} min left today")
        c.execute("INSERT INTO package_uses (customer_id, used_on, minutes, room_name) VALUES (?, ?, ?, ?)",
                  (customer_id, today().isoformat(), minutes, room["name"]))
        paid = "package"
    else:
        allow_minus = not pkg["package_active"]   # package holders stick to 15 min a day + any minutes they've bought
        available = minutes_available(c, customer_id, allow_minus)
        if minutes > available:
            raise not_enough_minutes(customer["name"], customer["remaining_minutes"] or 0, available, allow_minus)
        take_minutes(c, customer_id, minutes, allow_minus=allow_minus)
        paid = "minutes"
    c.execute("UPDATE customers SET visits = visits + 1 WHERE id = ?", (customer_id,))
    c.execute("""UPDATE rooms SET status = 'occupied', customer_name = ?, customer_id = ?, prepaid = 1, paid_with = ?,
                        remaining_minutes = ?, started_at = CURRENT_TIMESTAMP WHERE id = ?""",
              (customer["name"], customer_id, paid, minutes, room_id))
    c.execute("DELETE FROM waitlist WHERE customer_id = ?", (customer_id,))
    return customer, room, paid


def next_expiry(c, customer_id):
    row = c.execute("""SELECT expires_on, SUM(minutes_left) AS mins FROM minute_batches
                       WHERE customer_id = ? AND minutes_left > 0 GROUP BY expires_on ORDER BY expires_on LIMIT 1""",
                    (customer_id,)).fetchone()
    return (row["mins"], row["expires_on"]) if row else (0, None)


def client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def audit(request: Request, action: str, detail: str = ""):
    user = getattr(request.state, "user", None)
    with db() as conn:
        conn.execute("INSERT INTO audit_log (username, action, detail, ip) VALUES (?, ?, ?, ?)",
                     (user["username"] if user else None, action, detail[:500], client_ip(request)))


def staff_name(request: Request) -> str:
    user = getattr(request.state, "user", None)
    return (user["display_name"] or user["username"]) if user else ""


def shop_from_room(name: str) -> str:
    for s in sorted(ALL_SHOPS, key=len, reverse=True):
        if (name or "").startswith(s):
            return s
    return "Unknown"


def normalise_phone(phone: str) -> str:
    p = re.sub(r"[^\d+]", "", phone or "")
    if p.startswith("+44"):
        p = "0" + p[3:]
    elif p.startswith("44") and len(p) == 12:
        p = "0" + p[2:]
    return p


def valid_uk_mobile(phone: str) -> bool:
    return bool(re.fullmatch(r"07\d{9}", phone))


def valid_email(email: str) -> bool:
    return bool(re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email)) and len(email) <= 200


def age_on(dob: date, today: date) -> int:
    return today.year - dob.year - ((today.month, today.day) < (dob.month, dob.day))


def check_pin(pin: str):
    if not re.fullmatch(r"\d{4,6}", pin or ""):
        raise HTTPException(400, "PIN must be 4 to 6 digits")
    if len(set(pin)) == 1 or pin in ("1234", "12345", "123456", "4321", "2580", "1212", "0123"):
        raise HTTPException(400, "That PIN is too easy to guess - please choose another")


def check_password(pw: str):
    if len(pw or "") < MIN_PASSWORD_LENGTH:
        raise HTTPException(400, f"Password must be at least {MIN_PASSWORD_LENGTH} characters")


CUSTOMER_FIELDS = """id, name, phone, email, orders, visits, avg_spend, remaining_minutes, id_type,
    created_at, postcode, shop, customer_number, package_type, package_expires, dob, skin_type,
    declaration_at, marketing_email, marketing_sms, consent_updated_at, source, id_checked_at,
    id_checked_by, auto_approved_at, auto_approved_by, (pin_hash IS NOT NULL) AS has_pin, COALESCE(owed_minutes, 0) AS owed_minutes"""


def next_customer_number(c) -> int:
    return c.execute("SELECT COALESCE(MAX(customer_number), 0) + 1 FROM customers").fetchone()[0]


init_db()


# ---------------------------------------------------------------------------
# Access control middleware - every /api route is closed unless listed here
# ---------------------------------------------------------------------------
PUBLIC_PATHS = {
    "/login", "/customer", "/robots.txt", "/healthz", "/unsubscribe", "/favicon.ico", "/manifest.webmanifest", "/customer.webmanifest",
    "/api/auth/login", "/api/auth/status", "/api/public/salons",
    "/api/public/register",
    "/api/customer/login", "/api/customer/logout", "/api/customer/me", "/api/customer/my-history",
}
PUBLIC_PREFIXES = ("/static/",)
ADMIN_PREFIXES = ("/api/email/", "/api/sms/", "/api/import/", "/api/export/", "/api/staff", "/api/audit", "/api/offers",
                  "/api/backups", "/api/wages", "/api/settings")
UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    "X-Robots-Tag": "noindex, nofollow",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
        "connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    ),
}


def load_staff_user(request: Request):
    token = request.cookies.get(STAFF_COOKIE)
    if not token:
        return None
    with db() as conn:
        row = conn.execute("""SELECT u.id, u.username, u.display_name, u.role, u.active, s.expires_at
                              FROM staff_sessions s JOIN staff_users u ON u.id = s.user_id
                              WHERE s.token_hash = ?""", (token_hash(token),)).fetchone()
    if not row or not row["active"] or row["expires_at"] < now_str():
        return None
    return dict(row)


@app.middleware("http")
async def access_control(request: Request, call_next):
    path = request.url.path
    request.state.user = None
    is_api = path.startswith("/api/")
    public = path in PUBLIC_PATHS or path.startswith(PUBLIC_PREFIXES)

    # Cross-site request protection: browsers won't add this header to a
    # cross-site request without permission (and we never grant it).
    if is_api and request.method in UNSAFE_METHODS and request.headers.get("x-requested-with") != "fetch":
        resp = JSONResponse({"detail": "Request blocked"}, status_code=403)
    else:
        user = None if public and path != "/api/auth/status" else load_staff_user(request)
        request.state.user = user
        if not public and user is None:
            if is_api:
                resp = JSONResponse({"detail": "Please sign in"}, status_code=401)
            else:
                resp = RedirectResponse("/login", status_code=303)
        elif not public and user["role"] != "admin" and (
                path.startswith(ADMIN_PREFIXES)
                or (request.method == "DELETE" and path.startswith("/api/customers/"))):
            resp = JSONResponse({"detail": "Only a manager (admin) can do that"}, status_code=403)
        else:
            resp = await call_next(request)

    for k, v in SECURITY_HEADERS.items():
        resp.headers[k] = v
    if request.url.scheme == "https":
        resp.headers["Strict-Transport-Security"] = "max-age=31536000"
    if is_api or path in ("/", "/login", "/customer"):
        resp.headers["Cache-Control"] = "no-store"
    elif path.startswith(("/static/js/", "/static/css/")):
        # always check for a newer version so staff never see an out-of-date screen after an update
        resp.headers["Cache-Control"] = "no-cache"
    return resp


def set_cookie(request: Request, response, name: str, value: str, max_age: int, same_site: str = "strict"):
    response.set_cookie(name, value, max_age=max_age, httponly=True, samesite=same_site,
                        secure=request.url.scheme == "https", path="/")


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------
class StaffLogin(BaseModel):
    username: str
    password: str


class PasswordChange(BaseModel):
    current_password: str
    new_password: str


class StaffCreate(BaseModel):
    username: str
    display_name: str = ""
    password: str
    role: str = "staff"


class StaffPassword(BaseModel):
    password: str


class StaffActive(BaseModel):
    active: bool


class CustomerCreate(BaseModel):
    name: str
    phone: str
    email: Optional[str] = ""
    postcode: Optional[str] = ""
    shop: Optional[str] = None
    dob: Optional[str] = None
    skin_type: Optional[str] = None
    marketing_email: Optional[bool] = None
    marketing_sms: Optional[bool] = None
    id_checked: Optional[bool] = None    # photo ID checked in store when the customer was created
    id_type: Optional[str] = None


class IdCheck(BaseModel):
    id_type: Optional[str] = None


class ExistingMinutes(BaseModel):
    minutes: int
    bought_on: Optional[str] = None


class PublicRegister(BaseModel):
    name: str
    phone: str
    email: Optional[str] = ""
    postcode: str
    dob: str
    shop: str
    skin_type: str
    declaration: bool
    terms: bool
    marketing_email: bool = False
    marketing_sms: bool = False
    pin: str
    website: Optional[str] = ""   # hidden field - only bots fill it in
    device_key: Optional[str] = ""  # set when signing up on the salon PC / iPad


class CustomerLogin(BaseModel):
    phone: str
    pin: str


class SetPin(BaseModel):
    pin: str


class OrderItem(BaseModel):
    id: int
    name: str
    price: float
    qty: int


class OrderCreate(BaseModel):
    customer_id: int
    items: List[OrderItem]
    discount: int = 0
    payment_method: str
    total: float = 0
    shop: Optional[str] = None


class AssignRoom(BaseModel):
    queue_id: int
    room_id: int
    id_type: Optional[str] = None


class UseMinutes(BaseModel):
    customer_id: int
    minutes: int
    room_id: int
    use_package: Optional[bool] = None   # None = use the package if one is running and has time left today
    id_type: Optional[str] = None        # first session: the photo ID staff have just seen


class WaitlistStart(BaseModel):
    room_id: Optional[int] = None
    id_type: Optional[str] = None


class OfferActive(BaseModel):
    active: bool


class WaitlistAdd(BaseModel):
    room_id: Optional[int] = None      # None = next free bed at `shop`
    shop: Optional[str] = None
    customer_name: str
    customer_id: Optional[int] = None
    minutes: Optional[int] = None      # session length, so Start is one press when the bed is free
    use_package: Optional[bool] = None


class EmailSettings(BaseModel):
    smtp_host: str
    smtp_port: int = 587
    smtp_user: str
    smtp_password: str = ""
    from_email: str
    from_name: str = "The Tanning Co. Coventry"


class CampaignEmail(BaseModel):
    subject: str
    body: str
    customer_ids: Optional[List[int]] = None


class CampaignSMS(BaseModel):
    message: str
    customer_ids: Optional[List[int]] = None


class SMSSettings(BaseModel):
    account_sid: str
    auth_token: str = ""
    from_number: str


# ---------------------------------------------------------------------------
# Staff sign-in
# ---------------------------------------------------------------------------
@app.post("/api/auth/login")
def staff_login(data: StaffLogin, request: Request):
    username = data.username.strip().lower()
    ip = client_ip(request)
    key = f"{ip}|{username}"
    wait = staff_login_limiter.is_locked(key) or staff_login_ip_limiter.is_locked(ip)
    if wait:
        raise HTTPException(429, f"Too many attempts. Try again in {max(1, wait // 60)} minute(s).")

    with db() as conn:
        user = conn.execute("SELECT * FROM staff_users WHERE username = ?", (username,)).fetchone()
    ok = user is not None and user["active"] and verify_secret(data.password, user["password_hash"])
    if not ok:
        if user is None:
            verify_secret(data.password, hash_secret("timing-equaliser"))
        staff_login_limiter.fail(key)
        staff_login_ip_limiter.fail(ip)
        with db() as conn:
            conn.execute("INSERT INTO audit_log (username, action, detail, ip) VALUES (?, 'login_failed', '', ?)", (username, ip))
        raise HTTPException(401, "Wrong username or password")

    with db() as conn:
        staff_login_limiter.reset(key)
        token = new_token()
        expires = (datetime.now(timezone.utc) + timedelta(hours=STAFF_SESSION_HOURS)).strftime("%Y-%m-%d %H:%M:%S")
        conn.execute("INSERT INTO staff_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
                     (token_hash(token), user["id"], expires))
        conn.execute("UPDATE staff_users SET last_login_at = ? WHERE id = ?", (now_str(), user["id"]))
        conn.execute("INSERT INTO audit_log (username, action, detail, ip) VALUES (?, 'login', '', ?)", (user["username"], ip))

    resp = JSONResponse({"ok": True})
    set_cookie(request, resp, STAFF_COOKIE, token, STAFF_SESSION_HOURS * 3600)
    return resp


@app.get("/api/auth/status")
def auth_status(request: Request):
    with db() as conn:
        has_staff = conn.execute("SELECT COUNT(*) FROM staff_users").fetchone()[0] > 0
    return {"signed_in": request.state.user is not None, "setup_needed": not has_staff}


@app.post("/api/auth/logout")
def staff_logout(request: Request):
    token = request.cookies.get(STAFF_COOKIE)
    if token:
        with db() as conn:
            conn.execute("DELETE FROM staff_sessions WHERE token_hash = ?", (token_hash(token),))
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(STAFF_COOKIE, path="/")
    return resp


@app.get("/api/auth/me")
def staff_me(request: Request):
    u = request.state.user
    return {"username": u["username"], "display_name": u["display_name"] or u["username"], "role": u["role"]}


@app.post("/api/auth/password")
def change_own_password(data: PasswordChange, request: Request):
    check_password(data.new_password)
    uid = request.state.user["id"]
    with db() as conn:
        row = conn.execute("SELECT password_hash FROM staff_users WHERE id = ?", (uid,)).fetchone()
        if not verify_secret(data.current_password, row["password_hash"]):
            raise HTTPException(400, "Current password is wrong")
        conn.execute("UPDATE staff_users SET password_hash = ? WHERE id = ?", (hash_secret(data.new_password), uid))
        # Sign out other devices
        current = token_hash(request.cookies.get(STAFF_COOKIE, ""))
        conn.execute("DELETE FROM staff_sessions WHERE user_id = ? AND token_hash != ?", (uid, current))
    audit(request, "password_changed")
    return {"ok": True}


# ---------------------------------------------------------------------------
# Staff accounts (admin only)
# ---------------------------------------------------------------------------
@app.get("/api/staff")
def list_staff():
    with db() as conn:
        rows = conn.execute("""SELECT id, username, display_name, role, active, created_at, last_login_at
                               FROM staff_users ORDER BY active DESC, username""").fetchall()
    return [dict(r) for r in rows]


@app.post("/api/staff")
def create_staff(data: StaffCreate, request: Request):
    username = data.username.strip().lower()
    if not re.fullmatch(r"[a-z0-9._-]{3,30}", username):
        raise HTTPException(400, "Username: 3-30 letters, numbers, dots, dashes or underscores")
    if data.role not in ("staff", "admin"):
        raise HTTPException(400, "Role must be staff or admin")
    check_password(data.password)
    try:
        with db() as conn:
            conn.execute("INSERT INTO staff_users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)",
                         (username, data.display_name.strip()[:60] or username, hash_secret(data.password), data.role))
    except sqlite3.IntegrityError:
        raise HTTPException(400, "That username is already taken")
    audit(request, "staff_created", f"{username} ({data.role})")
    return {"ok": True}


@app.post("/api/staff/{staff_id}/password")
def reset_staff_password(staff_id: int, data: StaffPassword, request: Request):
    check_password(data.password)
    with db() as conn:
        row = conn.execute("SELECT username FROM staff_users WHERE id = ?", (staff_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Not found")
        conn.execute("UPDATE staff_users SET password_hash = ? WHERE id = ?", (hash_secret(data.password), staff_id))
        conn.execute("DELETE FROM staff_sessions WHERE user_id = ?", (staff_id,))
    audit(request, "staff_password_reset", row["username"])
    return {"ok": True}


@app.post("/api/staff/{staff_id}/active")
def set_staff_active(staff_id: int, data: StaffActive, request: Request):
    if staff_id == request.state.user["id"] and not data.active:
        raise HTTPException(400, "You can't switch off your own account")
    with db() as conn:
        row = conn.execute("SELECT username, role FROM staff_users WHERE id = ?", (staff_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Not found")
        conn.execute("UPDATE staff_users SET active = ? WHERE id = ?", (1 if data.active else 0, staff_id))
        if not data.active:
            conn.execute("DELETE FROM staff_sessions WHERE user_id = ?", (staff_id,))
    audit(request, "staff_enabled" if data.active else "staff_disabled", row["username"])
    return {"ok": True}


@app.get("/api/audit")
def audit_log(limit: int = 200):
    with db() as conn:
        rows = conn.execute("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", (min(max(limit, 1), 1000),)).fetchall()
    return [dict(r) for r in rows]


# ---------------------------------------------------------------------------
# Rooms, customers, orders (staff)
# ---------------------------------------------------------------------------
@app.get("/api/rooms")
def get_rooms():
    with db() as conn:
        rooms = conn.execute("""SELECT r.id, r.name, r.type, r.status, r.customer_name, r.customer_id, r.remaining_minutes,
                                       r.started_at, r.shop
                                FROM rooms r LEFT JOIN shops s ON s.name = r.shop
                                WHERE r.active = 1 AND COALESCE(s.active, 1) = 1
                                ORDER BY COALESCE(s.sort, 0), r.sort, r.id""").fetchall()
    out = []
    for r in rooms:
        d = dict(r)
        d["shop"] = d["shop"] or shop_from_room(d["name"])
        out.append(d)
    return out


UK_POSTCODE_RE = re.compile(r"\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b", re.I)
PHONE_RUN_RE = re.compile(r"\+?\d[\d\s\-()]{3,}\d")


def customer_search_terms(q: str) -> list:
    """Split a search into terms. A full postcode ("CV2 3NQ") or a phone number typed with
    spaces ("07700 900 213", "+44 7700 900213") stays as one term, so staff can type a
    postcode and/or phone number (and/or a name) in any order."""
    terms = []

    def take_postcode(m):
        terms.append(("postcode", (m.group(1) + m.group(2)).upper()))
        return " "

    def take_phone(m):
        digits = normalise_phone(m.group(0))
        if len(digits) < 5:
            return m.group(0)
        terms.append(("phone", digits))
        return " "

    q = UK_POSTCODE_RE.sub(take_postcode, q)
    q = PHONE_RUN_RE.sub(take_phone, q)
    terms += [("word", w) for w in q.split() if w.strip("#")]
    return terms


@app.get("/api/customers")
def search_customers(q: str = ""):
    """Find customers by name, phone number, postcode, email or customer number.
    Every term typed has to match, e.g. "CV2 3NQ 07700" or "Freya CV5"."""
    with db() as conn:
        expire_due(conn)
        q = q.strip()[:120]
        if q:
            pc = "REPLACE(UPPER(COALESCE(postcode, '')), ' ', '')"
            ph = "REPLACE(COALESCE(phone, ''), ' ', '')"
            where, args = [], []
            for kind, t in customer_search_terms(q):
                if kind == "postcode":
                    where.append(f"{pc} = ?"); args.append(t)
                elif kind == "phone":
                    where.append(f"({ph} LIKE ? OR CAST(customer_number AS TEXT) = ?)"); args += [f"%{t}%", t]
                else:
                    t = t.lstrip("#")
                    like = f"%{t}%"
                    digits = re.sub(r"\D", "", t)
                    part = ["name LIKE ?", "email LIKE ?", f"{pc} LIKE ?"]
                    part_args = [like, like, "%" + t.upper().replace(" ", "") + "%"]
                    if digits and digits == t:
                        part += [f"{ph} LIKE ?", "CAST(customer_number AS TEXT) = ?"]
                        part_args += [f"%{digits}%", digits]
                    where.append("(" + " OR ".join(part) + ")"); args += part_args
            if not where:
                return []
            # Exact postcode / phone / customer number matches first, then by name
            rows = conn.execute(f"""SELECT {CUSTOMER_FIELDS} FROM customers
                                    WHERE {" AND ".join(where)}
                                    ORDER BY CASE WHEN {pc} = ? OR {ph} = ? OR CAST(customer_number AS TEXT) = ? THEN 0 ELSE 1 END,
                                             name LIMIT 50""",
                                args + [q.upper().replace(" ", ""), normalise_phone(q), q.lstrip("#")]).fetchall()
        else:
            rows = conn.execute(f"SELECT {CUSTOMER_FIELDS} FROM customers ORDER BY id DESC LIMIT 50").fetchall()
    return [dict(r) for r in rows]


@app.get("/api/customers/recent-signups")
def recent_signups():
    """Customers who signed themselves up and haven't had ID checked yet."""
    with db() as conn:
        rows = conn.execute(f"""SELECT {CUSTOMER_FIELDS} FROM customers
                                WHERE source = 'self' AND id_checked_at IS NULL AND auto_approved_at IS NULL
                                ORDER BY id DESC LIMIT 20""").fetchall()
    return [dict(r) for r in rows]


@app.get("/api/customers/{customer_id}")
def get_customer(customer_id: int):
    with db() as conn:
        expire_due(conn, customer_id)
        row = conn.execute(f"SELECT {CUSTOMER_FIELDS} FROM customers WHERE id = ?", (customer_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Customer not found")
        d = dict(row)
        d["next_expiry_minutes"], d["next_expiry_on"] = next_expiry(conn, customer_id)
        d.update(package_status(conn, customer_id))
        d["existing_minutes_added"] = existing_minutes_added(conn, customer_id)
        d["max_owed_minutes"] = MAX_OWED_MINUTES
        d["minutes_available"] = minutes_available(conn, customer_id, not d["package_active"])
    return d


def existing_minutes_added(conn, customer_id: int) -> bool:
    """True once existing minutes have been carried over for this customer."""
    return conn.execute("SELECT 1 FROM orders WHERE customer_id = ? AND payment_method = 'Existing minutes' LIMIT 1",
                        (customer_id,)).fetchone() is not None


@app.get("/api/customer/{customer_id}/minutes")
def customer_minute_batches(customer_id: int):
    """Minutes by purchase, with what's left and when it expires."""
    with db() as conn:
        rows = conn.execute("""SELECT id, minutes_added, minutes_left, bought_on, expires_on, source, expired_minutes,
                                      COALESCE(paid_owed, 0) AS paid_owed
                               FROM minute_batches WHERE customer_id = ? ORDER BY (minutes_left > 0) DESC, expires_on, id
                               LIMIT 40""", (customer_id,)).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/customers/{customer_id}/existing-minutes")
def add_existing_minutes(customer_id: int, data: ExistingMinutes, request: Request):
    """Add minutes a customer already has (e.g. from the old system or a paper card). No charge."""
    if data.minutes < 1 or data.minutes > 5000:
        raise HTTPException(400, "Enter between 1 and 5000 minutes")
    t = today()
    try:
        bought = date.fromisoformat(data.bought_on) if data.bought_on else t
    except ValueError:
        raise HTTPException(400, "The date bought isn't a valid date")
    if bought > t:
        raise HTTPException(400, "The date bought can't be in the future")
    expires = add_months(bought, MINUTES_VALID_MONTHS)
    if expires <= t:
        raise HTTPException(400, f"Minutes bought on {bought.strftime('%d/%m/%Y')} have already expired (12 months)")
    is_manager = request.state.user["role"] == "admin"
    with db() as conn:
        c = conn.cursor()
        c.execute("BEGIN IMMEDIATE")
        cust = c.execute("SELECT name FROM customers WHERE id = ?", (customer_id,)).fetchone()
        if not cust:
            raise HTTPException(404, "Customer not found")
        if not is_manager and existing_minutes_added(c, customer_id):
            raise HTTPException(403, "Existing minutes have already been carried over for this customer. Ask a manager to add more.")
        items = f"Existing minutes: {data.minutes} min (bought {bought.strftime('%d/%m/%Y')})"
        c.execute("""INSERT INTO orders (customer_id, total, discount, payment_method, items, shop, staff)
                     VALUES (?, 0, 0, 'Existing minutes', ?, NULL, ?)""", (customer_id, items, staff_name(request)))
        oid = c.lastrowid
        c.execute("UPDATE orders SET expires_on = ? WHERE id = ?", (expires.isoformat(), oid))
        paid_back = add_minutes(c, customer_id, data.minutes, bought, expires, "existing", oid)
    audit(request, "existing_minutes_added", f"#{customer_id} {cust['name']}: {data.minutes} min, bought {bought}, expires {expires}"
                                             + (f", {paid_back} owed min paid back" if paid_back else ""))
    return {"ok": True, "expires_on": expires.isoformat(),
            "message": f"{data.minutes} existing minutes added to {cust['name']} (expire {expires.strftime('%d/%m/%Y')})"
                       + (f" - {paid_back} min they owed taken off" if paid_back else "")}


def validate_customer_fields(data: CustomerCreate):
    name = data.name.strip()
    phone = normalise_phone(data.phone)
    if not name or len(name) > 80:
        raise HTTPException(400, "Please enter a name (up to 80 characters)")
    if not phone or len(phone) < 10 or len(phone) > 15:
        raise HTTPException(400, "Please enter a valid phone number")
    email = (data.email or "").strip()
    if email and not valid_email(email):
        raise HTTPException(400, "That email address doesn't look right")
    shop = data.shop if data.shop in SHOPS else None
    skin = data.skin_type if data.skin_type in SKIN_TYPES else None
    dob = None
    if data.dob:
        try:
            d = date.fromisoformat(data.dob)
        except ValueError:
            raise HTTPException(400, "Date of birth is not a valid date")
        if age_on(d, today()) < 18:
            raise HTTPException(400, "This customer is under 18 - by law they can't use a sunbed")
        dob = d.isoformat()
    return name, phone, email, (data.postcode or "").strip().upper()[:10], shop, skin, dob


def bool_or_none(v):
    return None if v is None else (1 if v else 0)


@app.post("/api/customers")
def create_customer(data: CustomerCreate, request: Request):
    name, phone, email, postcode, shop, skin, dob = validate_customer_fields(data)
    id_type = None
    if data.id_checked:
        if not dob:
            raise HTTPException(400, "Enter the date of birth shown on the ID")
        id_type = data.id_type if data.id_type in ID_TYPES else "Other"
    try:
        with db() as conn:
            c = conn.cursor()
            c.execute("""INSERT INTO customers (name, phone, email, postcode, shop, customer_number, skin_type, dob,
                                                 marketing_email, marketing_sms, consent_updated_at, source, unsubscribe_token,
                                                 id_checked_at, id_checked_by, id_type)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staff', ?, ?, ?, ?)""",
                      (name, phone, email, postcode, shop, next_customer_number(c), skin, dob,
                       bool_or_none(data.marketing_email), bool_or_none(data.marketing_sms),
                       now_str() if data.marketing_email is not None or data.marketing_sms is not None else None,
                       secrets.token_urlsafe(16),
                       now_str() if data.id_checked else None, staff_name(request) if data.id_checked else None, id_type))
            new_id = c.lastrowid
    except sqlite3.IntegrityError:
        raise HTTPException(400, "A customer with that phone number already exists")
    audit(request, "customer_created", f"#{new_id} {name}" + (f" - ID checked in store ({id_type})" if data.id_checked else ""))
    return {"id": new_id, "message": "Customer created"}


@app.put("/api/customers/{customer_id}")
def update_customer(customer_id: int, data: CustomerCreate, request: Request):
    name, phone, email, postcode, shop, skin, dob = validate_customer_fields(data)
    try:
        with db() as conn:
            old = conn.execute("SELECT marketing_email, marketing_sms FROM customers WHERE id = ?", (customer_id,)).fetchone()
            if not old:
                raise HTTPException(404, "Customer not found")
            me, ms = bool_or_none(data.marketing_email), bool_or_none(data.marketing_sms)
            consent_changed = (me, ms) != (old["marketing_email"], old["marketing_sms"])
            conn.execute("""UPDATE customers SET name = ?, phone = ?, email = ?, postcode = ?, shop = ?,
                                   skin_type = ?, dob = ?, marketing_email = ?, marketing_sms = ?,
                                   consent_updated_at = CASE WHEN ? THEN ? ELSE consent_updated_at END
                            WHERE id = ?""",
                         (name, phone, email, postcode, shop, skin, dob, me, ms,
                          1 if consent_changed else 0, now_str(), customer_id))
    except sqlite3.IntegrityError:
        raise HTTPException(400, "Another customer already has that phone number")
    audit(request, "customer_updated", f"#{customer_id} {name}")
    return {"message": "Customer updated"}


@app.delete("/api/customers/{customer_id}")
def delete_customer(customer_id: int, request: Request):
    with db() as conn:
        row = conn.execute("SELECT name FROM customers WHERE id = ?", (customer_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Customer not found")
        conn.execute("DELETE FROM customers WHERE id = ?", (customer_id,))
        conn.execute("DELETE FROM customer_sessions WHERE customer_id = ?", (customer_id,))
        conn.execute("DELETE FROM minute_batches WHERE customer_id = ?", (customer_id,))
    audit(request, "customer_deleted", f"#{customer_id} {row['name']}")
    return {"message": "Customer deleted"}


@app.post("/api/customers/{customer_id}/pin")
def set_customer_pin(customer_id: int, data: SetPin, request: Request):
    check_pin(data.pin)
    with db() as conn:
        c = conn.execute("UPDATE customers SET pin_hash = ? WHERE id = ?", (hash_secret(data.pin), customer_id))
        if c.rowcount == 0:
            raise HTTPException(404, "Customer not found")
        conn.execute("DELETE FROM customer_sessions WHERE customer_id = ?", (customer_id,))
    audit(request, "customer_pin_set", f"#{customer_id}")
    return {"ok": True}


@app.post("/api/customers/{customer_id}/id-check")
def mark_id_checked(customer_id: int, data: IdCheck, request: Request):
    id_type = data.id_type if data.id_type in ID_TYPES else "Other"
    with db() as conn:
        c = conn.execute("UPDATE customers SET id_checked_at = ?, id_checked_by = ?, id_type = ? WHERE id = ?",
                         (now_str(), staff_name(request), id_type, customer_id))
        if c.rowcount == 0:
            raise HTTPException(404, "Customer not found")
    audit(request, "customer_id_checked", f"#{customer_id} ({id_type})")
    return {"ok": True}


@app.get("/api/products")
def get_products():
    """Products staff can sell: everything except special offers that are switched off."""
    with db() as conn:
        rows = conn.execute("""SELECT id, code, name, price, category, minutes, note, period_unit, period_count
                               FROM products WHERE active = 1 AND archived = 0 ORDER BY sort, id""").fetchall()
    return [dict(p) for p in rows]


@app.get("/api/offers")
def list_offers():
    with db() as conn:
        rows = conn.execute("SELECT id, code, name, price, minutes, note, active FROM products WHERE category = 'offer' AND archived = 0 ORDER BY sort, id").fetchall()
    return [dict(r) for r in rows]


@app.post("/api/offers/{product_id}/active")
def set_offer_active(product_id: int, data: OfferActive, request: Request):
    with db() as conn:
        row = conn.execute("SELECT name FROM products WHERE id = ? AND category = 'offer'", (product_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Offer not found")
        conn.execute("UPDATE products SET active = ? WHERE id = ?", (1 if data.active else 0, product_id))
    audit(request, "offer_shown" if data.active else "offer_hidden", row["name"])
    return {"ok": True}


# ---------------------------------------------------------------------------
# Manager settings: salons, beds, prices & offers, rules
# ---------------------------------------------------------------------------
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 '&().\-]{0,39}$")
CATEGORIES = ("session", "package", "offer", "unlimited")


def shop_rows(c, include_closed=True):
    q = "SELECT id, name, address, phone, hours, active, sort FROM shops" + ("" if include_closed else " WHERE active = 1") + " ORDER BY sort, id"
    return [dict(r) for r in c.execute(q).fetchall()]


def auto_approve_signups(c) -> bool:
    """Sign-ups from home wait for a manager unless this is switched on (off by default).
    Sign-ups made on the salon PC / iPad never wait."""
    row = c.execute("SELECT value FROM app_settings WHERE key = 'auto_approve_signups'").fetchone()
    return (row[0] if row else "0") == "1"


def salon_device_key(c, new: bool = False) -> str:
    """Secret part of the salon PC / iPad link. Sign-ups that carry it were made in store."""
    row = c.execute("SELECT value FROM app_settings WHERE key = 'salon_device_key'").fetchone()
    if row and row[0] and not new:
        return row[0]
    key = secrets.token_urlsafe(12)
    c.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('salon_device_key', ?)", (key,))
    return key


def is_salon_device_key(c, key) -> bool:
    row = c.execute("SELECT value FROM app_settings WHERE key = 'salon_device_key'").fetchone()
    return bool(key and row and row[0] and secrets.compare_digest(str(key), row[0]))


def rules_json():
    return {"max_owed_minutes": MAX_OWED_MINUTES, "package_daily_minutes": PACKAGE_DAILY_MINUTES,
            "minutes_valid_months": MINUTES_VALID_MONTHS, "max_session_minutes": MAX_SESSION_MINUTES}


@app.get("/api/config")
def staff_config():
    """What every staff screen needs to know: open salons and the current rules."""
    with db() as conn:
        return {"shops": shop_rows(conn, include_closed=False), "rules": rules_json(), "pay_rate": pay_rate(),
                "auto_approve_signups": auto_approve_signups(conn)}


@app.get("/api/public/salons")
def public_salons():
    with db() as conn:
        return [{k: r[k] for k in ("name", "address", "phone", "hours")} for r in shop_rows(conn, include_closed=False)]


@app.get("/api/settings")
def settings_all():
    with db() as conn:
        c = conn.cursor()
        beds = [dict(r) for r in c.execute("""SELECT id, name, type, shop, active, sort, status FROM rooms ORDER BY shop, sort, id""").fetchall()]
        for b in beds:
            b["label"] = b["name"][len(b["shop"]) + 1:] if b["shop"] and b["name"].startswith(b["shop"] + " ") else b["name"]
        products = [dict(r) for r in c.execute("""SELECT id, code, name, price, category, minutes, note, active, archived, sort,
                                                         period_unit, period_count FROM products ORDER BY archived, sort, id""").fetchall()]
        return {"shops": shop_rows(c), "beds": beds, "products": products, "rules": rules_json(),
                "rule_info": {k: {"min": v[1], "max": v[2], "label": v[3], "default": v[0]} for k, v in RULES.items()},
                "pay_rate": pay_rate(), "categories": CATEGORIES, "auto_approve_signups": auto_approve_signups(c)}


class ShopIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=40)
    address: str = Field("", max_length=120)
    phone: str = Field("", max_length=30)
    hours: str = Field("", max_length=120)
    active: bool = True
    sort: Optional[int] = None


def clean_name(n: str, what: str) -> str:
    n = " ".join((n or "").split())
    if not NAME_RE.match(n) or n.lower() in ("all", "both", "unknown"):
        raise HTTPException(400, f"Choose a different {what} name (letters, numbers and spaces)")
    return n


@app.post("/api/settings/shops")
def settings_add_shop(data: ShopIn, request: Request):
    name = clean_name(data.name, "salon")
    with db() as conn:
        c = conn.cursor()
        if c.execute("SELECT 1 FROM shops WHERE name = ? COLLATE NOCASE", (name,)).fetchone():
            raise HTTPException(400, f"There's already a salon called {name}")
        sort = c.execute("SELECT COALESCE(MAX(sort), 0) + 1 FROM shops").fetchone()[0]
        c.execute("INSERT INTO shops (name, address, phone, hours, active, sort) VALUES (?, ?, ?, ?, 1, ?)",
                  (name, data.address.strip(), data.phone.strip(), data.hours.strip(), sort))
        load_shops(c)
    audit(request, "salon_added", name)
    return {"ok": True}


@app.put("/api/settings/shops/{shop_id}")
def settings_update_shop(shop_id: int, data: ShopIn, request: Request):
    name = clean_name(data.name, "salon")
    with db() as conn:
        c = conn.cursor()
        c.execute("BEGIN IMMEDIATE")
        old = c.execute("SELECT * FROM shops WHERE id = ?", (shop_id,)).fetchone()
        if not old:
            raise HTTPException(404, "Salon not found")
        if c.execute("SELECT 1 FROM shops WHERE name = ? COLLATE NOCASE AND id != ?", (name, shop_id)).fetchone():
            raise HTTPException(400, f"There's already a salon called {name}")
        if not data.active and old["active"]:
            if c.execute("SELECT 1 FROM rooms WHERE shop = ? AND status = 'occupied'", (old["name"],)).fetchone():
                raise HTTPException(400, f"A bed at {old['name']} is in use - wait until it's finished")
            if c.execute("SELECT COUNT(*) FROM shops WHERE active = 1 AND id != ?", (shop_id,)).fetchone()[0] == 0:
                raise HTTPException(400, "At least one salon must stay open")
            c.execute("DELETE FROM waitlist WHERE shop = ? OR room_id IN (SELECT id FROM rooms WHERE shop = ?)", (old["name"], old["name"]))
        if name != old["name"]:
            o = old["name"]
            # Rename everywhere so old records stay with the salon
            for table in ("customers", "orders", "sessions", "waitlist", "timesheets"):
                c.execute(f"UPDATE {table} SET shop = ? WHERE shop = ?", (name, o))
            c.execute("UPDATE rooms SET shop = ?, name = ? || substr(name, ?) WHERE shop = ?", (name, name, len(o) + 1, o))
            for table in ("sessions", "package_uses"):
                c.execute(f"UPDATE {table} SET room_name = ? || substr(room_name, ?) WHERE room_name LIKE ?", (name, len(o) + 1, o + " %"))
        c.execute("UPDATE shops SET name = ?, address = ?, phone = ?, hours = ?, active = ?, sort = COALESCE(?, sort) WHERE id = ?",
                  (name, data.address.strip(), data.phone.strip(), data.hours.strip(), 1 if data.active else 0, data.sort, shop_id))
        load_shops(c)
    audit(request, "salon_updated", f"{old['name']}" + (f" -> {name}" if name != old["name"] else "") + ("" if data.active else " (closed)"))
    return {"ok": True}


class BedIn(BaseModel):
    shop: Optional[str] = None
    label: str = Field(..., min_length=1, max_length=40)
    type: str = "Stand-up"


@app.post("/api/settings/beds")
def settings_add_bed(data: BedIn, request: Request):
    label = clean_name(data.label, "bed")
    if data.type not in ("Stand-up", "Lay-down"):
        raise HTTPException(400, "Choose Stand-up or Lay-down")
    with db() as conn:
        c = conn.cursor()
        if not c.execute("SELECT 1 FROM shops WHERE name = ?", (data.shop or "",)).fetchone():
            raise HTTPException(400, "Choose the salon")
        full = f"{data.shop} {label}"
        if c.execute("SELECT 1 FROM rooms WHERE name = ? COLLATE NOCASE AND active = 1", (full,)).fetchone():
            raise HTTPException(400, f"{data.shop} already has a bed called {label}")
        new_id = c.execute("SELECT COALESCE(MAX(id), 0) + 1 FROM rooms").fetchone()[0]
        sort = c.execute("SELECT COALESCE(MAX(sort), 0) + 1 FROM rooms WHERE shop = ?", (data.shop,)).fetchone()[0]
        c.execute("INSERT INTO rooms (id, name, type, shop, active, sort, status) VALUES (?, ?, ?, ?, 1, ?, 'available')",
                  (new_id, full, data.type, data.shop, sort))
    audit(request, "bed_added", full)
    return {"ok": True, "id": new_id}


@app.put("/api/settings/beds/{bed_id}")
def settings_update_bed(bed_id: int, data: BedIn, request: Request):
    label = clean_name(data.label, "bed")
    if data.type not in ("Stand-up", "Lay-down"):
        raise HTTPException(400, "Choose Stand-up or Lay-down")
    with db() as conn:
        c = conn.cursor()
        bed = c.execute("SELECT * FROM rooms WHERE id = ?", (bed_id,)).fetchone()
        if not bed:
            raise HTTPException(404, "Bed not found")
        full = f"{bed['shop']} {label}"
        if c.execute("SELECT 1 FROM rooms WHERE name = ? COLLATE NOCASE AND active = 1 AND id != ?", (full, bed_id)).fetchone():
            raise HTTPException(400, f"{bed['shop']} already has a bed called {label}")
        c.execute("UPDATE rooms SET name = ?, type = ? WHERE id = ?", (full, data.type, bed_id))
    audit(request, "bed_updated", f"{bed['name']} -> {full} ({data.type})")
    return {"ok": True}


@app.post("/api/settings/beds/{bed_id}/move")
def settings_move_bed(bed_id: int, direction: str = "up"):
    with db() as conn:
        c = conn.cursor()
        bed = c.execute("SELECT id, shop FROM rooms WHERE id = ?", (bed_id,)).fetchone()
        if not bed:
            raise HTTPException(404, "Bed not found")
        ids = [r[0] for r in c.execute("SELECT id FROM rooms WHERE shop = ? AND active = 1 ORDER BY sort, id", (bed["shop"],)).fetchall()]
        i = ids.index(bed_id)
        j = i - 1 if direction == "up" else i + 1
        if 0 <= j < len(ids):
            ids[i], ids[j] = ids[j], ids[i]
        for n, rid in enumerate(ids):
            c.execute("UPDATE rooms SET sort = ? WHERE id = ?", (n, rid))
    return {"ok": True}


@app.delete("/api/settings/beds/{bed_id}")
def settings_remove_bed(bed_id: int, request: Request):
    with db() as conn:
        c = conn.cursor()
        bed = c.execute("SELECT * FROM rooms WHERE id = ?", (bed_id,)).fetchone()
        if not bed:
            raise HTTPException(404, "Bed not found")
        if bed["status"] == "occupied":
            raise HTTPException(400, "That bed is in use - wait until the session is finished")
        if c.execute("SELECT COUNT(*) FROM rooms WHERE shop = ? AND active = 1 AND id != ?", (bed["shop"], bed_id)).fetchone()[0] == 0:
            raise HTTPException(400, "A salon needs at least one bed - close the salon instead")
        c.execute("DELETE FROM waitlist WHERE room_id = ?", (bed_id,))
        c.execute("UPDATE rooms SET active = 0 WHERE id = ?", (bed_id,))   # kept so old sessions still make sense
    audit(request, "bed_removed", bed["name"])
    return {"ok": True}


class ProductIn(BaseModel):
    name: str = Field(..., min_length=2, max_length=60)
    price: float = Field(..., ge=0, le=1000)
    category: str
    minutes: int = Field(0, ge=0, le=1000)
    note: Optional[str] = Field("", max_length=200)
    active: bool = True
    period_unit: Optional[str] = None
    period_count: Optional[int] = Field(None, ge=1, le=366)


def check_product(data: ProductIn):
    if data.category not in CATEGORIES:
        raise HTTPException(400, "Choose a type")
    if data.category == "unlimited":
        if data.period_unit not in ("day", "month") or not data.period_count:
            raise HTTPException(400, "Say how long the unlimited package lasts")
        if data.period_unit == "month" and data.period_count > 24:
            raise HTTPException(400, "Unlimited packages can last up to 24 months")
        data.minutes = 0
    else:
        if data.minutes < 1:
            raise HTTPException(400, "Enter how many minutes it adds")
        data.period_unit, data.period_count = None, None
    data.name = " ".join(data.name.split())


@app.post("/api/settings/products")
def settings_add_product(data: ProductIn, request: Request):
    check_product(data)
    with db() as conn:
        c = conn.cursor()
        sort = c.execute("SELECT COALESCE(MAX(sort), 0) + 1 FROM products").fetchone()[0]
        c.execute("""INSERT INTO products (code, name, price, category, minutes, note, active, sort, period_unit, period_count, image)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '/static/images/minutes.jpg')""",
                  ("P_" + secrets.token_hex(4).upper(), data.name, round(data.price, 2), data.category, data.minutes,
                   (data.note or "").strip() or None, 1 if data.active else 0, sort, data.period_unit, data.period_count))
    audit(request, "price_added", f"{data.name} £{data.price:.2f}")
    return {"ok": True}


@app.put("/api/settings/products/{product_id}")
def settings_update_product(product_id: int, data: ProductIn, request: Request):
    check_product(data)
    with db() as conn:
        c = conn.cursor()
        old = c.execute("SELECT * FROM products WHERE id = ?", (product_id,)).fetchone()
        if not old:
            raise HTTPException(404, "Not found")
        c.execute("""UPDATE products SET name = ?, price = ?, category = ?, minutes = ?, note = ?, active = ?,
                            period_unit = ?, period_count = ?, archived = 0 WHERE id = ?""",
                  (data.name, round(data.price, 2), data.category, data.minutes, (data.note or "").strip() or None,
                   1 if data.active else 0, data.period_unit, data.period_count, product_id))
    changes = []
    if old["name"] != data.name: changes.append(f"name {old['name']} -> {data.name}")
    if round(old["price"], 2) != round(data.price, 2): changes.append(f"£{old['price']:.2f} -> £{data.price:.2f}")
    if (old["minutes"] or 0) != data.minutes: changes.append(f"{old['minutes']} -> {data.minutes} min")
    if bool(old["active"]) != data.active: changes.append("shown" if data.active else "hidden")
    audit(request, "price_changed", f"{data.name}: " + (", ".join(changes) or "details"))
    return {"ok": True}


@app.post("/api/settings/products/{product_id}/move")
def settings_move_product(product_id: int, direction: str = "up"):
    with db() as conn:
        c = conn.cursor()
        ids = [r[0] for r in c.execute("SELECT id FROM products WHERE archived = 0 ORDER BY sort, id").fetchall()]
        if product_id not in ids:
            raise HTTPException(404, "Not found")
        i = ids.index(product_id)
        j = i - 1 if direction == "up" else i + 1
        if 0 <= j < len(ids):
            ids[i], ids[j] = ids[j], ids[i]
        for n, pid in enumerate(ids):
            c.execute("UPDATE products SET sort = ? WHERE id = ?", (n, pid))
    return {"ok": True}


@app.delete("/api/settings/products/{product_id}")
def settings_remove_product(product_id: int, request: Request):
    with db() as conn:
        row = conn.execute("SELECT name FROM products WHERE id = ?", (product_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Not found")
        conn.execute("UPDATE products SET archived = 1, active = 0 WHERE id = ?", (product_id,))   # past sales keep their name
    audit(request, "price_removed", row["name"])
    return {"ok": True}


class SignupSettings(BaseModel):
    auto_approve: bool


@app.put("/api/settings/signups")
def settings_signups(data: SignupSettings, request: Request):
    """Switch automatic approval of online sign-ups on or off. Switching it on also
    approves anyone still waiting in the "New sign-ups to check" list."""
    with db() as conn:
        conn.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('auto_approve_signups', ?)",
                     ("1" if data.auto_approve else "0",))
        cleared = 0
        if data.auto_approve:
            cleared = conn.execute("""UPDATE customers SET auto_approved_at = ?, auto_approved_by = 'Automatic'
                                      WHERE source = 'self' AND id_checked_at IS NULL AND auto_approved_at IS NULL""",
                                   (now_str(),)).rowcount
    audit(request, "signup_approval_changed", ("automatic" if data.auto_approve else "staff check") +
          (f" - {cleared} waiting sign-up(s) approved" if cleared else ""))
    return {"ok": True, "auto_approve": data.auto_approve, "approved_now": cleared}


@app.post("/api/settings/salon-link/reset")
def reset_salon_link(request: Request):
    """New secret salon-device link, e.g. if the old one got out. Devices need setting up again."""
    with db() as conn:
        salon_device_key(conn, new=True)
    audit(request, "salon_link_reset", "salon PC / iPad customer link changed")
    return {"ok": True}


class RulesIn(BaseModel):
    max_owed_minutes: int
    package_daily_minutes: int
    minutes_valid_months: int
    max_session_minutes: int


@app.put("/api/settings/rules")
def settings_rules(data: RulesIn, request: Request):
    vals = data.model_dump() if hasattr(data, "model_dump") else data.dict()
    for k, v in vals.items():
        lo, hi = RULES[k][1], RULES[k][2]
        if not lo <= v <= hi:
            raise HTTPException(400, f"{RULES[k][3]} must be between {lo} and {hi}")
    before = rules_json()
    with db() as conn:
        c = conn.cursor()
        for k, v in vals.items():
            c.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)", ("rule_" + k, str(v)))
        load_rules(c)
    changed = [f"{RULES[k][3]}: {before[k]} -> {v}" for k, v in vals.items() if before[k] != v]
    audit(request, "rules_changed", "; ".join(changed) or "no change")
    return {"rules": rules_json()}


@app.post("/api/orders")
def create_order(order: OrderCreate, request: Request):
    if not order.items:
        raise HTTPException(400, "No items")
    with db() as conn:
        c = conn.cursor()
        customer = c.execute("SELECT name FROM customers WHERE id = ?", (order.customer_id,)).fetchone()
        if not customer:
            raise HTTPException(404, "Customer not found")

        # Use the real prices from the price list, not whatever the browser sent
        priced = []
        for i in order.items:
            p = c.execute("SELECT id, code, name, price, category, minutes, period_unit, period_count FROM products WHERE id = ? AND active = 1 AND archived = 0", (i.id,)).fetchone()
            if not p or i.qty < 1 or i.qty > 20:
                raise HTTPException(400, "That product or offer isn't available")
            priced.append((p["name"], p["price"], i.qty, p["category"], p["minutes"] or 0, p))
        discount = min(max(order.discount, 0), 100)
        total = round(sum(p[1] * p[2] for p in priced) * (100 - discount) / 100, 2)
        items_str = ", ".join(f"{p[2]}x {p[0]}" for p in priced)
        shop = order.shop if order.shop in SHOPS else "Unknown"

        c.execute("""INSERT INTO orders (customer_id, total, discount, payment_method, items, shop, staff)
                     VALUES (?, ?, ?, ?, ?, ?, ?)""",
                  (order.customer_id, total, discount, order.payment_method[:40], items_str, shop, staff_name(request)))
        order_id = c.lastrowid

        is_package_only = True   # everything on the price list is added to the account as minutes
        if not is_package_only:
            c.execute("INSERT INTO queue (customer_id, customer_name, items, total, payment_method) VALUES (?, ?, ?, ?, ?)",
                      (order.customer_id, customer["name"], items_str, total, order.payment_method[:40]))

        c.execute("""UPDATE customers SET orders = orders + 1, visits = visits + 1,
                            avg_spend = (avg_spend * orders + ?) / (orders + 1)
                     WHERE id = ?""", (total, order.customer_id))

        t = today()
        order_expires = None
        paid_back = 0
        for name, _, qty, cat, mins, prod in priced:
            if cat == "unlimited":
                # Unlimited packages give 15 min a day (no minutes balance). A new package bought while one is
                # running starts when the current one ends.
                cur = c.execute("SELECT package_expires FROM customers WHERE id = ?", (order.customer_id,)).fetchone()
                start = t
                if cur and cur["package_expires"] and cur["package_expires"] > t.isoformat():
                    start = date.fromisoformat(cur["package_expires"])
                expires = package_end(start, prod, qty)
                c.execute("UPDATE customers SET package_type = ?, package_expires = ? WHERE id = ?",
                          (package_label(prod), expires.isoformat(), order.customer_id))
            else:
                expires = add_months(t, MINUTES_VALID_MONTHS)
                paid_back += add_minutes(c, order.customer_id, mins * qty, t, expires, name, order_id)
            order_expires = max(order_expires or expires, expires)
        if order_expires:
            c.execute("UPDATE orders SET expires_on = ? WHERE id = ?", (order_expires.isoformat(), order_id))
        balance = c.execute("SELECT remaining_minutes FROM customers WHERE id = ?", (order.customer_id,)).fetchone()[0]
    audit(request, "order_created", f"#{order_id} customer #{order.customer_id}: {items_str} £{total:.2f}"
                                    + (f" ({paid_back} owed min paid back)" if paid_back else ""))
    return {"order_id": order_id, "total": total, "message": "Order created", "owed_paid_back": paid_back, "balance": balance}


@app.get("/api/queue")
def get_queue():
    with db() as conn:
        rows = conn.execute("SELECT * FROM queue ORDER BY created_at").fetchall()
    return [dict(q) for q in rows]


@app.post("/api/queue/{queue_id}/assign")
def assign_room(queue_id: int, data: AssignRoom, request: Request):
    with db() as conn:
        c = conn.cursor()
        q = c.execute("SELECT * FROM queue WHERE id = ?", (queue_id,)).fetchone()
        if not q:
            raise HTTPException(404, "Queue item not found")
        room = c.execute("SELECT * FROM rooms WHERE id = ?", (data.room_id,)).fetchone()
        if not room or room["status"] != "available":
            raise HTTPException(400, "Bed not available")
        id_seen = None
        if q["customer_id"]:
            cust = c.execute("SELECT * FROM customers WHERE id = ?", (q["customer_id"],)).fetchone()
            if cust and check_age_before_session(c, cust, data.id_type, staff_name(request)):
                id_seen = f"#{cust['id']} {cust['name']} ({data.id_type}) - first session"
        items = (q["items"] or "").lower()
        minutes = next((m for m in (15, 12, 9, 6, 3) if f"{m} min" in items), 10)
        c.execute("""UPDATE rooms SET status = 'occupied', customer_name = ?, customer_id = ?, prepaid = 0,
                            remaining_minutes = ?, started_at = CURRENT_TIMESTAMP WHERE id = ?""",
                  (q["customer_name"], q["customer_id"], minutes, data.room_id))
        c.execute("DELETE FROM queue WHERE id = ?", (queue_id,))
    if id_seen:
        audit(request, "customer_id_checked", id_seen)
    audit(request, "bed_assigned", f"{room['name']} ← {q['customer_name']} ({minutes} min)")
    return {"message": "Room assigned", "minutes": minutes}


@app.delete("/api/queue/{queue_id}")
def cancel_queue(queue_id: int, request: Request):
    with db() as conn:
        conn.execute("DELETE FROM queue WHERE id = ?", (queue_id,))
    audit(request, "queue_removed", f"#{queue_id}")
    return {"message": "Removed from queue"}


@app.post("/api/rooms/{room_id}/finish")
def finish_session(room_id: int, request: Request):
    """End a session, log it and free the bed."""
    with db() as conn:
        c = conn.cursor()
        room = c.execute("SELECT * FROM rooms WHERE id = ?", (room_id,)).fetchone()
        if not room or room["status"] != "occupied":
            raise HTTPException(400, "Bed is not in use")
        minutes_used = room["remaining_minutes"] or 0
        # Minutes were already taken off when "Use minutes" was used (prepaid),
        # so only deduct here for sessions started from the queue.
        if not room["prepaid"] and minutes_used > 0:
            if room["customer_id"]:
                take_minutes(c, room["customer_id"], minutes_used)
        c.execute("""INSERT INTO sessions (customer_name, customer_id, room_name, shop, minutes, paid_with)
                     VALUES (?, ?, ?, ?, ?, ?)""",
                  (room["customer_name"], room["customer_id"], room["name"], shop_from_room(room["name"]), minutes_used,
                   room["paid_with"] or "minutes"))
        c.execute("""UPDATE rooms SET status = 'available', customer_name = NULL, customer_id = NULL, remaining_minutes = 0,
                            started_at = NULL, prepaid = 0, paid_with = NULL WHERE id = ?""", (room_id,))
    audit(request, "session_finished", f"{room['name']} ({room['customer_name']}, {minutes_used} min)")
    return {"message": "Session finished", "minutes": minutes_used}


@app.post("/api/use-minutes")
def use_minutes(data: UseMinutes, request: Request):
    """Start a customer on a bed: minutes come off their package allowance or their balance."""
    with db() as conn:
        c = conn.cursor()
        already = c.execute("SELECT id_checked_at FROM customers WHERE id = ?", (data.customer_id,)).fetchone()
        customer, room, paid = start_session(c, data.customer_id, data.room_id, data.minutes, data.use_package,
                                             who=staff_name(request), id_type=data.id_type)
        note = minus_note(c, data.customer_id, customer["name"])
    if already and not already["id_checked_at"]:
        audit(request, "customer_id_checked", f"#{data.customer_id} {customer['name']} ({data.id_type}) - first session")
    audit(request, "bed_assigned", f"{room['name']} ← {customer['name']} ({data.minutes} min, {paid}){note}")
    return {"message": "Bed assigned", "minutes_used": data.minutes, "paid_with": paid, "minus_note": note}


def purchase_history(conn, customer_id, limit=30):
    """Purchases with their expiry date, plus balances carried over from before expiry tracking."""
    rows = [dict(o) for o in conn.execute(
        """SELECT id, items, total, discount, payment_method, shop, staff, created_at, expires_on
           FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT ?""", (customer_id, limit)).fetchall()]
    for b in conn.execute("""SELECT minutes_added, bought_on, expires_on FROM minute_batches
                             WHERE customer_id = ? AND source = 'carried over'""", (customer_id,)).fetchall():
        rows.append({"id": None, "items": f"Carried over balance: {b['minutes_added']} min", "total": 0, "discount": 0,
                     "payment_method": "Carried over", "shop": None, "staff": None,
                     "created_at": b["bought_on"] + " 00:00:00", "expires_on": b["expires_on"]})
    rows.sort(key=lambda r: r["created_at"] or "", reverse=True)
    return rows


@app.get("/api/customer/{customer_id}/history")
def customer_history(customer_id: int):
    with db() as conn:
        return purchase_history(conn, customer_id)


@app.get("/api/customer/{customer_id}/bed-usage")
def customer_bed_usage(customer_id: int):
    with db() as conn:
        rows = conn.execute("""SELECT room_name, minutes, created_at FROM sessions
                               WHERE customer_id = ? ORDER BY created_at DESC LIMIT 10""", (customer_id,)).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/waitlist")
def get_all_waitlist():
    """Everyone waiting, for a particular bed or for the next free bed at a salon."""
    with db() as conn:
        rows = conn.execute("""SELECT w.id, w.room_id, w.customer_id, w.customer_name, w.created_at, w.minutes, w.use_package,
                                      COALESCE(w.shop, '') AS shop, r.name AS room_name, r.status AS room_status
                               FROM waitlist w LEFT JOIN rooms r ON r.id = w.room_id
                               ORDER BY w.created_at, w.id""").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        if not d["shop"] and d["room_name"]:
            d["shop"] = shop_from_room(d["room_name"])
        out.append(d)
    return out


@app.get("/api/waitlist/{room_id}")
def get_waitlist(room_id: int):
    with db() as conn:
        rows = conn.execute("SELECT * FROM waitlist WHERE room_id = ? ORDER BY created_at", (room_id,)).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/waitlist")
def add_to_waitlist(data: WaitlistAdd, request: Request):
    name = data.customer_name.strip()[:80]
    if not name:
        raise HTTPException(400, "Enter a name")
    with db() as conn:
        if data.room_id is not None:
            room = conn.execute("SELECT name FROM rooms WHERE id = ?", (data.room_id,)).fetchone()
            if not room:
                raise HTTPException(404, "Bed not found")
            shop, where = shop_from_room(room["name"]), room["name"]
        else:
            if data.shop not in SHOPS:
                raise HTTPException(400, "Choose a salon")
            shop, where = data.shop, f"next free bed at {data.shop}"
        use_pkg = None
        if data.customer_id:
            dup = conn.execute("SELECT 1 FROM waitlist WHERE customer_id = ? AND room_id IS ? AND COALESCE(shop, ?) = ?",
                               (data.customer_id, data.room_id, shop, shop)).fetchone()
            if dup:
                raise HTTPException(400, f"{name} is already on that waiting list")
            if not data.minutes or data.minutes < 1 or data.minutes > MAX_SESSION_MINUTES:
                raise HTTPException(400, f"Enter the minutes for their session (1-{MAX_SESSION_MINUTES})")
            expire_due(conn, data.customer_id)
            cust = conn.execute("SELECT remaining_minutes FROM customers WHERE id = ?", (data.customer_id,)).fetchone()
            if not cust:
                raise HTTPException(404, "Customer not found")
            pkg = package_status(conn, data.customer_id)
            use_pkg = data.use_package if data.use_package is not None else (pkg["package_active"] and pkg["package_left_today"] > 0)
            if use_pkg:
                if not pkg["package_active"]:
                    raise HTTPException(400, f"{name} doesn't have an unlimited package running")
                if data.minutes > pkg["package_left_today"]:
                    raise HTTPException(400, f"Unlimited package: {name} has {pkg['package_left_today']} min left today")
            else:
                allow_minus = not pkg["package_active"]
                available = minutes_available(conn, data.customer_id, allow_minus)
                if data.minutes > available:
                    raise not_enough_minutes(name, cust["remaining_minutes"] or 0, available, allow_minus)
        conn.execute("INSERT INTO waitlist (room_id, customer_id, customer_name, shop, minutes, use_package) VALUES (?, ?, ?, ?, ?, ?)",
                     (data.room_id, data.customer_id, name, shop, data.minutes if data.customer_id else None, 1 if use_pkg else 0))
    extra = f", {data.minutes} min" if data.customer_id else ""
    audit(request, "waitlist_added", f"{name} - {where}{extra}")
    return {"message": f"{name} added to the waiting list ({where}{extra})"}


@app.post("/api/waitlist/{wait_id}/start")
def start_from_waitlist(wait_id: int, data: WaitlistStart, request: Request):
    """One press: start the waiting customer's session with the minutes chosen when they joined the list."""
    with db() as conn:
        c = conn.cursor()
        w = c.execute("SELECT * FROM waitlist WHERE id = ?", (wait_id,)).fetchone()
        if not w:
            raise HTTPException(404, "They're no longer on the waiting list")
        if not w["customer_id"] or not w["minutes"]:
            raise HTTPException(400, "Open the customer to start their session")
        room_id = w["room_id"] or data.room_id
        if not room_id:
            free = c.execute("SELECT id, name FROM rooms WHERE status = 'available' ORDER BY id").fetchall()
            free = [r for r in free if shop_from_room(r["name"]) == w["shop"]]
            if not free:
                raise HTTPException(400, f"No free bed at {w['shop']} yet")
            room_id = free[0]["id"]
        already = c.execute("SELECT id_checked_at FROM customers WHERE id = ?", (w["customer_id"],)).fetchone()
        customer, room, paid = start_session(c, w["customer_id"], room_id, w["minutes"], bool(w["use_package"]),
                                             who=staff_name(request), id_type=data.id_type)
        note = minus_note(c, w["customer_id"], customer["name"])
    if already and not already["id_checked_at"]:
        audit(request, "customer_id_checked", f"#{w['customer_id']} {customer['name']} ({data.id_type}) - first session")
    audit(request, "bed_assigned", f"{room['name']} ← {customer['name']} ({w['minutes']} min, {paid}, from waiting list){note}")
    return {"message": f"{customer['name']} started on {room['name']} - {w['minutes']} min{note}", "room_id": room_id}


@app.delete("/api/waitlist/{wait_id}")
def remove_from_waitlist(wait_id: int):
    with db() as conn:
        conn.execute("DELETE FROM waitlist WHERE id = ?", (wait_id,))
    return {"message": "Removed"}


@app.get("/api/report/daily")
def daily_report(date: str = None):
    if not date:
        date = datetime.now().strftime("%Y-%m-%d")
    with db() as conn:
        products_list = [r["name"] for r in conn.execute("SELECT name FROM products ORDER BY sort").fetchall()]
        sessions = conn.execute("SELECT * FROM sessions WHERE date(created_at) = ? ORDER BY created_at", (date,)).fetchall()
        orders = conn.execute("SELECT total, shop, items FROM orders WHERE date(created_at) = ?", (date,)).fetchall()
        minutes_left = {s: conn.execute("SELECT COALESCE(SUM(remaining_minutes), 0) FROM customers WHERE shop = ?", (s,)).fetchone()[0]
                        for s in SHOPS}

    shops = {s: {"sessions": [], "minutes": 0, "money": 0, "minutes_left": minutes_left[s],
                 "breakdown": {p: 0 for p in products_list}} for s in SHOPS}
    total_minutes = total_money = 0
    for o in orders:
        amt = o["total"] or 0
        total_money += amt
        if o["shop"] in shops:
            shops[o["shop"]]["money"] += amt
            items = (o["items"] or "").lower()
            # Match the longest product name first so "15 MIN" doesn't swallow "15 MIN Pack" etc.
            for p in sorted(products_list, key=len, reverse=True):
                if p.lower() in items:
                    shops[o["shop"]]["breakdown"][p] += amt
                    break
    for s in sessions:
        s = dict(s)
        shop = s["shop"] if s["shop"] in shops else "Wyken"
        shops[shop]["sessions"].append(s)
        shops[shop]["minutes"] += s["minutes"] or 0
        total_minutes += s["minutes"] or 0
    return {"date": date, "shops": shops, "total_minutes": total_minutes,
            "total_money": round(total_money, 2), "order_count": len(orders)}


# ---------------------------------------------------------------------------
# Import / export (admin)
# ---------------------------------------------------------------------------
@app.post("/api/import/excel")
async def import_excel(request: Request, file: UploadFile = File(...)):
    import pandas as pd
    if not (file.filename or "").lower().endswith((".xlsx", ".xls")):
        raise HTTPException(400, "Please upload an Excel file (.xlsx or .xls)")
    contents = await file.read()
    if len(contents) > 5 * 1024 * 1024:
        raise HTTPException(400, "File is too large (5 MB maximum)")
    try:
        df = pd.read_excel(io.BytesIO(contents))
    except Exception:
        raise HTTPException(400, "Could not read that Excel file")

    df.columns = [str(c).strip().lower() for c in df.columns]
    name_col = next((c for c in df.columns if c in ("name", "customer", "full name", "customer name")), None)
    phone_col = next((c for c in df.columns if c in ("phone", "mobile", "telephone", "phone number", "mobile number")), None)
    email_col = next((c for c in df.columns if c in ("email", "e-mail", "email address")), None)
    if not name_col or not phone_col:
        raise HTTPException(400, "Excel must have at least 'Name' and 'Phone' columns")

    imported = skipped = 0
    with db() as conn:
        c = conn.cursor()
        for _, row in df.iterrows():
            name = str(row[name_col]).strip()[:80] if pd.notna(row[name_col]) else ""
            phone = normalise_phone(str(row[phone_col])) if pd.notna(row[phone_col]) else ""
            email = str(row[email_col]).strip() if email_col and pd.notna(row[email_col]) else ""
            if email and not valid_email(email):
                email = ""
            if not name or len(phone) < 10:
                skipped += 1
                continue
            try:
                c.execute("""INSERT INTO customers (name, phone, email, customer_number, source, unsubscribe_token)
                             VALUES (?, ?, ?, ?, 'import', ?)""",
                          (name, phone, email, next_customer_number(c), secrets.token_urlsafe(16)))
                imported += 1
            except sqlite3.IntegrityError:
                skipped += 1
    audit(request, "customers_imported", f"{imported} imported, {skipped} skipped from {file.filename}")
    return {"imported": imported, "skipped": skipped, "total_rows": len(df)}


@app.get("/api/export/customers")
def export_customers(request: Request):
    import pandas as pd
    with db() as conn:
        df = pd.read_sql_query("""SELECT customer_number, name, phone, email, postcode, shop, remaining_minutes,
                                         package_type, package_expires, visits, marketing_email, marketing_sms, created_at
                                  FROM customers ORDER BY id""", conn)
    output = io.BytesIO()
    df.to_excel(output, index=False)
    output.seek(0)
    audit(request, "customers_exported", f"{len(df)} customers")
    return StreamingResponse(output, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": "attachment; filename=customers_backup.xlsx"})


# ---------------------------------------------------------------------------
# Backups: every table saved to an Excel file once a day (and on demand); emailed once a week
# ---------------------------------------------------------------------------
BACKUP_DIR = os.environ.get("BACKUP_DIR", os.path.join(os.path.dirname(DB_PATH) or ".", "backups"))
BACKUP_KEEP = int(os.environ.get("BACKUP_KEEP", "45"))          # daily files kept (about 6 weeks)
BACKUP_EVERY_DAYS = float(os.environ.get("BACKUP_EVERY_DAYS", "1"))
BACKUP_EMAIL_EVERY_DAYS = float(os.environ.get("BACKUP_EMAIL_EVERY_DAYS", "7"))
BACKUP_NAME_RE = re.compile(r"^tanning-co-backup_\d{4}-\d{2}-\d{2}_\d{6}(_manual)?\.xlsx$")
_backup_lock = threading.Lock()

BACKUP_SHEETS = [
    ("Customers", f"""SELECT customer_number, name, phone, email, postcode, shop, dob, skin_type, remaining_minutes, owed_minutes,
                             package_type, package_expires, visits, orders, avg_spend, marketing_email, marketing_sms,
                             consent_updated_at, declaration_at, source, id_checked_at, id_checked_by, id_type, created_at, id
                      FROM customers ORDER BY id"""),
    ("Minutes", """SELECT b.id, c.customer_number, c.name, b.minutes_added, b.minutes_left, b.expired_minutes,
                          b.bought_on, b.expires_on, b.source, b.order_id, b.expired_at
                   FROM minute_batches b LEFT JOIN customers c ON c.id = b.customer_id ORDER BY b.id"""),
    ("Sales", """SELECT o.id, o.created_at, c.customer_number, c.name, o.items, o.total, o.discount, o.payment_method, o.shop, o.staff,
                        o.expires_on
                 FROM orders o LEFT JOIN customers c ON c.id = o.customer_id ORDER BY o.id"""),
    ("Sessions", "SELECT id, created_at, customer_name, customer_id, room_name, shop, minutes, paid_with FROM sessions ORDER BY id"),
    ("Package use", """SELECT u.used_on, c.customer_number, c.name, u.minutes, u.room_name, u.created_at
                       FROM package_uses u LEFT JOIN customers c ON c.id = u.customer_id ORDER BY u.id"""),
    ("Waiting list", "SELECT id, created_at, customer_name, customer_id, room_id, shop FROM waitlist ORDER BY id"),
    ("Wages", """SELECT t.week_start, t.shop, l.staff_name, l.day, l.hours, l.times, t.rate, ROUND(l.hours * t.rate, 2) AS pay,
                        t.status, t.approved_by
                 FROM timesheet_lines l JOIN timesheets t ON t.id = l.timesheet_id ORDER BY t.week_start, t.shop, l.id"""),
    ("Products", "SELECT code, name, price, category, minutes, active, note FROM products ORDER BY sort"),
    ("Staff", "SELECT username, display_name, role, active, created_at, last_login_at FROM staff_users ORDER BY id"),
    ("Activity log", "SELECT at, username, action, detail, ip FROM audit_log ORDER BY id DESC LIMIT 20000"),
]


def list_backups():
    if not os.path.isdir(BACKUP_DIR):
        return []
    out = []
    for name in os.listdir(BACKUP_DIR):
        if BACKUP_NAME_RE.match(name):
            path = os.path.join(BACKUP_DIR, name)
            out.append({"name": name, "size": os.path.getsize(path), "created": os.path.getmtime(path)})
    return sorted(out, key=lambda b: b["created"], reverse=True)


def make_backup(manual=False):
    """Write every table to one Excel file. Passwords, PINs and email/SMS secrets are never included."""
    import pandas as pd
    with _backup_lock:
        os.makedirs(BACKUP_DIR, exist_ok=True)
        stamp = datetime.now(_UK).strftime("%Y-%m-%d_%H%M%S") if _UK else datetime.now().strftime("%Y-%m-%d_%H%M%S")
        name = f"tanning-co-backup_{stamp}{'_manual' if manual else ''}.xlsx"
        path = os.path.join(BACKUP_DIR, name)
        tmp = os.path.join(BACKUP_DIR, "writing_" + name)   # renamed when complete
        with db() as conn:
            frames = [(sheet, pd.read_sql_query(sql, conn)) for sheet, sql in BACKUP_SHEETS]
        with pd.ExcelWriter(tmp, engine="openpyxl") as xw:
            made = datetime.now(_UK).strftime("%d/%m/%Y %H:%M") if _UK else now_str()
            summary = pd.DataFrame([[f[0], str(len(f[1]))] for f in frames] + [["Backup made", made]],
                                   columns=["Sheet", "Rows"])
            summary.to_excel(xw, sheet_name="Summary", index=False)
            for sheet, df in frames:
                df.to_excel(xw, sheet_name=sheet, index=False)
        os.replace(tmp, path)
        # keep only the newest files; manual ones count too
        for old in list_backups()[BACKUP_KEEP:]:
            try:
                os.remove(os.path.join(BACKUP_DIR, old["name"]))
            except OSError:
                pass
    with db() as conn:
        conn.execute("INSERT INTO audit_log (username, action, detail, ip) VALUES (NULL, 'backup_made', ?, 'system')", (name,))
    return name


def backup_due():
    b = list_backups()
    return not b or (time.time() - b[0]["created"]) > BACKUP_EVERY_DAYS * 86400


BACKUP_EMAIL_MAX_BYTES = 20 * 1024 * 1024   # stay under Gmail's 25 MB attachment limit


def send_backup_email(name, to=None):
    """Email a backup file as an attachment. Returns (ok, message) and records the result."""
    to = (to or get_setting("backup_email_to", "") or "").strip()
    stamp = datetime.now(_UK).strftime("%d/%m/%Y %H:%M") if _UK else now_str()
    if not to:
        return False, "No backup email address set"
    try:
        with db() as conn:
            settings = conn.execute("SELECT * FROM email_settings WHERE id = 1").fetchone()
        if not settings or not settings["smtp_host"]:
            raise RuntimeError("Email settings aren't set up yet (More → Email & SMS settings)")
        path = os.path.join(BACKUP_DIR, name)
        size = os.path.getsize(path)
        msg = MIMEMultipart()
        msg["From"] = f"{settings['from_name'] or 'The Tanning Co.'} <{settings['from_email']}>"
        msg["To"] = to
        msg["Subject"] = f"The Tanning Co. backup - {stamp}"
        if size <= BACKUP_EMAIL_MAX_BYTES:
            body = (f"Attached is the latest backup of the salon system ({name}, {max(1, size // 1024)} KB).\n\n"
                    "It contains customer personal data. Keep it somewhere safe and delete old copies you no longer need.\n\n"
                    "Sent automatically by the Tanning Co. staff system.")
            with open(path, "rb") as fh:
                part = MIMEApplication(fh.read(), _subtype="vnd.openxmlformats-officedocument.spreadsheetml.sheet")
            part.add_header("Content-Disposition", "attachment", filename=name)
            msg.attach(MIMEText(body, "plain"))
            msg.attach(part)
        else:
            msg.attach(MIMEText(f"This week's backup ({name}) is too large to email ({size // 1048576} MB). "
                                "Download it from More → Backups in the staff system.", "plain"))
        server = smtp_connect(settings)
        server.send_message(msg)
        server.quit()
        result = (True, f"Emailed {name} to {to} on {stamp}")
    except Exception as e:
        result = (False, f"Couldn't email {name} to {to} on {stamp}: {e}")
    set_setting("backup_email_status", ("OK|" if result[0] else "FAIL|") + result[1])
    with db() as conn:
        conn.execute("INSERT INTO audit_log (username, action, detail, ip) VALUES (NULL, ?, ?, 'system')",
                     ("backup_emailed" if result[0] else "backup_email_failed", result[1][:500]))
    if not result[0]:
        print(result[1])
    return result


class BackupSettings(BaseModel):
    email_to: str = ""


@app.post("/api/backups/settings")
def save_backup_settings(data: BackupSettings, request: Request):
    to = data.email_to.strip()
    if to and not valid_email(to):
        raise HTTPException(400, "That email address doesn't look right")
    set_setting("backup_email_to", to)
    audit(request, "backup_email_changed", to or "(off)")
    return {"ok": True}


@app.post("/api/backups/email-latest")
def email_latest_backup(request: Request):
    backups = list_backups()
    name = backups[0]["name"] if backups else make_backup(manual=True)
    ok, message = send_backup_email(name)
    if not ok:
        raise HTTPException(400, message)
    return {"message": message}


@app.get("/api/backups")
def get_backups():
    status = get_setting("backup_email_status", "")
    with db() as conn:
        es = conn.execute("SELECT smtp_host FROM email_settings WHERE id = 1").fetchone()
    return {"backups": list_backups(), "every_days": BACKUP_EVERY_DAYS, "keep": BACKUP_KEEP, "email_every_days": BACKUP_EMAIL_EVERY_DAYS,
            "email_to": get_setting("backup_email_to", ""), "email_ready": bool(es and es["smtp_host"]),
            "last_email_ok": status.startswith("OK|") if status else None, "last_email": status.split("|", 1)[-1] if status else ""}


@app.post("/api/backups")
def backup_now(request: Request):
    name = make_backup(manual=True)
    audit(request, "backup_requested", name)
    return {"name": name}


@app.get("/api/backups/{name}")
def download_backup(name: str, request: Request):
    if not BACKUP_NAME_RE.match(name) or not os.path.isfile(os.path.join(BACKUP_DIR, name)):
        raise HTTPException(404, "Backup not found")
    audit(request, "backup_downloaded", name)
    return FileResponse(os.path.join(BACKUP_DIR, name), filename=name,
                        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")


# ---------------------------------------------------------------------------
# Offline list: every customer's balance in one Excel file, for when the internet is down
# ---------------------------------------------------------------------------
def build_offline_list() -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
    from openpyxl.worksheet.datavalidation import DataValidation
    from openpyxl.formatting.rule import CellIsRule
    t = today()
    made = datetime.now(_UK).strftime("%d/%m/%Y %H:%M") if _UK else now_str()
    uk = lambda iso: date.fromisoformat(iso[:10]).strftime("%d/%m/%Y") if iso else ""
    with db() as conn:
        expire_due(conn)
        rows = conn.execute("""SELECT id, customer_number, name, phone, shop, dob, skin_type, remaining_minutes,
                                      COALESCE(owed_minutes, 0) AS owed, id_checked_at
                               FROM customers ORDER BY name COLLATE NOCASE""").fetchall()
        data = []
        for r in rows:
            pkg = package_status(conn, r["id"])
            n_min, n_on = next_expiry(conn, r["id"])
            age = None
            if r["dob"]:
                try:
                    age = age_on(date.fromisoformat(r["dob"]), t)
                except ValueError:
                    pass
            can_use = minutes_available(conn, r["id"], not pkg["package_active"])
            notes = []
            if age is not None and age < 18:
                notes.append("UNDER 18 - NO SUNBED")
            if not r["id_checked_at"]:
                notes.append("ID not checked")
            if (r["remaining_minutes"] or 0) < 0:
                notes.append(f"Owes {-(r['remaining_minutes'] or 0)} min")
            data.append([
                r["customer_number"] or r["id"], r["name"], r["phone"], r["shop"] or "",
                r["remaining_minutes"] or 0, max(0, can_use),
                (f"Unlimited {pkg['package_type']}" if pkg["package_active"] else ""),
                uk(pkg["package_expires"]) if pkg["package_active"] else "",
                (pkg["package_left_today"] if pkg["package_active"] else ""),
                (f"{n_min} min on {uk(n_on)}" if n_on else ""),
                "Yes" if r["id_checked_at"] else "No", r["skin_type"] or "", "; ".join(notes)])

    wb = Workbook()
    dark, light = PatternFill("solid", fgColor="2B211A"), PatternFill("solid", fgColor="FFF1E6")
    head_font, title_font = Font(bold=True, color="FFFFFF"), Font(bold=True, size=14)
    thin = Border(bottom=Side(style="thin", color="D9C9BB"))
    red = Font(color="C00000", bold=True)

    def sheet_head(ws, title, headers, widths):
        ws["A1"] = title
        ws["A1"].font = title_font
        ws.append(headers)
        for i, w in enumerate(widths, start=1):
            c = ws.cell(row=2, column=i)
            c.font, c.fill = head_font, dark
            c.alignment = Alignment(wrap_text=True, vertical="center")
            ws.column_dimensions[c.column_letter].width = w
        ws.row_dimensions[2].height = 32
        ws.freeze_panes = "A3"
        ws.print_title_rows = "1:2"
        ws.page_setup.orientation = "landscape"
        ws.page_setup.fitToWidth, ws.page_setup.fitToHeight = 1, 0
        ws.sheet_properties.pageSetUpPr.fitToPage = True
        ws.oddFooter.center.text = f"The Tanning Co. offline list - made {made} - page &P of &N"

    # How to use
    ws = wb.active
    ws.title = "How to use"
    ws.column_dimensions["A"].width = 110
    lines = [
        ("The Tanning Co. - offline list", title_font),
        (f"Made {made}. Balances are as they were at that time.", Font(bold=True, color="C00000")),
        ("", None),
        ("Use this only when the system can't be reached (internet or website down).", Font(bold=True)),
        ("1. Find the customer on the Customers sheet (Ctrl+F) and check 'Can use now' before starting the bed.", None),
        ("2. Write every session on the Session log sheet, and every sale on the Sales log sheet.", None),
        ("3. When the system is back, enter each line in the system (Start session / Add courses to account),", None),
        ("   then tick 'Entered in system' so nothing is entered twice.", None),
        ("", None),
        ("Rules", Font(bold=True)),
        ("- Minutes customers can go into minus down to -30. 'Can use now' already includes this.", None),
        ("- Unlimited weekly/monthly: up to 15 min a day until the package ends. No minus on packages.", None),
        ("- 'Package min left today' is what was left when this list was made.", None),
        ("- Never let anyone under 18 use a sunbed. Check ID if it says 'ID not checked'.", None),
        ("- The other salon may have used minutes since this list was made - if in doubt, ring them.", None),
        ("", None),
        ("This file holds customers' personal details. Keep it on the salon computer only and delete old copies.", Font(italic=True)),
    ]
    for i, (text, font) in enumerate(lines, start=1):
        ws.cell(row=i, column=1, value=text)
        if font:
            ws.cell(row=i, column=1).font = font

    # Customers
    ws = wb.create_sheet("Customers")
    sheet_head(ws, f"Customers - made {made}",
               ["Customer no.", "Name", "Phone", "Salon", "Minutes left", "Can use now (incl. -30)", "Package",
                "Package ends", "Package min left today", "Next to expire", "ID checked", "Skin type", "Notes"],
               [12, 26, 15, 11, 10, 13, 18, 12, 12, 22, 9, 10, 34])
    for i, row in enumerate(data):
        ws.append(row)
        if i % 2:
            for c in ws[ws.max_row]:
                c.fill = light
        for c in ws[ws.max_row]:
            c.border = thin
        if "UNDER 18" in row[-1]:
            ws.cell(row=ws.max_row, column=13).font = red
    if data:
        ws.auto_filter.ref = f"A2:M{ws.max_row}"
        ws.conditional_formatting.add(f"E3:E{ws.max_row}", CellIsRule(operator="lessThan", formula=["0"], font=red))
    else:
        ws.append(["No customers yet"])

    def log_sheet(title, headers, widths, choices):
        ws = wb.create_sheet(title)
        sheet_head(ws, f"{title} - write each one here, then enter it in the system when it's back", headers, widths)
        for r in range(3, 63):
            for col in range(1, len(headers) + 1):
                ws.cell(row=r, column=col).border = thin
            ws.row_dimensions[r].height = 22
        for col, options in choices.items():
            dv = DataValidation(type="list", formula1='"' + ",".join(options) + '"', allow_blank=True)
            ws.add_data_validation(dv)
            dv.add(f"{col}3:{col}62")

    log_sheet("Session log", ["Date", "Time", "Salon", "Customer name", "Customer no.", "Bed", "Minutes",
                              "Paid with", "Staff", "Entered in system"],
              [11, 8, 11, 26, 12, 16, 9, 12, 10, 12],
              {"C": SHOPS, "H": ["Minutes", "Package"], "J": ["Yes"]})
    log_sheet("Sales log", ["Date", "Time", "Salon", "Customer name", "Customer no.", "What was bought", "Price £",
                            "Paid by", "Staff", "Entered in system"],
              [11, 8, 11, 26, 12, 26, 9, 10, 10, 12],
              {"C": SHOPS, "H": ["Card", "Cash"], "J": ["Yes"]})
    wb.active = 1
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


@app.get("/api/offline-list")
def offline_list(request: Request):
    body = build_offline_list()
    stamp = datetime.now(_UK).strftime("%Y-%m-%d_%H%M") if _UK else datetime.now().strftime("%Y-%m-%d_%H%M")
    audit(request, "offline_list_downloaded", "")
    return Response(body, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="Tanning Co offline list {stamp}.xlsx"'})


# ---------------------------------------------------------------------------
# Catch up after an outage: enter the offline Session log / Sales log with their real dates
# ---------------------------------------------------------------------------
OFFLINE_MAX_DAYS = 60
OFFLINE_MAX_ROWS = 500
YES_WORDS = {"yes", "y", "x", "done", "true", "1", "✓", "✔", "entered"}


class OfflineLine(BaseModel):
    kind: str                       # "session" or "sale"
    date: str                       # YYYY-MM-DD (UK)
    time: Optional[str] = ""        # HH:MM (UK)
    salon: Optional[str] = ""
    customer_id: Optional[int] = None
    customer_text: Optional[str] = ""
    bed: Optional[str] = ""
    minutes: Optional[int] = None
    paid_with: Optional[str] = ""   # minutes / package / "" (= work it out)
    product_id: Optional[int] = None
    product_text: Optional[str] = ""
    price: Optional[float] = None
    paid_by: Optional[str] = ""
    sheet: Optional[str] = ""
    row: Optional[int] = None
    marked: bool = False
    force: bool = False


class OfflineApply(BaseModel):
    lines: List[OfflineLine]


OFFLINE_FIELDS = set(getattr(OfflineLine, "model_fields", None) or OfflineLine.__fields__)


def _cell_text(v) -> str:
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    return str(v).strip()


def parse_log_date(v):
    if v is None or v == "":
        return None
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    t = _cell_text(v)
    m = re.fullmatch(r"(\d{4})-(\d{1,2})-(\d{1,2})", t)
    if m:
        y, mo, d = map(int, m.groups())
    else:
        m = re.fullmatch(r"(\d{1,2})[/.\-](\d{1,2})(?:[/.\-](\d{2,4}))?", t)
        if not m:
            return None
        d, mo = int(m.group(1)), int(m.group(2))
        y = int(m.group(3)) if m.group(3) else today().year
        if y < 100:
            y += 2000
    try:
        return date(y, mo, d)
    except ValueError:
        return None


def parse_log_time(v):
    """Returns 'HH:MM' or None."""
    if v is None or v == "":
        return None
    if isinstance(v, datetime):
        return v.strftime("%H:%M")
    if hasattr(v, "hour") and hasattr(v, "minute"):
        return f"{v.hour:02d}:{v.minute:02d}"
    if isinstance(v, (int, float)) and 0 <= v < 1:          # Excel time as a fraction of a day
        mins = round(v * 24 * 60)
        return f"{mins // 60:02d}:{mins % 60:02d}"
    t = _cell_text(v).lower().replace(" ", "")
    m = re.fullmatch(r"(\d{1,2})(?:[:.](\d{2}))?(am|pm)?", t)
    if not m:
        return None
    h, mi, ap = int(m.group(1)), int(m.group(2) or 0), m.group(3)
    if ap == "pm" and h < 12:
        h += 12
    if ap == "am" and h == 12:
        h = 0
    if h > 23 or mi > 59:
        return None
    return f"{h:02d}:{mi:02d}"


def uk_to_utc_str(d: date, hhmm: str) -> str:
    h, m = map(int, hhmm.split(":"))
    local = datetime(d.year, d.month, d.day, h, m, tzinfo=_UK) if _UK else datetime(d.year, d.month, d.day, h, m, tzinfo=timezone.utc)
    return local.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def match_product(c, text: str):
    """Work out which price-list item was written on the Sales log."""
    t = (text or "").lower()
    n = _norm(text)
    if not n:
        return None
    products = c.execute("SELECT id, code, name, price, minutes, category, period_unit, period_count FROM products WHERE archived = 0").fetchall()
    for p in products:
        if n in (_norm(p["name"]), _norm(p["code"]), _norm(re.sub(r"^special offer:\s*", "", p["name"], flags=re.I))):
            return p
    by_code = {p["code"]: p for p in products}
    if "unlimited" in t or "unltd" in t:
        unl = [p for p in products if p["category"] == "unlimited"]
        for word, lab in (("month", "monthly"), ("week", "weekly")):
            if word in t:
                hit = [p for p in unl if package_label(p) == lab]
                if hit:
                    return hit[0]
        return unl[0] if len(unl) == 1 else None
    if "cream" in t and "120" in t:
        return by_code.get("OFFER_120_CREAM")
    nums = re.findall(r"\d+", t)
    if not nums:
        return None
    num = int(nums[0])
    if "offer" in t:
        return by_code.get(f"OFFER_{num}_45" if num == 120 else f"OFFER_{num}_25" if num == 60 else "")
    if "pack" in t or "course" in t:
        return by_code.get(f"PACK_{num}")
    return by_code.get(f"MIN_{num}") or by_code.get(f"PACK_{num}")


def find_log_customer(c, number_text: str, name_text: str):
    """Customer from the log's 'Customer no.' (preferred) or exact name. Returns (row, problem)."""
    num = _cell_text(number_text).lstrip("#")
    name = (name_text or "").strip()
    if num:
        row = None
        if num.isdigit():
            row = c.execute("SELECT id, name, customer_number FROM customers WHERE CAST(customer_number AS TEXT) = ?", (num,)).fetchone()
            if not row:
                row = c.execute("SELECT id, name, customer_number FROM customers WHERE id = ? AND (customer_number IS NULL OR customer_number = '')",
                                (int(num),)).fetchone()
        if not row:
            return None, f"No customer with number {num}"
        if name and _norm(name.split()[0]) not in _norm(row["name"]):
            return None, f"Customer no. {num} is {row['name']}, not {name} - check the number"
        return row, None
    if not name:
        return None, "No customer written"
    rows = c.execute("SELECT id, name, customer_number FROM customers WHERE lower(trim(name)) = lower(?)", (name,)).fetchall()
    if len(rows) == 1:
        return rows[0], None
    if len(rows) > 1:
        return None, f"{len(rows)} customers are called {name} - add the customer no."
    return None, f"Couldn't find {name} - add the customer no. or enter this line by hand"


def offline_fingerprint(line: OfflineLine) -> str:
    parts = [line.kind, line.date, line.time or "", str(line.customer_id or ""), str(line.minutes or ""),
             (line.paid_with or "").lower(), str(line.product_id or ""), f"{line.price or 0:.2f}" if line.kind == "sale" else "",
             _norm(line.bed or "")]
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


def read_offline_workbook(data: bytes, c):
    """Turn the filled-in offline list into lines. Customer and product are matched here."""
    from openpyxl import load_workbook
    try:
        wb = load_workbook(io.BytesIO(data), data_only=True, read_only=True)
    except Exception:
        raise HTTPException(400, "That file couldn't be opened - upload the offline list Excel file (.xlsx)")
    lines = []
    found = False
    for sheet, kind in (("Session log", "session"), ("Sales log", "sale")):
        if sheet not in wb.sheetnames:
            continue
        found = True
        rows = list(wb[sheet].iter_rows(values_only=True))
        head_i = next((i for i, r in enumerate(rows[:10]) if r and any(_cell_text(v).lower() == "date" for v in r)), None)
        if head_i is None:
            continue
        heads = [_cell_text(v).lower() for v in rows[head_i]]

        def col(*names):
            for i, h in enumerate(heads):
                if any(h.startswith(n) for n in names):
                    return i
            return None
        ci = {k: col(*v) for k, v in {
            "date": ("date",), "time": ("time",), "salon": ("salon",), "name": ("customer name",),
            "number": ("customer no",), "bed": ("bed",), "minutes": ("minutes",), "paid_with": ("paid with",),
            "what": ("what was bought",), "price": ("price",), "paid_by": ("paid by",), "entered": ("entered",)}.items()}
        get = lambda r, k: r[ci[k]] if ci[k] is not None and ci[k] < len(r) else None
        for n, r in enumerate(rows[head_i + 1:], start=head_i + 2):
            if not r or all(v in (None, "") for v in r):
                continue
            if not any(_cell_text(get(r, k)) for k in ("name", "number", "minutes", "what")):
                continue
            if len(lines) >= OFFLINE_MAX_ROWS:
                break
            d = parse_log_date(get(r, "date"))
            tm = parse_log_time(get(r, "time"))
            line = {"kind": kind, "sheet": sheet, "row": n, "date": d.isoformat() if d else "",
                    "date_text": _cell_text(get(r, "date")), "time": tm or "", "time_text": _cell_text(get(r, "time")),
                    "salon": _cell_text(get(r, "salon")).title(), "customer_text": " ".join(
                        x for x in (_cell_text(get(r, "name")), ("#" + _cell_text(get(r, "number"))) if _cell_text(get(r, "number")) else "") if x),
                    "bed": _cell_text(get(r, "bed")), "paid_with": "", "paid_by": _cell_text(get(r, "paid_by")),
                    "marked": _cell_text(get(r, "entered")).lower() in YES_WORDS, "customer_id": None, "problem": ""}
            cust, prob = find_log_customer(c, _cell_text(get(r, "number")), _cell_text(get(r, "name")))
            if cust:
                line["customer_id"] = cust["id"]
            else:
                line["problem"] = prob
            if kind == "session":
                mt = _cell_text(get(r, "minutes"))
                line["minutes"] = int(mt) if mt.isdigit() else None
                pw = _cell_text(get(r, "paid_with")).lower()
                line["paid_with"] = "package" if pw.startswith(("pack", "unl")) else "minutes" if pw.startswith("min") else ""
            else:
                line["product_text"] = _cell_text(get(r, "what"))
                p = match_product(c, line["product_text"])
                line["product_id"] = p["id"] if p else None
                pr = _cell_text(get(r, "price")).replace("£", "").replace(",", "")
                try:
                    line["price"] = round(float(pr), 2) if pr else None
                except ValueError:
                    line["price"] = None
                    line["problem"] = line["problem"] or f"Price '{pr}' isn't a number"
            if not d:
                line["problem"] = line["problem"] or ("No date written" if not line["date_text"] else f"Date '{line['date_text']}' not understood - use dd/mm/yyyy")
            elif line["time_text"] and not tm:
                line["problem"] = line["problem"] or f"Time '{line['time_text']}' not understood - use e.g. 14:30"
            lines.append(line)
    if not found:
        raise HTTPException(400, "This file has no Session log or Sales log tab - upload the offline list you filled in")
    return lines


def check_offline_lines(c, lines: List[OfflineLine], applying=False):
    """Check every line in time order against the customer's balance, package and what's already entered.
    Status: ready / check (allowed if ticked) / problem / done / marked. Returns list of (status, message, info)."""
    t = today()
    order = sorted(range(len(lines)), key=lambda i: (lines[i].date or "9999", lines[i].time or "12:00", lines[i].kind != "sale", i))
    state = {}
    seen = {}
    results = [None] * len(lines)

    def cust_state(cid):
        if cid not in state:
            row = c.execute("SELECT name, package_expires, COALESCE(owed_minutes, 0) AS owed FROM customers WHERE id = ?", (cid,)).fetchone()
            state[cid] = {"name": row["name"], "lots": lot_minutes(c, cid), "owed": row["owed"],
                          "pkg_exp": row["package_expires"] or "", "pkg_used": {}} if row else None
        return state[cid]

    for i in order:
        ln = lines[i]
        info = {}
        st = None
        msg = ""
        try:
            d = date.fromisoformat(ln.date) if ln.date else None
        except ValueError:
            d = None
        if ln.kind not in ("session", "sale"):
            st, msg = "problem", "Unknown line type"
        elif not d:
            st, msg = "problem", "No valid date"
        elif d > t:
            st, msg = "problem", "The date is in the future"
        elif (t - d).days > OFFLINE_MAX_DAYS:
            st, msg = "problem", f"More than {OFFLINE_MAX_DAYS} days ago - ask a manager to add it by hand"
        elif ln.time and not re.fullmatch(r"\d{2}:\d{2}", ln.time):
            st, msg = "problem", "Time not understood"
        elif not ln.customer_id or not cust_state(ln.customer_id):
            st, msg = "problem", "Customer not found"
        cs = cust_state(ln.customer_id) if st is None else None
        if st is None and ln.kind == "session":
            if not ln.minutes or ln.minutes < 1 or ln.minutes > MAX_SESSION_MINUTES:
                st, msg = "problem", f"Minutes must be 1-{MAX_SESSION_MINUTES}"
        if st is None and ln.kind == "sale":
            p = c.execute("SELECT id, code, name, price, minutes, category, period_unit, period_count FROM products WHERE id = ?", (ln.product_id or 0,)).fetchone()
            if not p:
                st, msg = "problem", "Choose what was bought"
            elif ln.price is not None and (ln.price < 0 or ln.price > 2000):
                st, msg = "problem", "Price looks wrong"
            else:
                info["product"] = p
        fp = offline_fingerprint(ln)
        info["fingerprint"] = fp
        if st is None and c.execute("SELECT 1 FROM offline_entries WHERE fingerprint = ?", (fp,)).fetchone():
            st, msg = "done", "Already entered"
        if st is None and fp in seen:
            st, msg = "check", f"Looks the same as {lines[seen[fp]].sheet} row {lines[seen[fp]].row} - tick only if it really happened twice"
        if st is None and ln.marked and not ln.force:
            st, msg = "marked", "Ticked 'Entered in system' on the sheet - skipped"
        if st is None and ln.kind == "sale":
            p = info["product"]
            if p["category"] == "unlimited":
                start = d if not cs["pkg_exp"] or cs["pkg_exp"] <= d.isoformat() else date.fromisoformat(cs["pkg_exp"])
                new_exp = package_end(start, p)
                info["pkg"] = (package_label(p), new_exp)
                st, msg = "ready", f"Package ends {new_exp.strftime('%d/%m/%Y')}"
                cs["pkg_exp_new"] = new_exp.isoformat()
            else:
                back = min(cs["owed"], p["minutes"] or 0)
                st, msg = "ready", f"+{p['minutes']} min" + (f" ({back} pays back what they owed)" if back else "")
        if st is None and ln.kind == "session":
            pkg_active = bool(cs["pkg_exp"]) and d.isoformat() < cs["pkg_exp"]
            used = cs["pkg_used"].get(ln.date)
            if used is None:
                used = c.execute("SELECT COALESCE(SUM(minutes), 0) FROM package_uses WHERE customer_id = ? AND used_on = ?",
                                 (ln.customer_id, ln.date)).fetchone()[0]
            pay = (ln.paid_with or "").lower()
            if not pay:
                pay = "package" if pkg_active and used + ln.minutes <= PACKAGE_DAILY_MINUTES else "minutes"
            info["pay"] = pay
            if pay == "package":
                if not pkg_active:
                    st, msg = "check", "No unlimited package running on that date - tick to record it anyway"
                elif used + ln.minutes > PACKAGE_DAILY_MINUTES:
                    st, msg = "check", f"That's {used + ln.minutes} package min that day (limit {PACKAGE_DAILY_MINUTES}) - tick to record it anyway"
                else:
                    st, msg = "ready", f"Package: {PACKAGE_DAILY_MINUTES - used - ln.minutes} min left that day"
            else:
                bal_after = cs["lots"] - cs["owed"] - ln.minutes
                limit = -MAX_OWED_MINUTES if not pkg_active else 0
                if bal_after < limit:
                    st, msg = "check", (f"Takes them to {bal_after} min, past the limit ({limit}) - tick to record it anyway")
                else:
                    st, msg = "ready", f"Balance after: {bal_after} min"
        will_apply = st == "ready" or (applying and ln.force and st in ("check", "marked"))
        if will_apply:
            seen[fp] = i
            if ln.kind == "sale":
                if "pkg" in info:
                    cs["pkg_exp"] = info["pkg"][1].isoformat()
                else:
                    mins = info["product"]["minutes"] or 0
                    back = min(cs["owed"], mins)
                    cs["owed"] -= back
                    cs["lots"] += mins - back
            else:
                if info["pay"] == "package":
                    cs["pkg_used"][ln.date] = (cs["pkg_used"].get(ln.date) if ln.date in cs["pkg_used"] else
                                               c.execute("SELECT COALESCE(SUM(minutes), 0) FROM package_uses WHERE customer_id = ? AND used_on = ?",
                                                         (ln.customer_id, ln.date)).fetchone()[0]) + ln.minutes
                else:
                    take = min(cs["lots"], ln.minutes)
                    cs["lots"] -= take
                    cs["owed"] += ln.minutes - take
        results[i] = (st, msg, info, will_apply)
    return results


def apply_offline_line(c, ln: OfflineLine, info, who: str):
    d = date.fromisoformat(ln.date)
    when = uk_to_utc_str(d, ln.time or "12:00")
    cust = c.execute("SELECT name, shop FROM customers WHERE id = ?", (ln.customer_id,)).fetchone()
    salon = ln.salon if ln.salon in SHOPS else (cust["shop"] if cust["shop"] in SHOPS else "Unknown")
    if ln.kind == "session":
        room = f"{salon} {ln.bed or 'bed'} (offline log)".strip() if salon != "Unknown" else f"{ln.bed or 'Bed'} (offline log)"
        if info["pay"] == "package":
            c.execute("INSERT INTO package_uses (customer_id, used_on, minutes, room_name, created_at) VALUES (?, ?, ?, ?, ?)",
                      (ln.customer_id, ln.date, ln.minutes, room, when))
        else:
            take_minutes(c, ln.customer_id, ln.minutes, allow_minus=True)
        c.execute("""INSERT INTO sessions (customer_name, customer_id, room_name, shop, minutes, paid_with, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?)""", (cust["name"], ln.customer_id, room, salon, ln.minutes, info["pay"], when))
        c.execute("UPDATE customers SET visits = visits + 1 WHERE id = ?", (ln.customer_id,))
        detail = f"{ln.minutes} min session on {room}, {info['pay']}"
    else:
        p = info["product"]
        total = ln.price if ln.price is not None else p["price"]
        method = ((ln.paid_by or "Till").strip()[:20] + " (offline log)")
        c.execute("""INSERT INTO orders (customer_id, total, discount, payment_method, items, shop, staff, created_at)
                     VALUES (?, ?, 0, ?, ?, ?, ?, ?)""", (ln.customer_id, total, method, f"1x {p['name']}", salon, who, when))
        oid = c.lastrowid
        c.execute("""UPDATE customers SET orders = orders + 1, visits = visits + 1,
                            avg_spend = (avg_spend * orders + ?) / (orders + 1) WHERE id = ?""", (total, ln.customer_id))
        if "pkg" in info:
            kind, exp = info["pkg"]
            c.execute("UPDATE customers SET package_type = ?, package_expires = ? WHERE id = ?", (kind, exp.isoformat(), ln.customer_id))
        else:
            exp = add_months(d, MINUTES_VALID_MONTHS)
            add_minutes(c, ln.customer_id, p["minutes"] or 0, d, exp, p["name"], oid)
        c.execute("UPDATE orders SET expires_on = ? WHERE id = ?", (exp.isoformat(), oid))
        detail = f"{p['name']} £{total:.2f} ({method})"
    c.execute("INSERT INTO offline_entries (fingerprint, kind, customer_id, happened_at, detail, staff) VALUES (?, ?, ?, ?, ?, ?)",
              (info["fingerprint"], ln.kind, ln.customer_id, f"{ln.date} {ln.time or ''}".strip(), detail, who))
    return f"{cust['name']}: {detail}"


def offline_result_json(lines, results, c):
    out = []
    for ln, (st, msg, info, _) in zip(lines, results):
        cust = c.execute("SELECT name, customer_number FROM customers WHERE id = ?", (ln.customer_id or 0,)).fetchone()
        d = ln.model_dump() if hasattr(ln, 'model_dump') else ln.dict()
        d.update({"status": st, "message": msg,
                  "customer_name": cust["name"] if cust else "", "customer_number": (cust["customer_number"] if cust else None),
                  "product_name": info["product"]["name"] if "product" in info else "",
                  "pay": info.get("pay", "")})
        out.append(d)
    return out


@app.post("/api/offline/check")
async def offline_check(request: Request, file: UploadFile = File(...)):
    data = await file.read()
    if len(data) > 5 * 1024 * 1024:
        raise HTTPException(400, "That file is too big for an offline list")
    with db() as conn:
        c = conn.cursor()
        raw = read_offline_workbook(data, c)
        lines = [OfflineLine(**{k: v for k, v in r.items() if k in OFFLINE_FIELDS}) for r in raw]
        results = check_offline_lines(c, lines)
        out = offline_result_json(lines, results, c)
        for o, r in zip(out, raw):
            o["date_text"], o["time_text"] = r["date_text"], r["time_text"]
            if r["problem"]:
                o["status"], o["message"] = "problem", r["problem"]
        products = [dict(p) for p in c.execute("SELECT id, name, price FROM products ORDER BY sort").fetchall()]
    return {"lines": out, "products": products}


@app.post("/api/offline/apply")
def offline_apply(data: OfflineApply, request: Request):
    if not data.lines or len(data.lines) > OFFLINE_MAX_ROWS:
        raise HTTPException(400, "Nothing to enter")
    who = staff_name(request)
    with db() as conn:
        c = conn.cursor()
        c.execute("BEGIN IMMEDIATE")
        for ln in data.lines:
            ln.time = parse_log_time(ln.time) or "" if ln.time else ""
        results = check_offline_lines(c, data.lines, applying=True)
        order = sorted(range(len(data.lines)), key=lambda i: (data.lines[i].date or "9999", data.lines[i].time or "12:00",
                                                              data.lines[i].kind != "sale", i))
        entered = []
        for i in order:
            st, msg, info, will_apply = results[i]
            if will_apply:
                entered.append(apply_offline_line(c, data.lines[i], info, who))
        out = offline_result_json(data.lines, results, c)
        for o, (st, msg, info, will_apply) in zip(out, results):
            o["entered"] = will_apply
    if entered:
        audit(request, "offline_log_entered", f"{len(entered)} line(s): " + "; ".join(entered)[:450])
    return {"entered": len(entered), "lines": out,
            "message": f"{len(entered)} line{'s' if len(entered) != 1 else ''} entered" if entered else "Nothing was entered"}


@app.get("/api/offline/entered")
def offline_entered():
    with db() as conn:
        rows = conn.execute("""SELECT e.happened_at, e.kind, e.detail, e.staff, e.created_at, c.name
                               FROM offline_entries e LEFT JOIN customers c ON c.id = e.customer_id
                               ORDER BY e.id DESC LIMIT 100""").fetchall()
    return [dict(r) for r in rows]


@app.get("/print/hours-sheet")
def print_hours_sheet():
    return FileResponse(os.path.join(FRONTEND_DIR, "hours-sheet.html"))


@app.get("/print/offline-log")
def print_offline_log():
    return FileResponse(os.path.join(FRONTEND_DIR, "print-log.html"))


# ---------------------------------------------------------------------------
# Wages: photo of each salon's hours sheet -> hours per person per day -> pay (managers only)
# ---------------------------------------------------------------------------
log = logging.getLogger("tanning")
DEFAULT_PAY_RATE = 12.71
WAGE_DIR = os.environ.get("WAGE_DIR", os.path.join(os.path.dirname(DB_PATH) or ".", "wages"))
ANTHROPIC_API_URL = os.environ.get("ANTHROPIC_API_URL", "https://api.anthropic.com/v1/messages")
WAGES_MODEL = os.environ.get("ANTHROPIC_MODEL", "claude-sonnet-5-5")
DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
DAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]


def pay_rate() -> float:
    try:
        return float(get_setting("pay_rate", str(DEFAULT_PAY_RATE)))
    except ValueError:
        return DEFAULT_PAY_RATE


def week_monday(text: str) -> date:
    try:
        d = date.fromisoformat(text)
    except (TypeError, ValueError):
        raise HTTPException(400, "Choose the week")
    return d - timedelta(days=d.weekday())


AI_PROMPT = """This is a photo of the staff hours sheet for one salon of The Tanning Co. for the week starting {week}.
For every member of staff on the sheet, read the hours they worked on each day, exactly as the sheet shows.
It is usually The Tanning Co. "Weekly hours sheet": each line is one shift with Day, Staff name, Start, Finish, Hours
and Initials. Use the Hours column; if it's blank, work it out from Start and Finish. Use the line's Day (the day
label covers the lines beneath it until the next day). Ignore the weekly totals box except to check against.
- If hours are written (e.g. 7, 5.5, 7hrs), use them.
- If only times are written (e.g. 9-4, 4-8, 9am-7pm, 10-3), work out the hours from the times (9-4 = 7, 4-8 = 4).
- If someone worked two shifts on the same day, add them together and put both times in "times" (e.g. "9-4, 4-8").
- If the sheet is a rota with shift columns and just a name in a shift, use that shift's times from the sheet.
- Ignore crossed-out entries. Don't invent names you can't read: write what you can see and mark it unsure.
- Use the daily figures; if the sheet also has a total that doesn't match, say so in "notes".

Reply with JSON only, no other text, in exactly this form:
{{"staff": [{{"name": "Name as written", "days": [{{"day": "mon", "hours": 7, "times": "9-4", "unsure": false, "note": ""}}]}}],
  "notes": "anything the manager should check"}}
Days: mon, tue, wed, thu, fri, sat, sun. Leave out days a person didn't work.
Set "unsure": true (with a short note) for anything hard to read."""


def ai_read_rota(image: bytes, media_type: str, week: date):
    """Ask Claude to read the hours-sheet photo. Returns (lines, notes) or raises HTTPException."""
    key = os.environ.get("ANTHROPIC_API_KEY", "").strip().strip("\"'").strip()
    if key.upper().startswith("ANTHROPIC_API_KEY="):
        key = key.split("=", 1)[1].strip().strip("\"'")
    if not key:
        raise HTTPException(400, "Automatic reading isn't set up yet - add ANTHROPIC_API_KEY in Render (see the Wages window)")
    body = json.dumps({
        "model": WAGES_MODEL, "max_tokens": 4000,
        "messages": [{"role": "user", "content": [
            {"type": "image", "source": {"type": "base64", "media_type": media_type, "data": base64.b64encode(image).decode()}},
            {"type": "text", "text": AI_PROMPT.format(week=week.strftime("%A %d %B %Y"))},
        ]}],
    }).encode()
    req = urllib.request.Request(ANTHROPIC_API_URL, data=body, method="POST", headers={
        "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            reply = json.loads(r.read())
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = json.loads(e.read()).get("error", {}).get("message", "")
        except Exception:
            pass
        log.warning("Hours sheet reading failed: %s %s", e.code, detail)
        if e.code in (401, 403):
            hint = " It should start sk-ant-api03-." if not key.startswith("sk-ant-") else ""
            raise HTTPException(400, f"The Anthropic API key was refused ({detail or e.code}) - check ANTHROPIC_API_KEY in Render.{hint}")
        if "credit" in detail.lower():
            raise HTTPException(400, "The Anthropic account has no credit left - top it up at console.anthropic.com")
        raise HTTPException(502, f"Couldn't read the photo just now ({e.code}) - try again, or type the hours in")
    except Exception as e:
        log.warning("Hours sheet reading failed: %s", e)
        raise HTTPException(502, "Couldn't reach the photo reader - try again, or type the hours in")
    text = "".join(b.get("text", "") for b in reply.get("content", []) if b.get("type") == "text")
    m = re.search(r"\{.*\}", text, re.S)
    try:
        data = json.loads(m.group(0)) if m else None
    except ValueError:
        data = None
    if not isinstance(data, dict):
        raise HTTPException(502, "The photo couldn't be read - try a clearer photo, or type the hours in")
    lines = []
    for person in (data.get("staff") or [])[:40]:
        name = str(person.get("name") or "").strip()[:60]
        if not name:
            continue
        for d in (person.get("days") or [])[:14]:
            day = str(d.get("day") or "").lower()[:3]
            if day not in DAY_KEYS:
                continue
            try:
                hours = float(d.get("hours"))
            except (TypeError, ValueError):
                hours, d["unsure"] = 0.0, True
            lines.append({"staff_name": name, "day": DAY_KEYS.index(day), "hours": round(max(0.0, min(hours, 16.0)), 2),
                          "times": str(d.get("times") or "")[:40], "unsure": bool(d.get("unsure")),
                          "note": str(d.get("note") or "")[:120]})
    return lines, str(data.get("notes") or "")[:500]


def timesheet_json(c, ts_id: int):
    ts = c.execute("SELECT * FROM timesheets WHERE id = ?", (ts_id,)).fetchone()
    if not ts:
        raise HTTPException(404, "Timesheet not found")
    lines = [dict(r) for r in c.execute("SELECT staff_name, day, hours, times, unsure, note FROM timesheet_lines WHERE timesheet_id = ? ORDER BY id", (ts_id,))]
    rate = ts["rate"] or pay_rate()
    people = {}
    for ln in lines:
        p = people.setdefault(ln["staff_name"], {"name": ln["staff_name"], "hours": 0.0})
        p["hours"] += ln["hours"]
    for p in people.values():
        p["hours"] = round(p["hours"], 2)
        p["pay"] = round(p["hours"] * rate, 2)
    d = dict(ts)
    d.update({"lines": lines, "people": list(people.values()), "rate": rate,
              "total_hours": round(sum(p["hours"] for p in people.values()), 2),
              "total_pay": round(sum(p["pay"] for p in people.values()), 2),
              "has_photo": bool(ts["photo"])})
    return d


@app.get("/api/wages")
def wages_week(week: str):
    monday = week_monday(week)
    with db() as conn:
        c = conn.cursor()
        sheets = [timesheet_json(c, r["id"]) for r in
                  c.execute("SELECT id FROM timesheets WHERE week_start = ? ORDER BY shop", (monday.isoformat(),)).fetchall()]
    combined = {}
    for ts in sheets:
        for p in ts["people"]:
            row = combined.setdefault(p["name"].strip().lower(), {"name": p["name"], "hours": 0.0, "pay": 0.0, "shops": []})
            row["hours"] = round(row["hours"] + p["hours"], 2)
            row["pay"] = round(row["pay"] + p["pay"], 2)
            row["shops"].append(ts["shop"])
    return {"week_start": monday.isoformat(), "rate": pay_rate(), "shops": SHOPS, "days": DAY_NAMES,
            "ai_ready": bool(os.environ.get("ANTHROPIC_API_KEY", "").strip()),
            "timesheets": sheets, "people": sorted(combined.values(), key=lambda r: r["name"].lower()),
            "total_hours": round(sum(r["hours"] for r in combined.values()), 2),
            "total_pay": round(sum(r["pay"] for r in combined.values()), 2)}


@app.post("/api/wages/upload")
async def wages_upload(request: Request, shop: str, week: str, photo: UploadFile = File(...), read: str = "1"):
    if shop not in SHOPS:
        raise HTTPException(400, "Choose the salon")
    monday = week_monday(week)
    data = await photo.read() if photo else b""
    if not data or len(data) > 8 * 1024 * 1024:
        raise HTTPException(400, "Upload a photo under 8 MB")
    kind = ("image/jpeg", "jpg") if data.startswith(b"\xff\xd8\xff") else ("image/png", "png") if data.startswith(b"\x89PNG") else None
    if not kind:
        raise HTTPException(400, "Upload a photo (JPG or PNG)")
    with db() as conn:
        old = conn.execute("SELECT status FROM timesheets WHERE shop = ? AND week_start = ?", (shop, monday.isoformat())).fetchone()
    if old and old["status"] == "approved":
        raise HTTPException(400, f"{shop}'s wages for that week are approved - unlock them first to replace the photo")
    lines, notes, by_ai = [], "", 0
    if read == "1":
        lines, notes = ai_read_rota(data, kind[0], monday)
        by_ai = 1
    os.makedirs(WAGE_DIR, exist_ok=True)
    fname = f"{monday.isoformat()}_{shop.lower()}_{secrets.token_hex(4)}.{kind[1]}"
    with open(os.path.join(WAGE_DIR, fname), "wb") as f:
        f.write(data)
    with db() as conn:
        c = conn.cursor()
        old = c.execute("SELECT id, photo FROM timesheets WHERE shop = ? AND week_start = ?", (shop, monday.isoformat())).fetchone()
        if old:
            c.execute("DELETE FROM timesheet_lines WHERE timesheet_id = ?", (old["id"],))
            c.execute("UPDATE timesheets SET photo = ?, read_by_ai = ?, ai_notes = ?, rate = ?, created_by = ?, status = 'draft' WHERE id = ?",
                      (fname, by_ai, notes, pay_rate(), staff_name(request), old["id"]))
            ts_id = old["id"]
            if old["photo"]:
                try:
                    os.remove(os.path.join(WAGE_DIR, os.path.basename(old["photo"])))
                except OSError:
                    pass
        else:
            c.execute("INSERT INTO timesheets (shop, week_start, photo, rate, read_by_ai, ai_notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
                      (shop, monday.isoformat(), fname, pay_rate(), by_ai, notes, staff_name(request)))
            ts_id = c.lastrowid
        for ln in lines:
            c.execute("INSERT INTO timesheet_lines (timesheet_id, staff_name, day, hours, times, unsure, note) VALUES (?, ?, ?, ?, ?, ?, ?)",
                      (ts_id, ln["staff_name"], ln["day"], ln["hours"], ln["times"], int(ln["unsure"]), ln["note"]))
        result = timesheet_json(c, ts_id)
    audit(request, "wages_photo_uploaded", f"{shop} week of {monday.isoformat()}" + (f", read {len(lines)} day entries" if by_ai else ""))
    return result


class TimesheetLine(BaseModel):
    staff_name: str = Field(..., min_length=1, max_length=60)
    day: int = Field(..., ge=0, le=6)
    hours: float = Field(..., ge=0, le=16)
    times: Optional[str] = ""
    unsure: bool = False
    note: Optional[str] = ""


class TimesheetSave(BaseModel):
    lines: List[TimesheetLine] = []
    status: Optional[str] = None     # "approved" to approve, "draft" to unlock


@app.put("/api/wages/{ts_id}")
def wages_save(ts_id: int, data: TimesheetSave, request: Request):
    with db() as conn:
        c = conn.cursor()
        ts = c.execute("SELECT * FROM timesheets WHERE id = ?", (ts_id,)).fetchone()
        if not ts:
            raise HTTPException(404, "Timesheet not found")
        if data.status == "draft":
            c.execute("UPDATE timesheets SET status = 'draft', approved_by = NULL, approved_at = NULL WHERE id = ?", (ts_id,))
        else:
            if ts["status"] == "approved":
                raise HTTPException(400, "These wages are approved - unlock them first to change them")
            c.execute("DELETE FROM timesheet_lines WHERE timesheet_id = ?", (ts_id,))
            for ln in data.lines:
                if ln.hours > 0 and ln.staff_name.strip():
                    c.execute("INSERT INTO timesheet_lines (timesheet_id, staff_name, day, hours, times, unsure, note) VALUES (?, ?, ?, ?, ?, ?, ?)",
                              (ts_id, ln.staff_name.strip(), ln.day, round(ln.hours, 2), (ln.times or "")[:40], int(ln.unsure), (ln.note or "")[:120]))
            if data.status == "approved":
                c.execute("UPDATE timesheets SET status = 'approved', approved_by = ?, approved_at = ?, rate = ? WHERE id = ?",
                          (staff_name(request), now_str(), ts["rate"] or pay_rate(), ts_id))
        result = timesheet_json(c, ts_id)
    audit(request, "wages_" + (data.status or "saved"), f"{ts['shop']} week of {ts['week_start']}: {result['total_hours']} h £{result['total_pay']:.2f}")
    return result


@app.post("/api/wages/new")
def wages_new(shop: str, week: str, request: Request):
    """A blank timesheet to type into (no photo)."""
    if shop not in SHOPS:
        raise HTTPException(400, "Choose the salon")
    monday = week_monday(week)
    with db() as conn:
        c = conn.cursor()
        old = c.execute("SELECT id FROM timesheets WHERE shop = ? AND week_start = ?", (shop, monday.isoformat())).fetchone()
        if old:
            return timesheet_json(c, old["id"])
        c.execute("INSERT INTO timesheets (shop, week_start, rate, created_by) VALUES (?, ?, ?, ?)",
                  (shop, monday.isoformat(), pay_rate(), staff_name(request)))
        return timesheet_json(c, c.lastrowid)


@app.get("/api/wages/{ts_id}/photo")
def wages_photo(ts_id: int):
    with db() as conn:
        ts = conn.execute("SELECT photo FROM timesheets WHERE id = ?", (ts_id,)).fetchone()
    if not ts or not ts["photo"]:
        raise HTTPException(404, "No photo")
    path = os.path.join(WAGE_DIR, os.path.basename(ts["photo"]))
    if not os.path.exists(path):
        raise HTTPException(404, "Photo file missing")
    return FileResponse(path, headers={"Cache-Control": "private, no-store"})


@app.delete("/api/wages/{ts_id}")
def wages_delete(ts_id: int, request: Request):
    with db() as conn:
        ts = conn.execute("SELECT * FROM timesheets WHERE id = ?", (ts_id,)).fetchone()
        if not ts:
            raise HTTPException(404, "Timesheet not found")
        if ts["status"] == "approved":
            raise HTTPException(400, "Unlock the approved wages before deleting them")
        conn.execute("DELETE FROM timesheet_lines WHERE timesheet_id = ?", (ts_id,))
        conn.execute("DELETE FROM timesheets WHERE id = ?", (ts_id,))
    if ts["photo"]:
        try:
            os.remove(os.path.join(WAGE_DIR, os.path.basename(ts["photo"])))
        except OSError:
            pass
    audit(request, "wages_deleted", f"{ts['shop']} week of {ts['week_start']}")
    return {"ok": True}


class PayRate(BaseModel):
    rate: float = Field(..., gt=0, le=100)


@app.put("/api/wages-rate/set")
def wages_rate(data: PayRate, request: Request):
    if request.state.user["role"] != "admin":
        raise HTTPException(403, "Managers only")
    set_setting("pay_rate", f"{data.rate:.2f}")
    with db() as conn:   # timesheets not yet approved use the new rate; approved ones keep theirs
        conn.execute("UPDATE timesheets SET rate = ? WHERE status != 'approved'", (round(data.rate, 2),))
    audit(request, "pay_rate_changed", f"£{data.rate:.2f} an hour")
    return {"rate": round(data.rate, 2)}


@app.get("/api/wages/export/week")
def wages_export(week: str, request: Request):
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    w = wages_week(week)
    head_font, head_fill = Font(bold=True, color="FFFFFF"), PatternFill("solid", fgColor="2B211A")
    wb = Workbook()
    ws = wb.active
    ws.title = "Pay summary"
    ws.append([f"Wages - week starting {date.fromisoformat(w['week_start']).strftime('%d/%m/%Y')}"])
    ws["A1"].font = Font(bold=True, size=14)
    ws.append(["Name", "Salon(s)", "Hours", "Gross pay £"])
    for cell in ws[2]:
        cell.font, cell.fill = head_font, head_fill
    for r in w["people"]:
        ws.append([r["name"], ", ".join(sorted(set(r["shops"]))), r["hours"], r["pay"]])
    ws.append(["Total", "", w["total_hours"], w["total_pay"]])
    for cell in ws[ws.max_row]:
        cell.font = Font(bold=True)
    ws.append([])
    ws.append([f"Gross pay before tax and NI. Rate £{w['rate']:.2f} an hour (approved timesheets keep the rate they were approved at)."])
    for col, width in zip("ABCD", (26, 20, 10, 14)):
        ws.column_dimensions[col].width = width
    for ts in w["timesheets"]:
        sh = wb.create_sheet(ts["shop"])
        sh.append([f"{ts['shop']} - week starting {date.fromisoformat(ts['week_start']).strftime('%d/%m/%Y')} - "
                   + (f"approved by {ts['approved_by']}" if ts["status"] == "approved" else "NOT APPROVED YET")])
        sh["A1"].font = Font(bold=True, size=12)
        sh.append(["Name"] + DAY_NAMES + ["Hours", "Rate £", "Pay £"])
        for cell in sh[2]:
            cell.font, cell.fill = head_font, head_fill
        grid = {}
        for ln in ts["lines"]:
            row = grid.setdefault(ln["staff_name"], [0.0] * 7)
            row[ln["day"]] += ln["hours"]
        for p in ts["people"]:
            sh.append([p["name"]] + [h or None for h in grid.get(p["name"], [0] * 7)] + [p["hours"], ts["rate"], p["pay"]])
        sh.append(["Total"] + [None] * 7 + [ts["total_hours"], None, ts["total_pay"]])
        sh.column_dimensions["A"].width = 24
    out = io.BytesIO()
    wb.save(out)
    audit(request, "wages_exported", f"week of {w['week_start']}")
    return Response(out.getvalue(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="Wages week of {w["week_start"]}.xlsx"'})


def backup_email_due():
    last = get_setting("backup_last_emailed", "")
    try:
        return not last or (time.time() - float(last)) > BACKUP_EMAIL_EVERY_DAYS * 86400 - 3600
    except ValueError:
        return True


def maintenance_loop():
    """Hourly: expire minutes that are 12 months old; daily: make an Excel backup (emailed once a week)."""
    while True:
        try:
            with db() as conn:
                expire_due(conn)
            if backup_due():
                name = make_backup()
                if get_setting("backup_email_to", "") and backup_email_due():
                    ok, _ = send_backup_email(name)
                    if ok:
                        set_setting("backup_last_emailed", str(time.time()))
        except Exception as e:      # never let the loop die
            print("Maintenance error:", e)
        time.sleep(float(os.environ.get("MAINTENANCE_INTERVAL_SECONDS", "3600")))


if os.environ.get("DISABLE_MAINTENANCE") != "1":
    threading.Thread(target=maintenance_loop, daemon=True, name="maintenance").start()


# ---------------------------------------------------------------------------
# Email and SMS campaigns (admin) - only to customers who opted in
# ---------------------------------------------------------------------------
@app.get("/api/email/settings")
def get_email_settings():
    with db() as conn:
        row = conn.execute("SELECT smtp_host, smtp_port, smtp_user, from_email, from_name, (smtp_password IS NOT NULL AND smtp_password != '') AS has_password FROM email_settings WHERE id = 1").fetchone()
    d = dict(row) if row else {}
    d["password_from_env"] = bool(os.environ.get("SMTP_PASSWORD"))
    return d


@app.post("/api/email/settings")
def save_email_settings(settings: EmailSettings, request: Request):
    if not settings.smtp_host.strip() and (settings.smtp_user.strip() or settings.from_email.strip()):
        raise HTTPException(400, "Enter the SMTP server - for Gmail type smtp.gmail.com")
    with db() as conn:
        old = conn.execute("SELECT smtp_password FROM email_settings WHERE id = 1").fetchone()
        password = settings.smtp_password or (old["smtp_password"] if old else "")
        conn.execute("""INSERT OR REPLACE INTO email_settings (id, smtp_host, smtp_port, smtp_user, smtp_password, from_email, from_name)
                        VALUES (1, ?, ?, ?, ?, ?, ?)""",
                     (settings.smtp_host.strip(), settings.smtp_port, settings.smtp_user.strip(), password,
                      settings.from_email.strip(), settings.from_name.strip()))
    audit(request, "email_settings_changed")
    return {"message": "Email settings saved"}


def campaign_recipients(conn, channel: str, ids: Optional[List[int]]):
    field, contact = ("marketing_email", "email") if channel == "email" else ("marketing_sms", "phone")
    sql = f"SELECT id, name, {contact} AS contact, unsubscribe_token FROM customers WHERE {field} = 1 AND {contact} IS NOT NULL AND {contact} != ''"
    params = []
    if ids:
        sql += f" AND id IN ({','.join('?' * len(ids))})"
        params = ids
    return conn.execute(sql, params).fetchall()


@app.get("/api/campaign/counts")
def campaign_counts():
    with db() as conn:
        email = len(campaign_recipients(conn, "email", None))
        sms = len(campaign_recipients(conn, "sms", None))
    return {"email": email, "sms": sms}


@app.post("/api/email/campaign")
def send_campaign(campaign: CampaignEmail, request: Request):
    with db() as conn:
        settings = conn.execute("SELECT * FROM email_settings WHERE id = 1").fetchone()
        if not settings or not settings["smtp_host"]:
            raise HTTPException(400, "Email settings not set up yet. Go to Settings first.")
        customers = campaign_recipients(conn, "email", campaign.customer_ids)
    if not customers:
        raise HTTPException(400, "No customers have opted in to marketing emails yet")

    password = os.environ.get("SMTP_PASSWORD") or settings["smtp_password"]
    base_url = str(request.base_url).rstrip("/")
    sent = failed = 0
    errors = []
    try:
        server = smtp_connect(settings)
        for cust in customers:
            try:
                msg = MIMEMultipart()
                msg["From"] = f"{settings['from_name']} <{settings['from_email']}>"
                msg["To"] = cust["contact"]
                msg["Subject"] = campaign.subject
                unsub = f"{base_url}/unsubscribe?t={cust['unsubscribe_token']}"
                msg["List-Unsubscribe"] = f"<{unsub}>"
                body = campaign.body.replace("{name}", html.escape(cust["name"]))
                footer = f"""
                <br><br><hr style="border:none;border-top:1px solid #ddd;margin:20px 0">
                <small style="color:#666"><strong>The Tanning Co. Coventry</strong><br>
                Wyken: 50 Torcross Ave, CV2 3NQ &bull; 024 7665 9966<br>
                Earlsdon: 116 Albany Rd, CV5 6NG &bull; 024 7667 4922<br>
                www.thetanningco.co.uk<br><br>
                You're getting this because you asked for offers from us.
                <a href="{unsub}">Unsubscribe</a></small>"""
                msg.attach(MIMEText(body + footer, "html"))
                server.send_message(msg)
                sent += 1
            except Exception as e:
                failed += 1
                errors.append(f"{cust['contact']}: {e}")
        server.quit()
    except Exception as e:
        raise HTTPException(500, f"Could not connect to the email server: {e}")
    audit(request, "email_campaign_sent", f"'{campaign.subject}' to {sent} ({failed} failed)")
    return {"sent": sent, "failed": failed, "errors": errors[:5]}


@app.get("/api/sms/settings")
def get_sms_settings():
    with db() as conn:
        row = conn.execute("SELECT account_sid, from_number, (auth_token IS NOT NULL AND auth_token != '') AS has_token FROM sms_settings WHERE id = 1").fetchone()
    if row:
        return {"account_sid": row["account_sid"], "from_number": row["from_number"],
                "has_token": bool(row["has_token"]) or bool(os.environ.get("TWILIO_AUTH_TOKEN")), "configured": True}
    return {"configured": False, "has_token": bool(os.environ.get("TWILIO_AUTH_TOKEN"))}


@app.post("/api/sms/settings")
def save_sms_settings(settings: SMSSettings, request: Request):
    with db() as conn:
        old = conn.execute("SELECT auth_token FROM sms_settings WHERE id = 1").fetchone()
        token = settings.auth_token or (old["auth_token"] if old else "")
        conn.execute("INSERT OR REPLACE INTO sms_settings (id, account_sid, auth_token, from_number) VALUES (1, ?, ?, ?)",
                     (settings.account_sid.strip(), token, settings.from_number.strip()))
    audit(request, "sms_settings_changed")
    return {"message": "SMS settings saved"}


@app.post("/api/sms/campaign")
def send_sms_campaign(campaign: CampaignSMS, request: Request):
    from twilio.rest import Client as TwilioClient
    with db() as conn:
        settings = conn.execute("SELECT * FROM sms_settings WHERE id = 1").fetchone()
        if not settings or not settings["account_sid"]:
            raise HTTPException(400, "SMS settings not set up yet. Go to Settings first.")
        customers = campaign_recipients(conn, "sms", campaign.customer_ids)
    if not customers:
        raise HTTPException(400, "No customers have opted in to marketing texts yet")

    message = campaign.message.strip()
    if "stop" not in message.lower():
        message += " Reply STOP to opt out."
    client = TwilioClient(settings["account_sid"], os.environ.get("TWILIO_AUTH_TOKEN") or settings["auth_token"])
    sent = failed = 0
    errors = []
    for cust in customers:
        try:
            phone = cust["contact"].strip()
            phone = "+44" + phone[1:] if phone.startswith("0") else (phone if phone.startswith("+") else "+44" + phone)
            client.messages.create(body=message.replace("{name}", cust["name"]), from_=settings["from_number"], to=phone)
            sent += 1
        except Exception as e:
            failed += 1
            errors.append(f"{cust['contact']}: {e}")
    audit(request, "sms_campaign_sent", f"to {sent} ({failed} failed)")
    return {"sent": sent, "failed": failed, "errors": errors[:5]}


# ---------------------------------------------------------------------------
# Public: customer sign-up and "check my minutes"
# ---------------------------------------------------------------------------
@app.post("/api/public/register")
def public_register(data: PublicRegister, request: Request):
    ip = client_ip(request)
    if not signup_limiter.hit(ip):
        raise HTTPException(429, "Too many sign-ups from this connection. Please ask at the desk.")
    if data.website:   # honeypot field filled in = a bot
        raise HTTPException(400, "Sign-up failed")

    name = re.sub(r"\s+", " ", data.name).strip()
    if len(name) < 2 or len(name) > 80:
        raise HTTPException(400, "Please enter your full name")
    phone = normalise_phone(data.phone)
    if not valid_uk_mobile(phone):
        raise HTTPException(400, "Please enter a UK mobile number starting 07")
    email = (data.email or "").strip()
    if email and not valid_email(email):
        raise HTTPException(400, "That email address doesn't look right")
    if data.marketing_email and not email:
        raise HTTPException(400, "Add an email address to get offers by email")
    postcode = data.postcode.strip().upper()
    if not re.fullmatch(r"[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}", postcode):
        raise HTTPException(400, "Please enter a valid UK postcode")
    try:
        dob = date.fromisoformat(data.dob)
    except ValueError:
        raise HTTPException(400, "Please enter your date of birth")
    age = age_on(dob, date.today())
    if age < 18:
        raise HTTPException(400, "Sorry - by law you must be 18 or over to use a sunbed.")
    if age > 110:
        raise HTTPException(400, "Please check your date of birth")
    if data.shop not in SHOPS:
        raise HTTPException(400, "Please choose your salon")
    if data.skin_type not in SKIN_TYPES:
        raise HTTPException(400, "Please choose your skin type")
    if not data.declaration or not data.terms:
        raise HTTPException(400, "Please tick the declaration and the terms to continue")
    check_pin(data.pin)

    try:
        with db() as conn:
            c = conn.cursor()
            c.execute("""INSERT INTO customers (name, phone, email, postcode, shop, customer_number, dob, skin_type,
                                                 declaration_at, marketing_email, marketing_sms, consent_updated_at,
                                                 source, pin_hash, unsubscribe_token)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'self', ?, ?)""",
                      (name, phone, email, postcode, data.shop, next_customer_number(c), dob.isoformat(), data.skin_type,
                       now_str(), 1 if data.marketing_email else 0, 1 if data.marketing_sms else 0, now_str(),
                       hash_secret(data.pin), secrets.token_urlsafe(16)))
            new_id = c.lastrowid
            number = c.execute("SELECT customer_number FROM customers WHERE id = ?", (new_id,)).fetchone()[0]
            in_store = is_salon_device_key(c, data.device_key)
            how = "In store" if in_store else ("Automatic" if auto_approve_signups(c) else None)
            if how:
                c.execute("UPDATE customers SET auto_approved_at = ?, auto_approved_by = ? WHERE id = ?", (now_str(), how, new_id))
            conn.execute("INSERT INTO audit_log (username, action, detail, ip) VALUES (NULL, 'customer_self_signup', ?, ?)",
                         (f"#{new_id} {name}" + (" - signed up in store" if in_store else " - approved automatically" if how else ""), ip))
    except sqlite3.IntegrityError:
        raise HTTPException(400, "That mobile number is already registered. Please ask at the desk if you need help.")
    return {"ok": True, "customer_number": number, "skin_type_warning": data.skin_type == "1"}


def load_customer_session(request: Request):
    token = request.cookies.get(CUSTOMER_COOKIE)
    if not token:
        return None
    with db() as conn:
        row = conn.execute("SELECT customer_id, expires_at FROM customer_sessions WHERE token_hash = ?", (token_hash(token),)).fetchone()
    if not row or row["expires_at"] < now_str():
        return None
    return row["customer_id"]


@app.post("/api/customer/login")
def customer_login(data: CustomerLogin, request: Request):
    phone = normalise_phone(data.phone)
    ip = client_ip(request)
    key = f"{ip}|{phone}"
    phone_key = f"phone|{phone}"
    wait = customer_login_limiter.is_locked(key) or customer_login_limiter.is_locked(phone_key) or customer_login_ip_limiter.is_locked(ip)
    if wait:
        raise HTTPException(429, f"Too many attempts. Try again in {max(1, wait // 60)} minute(s) or ask at the desk.")
    with db() as conn:
        row = conn.execute("SELECT id, pin_hash FROM customers WHERE phone = ?", (phone,)).fetchone()
        if row and not row["pin_hash"]:
            customer_login_ip_limiter.fail(ip)
            raise HTTPException(400, "You haven't set a PIN yet. Please ask at the desk and we'll set one up for you.")
        if not row or not verify_secret(data.pin, row["pin_hash"]):
            customer_login_limiter.fail(key)
            customer_login_limiter.fail(phone_key)
            customer_login_ip_limiter.fail(ip)
            raise HTTPException(401, "Wrong phone number or PIN")
        customer_login_limiter.reset(key)
        token = new_token()
        expires = (datetime.now(timezone.utc) + timedelta(minutes=CUSTOMER_SESSION_MINUTES)).strftime("%Y-%m-%d %H:%M:%S")
        conn.execute("INSERT INTO customer_sessions (token_hash, customer_id, expires_at) VALUES (?, ?, ?)",
                     (token_hash(token), row["id"], expires))
    resp = JSONResponse({"ok": True})
    set_cookie(request, resp, CUSTOMER_COOKIE, token, CUSTOMER_SESSION_MINUTES * 60, same_site="lax")
    return resp


@app.post("/api/customer/logout")
def customer_logout(request: Request):
    token = request.cookies.get(CUSTOMER_COOKIE)
    if token:
        with db() as conn:
            conn.execute("DELETE FROM customer_sessions WHERE token_hash = ?", (token_hash(token),))
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(CUSTOMER_COOKIE, path="/")
    return resp


@app.get("/api/customer/me")
def customer_me(request: Request):
    cid = load_customer_session(request)
    if not cid:
        raise HTTPException(401, "Please log in")
    with db() as conn:
        expire_due(conn, cid)
        row = conn.execute("""SELECT name, customer_number, remaining_minutes, visits, package_type, package_expires,
                                     marketing_email, marketing_sms, shop, COALESCE(owed_minutes, 0) AS owed_minutes
                              FROM customers WHERE id = ?""", (cid,)).fetchone()
        if not row:
            raise HTTPException(401, "Please log in")
        d = dict(row)
        d["next_expiry_minutes"], d["next_expiry_on"] = next_expiry(conn, cid)
        d.update(package_status(conn, cid))
    return d


@app.get("/api/customer/my-history")
def customer_my_history(request: Request):
    cid = load_customer_session(request)
    if not cid:
        raise HTTPException(401, "Please log in")
    with db() as conn:
        rows = purchase_history(conn, cid, 20)
    return [{k: r[k] for k in ("items", "total", "created_at", "expires_on")} for r in rows]


@app.get("/unsubscribe")
def unsubscribe(t: str = ""):
    ok = False
    if t:
        with db() as conn:
            c = conn.execute("UPDATE customers SET marketing_email = 0, consent_updated_at = ? WHERE unsubscribe_token = ?", (now_str(), t))
            ok = c.rowcount > 0
    msg = "You've been unsubscribed from our marketing emails." if ok else "That unsubscribe link isn't valid. Please contact us and we'll remove you."
    return HTMLResponse(f"""<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Unsubscribe</title>
<link rel="stylesheet" href="/static/css/customer.css"></head>
<body><main class="wrap"><div class="brand"><span class="sun"></span>The Tanning Co.</div>
<div class="card"><h1>Email preferences</h1><p>{html.escape(msg)}</p></div></main></body></html>""")


# ---------------------------------------------------------------------------
# Pages
# ---------------------------------------------------------------------------
@app.get("/robots.txt")
def robots():
    return PlainTextResponse("User-agent: *\nDisallow: /\n")


@app.get("/favicon.ico")
def favicon():
    return FileResponse(os.path.join(STATIC_DIR, "icons", "favicon.ico"), media_type="image/x-icon")


@app.get("/manifest.webmanifest")
def manifest():
    """Lets Chrome / Edge / Safari install the staff system as a desktop or home-screen app."""
    return JSONResponse({
        "name": "The Tanning Co. Staff",
        "short_name": "Tanning Co",
        "description": "Bed board and customer system for The Tanning Co. Coventry",
        "id": "/",
        "start_url": "/",
        "scope": "/",
        "display": "standalone",
        "background_color": "#120e0b",
        "theme_color": "#120e0b",
        "icons": [
            {"src": "/static/icons/icon-192.png", "sizes": "192x192", "type": "image/png"},
            {"src": "/static/icons/icon-512.png", "sizes": "512x512", "type": "image/png"},
            {"src": "/static/icons/maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
        ],
    }, media_type="application/manifest+json")


@app.get("/customer.webmanifest")
def customer_manifest(request: Request):
    """Lets the customer page be installed as its own app. shop=1 is the salon PC / iPad
    version, which opens on "Check my minutes" and logs customers out by itself."""
    shop = request.query_params.get("shop") == "1"
    key = request.query_params.get("k", "")
    start = "/customer?shop=1" if shop else "/customer"
    if shop and key:
        with db() as conn:
            if is_salon_device_key(conn, key):
                start += "&k=" + key
    return JSONResponse({
        "name": "The Tanning Co. – Customer login" if shop else "The Tanning Co. – My minutes",
        "short_name": "Customer Login" if shop else "Tanning Co.",
        "description": "Check your minutes, expiry dates and packages at The Tanning Co.",
        "id": start,
        "start_url": start,
        "scope": "/customer",
        "display": "standalone",
        "background_color": "#fff7ef",
        "theme_color": "#fff7ef",
        "icons": [
            {"src": "/static/icons/icon-192.png", "sizes": "192x192", "type": "image/png"},
            {"src": "/static/icons/icon-512.png", "sizes": "512x512", "type": "image/png"},
            {"src": "/static/icons/maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
        ],
    }, media_type="application/manifest+json")


def site_url(request: Request) -> str:
    """The address staff use to reach the app (Render sits behind https)."""
    base = os.environ.get("PUBLIC_URL", "").strip().rstrip("/")
    if base:
        return base
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc
    scheme = request.headers.get("x-forwarded-proto", request.url.scheme).split(",")[0].strip()
    if not re.fullmatch(r"[A-Za-z0-9.\-]+(:\d+)?", host or ""):
        raise HTTPException(400, "Unexpected host")
    return f"{scheme}://{host}"


SHORTCUT_TARGETS = {
    # for=        (page,                 file name)
    "staff":    ("/login",             "The Tanning Co Staff"),
    "customer": ("/customer?shop=1",   "The Tanning Co Customer Login"),
}


@app.get("/api/shortcut/{kind}")
def desktop_shortcut(kind: str, request: Request):
    """A desktop shortcut file for the staff sign-in page or the in-salon customer login.
    Holds no login details."""
    target = request.query_params.get("for", "staff")
    if target not in SHORTCUT_TARGETS:
        raise HTTPException(404, "Unknown shortcut")
    page, title = SHORTCUT_TARGETS[target]
    if target == "customer":
        with db() as conn:
            page += "&k=" + salon_device_key(conn)
    base = site_url(request)
    link = base + page
    if kind == "windows":
        body = f"[InternetShortcut]\r\nURL={link}\r\nIconIndex=0\r\nIconFile={base}/favicon.ico\r\n"
        name, media = f"{title}.url", "application/internet-shortcut"
    elif kind == "mac":
        body = ('<?xml version="1.0" encoding="UTF-8"?>\n'
                '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
                f'<plist version="1.0"><dict><key>URL</key><string>{html.escape(link)}</string></dict></plist>\n')
        name, media = f"{title}.webloc", "application/x-apple-plist"
    else:
        raise HTTPException(404, "Unknown shortcut type")
    return Response(body, media_type=media,
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


@app.get("/api/shortcut-link")
def shortcut_link(request: Request):
    base = site_url(request)
    with db() as conn:
        key = salon_device_key(conn)
    return {"url": base + "/login", "customer_url": base + "/customer",
            "customer_salon_url": base + "/customer?shop=1&k=" + key}


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/")
def serve_staff_app():
    return FileResponse(os.path.join(FRONTEND_DIR, "index.html"))


@app.get("/login")
def serve_login(request: Request):
    if load_staff_user(request):
        return RedirectResponse("/", status_code=303)
    return FileResponse(os.path.join(FRONTEND_DIR, "login.html"))


@app.get("/customer")
def serve_customer():
    return FileResponse(os.path.join(FRONTEND_DIR, "customer.html"))


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("PORT", 8000))
    # proxy_headers lets us see the real visitor IP and https behind Render's proxy
    uvicorn.run(app, host="0.0.0.0", port=port, proxy_headers=True, forwarded_allow_ips="*")
