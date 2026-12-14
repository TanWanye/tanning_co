# Salon Management System

Staff bed board, customer accounts, minutes, reports and campaigns for tanning salons. It started as the system for
The Tanning Co. (Wyken and Earlsdon) and is now **one shared system that can be sold to many salon businesses**.

## One system, many salon businesses

* Each salon business has **its own database file**, so one business can never see another's customers.
* You (the platform owner) sign in at **`/platform`** to add a business, choose its features and pause it if needed.
* Each business gets its own links: staff sign in at `/login?salon=CODE`, customers use `/customer?salon=CODE`.
  The browser remembers the salon after the first visit. A business can also have its own web address (Details → Own web address).
* The Tanning Co. is the first business (code `tanning-co`). Old links without a salon code still open it.
* New businesses are created in `tenants/CODE/salon.db` next to the main database; the list of businesses is in `platform.db`.

### Setting up the owner login
In Render → Environment add `PLATFORM_ADMIN_USERNAME` and `PLATFORM_ADMIN_PASSWORD` (12+ characters), redeploy, then sign in
at `/platform` and turn on 2-step sign-in for the owner account.

### Feature switches (tick boxes per business on `/platform`)

| Group | Feature | What it does |
|---|---|---|
| Compliance | Consultation & consent record | Before the first session (and every 12 months) staff record skin type, medication, health questions and the customer's confirmation. Someone with a health flag can't be passed. |
| Compliance | Refusals log | Every refusal is logged (no ID, under 18, skin type 1, health). Refusing a session for no ID logs it automatically. Excel download for council checks. |
| Compliance | Block skin type 1 | Sessions can't start for skin type 1 (logged as a refusal). |
| Compliance | 60 sessions a year warning | At 60 sessions in 12 months staff must advise the customer; their choice is recorded. |
| Compliance | Bed hours & tube register | Hours per bed from sessions, tube changes recorded, warning when tubes are due. |
| Compliance | Record keeping & data clean-up | Lists customers inactive for 3+ years (no minutes left) so a manager can remove their personal details; anonymous records are kept. |
| Security | Password-protected backups | Backup Excel files are locked with the manager's backup password. Unlocked backups are never emailed. |
| Security | 2-step sign-in | Authenticator app codes + recovery codes. A business can make it compulsory for managers. |
| Sales | Online bed booking | Customers book from "Check my minutes"; staff see today's bookings on the bed board; Arrived puts them on the waiting list. |
| Sales | Gift vouchers | Sell, print and redeem vouchers (counted as takings once, when sold). |
| Sales | Unused minutes report | Minutes paid for but not used, their value, what expires soon. |
| Sales | Online card payments (Stripe) | Customers buy courses online with the salon's own Stripe account; minutes are added automatically. |
| Extras | Email & SMS campaigns, Wages | Existing features, now switchable so they can be left out of cheaper plans. |

The owner page has quick-pick plans (Basic / Standard / Pro) – change them in `static/js/platform.js`.

| Page | Who | What |
|---|---|---|
| `/` | Staff (signed in) | Bed board, customers, sales, queue, reports |
| `/login` | Staff | Sign in |
| `/customer` | Customers | Sign up, or check minutes with mobile number + PIN |


