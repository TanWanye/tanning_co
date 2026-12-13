"""One shared system for many salon businesses.

Each salon business (a "tenant") has its own SQLite database file, so one business can never
see another's customers. A small platform database lists the businesses, which features each
one has switched on, and the platform owner's login.

The business for a request is found from (in order): its own web address (custom domain),
the ?salon= code in a link, the salon cookie, or - when only one business exists - that one.
"""
import contextvars
import json
import os
import re
import sqlite3
import threading
from contextlib import contextmanager

# ---------------------------------------------------------------------------
# Feature switches. The platform owner ticks these per business (to sell plans).
# key: (group, label, description, on for new businesses)
# ---------------------------------------------------------------------------
FEATURES = {
    # Compliance
    "consultation": ("Compliance", "Consultation & consent record",
                     "Before a customer's first session staff record skin type, medication and health questions, "
                     "and the customer's consent. Asked again every 12 months.", True),
    "refusals": ("Compliance", "Refusals log",
                 "Record every refusal (no ID, under 18, skin type 1, health reasons). Refusing to start a session "
                 "without ID is logged automatically.", True),
    "skin1_block": ("Compliance", "Block skin type 1",
                    "Sessions can't be started for customers with skin type 1.", True),
    "session_limit": ("Compliance", "60 sessions a year warning",
                      "Warns staff when a customer reaches 60 sessions in 12 months; staff record that the customer "
                      "was advised before carrying on.", True),
    "bed_hours": ("Compliance", "Bed hours & tube register",
                  "Counts each bed's hours of use, records tube changes and warns when tubes are due.", True),
    "retention": ("Compliance", "Record keeping & data clean-up",
                  "Keeps session records for 3 years and lists customers who haven't visited for years so a "
                  "manager can remove their personal details.", True),
    # Security
    "encrypted_backups": ("Security", "Password-protected backups",
                          "Backup Excel files are locked with a password the manager chooses.", True),
    "manager_2fa": ("Security", "2-step sign-in for managers",
                    "Managers can (or must) use an authenticator app code as well as their password.", True),
    # Sales
    "online_booking": ("Sales", "Online bed booking",
                       "Customers book a bed time from their phone; staff see today's bookings on the bed board.", False),
    "gift_vouchers": ("Sales", "Gift vouchers",
                      "Sell gift vouchers with a code and redeem them against courses.", False),
    "minutes_report": ("Sales", "Unused minutes report",
                       "Shows minutes customers have paid for but not used, what they're worth, and what expires soon.", True),
    "card_payments": ("Sales", "Online card payments (Stripe)",
                      "Customers buy courses online from their account. Needs the salon's own Stripe account.", False),
    # Existing parts of the system, so they can be left out of cheaper plans
    "campaigns": ("Extras", "Email & SMS campaigns", "Send offers to customers who opted in.", True),
    "wages": ("Extras", "Wages", "Weekly hours sheets and pay.", True),
}

FEATURE_GROUPS = ["Compliance", "Security", "Sales", "Extras"]

SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$")


def default_features(all_on=False):
    return sorted(k for k, v in FEATURES.items() if all_on or v[3])


# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DB_PATH = os.environ.get("DATABASE_PATH", os.path.join(BASE_DIR, "glowboard.db"))
DATA_DIR = os.path.dirname(os.path.abspath(DEFAULT_DB_PATH))
PLATFORM_DB_PATH = os.environ.get("PLATFORM_DATABASE_PATH", os.path.join(DATA_DIR, "platform.db"))
TENANTS_DIR = os.environ.get("TENANTS_DIR", os.path.join(DATA_DIR, "tenants"))
DEFAULT_SLUG = os.environ.get("DEFAULT_SALON_CODE", "tanning-co")
DEFAULT_NAME = os.environ.get("DEFAULT_SALON_NAME", "The Tanning Co.")


