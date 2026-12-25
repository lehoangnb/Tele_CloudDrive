<div align="center">

<img src="web/public/icon.svg" width="88" alt="">

# CloudDrive

**A self-hosted drive for your own Linux server.**<br>
Files live on the server's disk, or are encrypted and stored on Telegram.

[![MIT license](https://img.shields.io/badge/license-MIT-ffb81c)](LICENSE)
![Node.js 22.19+](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.19-3c873a)
![TypeScript](https://img.shields.io/badge/TypeScript-3178c6)
![Docker](https://img.shields.io/badge/Docker-2496ed)
![PWA](https://img.shields.io/badge/PWA-5a0fc8)

[Tiếng Việt](README.md) · **English**

[Highlights](#highlights) · [Screenshots](#screenshots) · [Features](#features) · [Install](#install) · [Telegram](#telegram-storage) · [Backup](#backup) · [License](#license)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/en/drive-dark.webp">
  <img src="docs/images/en/drive.webp" width="900" alt="The drive in grid view, with folders and thumbnails">
</picture>

</div>

## Highlights

- **Drives under My drive.** The server, Telegram and each external folder are listed with the space they use. Open one to see only what is kept there; new files go there too. Drag files onto another drive to move them.
- **Telegram as a second disk.** Files are split into 19 MB pieces and sent to a private channel through your own bot, or sent whole up to 2000 MB with MTProto turned on. Large files pass straight through without touching the server's disk, so they can be bigger than the disk itself.
- **Encryption is your choice.** AES-256-GCM is the default, with keys kept only on your server. To open files right inside Telegram, choose *Do not encrypt* when uploading.
- **Use folders you already have** on a NAS or another machine over SSH or Samba. Files stay in place with their owner and permissions.
- **Word, Excel and PowerPoint previews in the browser**, without sending files to Google, Microsoft or anyone else.
- **Look inside archives** (ZIP, RAR, 7z, TAR) without extracting them.
- **Accent-insensitive search**: `hop dong` finds `Hợp đồng`.
- **Small footprint**: one `install.sh` file or one container. No MySQL, Redis or `node_modules` on the server.

## Screenshots

### Telegram storage

| Choose encryption while uploading | Progress and network speed |
|---|---|
| ![Dialog asking whether to encrypt an upload to Telegram](docs/images/en/encrypt.webp) | ![Upload tray with percentage and speed](docs/images/en/upload.webp) |
| **Connect a bot in three steps** | **See where a file is and whether it is encrypted** |
| ![Telegram connection page](docs/images/en/telegram.webp) | ![Details of a file stored on Telegram, dark theme](docs/images/en/details.webp) |

### Previews in the browser

| Word | Excel |
|---|---|
| ![Word preview](docs/images/en/preview-word.webp) | ![Excel preview](docs/images/en/preview-excel.webp) |
| **Inside an archive** | **Search without accents** |
| ![List of files in a ZIP archive](docs/images/en/archive.webp) | ![Typing hop dong finds Hợp đồng](docs/images/en/search.webp) |

### Sharing and administration

| Share with people or by link | What the recipient sees |
|---|---|
| ![Share dialog with password, expiry and download limit](docs/images/en/share.webp) | ![Public link page](docs/images/en/public.webp) |
| **Add external folders over SSH or Samba** | **Users and storage** |
| ![Dialog for adding an external folder](docs/images/en/external.webp) | ![List of users](docs/images/en/users.webp) |

### On a phone

<p align="center"><img src="docs/images/en/mobile.webp" width="760" alt="CloudDrive on a phone, light and dark"></p>

<details>
<summary><b>Keyboard shortcuts</b></summary>
<br>

![Table of shortcuts](docs/images/en/shortcuts.webp)

</details>

## Features

- **Files and folders**: drag and drop whole folders, chunked uploads that resume after a dropped connection, ZIP downloads, move, copy, rename, stars, recent files, trash and version history.
- **Hidden items**: files and folders whose names start with a dot stay out of sight until you press `H` or the eye button. The trash and public links always show everything.
- **Previews** for images (including HEIC and multi-page TIFF), video, audio, PDF, text, code with syntax highlighting, Word, Excel, PowerPoint, RTF and OpenDocument (`.odt`, `.ods`, `.odp`), plus text editing on the web. The old `.doc` and `.ppt` formats show their content with simplified formatting.
- **Archive listings** for `.zip`, `.rar`, `.7z`, `.tar`, `.tar.gz` and `.tar.zst`. Not yet `.xz`, `.bz2` or `.iso`.
- **Sharing** with other users (view or edit), or by public link with a password, expiry date and download limit.
- **Storage choice** per file, per folder or by default, and files can move between the server and Telegram at any time.
- **Keyboard shortcuts** for most actions; press `?` for the list. `Delete` moves items to the trash, and `Shift+Delete` (or holding Shift while clicking delete) deletes them forever after asking. Only owners can do the latter.
- **Administration**: users, quotas, transfer queue, general settings, backup and restore.
- **Vietnamese and English, light and dark**, on desktop and phone, installable as an app (PWA).

## Install

**Docker**

Get the source onto the server and build the image:

```bash
git clone https://github.com/lehoangnb/Tele_CloudDrive.git clouddrive && cd clouddrive
docker build -t clouddrive:release .
```

In [docker-compose.yml](docker-compose.yml), change `image` to `clouddrive:release`, set the admin password, port and data folder, then run:

```bash
docker compose up -d
```

To avoid building on the server, use a registry of your own: on Windows, `docker-push.ps1 -Registry registry.example.com` builds and pushes the image. The server then needs only `docker-compose.yml`, with `image` pointing at the registry. A registry without HTTPS must be listed under `insecure-registries` in `/etc/docker/daemon.json`.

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
| Update | `git pull && docker build -t clouddrive:release . && docker compose up -d`; with a registry, `docker compose pull && docker compose up -d` | `git pull && sudo bash install.sh` |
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
- **Disk space** of the other machine is shown under **My drive** in the sidebar of the admin who added the folder, if that machine reports it (Samba and OpenSSH do).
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
- Optionally, files up to 2000 MB go out as one message: choose *Whole, up to 2000 MB* and enter the `api_id` and `api_hash` from [my.telegram.org](https://my.telegram.org). The bot then sends and reads files over 19 MB via MTProto, and only even larger ones are split. Small files still use the Bot API. You can switch either way at any time and existing files stay readable, but keep `api_id` and `api_hash` while files sent this way remain. An interrupted piece starts over, which can mean up to 2000 MB. The environment variables are `TELEGRAM_MTPROTO=1`, `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`.
- To open files inside Telegram, choose *Do not encrypt* when asked during an upload. The question only appears when saving to Telegram, with the default set under **Administration → Telegram** first. Files up to 19 MB keep their name and open in the channel; larger ones, unless sent whole, are split into `.part001`, `.part002`… and must be joined first. New versions of a file keep that file's choice. Files already sent do not change, and anyone in the channel can read them.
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

The server uses Node.js, Fastify and Node's built-in SQLite (`server/`); the client uses React and Vite (`web/`). `vendor/` holds SheetJS because its latest release is not published on npm.

## Contributing

Report bugs and ideas through Issues. Before sending a pull request, run `npm test` and `npm run typecheck`.

## License

CloudDrive is open source under the [MIT License](LICENSE): use, change and redistribute it freely, commercially too, as long as the copyright notice stays. Third-party libraries keep their own licenses; SheetJS in `vendor/` is under Apache 2.0, and libheif, which decodes HEIC photos, is under LGPL 3.0.

CloudDrive is not affiliated with Telegram, Google or Microsoft.
