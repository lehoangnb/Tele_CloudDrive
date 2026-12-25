<div align="center">

<img src="web/public/icon.svg" width="88" alt="">

# CloudDrive

**Kho tệp cá nhân chạy trên máy chủ Linux của bạn.**<br>
Tệp nằm trên ổ đĩa máy chủ, hoặc được mã hoá rồi gửi lên Telegram.

[![Giấy phép MIT](https://img.shields.io/badge/gi%E1%BA%A5y%20ph%C3%A9p-MIT-ffb81c)](LICENSE)
![Node.js 22.19+](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.19-3c873a)
![TypeScript](https://img.shields.io/badge/TypeScript-3178c6)
![Docker](https://img.shields.io/badge/Docker-2496ed)
![PWA](https://img.shields.io/badge/PWA-5a0fc8)

**Tiếng Việt** · [English](README.en.md)

[Điểm đặc biệt](#điểm-đặc-biệt) · [Hình ảnh](#hình-ảnh) · [Tính năng](#tính-năng) · [Cài đặt](#cài-đặt) · [Telegram](#kết-nối-telegram) · [Sao lưu](#sao-lưu) · [Giấy phép](#giấy-phép)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/vi/drive-dark.webp">
  <img src="docs/images/vi/drive.webp" width="900" alt="Kho tệp dạng lưới, có thư mục và ảnh thu nhỏ">
</picture>

</div>

## Điểm đặc biệt

- **Telegram làm ổ đĩa phụ.** Tệp được chia thành phần 19 MB và gửi vào kênh riêng tư qua bot của chính bạn, hoặc gửi nguyên đến 2000 MB nếu bật MTProto. Tệp lớn đi thẳng lên Telegram, không ghi xuống đĩa, nên tải lên được cả tệp lớn hơn ổ đĩa máy chủ.
- **Bạn chọn có mã hoá hay không.** Mặc định là AES-256-GCM, khoá chỉ nằm trên máy chủ của bạn. Cần mở tệp ngay trong Telegram thì chọn *Không mã hoá* khi tải lên.
- **Dùng luôn thư mục có sẵn trên NAS hay máy khác** qua SSH hoặc Samba. Tệp giữ nguyên chỗ, nguyên chủ sở hữu và quyền.
- **Xem Word, Excel, PowerPoint ngay trong trình duyệt**, không gửi tệp cho Google, Microsoft hay dịch vụ nào khác.
- **Xem bên trong tệp nén** ZIP, RAR, 7z, TAR mà không cần giải nén.
- **Tìm kiếm tiếng Việt không cần gõ dấu**: `hop dong` tìm ra `Hợp đồng`.
- **Cài đặt gọn**: một tệp `install.sh` hoặc một container. Không cần MySQL, Redis hay `node_modules` trên máy chủ.

## Hình ảnh

### Lưu trữ trên Telegram

| Hỏi mã hoá khi tải lên | Tiến độ và tốc độ mạng |
|---|---|
| ![Hộp thoại chọn mã hoá hay không khi tải lên Telegram](docs/images/vi/encrypt.webp) | ![Khay tải lên hiện phần trăm và tốc độ](docs/images/vi/upload.webp) |
| **Kết nối bot theo ba bước** | **Biết tệp nằm ở đâu, có mã hoá không** |
| ![Trang kết nối Telegram](docs/images/vi/telegram.webp) | ![Khung chi tiết của một tệp nằm trên Telegram, giao diện tối](docs/images/vi/details.webp) |

### Xem trước trong trình duyệt

| Word | Excel |
|---|---|
| ![Xem trước tệp Word](docs/images/vi/preview-word.webp) | ![Xem trước tệp Excel](docs/images/vi/preview-excel.webp) |
| **Bên trong tệp nén** | **Tìm không cần gõ dấu** |
| ![Danh sách tệp trong một tệp ZIP](docs/images/vi/archive.webp) | ![Gõ hop dong tìm ra Hợp đồng](docs/images/vi/search.webp) |

### Chia sẻ và quản trị

| Chia sẻ với người dùng hoặc bằng link | Trang công khai của người nhận |
|---|---|
| ![Hộp thoại chia sẻ với mật khẩu, ngày hết hạn và giới hạn lượt tải](docs/images/vi/share.webp) | ![Trang link công khai](docs/images/vi/public.webp) |
| **Thêm thư mục ngoài qua SSH, Samba** | **Người dùng và dung lượng** |
| ![Hộp thoại thêm thư mục ngoài](docs/images/vi/external.webp) | ![Danh sách người dùng](docs/images/vi/users.webp) |

### Điện thoại

<p align="center"><img src="docs/images/vi/mobile.webp" width="760" alt="CloudDrive trên điện thoại, giao diện sáng và tối"></p>

<details>
<summary><b>Danh sách phím tắt</b></summary>
<br>

![Bảng phím tắt](docs/images/vi/shortcuts.webp)

</details>

## Tính năng

- **Tệp và thư mục**: kéo thả cả thư mục, tải lên tệp lớn theo từng phần và tự nối lại khi rớt mạng, tải xuống nhiều mục dạng ZIP, di chuyển, sao chép, đổi tên, gắn sao, gần đây, thùng rác, lịch sử phiên bản.
- **Mục ẩn**: tệp và thư mục có tên bắt đầu bằng dấu chấm được ẩn đi; nhấn `H` hoặc nút hình con mắt để hiện. Thùng rác và link công khai luôn hiện đủ.
- **Tìm kiếm** không cần gõ dấu: `bao cao` tìm ra `Báo cáo`.
- **Xem trước** ảnh (kể cả HEIC và TIFF nhiều trang), video, nhạc, PDF, văn bản, mã nguồn có tô màu cú pháp, Word, Excel, PowerPoint, RTF, OpenDocument (`.odt`, `.ods`, `.odp`); sửa tệp văn bản ngay trên web. Tệp Office được hiển thị ngay trong trình duyệt, không gửi đi đâu. Định dạng cũ `.doc` và `.ppt` hiện nội dung với định dạng đơn giản.
- **Xem danh sách tệp trong tệp nén** mà không cần giải nén: `.zip`, `.rar`, `.7z`, `.tar`, `.tar.gz`, `.tar.zst`. Chưa hỗ trợ `.xz`, `.bz2` và `.iso`.
- **Chia sẻ** với người dùng khác (xem / chỉnh sửa) hoặc bằng link công khai có mật khẩu, ngày hết hạn, giới hạn lượt tải.
- **Phím tắt** cho hầu hết thao tác: nhấn `?` để xem danh sách. `Delete` bỏ vào thùng rác, `Shift+Delete` (hoặc giữ Shift khi bấm nút xoá) xoá vĩnh viễn sau khi hỏi lại; chỉ chủ sở hữu mới xoá vĩnh viễn được.
- **Các ổ nằm dưới Kho của tôi**: máy chủ, Telegram và từng thư mục ngoài, kèm dung lượng. Bấm vào ổ nào chỉ thấy những gì nằm ở đó và tệp mới cũng lưu vào đó; kéo tệp thả vào ổ khác để chuyển.
- **Telegram làm nơi lưu trữ**: chọn cho từng tệp, thư mục hoặc mặc định; chuyển qua lại với máy chủ bất cứ lúc nào.
- **Thư mục ngoài**: dùng thư mục có sẵn trên máy khác hoặc ngay trên máy chủ qua SSH hay Samba; tệp giữ nguyên chỗ, không mã hoá, không đổi quyền.
- **Quản trị**: người dùng, dung lượng từng người, hàng đợi chuyển tệp, cài đặt chung, sao lưu và khôi phục.
- **Giao diện** Việt / Anh, sáng / tối, dùng được trên máy tính lẫn điện thoại, cài được như ứng dụng (PWA).

## Cài đặt

### Cách 1: Docker

Tải mã nguồn về máy chủ rồi build image:

```bash
git clone https://github.com/lehoangnb/Tele_CloudDrive.git clouddrive && cd clouddrive
docker build -t clouddrive:release .
```

Mở [docker-compose.yml](docker-compose.yml), đổi dòng `image` thành `clouddrive:release`, đặt mật khẩu quản trị, cổng và nơi lưu tệp, rồi chạy:

```bash
docker compose up -d
```

Không muốn build trên máy chủ thì dùng registry riêng: trên máy Windows, script dưới đây build và đẩy image lên. Máy chủ khi đó chỉ cần tệp `docker-compose.yml` với dòng `image` trỏ về registry.

```powershell
docker login registry.example.com      # chỉ cần một lần
powershell -ExecutionPolicy Bypass -File docker-push.ps1 -Registry registry.example.com
```

Registry chạy HTTP thì mỗi máy cần khai báo nó trong `insecure-registries` của `/etc/docker/daemon.json`.

### Cách 2: cài trực tiếp

Cần systemd và CPU x86_64 hoặc arm64. Script tự tải Node.js riêng nếu máy chưa có bản phù hợp.

```bash
sudo bash install.sh
```

Lần đầu, script hỏi cổng, nơi lưu tệp, có dùng reverse proxy không và tài khoản quản trị; nhấn Enter để lấy giá trị mặc định. Cập nhật thì không hỏi lại; muốn đổi, sửa `/etc/clouddrive.env` rồi chạy `sudo systemctl restart clouddrive` (đổi `DATA_DIR` thì chạy lại `install.sh`).

Cài tự động thì truyền sẵn giá trị, mục nào đã có sẽ không hỏi:

```bash
sudo PORT=9000 DATA_DIR=/mnt/hdd/clouddrive ADMIN_USERNAME=admin ADMIN_PASSWORD='...' bash install.sh
```

Không muốn build trên máy chủ thì build sẵn trên máy của bạn (kể cả Windows) rồi chép đúng một tệp `release/install.sh` sang:

```bash
npm ci && npm run build   # tạo release/install.sh, đã kèm sẵn ứng dụng
scp release/install.sh user@may-chu:
ssh -t user@may-chu sudo bash install.sh
```

Cập nhật cũng làm y như vậy.

Mở `http://<ip-máy-chủ>:8080` và đăng nhập. Nếu chưa đặt tài khoản quản trị khi cài (như với Docker), **tạo ngay trên trang này**: ai mở trang trước sẽ tạo được nó. Muốn chắc chắn, đặt sẵn `ADMIN_USERNAME` và `ADMIN_PASSWORD` (ít nhất 8 ký tự).

| | Docker | Cài trực tiếp |
|---|---|---|
| Cài đặt | `docker-compose.yml` | `/etc/clouddrive.env` |
| Tệp và cơ sở dữ liệu | `./data` | `/var/lib/clouddrive` |
| Nhật ký | `docker compose logs -f` | `journalctl -u clouddrive -f` |
| Cập nhật | `git pull && docker build -t clouddrive:release . && docker compose up -d`; dùng registry thì `docker compose pull && docker compose up -d` | `git pull && sudo bash install.sh` |
| Quên mật khẩu | `docker exec clouddrive clouddrive reset-password <tên>` | `sudo clouddrive reset-password <tên>` |
| Gỡ (giữ dữ liệu) | `docker compose down` | `sudo bash install.sh --uninstall` |

## Tên miền và HTTPS

Nên dùng HTTPS khi mở ra Internet, bằng một reverse proxy như nginx: đặt `TRUST_PROXY=1` rồi trỏ proxy về cổng của CloudDrive. Với Docker, sửa cả hai trong `docker-compose.yml`; nếu proxy nằm trên cùng máy chủ, đổi cổng thành `127.0.0.1:8080:8080`. Proxy phải gửi `X-Forwarded-For` và `X-Forwarded-Proto`, và cho phép mỗi yêu cầu ít nhất 10 MB. Mẫu cho nginx: [deploy/nginx.conf](deploy/nginx.conf). Chỉ bật `TRUST_PROXY=1` khi có proxy đứng trước và cổng của CloudDrive không mở thẳng ra ngoài.

## Cài như ứng dụng (PWA)

Cần HTTPS (hoặc `localhost`); trình duyệt không cho cài đầy đủ qua `http://<ip>`.

- **Chrome, Edge, Android**: menu tài khoản → **Cài ứng dụng**.
- **iPhone, iPad**: Safari → Chia sẻ → **Thêm vào MH chính**.

Ứng dụng mở được khi mất mạng, nhưng xem và tải tệp vẫn cần kết nối: tệp và danh sách tệp không được lưu lại trên thiết bị.

## Thư mục ngoài (SSH, Samba)

Muốn dùng thư mục đã có dữ liệu thì **không** đặt nó làm nơi lưu tệp của CloudDrive (`DATA_DIR` phải là một thư mục riêng). Vào **Quản trị → Thư mục ngoài → Thêm thư mục**:

| Thư mục nằm ở | Kiểu | Địa chỉ |
|---|---|---|
| Chính máy chủ này | SSH | `127.0.0.1`; với Docker là IP của máy chủ hoặc `host.docker.internal` |
| Máy Linux, NAS bật SSH | SSH | IP của máy đó |
| Windows, NAS, máy chủ Samba | Samba (SMB 3) | IP của máy đó, thư mục ghi dạng `tên-chia-sẻ/thư-mục-con` |

Thư mục hiện trong kho của quản trị viên đã thêm nó, chia sẻ cho người khác như thư mục thường. Vài điều nên biết:

- **Quyền**: mọi thao tác dùng quyền của tài khoản bạn nhập. Sửa hay ghi đè tệp giữ nguyên chủ sở hữu và quyền; tệp mới thuộc về tài khoản đó.
- **Dung lượng** ổ đĩa của máy kia hiện dưới **Kho của tôi** ở thanh bên của quản trị viên đã thêm thư mục, nếu máy đó cho biết (Samba và OpenSSH đều có).
- **Thay đổi từ bên ngoài** hiện ra khi mở thư mục. Tìm kiếm và dung lượng được cập nhật thêm mỗi 12 giờ.
- **Thùng rác** là thư mục ẩn `.clouddrive-trash` nằm ngay trong thư mục đó. Xoá vĩnh viễn hoặc hết hạn thì tệp mới mất thật.
- **Phiên bản cũ** và ảnh thu nhỏ nằm trên máy chủ CloudDrive; phiên bản cũ có tính vào dung lượng, bản thân tệp ngoài thì không.
- **Tải lên** đi qua ổ đĩa máy chủ trước, nên cần đủ chỗ trống tạm thời.
- **Đường dẫn tắt (symlink)**: qua SSH, xoá chỉ gỡ đường dẫn tắt. Samba không cho biết đâu là đường dẫn tắt, nên xoá vĩnh viễn một thư mục có chứa chúng sẽ xoá cả nội dung bên trong nơi chúng trỏ tới.
- Mật khẩu và khoá SSH được lưu trong cơ sở dữ liệu và có trong bản sao lưu cấu hình. Nên dùng một tài khoản chỉ vào được thư mục cần thiết.

## Kết nối Telegram

Vào **Quản trị → Telegram** và làm theo ba bước trên màn hình: tạo bot bằng @BotFather, thêm bot làm quản trị viên của một kênh riêng tư (quyền Đăng tin và Xoá tin nhắn), bấm **Dò kênh**. CloudDrive gửi thử rồi tải lại một tệp nhỏ trước khi lưu cấu hình.

- **Máy chủ không vào được Telegram** (một số nhà mạng chặn): mở phần *Kết nối mạng* và nhập proxy `http://` hoặc `socks5://`, hoặc địa chỉ Bot API riêng.
- **Cách hoạt động**: tệp trên 19 MB được chuyển thẳng lên Telegram thành từng phần 19 MB (bot chỉ tải về được tệp dưới 20 MB), không ghi xuống ổ đĩa, nên tải lên được tệp lớn hơn cả ổ đĩa máy chủ. Tốc độ tải lên khi đó theo tốc độ gửi lên Telegram, và cần giữ trang mở đến khi xong. Tệp nhỏ hơn lên máy chủ trước rồi được chuyển đi trong nền.
- **Gửi nguyên tệp đến 2000 MB (tuỳ chọn)**: chọn *Nguyên tệp đến 2000 MB* và nhập `api_id`, `api_hash` lấy ở [my.telegram.org](https://my.telegram.org). Bot khi đó gửi và đọc tệp trên 19 MB bằng MTProto, mỗi tệp một tin nhắn; tệp lớn hơn nữa mới bị chia. Tệp nhỏ vẫn đi qua Bot API. Đổi qua lại lúc nào cũng được và tệp cũ vẫn mở bình thường, nhưng phải giữ `api_id` và `api_hash` khi còn tệp gửi theo cách này. Nếu đứt giữa chừng, phần đang gửi phải gửi lại từ đầu, tức là có thể đến 2000 MB. Đặt được bằng biến môi trường `TELEGRAM_MTPROTO=1`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`.
- **Bộ nhớ**: các phần đang chuyển nằm trong RAM, mỗi lúc tối đa bốn phần cho mọi lượt tải lên cộng lại. Khi nhiều tệp lớn lên cùng lúc, nên để dư khoảng 400 MB RAM.
- **Cache khi xem và tải về**: phần vừa lấy từ Telegram được giữ lại, đã giải mã, tối đa `TELEGRAM_CACHE_MB` (mặc định 1024). `docker-compose.yml` đặt cache trong RAM để đỡ ghi ổ đĩa, nên cần dư chừng ấy RAM; muốn dùng ổ đĩa thì bỏ `TELEGRAM_CACHE_DIR` và mục `tmpfs`. Không đặt `TELEGRAM_CACHE_DIR` thì cache nằm trong thư mục dữ liệu.
- **Mở tệp ngay trong Telegram**: chọn *Không mã hoá* khi được hỏi lúc tải lên (chỉ hỏi khi lưu vào Telegram; lựa chọn đứng đầu là mặc định do quản trị viên đặt trong **Quản trị → Telegram**). Tệp đến 19 MB giữ nguyên tên và mở được trong kênh; tệp lớn hơn, nếu không bật gửi nguyên tệp, bị chia thành `.part001`, `.part002`… nên phải tải đủ các phần và ghép lại mới mở được. Phiên bản mới của một tệp giữ lựa chọn của tệp đó. Tệp đã gửi không đổi, và ai vào được kênh đều đọc được.
- **Tốc độ**: Telegram giới hạn số tin mỗi phút, nên tệp rất lớn sẽ mất thời gian. Gặp giới hạn hay lỗi mạng, CloudDrive tự đợi và làm tiếp từ phần dang dở.
- **Không đổi sang bot khác** khi còn tệp trên Telegram: mã tệp chỉ dùng được với bot đã gửi nó. Tạo lại token cho cùng một bot thì không sao.
- Telegram không cam kết đây là dịch vụ lưu trữ. Đừng để bản duy nhất của dữ liệu quan trọng ở đó.

## Sao lưu

Có hai phần cần giữ:

1. **Cấu hình và cơ sở dữ liệu**: vào **Quản trị → Sao lưu** để tải về một tệp `.cdbackup`, nên đặt mật khẩu cho tệp. Tệp gồm cài đặt, tài khoản, cây thư mục, link chia sẻ, thư mục ngoài (kèm mật khẩu của chúng), kết nối Telegram và khoá giải mã. **Mất phần này là mất các tệp trên Telegram**, dù tin nhắn vẫn còn trong kênh.
2. **Nội dung tệp trên ổ đĩa**: thư mục `blobs` (và `thumbs`) trong thư mục dữ liệu, sao chép bằng rsync hoặc công cụ bạn quen dùng. Tệp trong thư mục ngoài không nằm ở đây, hãy sao lưu chúng ở máy chứa chúng.

**Khôi phục** cũng ở trang đó. Bản hiện tại được giữ lại trong `backups/` của thư mục dữ liệu trước khi thay. Chuyển sang máy chủ mới: cài CloudDrive, chép `blobs` và `thumbs` sang, tạo tài khoản quản trị tạm, rồi khôi phục. Tệp nằm trên Telegram dùng lại được ngay.

Sao lưu tự động bằng cron:

```bash
sudo clouddrive backup-db /root/clouddrive-$(date +%F).db                        # cài trực tiếp
docker exec clouddrive clouddrive backup-db /data/backup-$(date +%F).db          # Docker
```

Tệp `.db` này không có mật khẩu; trang Sao lưu trên web cũng khôi phục được từ nó.

## Phát triển

```bash
npm ci
npm run dev:server      # API ở cổng 8080
npm run dev:web         # giao diện ở http://localhost:5173
npm test                # có Telegram và máy chủ SFTP giả lập, không cần máy thật
npm run typecheck && npm run build
```

`node test/fake-telegram.ts` mở Telegram giả lập ở `http://127.0.0.1:8099`; dùng địa chỉ này làm Bot API, ID kênh `-1001` và token bất kỳ đúng dạng `12345:` kèm ít nhất 20 ký tự.

Máy chủ: Node.js, Fastify, SQLite có sẵn trong Node (`server/`). Giao diện: React, Vite (`web/`). Bản build là một tệp `dist/server.cjs` cùng `dist/web`, không cần `node_modules`. Thư mục `vendor/` chứa SheetJS vì bản mới nhất không phát hành trên npm.

## Đóng góp

Báo lỗi và góp ý qua Issues. Với pull request, hãy chạy `npm test` và `npm run typecheck` trước khi gửi.

## Giấy phép

CloudDrive là phần mềm mã nguồn mở theo [giấy phép MIT](LICENSE): được tự do dùng, sửa và phân phối lại, kể cả cho mục đích thương mại, miễn là giữ thông báo bản quyền. Thư viện bên thứ ba giữ giấy phép riêng của chúng; SheetJS trong `vendor/` dùng Apache 2.0, libheif để mở ảnh HEIC dùng LGPL 3.0.

CloudDrive không liên kết với Telegram, Google hay Microsoft.
