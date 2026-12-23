# CloudDrive

A self-hosted drive in the spirit of Google Drive and Dropbox. Files live on your Linux server's disk, or are encrypted and stored on Telegram. Vietnamese and English, light and dark, works on phones. Previews images, video, audio, PDF, text, Word, Excel and PowerPoint right in the browser (not the old `.doc` and `.ppt` formats). ([Tiếng Việt](README.md))

## Install

**Docker** (Compose 2.24+)

```bash
cp .env.example .env
docker compose up -d --build
```

**Directly on Linux** (systemd, x86_64 or arm64)

```bash
sudo bash install.sh
```

The first run asks for the port, data folder, reverse proxy and admin account; press Enter for the defaults. Updates ask nothing. To change settings later, edit `/etc/clouddrive.env` and run `sudo systemctl restart clouddrive` (after changing `DATA_DIR`, run `install.sh` again). For unattended installs, pass values up front and they are not asked:

```bash
sudo PORT=9000 DATA_DIR=/mnt/hdd/clouddrive ADMIN_USERNAME=admin ADMIN_PASSWORD='...' bash install.sh
```

To avoid building on the server, build on your own machine (Windows works too) and copy the single file `release/install.sh`. Update the same way.

```bash
npm ci && npm run build   # creates release/install.sh with the app attached
scp release/install.sh user@server:
ssh -t user@server sudo bash install.sh
```

Open `http://<server-ip>:8080` and sign in. If you did not set an admin account during install (as with Docker), create it **right away**, because the first visitor gets to. To avoid that window, set `ADMIN_USERNAME` and `ADMIN_PASSWORD` (8+ characters) beforehand.

| | Docker | Direct |
|---|---|---|
| Settings | `.env` | `/etc/clouddrive.env` |
| Data | `./data` | `/var/lib/clouddrive` |
| Update | `git pull && docker compose up -d --build` | `git pull && sudo bash install.sh` |
| Reset a password | `docker exec clouddrive clouddrive reset-password <user>` | `sudo clouddrive reset-password <user>` |
| Remove, keep data | `docker compose down` | `sudo bash install.sh --uninstall` |

**HTTPS:** set `DOMAIN`, `BIND=127.0.0.1` and `TRUST_PROXY=1` in `.env`, then run `docker compose --profile https up -d`. With your own reverse proxy, set `TRUST_PROXY=1` and point the proxy at CloudDrive's port. It must send `X-Forwarded-For` and `X-Forwarded-Proto` and allow request bodies of at least 10 MB ([nginx example](deploy/nginx.conf)). Set `TRUST_PROXY=1` only behind a proxy.

## Install as an app (PWA)

Needs HTTPS (or `localhost`). In Chrome, Edge or on Android: account menu → **Install app**. On iPhone or iPad: Safari → Share → **Add to Home Screen**. The app opens without a connection, but files and listings are never stored on the device, so browsing them still needs the server.

## Telegram storage

Go to **Administration → Telegram** and follow the three steps. Files upload to the server first, then move to your private channel in the background as encrypted 19 MB pieces. Things to know:

- If the server cannot reach Telegram, set an `http://` or `socks5://` proxy, or your own Bot API address, under *Network*.
- Telegram limits messages per minute, so very large files take a while. Transfers resume on their own after errors and restarts.
- Files can only be read by the bot that sent them. Regenerating that bot's token is fine; switching bots is not.
- Telegram makes no storage guarantees. Do not keep the only copy of important data there.

## Backup

1. **Settings and database:** download a `.cdbackup` file from **Administration → Backup**, ideally with a password. It holds settings, accounts, the folder tree, links, the Telegram connection and the decryption keys. **Without it, files on Telegram are lost.**
2. **Files on the server disk:** copy the `blobs` and `thumbs` folders inside the data folder.

Restore on the same page; the current database is first saved under `backups/` in the data folder. To move servers: install, copy `blobs` and `thumbs`, create a temporary admin, then restore. For cron, `clouddrive backup-db <file>` writes an unencrypted copy that the web page can also restore.

## Development

`npm ci`, then `npm run dev:server` and `npm run dev:web`. `npm test` uses a fake Telegram server, so no bot is needed.
