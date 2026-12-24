# Deploy Applantics LiveChat to a VPS — chat.applantics.com

The app runs on one Ubuntu server: **Node.js 22** runs the app, **SQLite** stores the data (one file, no database server), **Nginx** sits in front, and **Let's Encrypt** gives free HTTPS.

Time needed: about 45 minutes. Commands are shown as `$ command`; copy everything after the `$`.

---

## 0. Before you start

- [ ] A VPS with **Ubuntu 22.04 or 24.04**, at least 1 GB RAM, and its **public IP address** (example below: `203.0.113.10`).
- [ ] Access to the **DNS settings of applantics.com** (usually cPanel → *Zone Editor*, or where you bought the domain).
- [ ] On your PC: **stop the local server** (Ctrl+C) before step 9. One Telegram bot can only talk to one server.

---

## 1. Point chat.applantics.com to the VPS

In the DNS settings of **applantics.com**, add one record:

| Type | Name | Value | TTL |
|---|---|---|---|
| **A** | `chat` | your VPS IP, e.g. `203.0.113.10` | 300 |

Do **not** change the existing `@`, `www`, `mail` or `MX` records. Your website and email keep working as before.

Check it (wait 5–30 minutes). On your PC:

```
nslookup chat.applantics.com
```

It must show your VPS IP. Do not continue to step 8 (HTTPS) until it does.

---

## 2. Log in to the VPS and prepare it

```
$ ssh root@203.0.113.10
$ apt update && apt upgrade -y
$ apt install -y git nginx certbot python3-certbot-nginx build-essential python3 ufw
$ curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
$ apt install -y nodejs
$ node -v          # must print v22.x
```

Firewall (keeps only SSH and web open):

```
$ ufw allow OpenSSH
$ ufw allow 'Nginx Full'
$ ufw --force enable
```

A separate user for the app (safer than running as root):

```
$ adduser --system --group --home /opt/applantics-chat chat
```

---

## 3. Download the app

```
$ git clone -b applantics https://github.com/inzrauae/chat-.git /tmp/chat-src
$ cp -a /tmp/chat-src/. /opt/applantics-chat/ && rm -rf /tmp/chat-src
$ cd /opt/applantics-chat
$ npm ci --omit=dev
$ mkdir -p data backups
$ chown -R chat:chat /opt/applantics-chat
```

> If the GitHub repository is **private**, git asks for a username and password: use your GitHub username and a **personal access token** (GitHub → Settings → Developer settings → Personal access tokens → *Fine-grained*, read-only access to this repo) as the password.

---

## 4. Create the settings file (.env)

Generate the secrets (run each line, copy the output):

```
$ openssl rand -hex 32                 # → JWT_SECRET
$ openssl rand -hex 32                 # → SECRETS_KEY
$ npx --yes web-push generate-vapid-keys   # → WEB_PUSH_PUBLIC_KEY and WEB_PUSH_PRIVATE_KEY
```

Create the file:

```
$ nano /opt/applantics-chat/.env
```

Paste this and fill in the `<...>` values:

```
NODE_ENV=production
PORT=3000
APP_URL=https://chat.applantics.com

# Secrets — keep them; never change SECRETS_KEY later (it encrypts saved mailbox passwords)
JWT_SECRET=<first openssl output>
SECRETS_KEY=<second openssl output>

# Database (one file in /opt/applantics-chat/data)
DB_CLIENT=sqlite
SQLITE_FILE=./data/applantics.sqlite

# Your login (created automatically on first start)
PERSONAL_MODE=true
OWNER_EMAIL=<your email, e.g. admin@applantics.com>
OWNER_PASSWORD=<a strong password>
OWNER_NAME=<your name>
WORKSPACE_NAME=Applantics

# WhatsApp hotline in the chat widget
WHATSAPP_HOTLINE=0772718001
WHATSAPP_COUNTRY_CODE=94

# Browser notifications
WEB_PUSH_PUBLIC_KEY=<publicKey from web-push>
WEB_PUSH_PRIVATE_KEY=<privateKey from web-push>
WEB_PUSH_SUBJECT=mailto:admin@applantics.com

# Email sent by the system (agent invitations, password reset) — needed to invite agents.
# In the password, write @ as %40 and + as %2B (example: A+b@1 → A%2Bb%401)
MAIL_DRIVER=smtp
SMTP_URL=smtps://admin%40applantics.com:<encoded password>@mail.applantics.com:465
MAIL_FROM=Applantics Support <admin@applantics.com>
```

Save with **Ctrl+O, Enter, Ctrl+X**, then protect it:

```
$ chown chat:chat /opt/applantics-chat/.env && chmod 600 /opt/applantics-chat/.env
```

---

## 5. Create the database

```
$ cd /opt/applantics-chat
$ sudo -u chat npm run migrate
```

---

## 6. Start the app as a service (auto-restart, starts after reboot)

```
$ cp deploy/applantics-chat.service /etc/systemd/system/
$ systemctl daemon-reload
$ systemctl enable --now applantics-chat
$ systemctl status applantics-chat        # must say "active (running)"
$ curl http://127.0.0.1:3000/healthz      # must print {"ok":true}
```

The log should contain `[personal] Created owner login ...`:

```
$ journalctl -u applantics-chat -n 30
```

---

## 7. Nginx (web server in front of the app)

```
$ cp deploy/nginx-chat.applantics.com.conf /etc/nginx/sites-available/chat.applantics.com
$ ln -s /etc/nginx/sites-available/chat.applantics.com /etc/nginx/sites-enabled/
$ rm -f /etc/nginx/sites-enabled/default
$ nginx -t && systemctl reload nginx
```

---

## 8. HTTPS certificate (free, auto-renewing)

Only after `nslookup chat.applantics.com` shows the VPS IP:

