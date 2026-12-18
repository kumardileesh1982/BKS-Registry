# BKS SmartCheck - shared server edition (Powered by BKS IT)

Zero npm packages. Needs **Node.js 22.13 or newer** (uses the built-in SQLite).

## Test on your own computer
1. Install Node.js (LTS, 22.13+) from nodejs.org.
2. In this folder run `node server.js` (Windows: double-click `start.bat`).
3. Open http://localhost:3000
4. The first start prints the admin login in the terminal (`admin` / generated password). To choose your own on the very first run:
   `ADMIN_PASSWORD=YourPassword node server.js` (Windows: `set ADMIN_PASSWORD=YourPassword` first).
5. Admin > Import: choose the Jotform Excel file. Admin > Users: add volunteers. Admin > Desks: add desks.
6. Two-device test: open http://YOUR-PC-IP:3000 on another phone/computer on the same network (camera scanning needs HTTPS).

## Put it on your web server
- Upload this folder and run `node server.js` as a service (PM2, systemd, Windows service/NSSM, or your host's Node app feature). Port: `PORT=3000`.
- Put your normal web server in front as a reverse proxy with an HTTPS certificate (nginx, Apache, IIS ARR, Caddy).
  HTTPS is required for camera QR scanning. The proxy should send `X-Forwarded-Proto: https` (or set `HTTPS=1`) so the login cookie is Secure.
- Keep the `data/` folder: `bks.db` and `secret.key`. Back up both. If secret.key is lost, National ID searches stop matching.
  Change its location with `DATA_DIR=/path`.
- Excel import/export and the QR scanner load two small libraries from cdnjs.cloudflare.com, so desks need internet access (CSV export works without it).

## Roles
- Volunteer: check-in, accept payment (mark Paid), spot registration, reprint slips.
- Admin: all of that plus dashboard, import, reports, users, desks, and reversing a payment.
- Every login chooses a desk. Check-ins and payments are recorded with that desk and the volunteer name.

## Printing
Tick "Print slip after check-in" and choose B5 or B4. For direct printing start Chrome with
`--kiosk-printing "https://your-server/"`. Paper size and Draft/300 dpi are set in the printer preferences.

## Privacy
Full National IDs are not stored: only a keyed hash (for search and duplicate checks) and the last 4 digits. Reports and slips show the masked ID.
Passwords are hashed (scrypt). The audit log never contains National IDs.

## Hosting on Render.com
- Service type: **Web Service**, runtime **Node**, Build command `npm install`, Start command `npm start`.
- Node must be 22.13+ (the `.node-version` and `package.json` in this folder ask for it; or set env var `NODE_VERSION=22.13.0`).
- **Add a Persistent Disk** (Render paid plan), mount path `/var/data`, and set env var `DATA_DIR=/var/data`.
  Without a disk, Render erases the database on every deploy and restart (free instances also sleep).
- Set env var `ADMIN_PASSWORD` before the first start (otherwise the generated password is in the Logs tab).
- Render provides HTTPS, so camera scanning and secure cookies work.

## Confirmation email, bulk slips and drawing-sheet stickers

Set these environment variables on Render for the confirmation email (Gmail with an App Password):

- `GMAIL_USER` - the Gmail address that sends the emails
- `GMAIL_APP_PASSWORD` - the 16-character App Password (needs 2-step verification on that Google account)
- `MAIL_FROM_NAME` - optional sender name (default: BKS Chithrakala Club)
- `MAIL_EXTRA` - optional text that fills the `{extra}` placeholder in the email (for example event date and venue)

The email text, the slip content and the sticker content and layout can be edited by an admin in Admin -> Content and layout settings. Payment is approved only in this software; the Excel "status" column is no longer used.

Emails are queued and sent one every 5 seconds. Gmail allows about 500 emails per day.

Note: a stored, encrypted copy of each National ID is kept (key in `secret.key`) so the slip QR can be printed. Back up `secret.key` and do not share it.

## Jotform sync

Registrations are read from Jotform (read-only). Environment variables on Render:

- `JOTFORM_API_KEY` - an API key created in Jotform (Settings -> API) with **Read Access** only
- `JOTFORM_FORM_ID` - optional, default 263241397006454
- `JOTFORM_API_URL` - optional, use `https://eu-api.jotform.com` if the Jotform account is in the EU data centre
- `JOTFORM_SYNC_MINUTES` - optional, default 5 (0 turns automatic sync off)

New submissions are added, and a participant is updated only when their submission was edited in Jotform. Payment, check-in, seat, sticker and prize data are never changed by the sync. A person already imported from Excel is matched by CPR/passport number, so no duplicate is created. Admin -> "Check field mapping" shows which Jotform question goes to which field.

## Backup and restore

Admin -> "Backup and restore" downloads one encrypted file (`.bksbak`) with all data and the secret key. It needs the password chosen at backup time; without it the file cannot be opened. Restore replaces all current data with the backup and restarts the app (Render restarts it automatically; when running on a PC, start it again). The data that was replaced is kept in the `before-restore` folder inside the data directory. Backup files up to about 20 MB can be restored.

## Event switches (Admin -> Content and layout settings)

- Accept payments at desks: when off, volunteer logins cannot record payments (admin and manager still can).
- Drawing-sheet sticker linking: when off, all sticker linking is hidden; when on, a sticker is required at every check-in.

## Desks, reversing a check-in, slips per sheet

- Admin -> Desks table: each desk has a row of age-group tick boxes for check-in and an "Accept payments" tick box. A volunteer can record a payment only when both the master switch (Event switches) and their desk allow it. Admin and manager can always accept payments.
- Admin only: "Reverse check-in (admin)" on a checked-in participant removes the check-in and releases the sticker. The seat number stays used (never given to anyone else). The action and the reason are written to the activity log.
- Slip PDF: Content and layout settings -> "slips per sheet" prints several slips on one sheet (for example 2 x 2 on A4) with an optional dashed outline around each.