### Electricity cost (in the Unused minutes report)
Managers can enter, for each salon, the **unit rate it's paying now** (pence per kWh, from the latest
bill or contract) and the **average power of its beds** (kW, from the beds' rating plates). The report then shows:
* what a minute of tanning costs in electricity at each salon, next to what a minute sells for,
* the electricity needed to provide the unused minutes, and their value after electricity,
* bed electricity over the last 30 days, worked out from session times.
If only one salon has a rate, the others are estimated from it and the total is marked "~".
It's bed electricity only – not lighting, heating or the standing charge. Changes are recorded in the activity log.

## Security

* **Staff must sign in.** Each person has their own account. Every API route is closed unless
  signed in. There are two roles:
  * **Staff**: bed board, customers, sales, daily report. No delete button.
  * **Manager (admin)**: everything else too: campaigns, import/export, backups, special offers,
    deleting customers, email/SMS settings, staff accounts and the activity log.
* **Customers can only see their own account.** They use their mobile number + their own PIN.
  The old default PIN `1234` no longer works. Existing customers need staff to set a PIN
  (Customer → *Set PIN*).
* Passwords and PINs are stored hashed (scrypt). Sessions use secure, HttpOnly cookies.
* Sign-ins are rate limited: 5 wrong passwords locks that account for 15 minutes.
* **Activity log** (manager only) records sign-ins, customer changes, sales, campaigns and settings changes.
* The site is hidden from search engines (`robots.txt` + `noindex`), and the automatic `/docs` API page is switched off.
* Everything customers type is escaped before it's shown on staff screens.

## First-time setup on Render

1. In the Render dashboard → your service → **Environment**, add:
   * `ADMIN_USERNAME`, for example `manager`
   * `ADMIN_PASSWORD`, a long password (at least 10 characters)
2. Deploy. On first start the app creates that manager account. Sign in at `/login`.
3. Go to **More → Staff accounts** and add an account for each member of staff.
4. You can remove `ADMIN_PASSWORD` from Render afterwards. It's only used when no staff exist.

### Keep your data safe (important)

The database is a single SQLite file. On Render's **free** plan the disk is wiped on every deploy
and restart, which means **all customers and minutes would be lost**. To keep data:

1. Change the service to a paid instance (Starter or above). This also stops the 30-second
   "waking up" delay.
2. Add a **Disk** (Settings → Disks) mounted at `/var/data`, 1 GB is plenty.
3. Set environment variable `DATABASE_PATH=/var/data/glowboard.db`.

Back up regularly with **More → Export customers (Excel)**. Render disks also keep daily snapshots.

### Optional environment variables

| Variable | Use |
|---|---|
| `SMTP_PASSWORD` | Email password. If set, it's used instead of the one saved in Settings. |
| `TWILIO_AUTH_TOKEN` | Twilio token. If set, it's used instead of the one saved in Settings. |
| `STAFF_SESSION_HOURS` | How long staff stay signed in (default 12). |
| `SEED_DEMO_DATA=1` | Adds two demo customers to an empty database (testing only). |
| `PLATFORM_ADMIN_USERNAME` / `PLATFORM_ADMIN_PASSWORD` | Your owner login for `/platform` (only used when no owner account exists). |
| `SALON_FALLBACK=0` | Stop old links without a salon code opening The Tanning Co. |
| `DEFAULT_SALON_CODE`, `DEFAULT_SALON_NAME` | Code and name of the first business (default `tanning-co`, "The Tanning Co."). |

## Customer sign-up

Customers sign up at `/customer` (e.g. on a tablet at the desk or via a QR code). They give their name,
mobile, postcode, date of birth (must be 18+), salon, skin type, health declaration, marketing choices,
and choose a PIN.

New online sign-ups appear in **New sign-ups to check** on the bed board. Check photo ID, then press
**Mark ID checked**. Customers who choose **skin type 1** are flagged in red, because sunbeds aren't
recommended for that skin type.

## If the internet goes down: the offline list

* **More → Offline list (Excel)**, or the **Offline list** box on the bed board, downloads every customer's
  balance (including what they can use now, with the -30 minus allowance), package and 15-min allowance left today,
  next expiry, ID checked and notes. There's also a **Session log** and **Sales log** to fill in.
* The box on the bed board appears once a day on each computer until someone downloads the list (or presses
  "Not today"). Download it each morning at both salons.
* When the system is back, staff enter each logged session and sale, then tick "Entered in system".
* The list holds customer details, so keep it on the salon computer and delete old copies. Every download is
  recorded in the Activity log.

### Printable log sheets and catching up afterwards

* **More → Printable log sheets** opens blank Session log and Sales log sheets (A4 landscape) with the same
  columns as the Excel file. Print a few copies for each salon in advance.
* **More → Catch up after an outage** (any staff login):
  1. **Upload the filled-in offline list.** Every line on the Session log and Sales log is checked in time order:
     customer (by customer no., or exact name), date and time, minutes, the -30 limit, the 15-min-a-day package
     limit, and the product (written names like "60 min pack" are recognised; otherwise pick from the list).
     Lines show as Ready, Check (past a limit, or looks like a duplicate - tick only if sure), Problem (can't be
     entered), Ticked on sheet, or Already entered. Press **Enter ticked lines**.
  2. **Or enter a line by hand** from a paper log.
* Lines are entered with their **real date and time**, don't use a bed, and are marked "offline log" in the
  customer's history. Minutes bought offline expire 12 months from the day they were bought.
* The system remembers every line it has entered, so uploading the same sheet again can't enter anything twice.
  "Show lines already entered" lists them, and each batch is in the Activity log.
* Lines older than 60 days can't be entered this way.

## Settings (managers only)

**More → Settings: salons, beds & prices.** Everything that changes over time, without touching the code:
* **Salons & hours** – name, address, phone and opening hours (shown on the bed board, the customer page and the
  printed sheets). Add a salon, rename one (all its old customers, sales, sessions, wages and beds are renamed too),
  or close one (it and its beds disappear from the board; at least one salon stays open).
* **Beds** – rename, switch Stand-up / Lay-down, reorder, add or remove beds for each salon. A bed in use can't be
  removed; removed beds keep their past sessions.
* **Prices & offers** – edit any name, price, minutes or staff note, show/hide items (switch offers on and off), add
  new courses, packs, offers or unlimited packages of any length (e.g. 14 days, 3 months), reorder and remove.
  Changes apply to new sales only. The price list is no longer reset when the app restarts.
* **Rules** – how far into minus customers can go, minutes a day on unlimited packages, months before minutes
  expire, longest single session, and the staff pay rate.
* Every change is recorded in the Activity log. Staff logins, email & SMS and backups stay in the More menu.

## Wages (managers only)

**More → Wages.** Pick the week (Monday–Sunday), then for each salon **Upload photo** of that week's hours sheet.
* The photo is read automatically by Claude (Anthropic's AI): each person's hours for each day, exactly as written
  on the sheet (times like 9-4 are turned into hours; two shifts on one day are added together).
* The photo shows beside a grid of names × days. Anything hard to read is highlighted, and any notes (e.g. a total
  on the sheet that doesn't match) are shown at the top. Check and correct, then **Approve** – approved weeks are
  locked (Unlock to change them).
* Pay = hours × the pay rate (**£12.71**, change it with "Change"; approved weeks keep the rate they were approved at).
  Someone who works at both salons is added together by name. **Download Excel** gives a pay summary plus each
  salon's grid. Figures are gross pay, before tax and NI.
* No photo, or reading not set up? **Type hours in** gives an empty grid.
* **Weekly hours sheet:** in the Wages window each salon has "Print hours sheet for w/c …" (or go to
  `/print/hours-sheet`). One A4 page: one line per person per shift with Day, Name, Start, Finish, Hours and Initials,
  plus a weekly totals box. The photo reader is set up for this layout.
* Photos are kept on the disk (`/data/wages`) and wages are in the daily backup's **Wages** sheet.

**Switching on automatic reading:** create an API key at console.anthropic.com (add a little credit under
Billing), then in Render → Environment add `ANTHROPIC_API_KEY` = the key and save. Optional: `ANTHROPIC_MODEL`
to choose the model (default `claude-sonnet-5-5`). The photo is sent to Anthropic only to be read.

## Desktop shortcut and sharing the link

**More → Desktop shortcuts & links** (everyone signed in):
* **Install on this computer** (Chrome / Edge) adds a Tanning Co. icon to the desktop and start menu that opens
  the system in its own window. Where the button isn't offered, the window shows the browser's own steps
  (iPhone/iPad: Share → Add to Home Screen).
* **Copy link / Share / Email link** sends the sign-in address to the team.
* **Windows / Mac shortcut file** downloads a file to save on a desktop or send to someone.
* The link only opens the sign-in page and holds no login details. Everyone signs in with their own
  account: managers get manager options, staff get staff options.
* Optional: set `PUBLIC_URL` (e.g. a custom domain) in Render to choose the address used in links.

### Customer login on the salon PC or iPad
The same window has a **Customer login – salon PC or iPad** section:
* **Set up this device** opens the customer page in salon mode (`/customer?shop=1`) with set-up steps:
  iPad – Safari → Share → Add to Home Screen; PC – press **Install** (Chrome / Edge).
  This puts a **Customer Login** icon on the device.
* **PC / Mac shortcut file** – a desktop shortcut to the same page, if you'd rather not install it.
* Salon mode opens on **Check my minutes**, never keeps a previous customer signed in, doesn't let the
  browser save numbers or PINs, and logs the customer out after 60 seconds without a tap (with a countdown).
  An unfinished sign-up form is cleared after 3 minutes.
* **Customers' own phones** – copy the plain `/customer` link to send out or put on a poster.
* **New customers who sign up on the salon PC / iPad are approved straight away** – they never appear in
  "New sign-ups to check". The salon link carries a secret key so this only works on your own devices;
  if it ever gets shared, managers can press **Settings → Rules → Change the salon PC / iPad link** and set the
  devices up again. Sign-ups from home still wait for a manager, unless **Also approve sign-ups from home
  automatically** is ticked in the same place. Their profile shows "Signed up in store" or "Approved automatically".

## Finding customers
The search box finds customers by **name, mobile number, postcode, email or customer number**.
Postcodes and phone numbers work with or without spaces, and you can combine them – every word you type
has to match, e.g. `CV5 6NG 07700 900213`, `Smith CV2` or `CV5` for everyone in that area.

## Courses, special offers and the waiting list

* **Add courses to account** (customer profile) lists special offers first, then single sessions,
  minute packs and unlimited packages. Packs and offers are added to the customer's balance as minutes.
* **Special offers**: managers switch each offer on or off under **More → Special offers**
  (or "Manage offers" in the Add courses list). Hidden offers can't be sold. The setting is kept
  when the app restarts. Offer prices and wording are in `PRICE_LIST` at the top of `backend/main.py`.
  * Special Offer: 120 mins for £45
  * Special Offer: 60 mins for £25
  * Special Offer: 120 mins + FREE bottle of cream (worth £19.95) for £61. Staff get a reminder to hand over the cream.
* **Unlimited weekly / monthly packages** add **no minutes**. The customer can use up to **15 minutes a day**
  (one or more sessions) until the package ends: 7 days, or one calendar month, from the date bought.
  Buying another package while one is running adds the time on after it. The profile shows the package,
  its end date and the minutes left today. If a customer has a package and minutes, staff choose
  "Pay with" when starting a session.
* **Waiting list**: when starting a session, beds in use show "+ Waiting list". If every bed is busy,
  there's a "next free bed" option. A customer can also be added from their profile. The minutes (and
  package or minutes) are chosen when they join the list. When their bed is free the bed shows
  **Start {name}** – one press starts the timer and takes the minutes. Starting removes them from the list.
* **Finish and clean**: while a session runs, **Finish** ends it early (e.g. a mistake). When the time is up the bed
  shows **Clean bed** and a **Cleaned – bed ready** button; pressing it frees the bed (and offers it to whoever is
  waiting next).

## Going into minus (up to 30 minutes)

* A customer paying with minutes can go into minus down to **-30**, including a new customer with no minutes.
  The start window warns staff, and the profile shows the minus in red ("Owes 12 min").
* Their next purchase (or existing minutes added) pays the minus back first, and the rest is their balance:
  e.g. at -12, buying a 30 MIN Pack leaves 18. Staff see this in the confirmation message, and the minutes table
  shows "18 of 30 (12 paid back what was owed)".
* Customers with an unlimited package running can't go into minus: they have 15 min a day plus any minutes
  they've bought.
* The limit is `MAX_OWED_MINUTES` near the top of `backend/main.py`. The backup's Customers sheet has an
  `owed_minutes` column.

## Minutes expire after 12 months

* Every purchase is stored as its own lot of minutes with an expiry date: **12 months** after it was bought.
  Unlimited weekly/monthly packages have no minutes; they end 7 days / 1 month after purchase.
* Minutes are used **soonest-expiring first**. The customer profile shows "Next to expire" and a
  "Minutes by expiry date" table. Every purchase in the profile (and on the customer's `/customer` page)
  shows its expiry date, or "Package ends" date, including any carried-over balance.
* Expired minutes are removed automatically (checked hourly and whenever a customer is opened) and
  logged in the Activity log.
* **Upgrading:** balances that existed before this version are carried over and expire 12 months from
  the day the new version first starts.
* **Existing minutes:** in *Add courses to account* → *Add existing minutes*, staff can add any number of
  minutes a customer already has (for example from a paper card), with the date they were bought.
  No charge is taken, the 12-month expiry runs from that date, and it's recorded in the Activity log.
  Staff can carry over existing minutes **once per customer** – the button then disappears for them.
  Managers can add existing minutes as often as needed.

## Photo ID at the first session (18+)
The first time any customer goes on a bed, the app asks staff to confirm they've seen photo ID showing the
customer is 18 or over (choose the ID type, then **Photo ID seen – 18 or over**). It's asked once per customer
and saved on their profile with the staff member's name and the date, and written to the audit log.
**No ID – don't start** leaves the bed free and takes no minutes. This applies to every way of starting a bed
(Start session, the waiting list and the queue). A customer whose date of birth shows they're under 18 can't
be started at all. Customers who already had their ID checked aren't asked again.

## In-store ID check

* The *New customer* form has a **Photo ID checked in store** box with the type of ID seen. The date of
  birth from the ID is required when it's ticked, and under-18s can't be saved.
* Customers without a check show an **ID check in store** button on their profile.

## Daily backups (Excel)

* Every day the app saves **all data** to an Excel file: customers, minutes (with expiry), sales,
  sessions, waiting list, products, staff (no passwords) and the activity log. Passwords, PINs and
  email/SMS secrets are never included.
* Managers: **More → Backups (Excel)** to download any backup or make one now. The newest 45 are kept (about 6 weeks).
* Files are saved in a `backups` folder next to the database (`/data/backups` on your Render disk), so
  they're lost if the disk is lost. **Download one regularly and keep it somewhere else.**
* Settings (optional): `BACKUP_DIR`, `BACKUP_KEEP` (default 45), `BACKUP_EVERY_DAYS` (default 1),
  `BACKUP_EMAIL_EVERY_DAYS` (default 7).
* **Emailed weekly:** once a week the latest daily backup is emailed as an attachment to **wkinsella1908@gmail.com**
  (change or clear the address under More → Backups; "Email latest backup now" sends one straight away).
  It uses the email account in More → Email & SMS settings. For a Gmail sending account, turn on 2-step
  verification and use an *app password* (smtp.gmail.com, port 587). The result of the last email is shown
  on the Backups screen and in the Activity log.
* The backup contains customers' personal details, so keep that inbox secure and delete old copies you
  no longer need.

## Marketing (UK GDPR / PECR)

Email and SMS campaigns **only go to customers who have opted in**. Online sign-ups choose for themselves.
For other customers, staff can tick the boxes in *Edit* once the customer has agreed.
Imported customers are not opted in automatically.

* Every email includes an unsubscribe link (`/unsubscribe`).
* Texts get "Reply STOP to opt out." added. Check that STOP handling is switched on for your Twilio number.

## Running locally

```bash
pip install -r requirements.txt
cd backend
ADMIN_USERNAME=manager ADMIN_PASSWORD='choose-a-long-password' python main.py
```

Then open http://localhost:8000 (staff) or http://localhost:8000/customer.

## Excel import

Columns **Name** and **Phone** are required. **Email** is optional. Numbers already on the system are skipped.

## Files

* `backend/main.py`: the app (FastAPI + SQLite)
* `backend/security.py`: password hashing, sessions, rate limiting
* `frontend/`: `index.html` (staff board), `login.html`, `customer.html`
* `static/css`, `static/js`: styles and scripts (kept out of the HTML so a strict security policy can be used)