```
$ certbot --nginx -d chat.applantics.com --redirect -m admin@applantics.com --agree-tos -n
```

Open **https://chat.applantics.com** — you should see the login page with the padlock. Log in with `OWNER_EMAIL` / `OWNER_PASSWORD`.

After the first login you can remove `OWNER_PASSWORD` from `.env` (the account stays). Change your password any time in *Settings → Your profile*.

---

## 9. Set up the dashboard (live server has a fresh database)

Everything you set up on your PC must be added again here.

1. **Websites & widget** → add the 4 websites:
   `Applantics` (https://applantics.com), `POSSystem.lk` (https://possystem.lk), `e-SMS.lk` (https://e-sms.lk), `AttendanceSystem.lk` (https://attendancesystem.lk).
2. **Integrations → Email inboxes** → *Add mailbox* for each address (admin@ / contact@applantics.com, admin@ / contact@possystem.lk, info@attendancesystem.lk, and the e-sms.lk ones once you have their correct password).
3. **Integrations → Telegram** — make sure the PC server is stopped, then:
   - In @BotFather: `/mybots` → @applantics_chatbot → *API Token* → **Revoke** (the old token was shared) and copy the new token.
   - *Connect a Telegram bot* → paste the new token → send the `/connect@applantics_chatbot CODE` line shown, **typed in full**, in your *Website support* group.
   - Every agent: open **t.me/applantics_chatbot** privately once and press **START**.
4. **Settings → Browser notifications** → *Enable notifications* → *Send test*.
5. **Team & departments** → invite your agents (they get an email link to create their login).

---

## 10. Put the chat widget on your 4 websites

For each website: dashboard → **Websites & widget → Install** → copy the one line, it looks like:

```html
<script async src="https://chat.applantics.com/widget.js" data-key="wk_XXXXXXXXXXXX"></script>
```

Paste it just before `</body>` on every page (WordPress: a "Header and Footer" plugin → *Footer*). Then press **Verify installation**.

Test on each site: open it in a private window, send a message, check it appears in the dashboard **and** in Telegram with the right website name, and that the WhatsApp button works.

---

## 11. Nightly backups and the watchdog

```
$ cd /opt/applantics-chat
$ cp deploy/applantics-backup.service deploy/applantics-backup.timer deploy/applantics-watchdog.service deploy/applantics-watchdog.timer /etc/systemd/system/
$ systemctl daemon-reload
$ systemctl enable --now applantics-backup.timer applantics-watchdog.timer
$ systemctl list-timers | grep applantics      # both must be listed
```

- **Backup:** every night at 04:00 Sri Lanka time, kept for 14 days in `/opt/applantics-chat/backups`. Copy one to your PC now and then:
  `scp root@203.0.113.10:/opt/applantics-chat/backups/applantics-*.sqlite .`
- **Watchdog:** every minute it checks the chat and the public address. After 3 failed checks in a row it restarts the chat (or Nginx) and posts in your Telegram support group; it posts again when it works. It also warns when the disk is 90% full or no backup was made for a day. Log: `journalctl -u applantics-watchdog -n 50`.
- **Outside monitor** (also catches the whole server being down): a free account at uptimerobot.com → *Add New Monitor* → HTTP(s), URL `https://chat.applantics.com/healthz`, every 5 minutes, alert by email or the mobile app.

---

## Updating the app later

On your PC, push the changes to GitHub (branch `applantics`). Then on the VPS:

```
$ cd /opt/applantics-chat
$ sudo -u chat node scripts/backup.js ./backups 14
$ sudo -u chat git pull            # or download again as in step 3
$ sudo -u chat npm ci --omit=dev
$ sudo -u chat npm run migrate
$ systemctl restart applantics-chat
```

---

## Checklist — is everything working?

| Check | How |
|---|---|
| App running | `systemctl status applantics-chat` → active (running) |
| HTTPS | https://chat.applantics.com shows the padlock |
| Login | your owner email/password opens the dashboard |
| Real-time | open the dashboard Inbox, send a widget message → appears instantly |
| Telegram | new chat appears in the group; 💬 Reply moves it to your private bot chat |
| Email | send an email to contact@applantics.com → appears in Inbox within a minute; reply arrives in Gmail |
| Notifications | Settings → Send test → browser notification |
| Backups | `ls /opt/applantics-chat/backups` the next day |

## Troubleshooting

| Problem | Fix |
|---|---|
| `502 Bad Gateway` | App not running: `journalctl -u applantics-chat -n 50` shows the error |
| `JWT_SECRET must be set in production` | Fill `JWT_SECRET` in `.env`, then `systemctl restart applantics-chat` |
| certbot fails | DNS not ready yet: wait until `nslookup chat.applantics.com` shows the VPS IP |
| Telegram silent | PC server still running with the same bot → stop it, reconnect the bot on the live dashboard |
| Mailbox "could not reach the mail server" | Some VPS providers block mail ports — ask them to allow outgoing ports **465** and **993** |
| Lead autopilot "cannot check mailboxes … port 25 is blocked" | Lead autopilot emails only verified addresses, and checks each mailbox with the recipient's mail server on port 25 (nothing is sent). Ask the VPS provider to allow outgoing port **25**. Test: `nc -vz gmail-smtp-in.l.google.com 25`. Also set the VPS IP's **reverse DNS (PTR)** to your APP_URL host (in the provider's panel): Outlook and others refuse to answer servers without it, and those addresses stay "not verified". Optional: `EMAIL_VERIFY_HELO` (default: the APP_URL host) and `EMAIL_VERIFY_FROM` (default `verify@` the main domain, e.g. verify@applantics.com) |
| Chat does not update live | Nginx WebSocket lines missing — use the provided Nginx file exactly |
