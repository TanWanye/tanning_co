"""Security helpers: password hashing, session tokens and simple rate limiting.

Uses only the Python standard library so no extra packages are needed.
"""
import hashlib
import hmac
import secrets
import threading
import time

# scrypt parameters (OWASP-recommended minimums)
_SCRYPT_N = 2 ** 14
_SCRYPT_R = 8
_SCRYPT_P = 1


def hash_secret(secret: str) -> str:
    """Hash a password or PIN. Returns 'scrypt$salt$hash' (hex)."""
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(secret.encode("utf-8"), salt=salt,
                            n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P, dklen=32)
    return f"scrypt${salt.hex()}${digest.hex()}"


def verify_secret(secret: str, stored: str) -> bool:
    if not stored or not secret:
        return False
    try:
        algo, salt_hex, hash_hex = stored.split("$")
        if algo != "scrypt":
            return False
        digest = hashlib.scrypt(secret.encode("utf-8"), salt=bytes.fromhex(salt_hex),
                                n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P, dklen=32)
        return hmac.compare_digest(digest.hex(), hash_hex)
    except (ValueError, TypeError):
        return False


def new_token() -> str:
    """A random, unguessable session token."""
    return secrets.token_urlsafe(32)


def token_hash(token: str) -> str:
    """Only the hash of a token is stored, so a leaked database can't be used to log in."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


class RateLimiter:
    """Counts failures per key and locks the key out for a while after too many.

    In-memory: resets if the server restarts, which is acceptable for a single
    small instance.
    """

    def __init__(self, max_failures: int, window_seconds: int, lockout_seconds: int):
        self.max_failures = max_failures
        self.window = window_seconds
        self.lockout = lockout_seconds
        self._failures = {}   # key -> list of timestamps
        self._locked = {}     # key -> unlock time
        self._lock = threading.Lock()

    def is_locked(self, key: str) -> int:
        """Returns seconds remaining on a lockout, or 0."""
        with self._lock:
            until = self._locked.get(key, 0)
            now = time.time()
            if until > now:
                return int(until - now) + 1
            self._locked.pop(key, None)
            return 0

    def fail(self, key: str) -> None:
        with self._lock:
            now = time.time()
            hits = [t for t in self._failures.get(key, []) if now - t < self.window]
            hits.append(now)
            self._failures[key] = hits
            if len(hits) >= self.max_failures:
                self._locked[key] = now + self.lockout
                self._failures.pop(key, None)

    def hit(self, key: str) -> bool:
        """Counts an attempt (success or not). Returns False if over the limit."""
        if self.is_locked(key):
            return False
        self.fail(key)
        return True

    def reset(self, key: str) -> None:
        with self._lock:
            self._failures.pop(key, None)
            self._locked.pop(key, None)


# ---------------------------------------------------------------------------
# 2-step sign-in: time-based codes (RFC 6238), as used by Google Authenticator,
# Microsoft Authenticator, Authy etc. Standard library only.
# ---------------------------------------------------------------------------
import base64 as _b64
import struct as _struct
import urllib.parse as _urlparse


def new_totp_secret() -> str:
    return _b64.b32encode(secrets.token_bytes(20)).decode("ascii").rstrip("=")


def _totp_at(secret: str, counter: int, digits: int = 6) -> str:
    key = _b64.b32decode(secret.upper() + "=" * (-len(secret) % 8))
    mac = hmac.new(key, _struct.pack(">Q", counter), hashlib.sha1).digest()
    off = mac[-1] & 0x0F
    code = (_struct.unpack(">I", mac[off:off + 4])[0] & 0x7FFFFFFF) % (10 ** digits)
    return str(code).zfill(digits)


def totp_now(secret: str, at: float = None) -> str:
    return _totp_at(secret, int((at or time.time()) // 30))


def verify_totp(secret: str, code: str, window: int = 1, at: float = None) -> bool:
    """Accepts the current code and the ones either side (phones can be a few seconds out)."""
    code = "".join(ch for ch in str(code or "") if ch.isdigit())
    if not secret or len(code) != 6:
        return False
    step = int((at or time.time()) // 30)
    return any(hmac.compare_digest(_totp_at(secret, step + d), code) for d in range(-window, window + 1))


def totp_uri(secret: str, account: str, issuer: str) -> str:
    label = _urlparse.quote(f"{issuer}:{account}")
    return f"otpauth://totp/{label}?secret={secret}&issuer={_urlparse.quote(issuer)}&digits=6&period=30"


def qr_svg_data_uri(text: str) -> str:
    """A QR code as an inline SVG image (works with the page's strict security policy)."""
    try:
        import qrcode
        import qrcode.image.svg
    except ImportError:
        return ""
    img = qrcode.make(text, image_factory=qrcode.image.svg.SvgPathImage, box_size=10, border=2)
    svg = img.to_string()
    if isinstance(svg, str):
        svg = svg.encode("utf-8")
    return "data:image/svg+xml;base64," + _b64.b64encode(svg).decode("ascii")


def new_recovery_codes(n: int = 8):
    return ["-".join(secrets.token_hex(2) for _ in range(2)) for _ in range(n)]