@contextmanager
def platform_db():
    os.makedirs(os.path.dirname(PLATFORM_DB_PATH) or ".", exist_ok=True)
    conn = sqlite3.connect(PLATFORM_DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# The business a request belongs to
# ---------------------------------------------------------------------------
class Tenant:
    def __init__(self, row):
        self.id = row["id"]
        self.slug = row["slug"]
        self.name = row["name"]
        self.db_path = row["db_path"]
        self.active = bool(row["active"])
        self.domain = row["domain"] or ""
        self.plan = row["plan"] or ""
        try:
            self.features = set(json.loads(row["features"] or "[]"))
        except ValueError:
            self.features = set()
        # filled in from the business's own database (salons and rules)
        self.shops = ()
        self.all_shops = ()
        self.max_owed_minutes = 30
        self.package_daily_minutes = 15
        self.minutes_valid_months = 12
        self.max_session_minutes = 30
        self.ready = False

    def has(self, feature):
        return feature in self.features

    @property
    def data_dir(self):
        return os.path.dirname(os.path.abspath(self.db_path))

    @property
    def backup_dir(self):
        if self.slug == DEFAULT_SLUG and os.environ.get("BACKUP_DIR"):
            return os.environ["BACKUP_DIR"]
        return os.path.join(self.data_dir, "backups")

    def public(self):
        return {"slug": self.slug, "name": self.name, "features": sorted(self.features)}


_current = contextvars.ContextVar("tenant", default=None)
_registry = {}
_lock = threading.RLock()


def current():
    t = _current.get()
    if t is None:
        raise RuntimeError("No salon business selected for this request")
    return t


def current_or_none():
    return _current.get()


def use(tenant):
    """Make `tenant` the business for this request / job. Returns a token for reset()."""
    return _current.set(tenant)


def reset(token):
    _current.reset(token)


class _Proxy:
    """TEN.shops etc. always means the current business's value."""
    def __getattr__(self, name):
        return getattr(current(), name)


TEN = _Proxy()


# ---------------------------------------------------------------------------
# Platform database
# ---------------------------------------------------------------------------
def init_platform():
    with platform_db() as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("""CREATE TABLE IF NOT EXISTS businesses (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            slug TEXT UNIQUE NOT NULL,
            name TEXT NOT NULL,
            db_path TEXT NOT NULL,
            active INTEGER NOT NULL DEFAULT 1,
            features TEXT NOT NULL DEFAULT '[]',
            plan TEXT,
            domain TEXT,
            contact_name TEXT, contact_email TEXT, contact_phone TEXT,
            notes TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""")
        conn.execute("""CREATE TABLE IF NOT EXISTS platform_admins (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL COLLATE NOCASE,
            password_hash TEXT NOT NULL,
            totp_secret TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            last_login_at TEXT
        )""")
        conn.execute("""CREATE TABLE IF NOT EXISTS platform_sessions (
            token_hash TEXT PRIMARY KEY, admin_id INTEGER NOT NULL, expires_at TEXT NOT NULL
        )""")
        conn.execute("""CREATE TABLE IF NOT EXISTS platform_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT, at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            username TEXT, action TEXT, detail TEXT, ip TEXT
        )""")
        # The original single-salon database becomes the first business, with everything switched on
        if conn.execute("SELECT COUNT(*) FROM businesses").fetchone()[0] == 0:
            feats = [f for f in default_features(all_on=True) if f != "card_payments"]
            conn.execute("INSERT INTO businesses (slug, name, db_path, features, plan) VALUES (?, ?, ?, ?, 'Owner')",
                         (DEFAULT_SLUG, DEFAULT_NAME, os.path.abspath(DEFAULT_DB_PATH), json.dumps(feats)))
    load_registry()


def load_registry():
    with platform_db() as conn:
        rows = conn.execute("SELECT * FROM businesses ORDER BY id").fetchall()
    with _lock:
        seen = set()
        for r in rows:
            old = _registry.get(r["slug"])
            t = Tenant(r)
            if old is not None:      # keep the loaded salons and rules
                for k in ("shops", "all_shops", "max_owed_minutes", "package_daily_minutes",
                          "minutes_valid_months", "max_session_minutes", "ready"):
                    setattr(t, k, getattr(old, k))
            _registry[r["slug"]] = t
            seen.add(r["slug"])
        for slug in list(_registry):
            if slug not in seen:
                del _registry[slug]
    return all_tenants()


def all_tenants(active_only=False):
    with _lock:
        ts = list(_registry.values())
    return [t for t in ts if t.active] if active_only else ts


def get(slug):
    if not slug:
        return None
    with _lock:
        return _registry.get(str(slug).strip().lower())


def by_domain(host):
    host = (host or "").split(":")[0].strip().lower()
    if not host:
        return None
    for t in all_tenants():
        if t.domain and t.domain.lower() == host:
            return t
    return None


def fallback():
    """The original business, used for old links without a salon code (switch off with SALON_FALLBACK=0)."""
    if os.environ.get("SALON_FALLBACK", "1") == "0":
        return None
    t = get(DEFAULT_SLUG)
    return t if t and t.active else None


def only_one():
    ts = all_tenants(active_only=True)
    return ts[0] if len(ts) == 1 else None


def clean_slug(s):
    s = re.sub(r"[^a-z0-9-]+", "-", (s or "").strip().lower()).strip("-")
    s = re.sub(r"-{2,}", "-", s)
    return s


def new_business_db_path(slug):
    return os.path.join(TENANTS_DIR, slug, "salon.db")


def save_business(**fields):
    """Insert a business row. Returns its Tenant."""
    with platform_db() as conn:
        conn.execute("""INSERT INTO businesses (slug, name, db_path, features, plan, domain, contact_name, contact_email,
                                                contact_phone, notes)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                     (fields["slug"], fields["name"], fields["db_path"], json.dumps(sorted(fields.get("features") or [])),
                      fields.get("plan") or "", fields.get("domain") or "", fields.get("contact_name") or "",
                      fields.get("contact_email") or "", fields.get("contact_phone") or "", fields.get("notes") or ""))
    load_registry()
    return get(fields["slug"])


def update_business(slug, **fields):
    allowed = {"name", "active", "features", "plan", "domain", "contact_name", "contact_email", "contact_phone", "notes"}
    sets, args = [], []
    for k, v in fields.items():
        if k not in allowed or v is None:
            continue
        if k == "features":
            v = json.dumps(sorted(f for f in v if f in FEATURES))
        if k == "active":
            v = 1 if v else 0
        sets.append(f"{k} = ?")
        args.append(v)
    if sets:
        with platform_db() as conn:
            conn.execute(f"UPDATE businesses SET {', '.join(sets)} WHERE slug = ?", args + [slug])
    load_registry()
    return get(slug)


def business_rows():
    with platform_db() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM businesses ORDER BY id").fetchall()]


def log(username, action, detail="", ip=""):
    with platform_db() as conn:
        conn.execute("INSERT INTO platform_log (username, action, detail, ip) VALUES (?, ?, ?, ?)",
                     (username, action, (detail or "")[:500], ip))
