# CloudDrive

A self-hosted drive in the spirit of Google Drive and Dropbox. Files live on your Linux server's disk, or are encrypted and stored on Telegram. Vietnamese and English, light and dark, works on phones. Previews images, video, audio, PDF, text, Word, Excel and PowerPoint right in the browser (not the old `.doc` and `.ppt` formats), and lists what is inside `.zip`, `.rar`, `.7z`, `.tar`, `.tar.gz` and `.tar.zst` archives. ([Tiếng Việt](README.md))

Most actions have a keyboard shortcut; press `?` for the list. `Delete` moves items to the trash, and `Shift+Delete` (or holding Shift while clicking delete) deletes them forever after asking. Only owners can do the latter.

## Install

**Docker**

The server runs a ready-made image from a private registry. On Windows, `docker-push.ps1` builds it and pushes the single tag `192.168.0.220:5999/clouddrive:release`. Copy [docker-compose.yml](docker-compose.yml) to the server, set the admin password, port and data folder in it, then run:

```bash
docker login 192.168.0.220:5999
docker compose up -d
```

A registry without HTTPS must be listed under `insecure-registries` in `/etc/docker/daemon.json`. For another registry, change `image` in `docker-compose.yml` and pass `-Registry` to the script.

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
| Settings | `docker-compose.yml` | `/etc/clouddrive.env` |
| Data | `./data` | `/var/lib/clouddrive` |
| Update | `docker compose pull && docker compose up -d` | `git pull && sudo bash install.sh` |
| Reset a password | `docker exec clouddrive clouddrive reset-password <user>` | `sudo clouddrive reset-password <user>` |
| Remove, keep data | `docker compose down` | `sudo bash install.sh --uninstall` |

**HTTPS:** put a reverse proxy such as nginx in front, set `TRUST_PROXY=1` and point the proxy at CloudDrive's port. With Docker, set it in `docker-compose.yml`, and change the port to `127.0.0.1:8080:8080` if the proxy runs on the same server. It must send `X-Forwarded-For` and `X-Forwarded-Proto` and allow request bodies of at least 10 MB ([nginx example](deploy/nginx.conf)). Set `TRUST_PROXY=1` only behind a proxy.

## Install as an app (PWA)

Needs HTTPS (or `localhost`). In Chrome, Edge or on Android: account menu → **Install app**. On iPhone or iPad: Safari → Share → **Add to Home Screen**. The app opens without a connection, but files and listings are never stored on the device, so browsing them still needs the server.

## External folders (SSH, Samba)

To use a folder that already holds files, do **not** make it CloudDrive's data folder (`DATA_DIR` must be a folder of its own). Add it under **Administration → External folders** instead:

| The folder is on | Connection | Address |
|---|---|---|
| This same server | SSH | `127.0.0.1`; with Docker, the server's IP or `host.docker.internal` |
| A Linux machine or NAS with SSH | SSH | its IP |
| Windows, a NAS or a Samba server | Samba (SMB 3) | its IP, with the folder written as `share/folder` |

It appears in the drive of the admin who added it and can be shared like any folder. Files stay where they are, unencrypted.

- **Permissions:** everything happens with the rights of the account you enter. Editing or replacing a file keeps its owner and mode; new files belong to that account.
- **Changes made elsewhere** show up when a folder is opened. Search and folder sizes are also updated every 12 hours.
- **Trash** is a hidden folder, `.clouddrive-trash`, inside the external folder. Files are really deleted when the trash is emptied or expires.
- **Earlier versions** and thumbnails are kept on the CloudDrive server. Versions count towards the quota; the external files do not.
- **Uploads** pass through the server's disk first, so it needs temporary room.
- **Symlinks:** over SSH, deleting removes only the link. Samba does not reveal links, so permanently deleting a folder that contains them also deletes what is inside the places they point to.
- Passwords and SSH keys are stored in the database and included in configuration backups. Prefer an account that can only reach the folder in question.

## Telegram storage

Go to **Administration → Telegram** and follow the three steps. Files are stored in your private channel as encrypted 19 MB pieces. Things to know:

- Files over 19 MB pass straight through to Telegram without touching the server disk, so they may be larger than the disk itself. They upload at the speed Telegram accepts them, and the page has to stay open until they finish. Smaller files go to the server first and move in the background.
- Pieces on their way are held in memory, at most four at a time for all uploads together. Allow about 400 MB of spare RAM for several large uploads at once.
- To open files inside Telegram, turn off *Encrypt uploads* in the sidebar before uploading. It appears when saving to Telegram, and goes back to the default set under **Administration → Telegram** when the page is reloaded. Files up to 19 MB keep their name and open in the channel; larger ones are split into `.part001`, `.part002`… and must be joined first. New versions of a file keep that file's choice. Files already sent do not change, and anyone in the channel can read them.
- If the server cannot reach Telegram, set an `http://` or `socks5://` proxy, or your own Bot API address, under *Network*.
- Telegram limits messages per minute, so very large files take a while. Transfers resume on their own after errors and restarts.
- Files can only be read by the bot that sent them. Regenerating that bot's token is fine; switching bots is not.
- Telegram makes no storage guarantees. Do not keep the only copy of important data there.

## Backup

1. **Settings and database:** download a `.cdbackup` file from **Administration → Backup**, ideally with a password. It holds settings, accounts, the folder tree, links, external folders with their passwords, the Telegram connection and the decryption keys. **Without it, files on Telegram are lost.**
2. **Files on the server disk:** copy the `blobs` and `thumbs` folders inside the data folder. Files in external folders are not in there; back them up where they live.

Restore on the same page; the current database is first saved under `backups/` in the data folder. To move servers: install, copy `blobs` and `thumbs`, create a temporary admin, then restore. For cron, `clouddrive backup-db <file>` writes an unencrypted copy that the web page can also restore.

## Development

`npm ci`, then `npm run dev:server` and `npm run dev:web`. `npm test` uses fake Telegram and SFTP servers, so neither a bot nor another machine is needed.
