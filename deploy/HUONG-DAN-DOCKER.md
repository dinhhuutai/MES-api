# Chuyển THLA MES về máy chủ nội bộ SV-BACKUP (máy ảo Ubuntu + Docker + Cloudflare Tunnel)

> Hướng dẫn THAO TÁC từng lệnh, làm lần lượt từ Phần 1 → Phần 8. Giải thích vì sao / chi phí / rủi ro để trình cấp trên:
> `KE-HOACH-CHUYEN-MAY-CHU.md` (cùng thư mục).

- Máy chủ: **SV-BACKUP 10.84.40.34**: Windows Server 2012 R2, i5-10400 (12 luồng), 32 GB RAM, C: SSD 224 GB, D: 1,8 TB.
  Đang chạy API ERP (cổng 5000) + SQL Server.
- Máy ảo MES (tạo mới): **Ubuntu Server 24.04**, **6 luồng CPU, 16 GB RAM, ổ 60 GB trên C:**, IP LAN tĩnh.
  IP máy ảo **`10.84.40.250`** (đã giữ chỗ trên FortiGate theo MAC máy ảo, xem 4.8). Gateway `10.84.40.254`, DNS `8.8.8.8`.

```
Người dùng ──https──> Cloudflare ──tunnel──> [máy ảo Ubuntu 10.84.40.250]
                                              ├─ web  (nginx: giao diện + chuyển /api, /socket.io)
                                              ├─ api  (backend Node) ──LAN──> API ERP 10.84.40.34:5000
                                              ├─ db   (PostgreSQL 17, không mở ra ngoài)
                                              └─ cloudflared (đường hầm ra Cloudflare)
```

| Phần | Việc | Ai | Ảnh hưởng xưởng |
|---|---|---|---|
| 1 | Hiểu Docker trong 10 phút (đọc) | — | — |
| 2 | Đưa bộ file lên GitHub · (tùy chọn) build thử trên máy dev | Claude / bạn | Không |
| 3 | Chuyển DNS tên miền sang Cloudflare: **làm song song với phần 4–5** | Bạn + IT | Không |
| 4 | Chuẩn bị SV-BACKUP · bật Hyper-V · tạo máy ảo · cài Ubuntu | Bạn | Khởi động lại SV-BACKUP 1 lần (ERP ngừng ~5 phút) |
| 5 | Cài Docker + MES **bản thử** (dữ liệu sao, KHÔNG gọi ERP) · thử LAN + điện thoại | Bạn | Không |
| 6 | Tạo đường hầm Cloudflare · thử `mes-moi.thuanhunglongan.com` | Bạn | Không |
| 7 | **Ngày chuyển**: dữ liệu mới nhất + bật ERP + trỏ `mes` · việc sau chuyển | Bạn | **Ngừng MES 30–45 phút**, ngoài ca |
| 8 | Vận hành Docker hằng ngày · xử lý sự cố | Bạn | — |

Ghi lại mọi mật khẩu / token sinh ra trong quá trình làm vào **một nơi cất giữ an toàn** (trình quản lý mật khẩu, file
mã hóa…). Hướng dẫn sẽ nhắc từng chỗ bằng ký hiệu 🔑.

---

## 0. ⚠ Cảnh báo bảo mật VPS cũ

PostgreSQL trên VPS 171.237.176.73 mở cổng 5432 ra internet và có **4 user superuser lạ**: `priv_esc`, `oqslgfl1vj29`,
`wog`, `so`. Đây là dấu hiệu điển hình của việc **bị dò mật khẩu rồi xâm nhập**. Đã kiểm: trong DB `THLA` không có đối tượng
nào thuộc các user này ⇒ dữ liệu chép sang được. Vì vậy:
- Chỉ chép **dữ liệu DB `THLA`**, không chép user / quyền (script `khoi-phuc-db.sh` đã làm vậy).
- **Mật khẩu mới hoàn toàn** cho mọi thứ trên máy mới. Nên đặt `JWT_SECRET` mới ở ngày chuyển.
- DB máy mới **không mở cổng ra ngoài**.
- Ở VPS cũ: đừng cài thêm gì, chỉ dùng để lấy dữ liệu ra rồi bỏ.

---

## Phần 1. Hiểu Docker trong 10 phút

### 1.1 Mấy khái niệm
| Từ | Nghĩa | Ở MES |
|---|---|---|
| **Image** (ảnh) | "Bản đóng gói" sẵn của một phần mềm: hệ điều hành mini + chương trình + thư viện. Chỉ đọc, giống file cài đặt. | `postgres:17` (tải về), `mes-api` và `mes-web` (build từ code MES) |
| **Container** | Một image **đang chạy**. Xóa container rồi tạo lại từ image thì như "cài lại sạch" phần mềm đó. | 4 container: `db`, `api`, `web`, `cloudflared` |
| **Volume** | Ổ lưu dữ liệu **nằm ngoài** container. Xóa / tạo lại container thì dữ liệu trong volume **vẫn còn**. | `mes_pgdata` (toàn bộ DB) · `mes_uploads` (ảnh đại diện) |
| **Dockerfile** | Công thức build một image. | `backend.Dockerfile`, `frontend.Dockerfile` |
| **docker compose** | Công cụ chạy cả nhóm container theo 1 file mô tả. | `docker-compose.yml`: khai 4 container, volume, mạng, cổng |
| **Mạng docker** | Các container trong cùng compose gọi nhau bằng **tên**: `api` gọi DB ở địa chỉ `db:5432`, nginx gọi `api:5000`. | Chỉ `web` mở cổng 80 ra máy ảo; `db`, `api` không ai ngoài nối được |

Tóm lại: **code nằm trong image, dữ liệu nằm trong volume**. Cập nhật code = build image mới + thay container; dữ liệu
không bị đụng tới.

### 1.2 Cấu hình nằm ở đâu
Mọi lệnh `docker compose` phải đứng ở thư mục **`/opt/mes/backend/deploy`** (nơi có `docker-compose.yml`).

| File | Chứa gì | Commit lên GitHub? |
|---|---|---|
| `docker-compose.yml` | Khai 4 container | Có |
| `.env` | `POSTGRES_PASSWORD`, `TUNNEL_TOKEN` (compose tự đọc) | **KHÔNG** (chép từ `.env.mau`) |
| `backend.env` | Biến môi trường của backend: mật khẩu DB, JWT, ERP, VAPID… | **KHÔNG** (chép từ `backend.env.thu.mau` / `backend.env.that.mau`) |
| `sao-luu/` | File dump DB (restore + sao lưu hằng ngày) | KHÔNG |

### 1.3 Lệnh hay dùng (đứng ở `/opt/mes/backend/deploy`)
| Muốn | Lệnh |
|---|---|
| Xem các container + trạng thái | `docker compose ps` |
| Xem log backend (Ctrl+C để thoát) | `docker compose logs -f --tail=200 api` |
| Khởi động lại 1 container | `docker compose restart api` |
| Dừng / chạy lại 1 container | `docker compose stop api` · `docker compose up -d api` |
| Build lại sau khi đổi code + chạy | `./capnhat.sh` (lấy code mới) hoặc `./capnhat.sh --khong-pull` |
| Vào psql của DB | `docker compose exec db psql -U postgres -d THLA` (gõ `\q` để thoát) |
| Mở shell bên trong container | `docker compose exec api sh` (gõ `exit` để thoát) |
| Xem CPU / RAM từng container | `docker stats` (Ctrl+C) |
| Xem Docker chiếm bao nhiêu ổ | `docker system df` · ổ máy ảo: `df -h /` |

### 1.4 ⛔ Lệnh TUYỆT ĐỐI KHÔNG gõ trên máy ảo MES
| Lệnh | Hậu quả |
|---|---|
| `docker compose down -v` | `-v` **xóa volume = MẤT TOÀN BỘ DB**. (Chỉ `docker compose down` không có `-v` thì an toàn.) |
| `docker volume rm …` / `docker volume prune` | Mất DB / ảnh |
| `docker system prune -a --volumes` | Mất DB |
| `./khoi-phuc-db.sh …` sau ngày chuyển | Xóa DB thật để nạp file cũ: chỉ dùng khi khôi phục sự cố (mục 8.4) |

---

## Phần 2. Đưa bộ file lên GitHub (Claude làm)

Máy ảo lấy code bằng `git clone` từ GitHub ⇒ bộ file `deploy/` (repo **MES-api**) và `src/services/apiGoc.js` +
3 file service (repo **MES**) phải được **commit + push** trước Phần 5.
Push không ảnh hưởng VPS đang chạy: backend chỉ thêm thư mục `deploy/`; giao diện vẫn build bằng `.env.production` như cũ.

### 2.1 (Tùy chọn) Build thử trên máy dev
Bắt lỗi Dockerfile sớm, trước khi lên máy chủ. ⚠ Máy dev ổ C: chỉ còn ~7 GB trống. Docker Desktop mặc định để dữ liệu trên C:
và lần build này cần ~6–8 GB ⇒ **có thể đầy ổ C:**. Chỉ làm khi đã dời chỗ dữ liệu Docker Desktop
(*Settings › Resources › Advanced › Disk image location*) sang ổ còn trống ≥ 15 GB. Không thì **bỏ qua**: build thật ở
mục 5.8 trên máy ảo (an toàn vì bản thử không gọi ERP).

Bật Docker Desktop rồi chạy trong PowerShell:
```powershell
cd D:\THLA\MES\backend\deploy
Copy-Item .env.mau .env;  Copy-Item backend.env.thu.mau backend.env
notepad .env            # POSTGRES_PASSWORD=thu123   (chỉ dùng thử trên máy dev)
docker compose build api web
```
Ra `✔ mes-api Built` và `✔ mes-web Built` là Dockerfile đúng. Dọn lại cho đỡ tốn ổ:
```powershell
docker compose down
docker system prune -a -f          # máy DEV không có dữ liệu thật ⇒ dọn được
Remove-Item .env, backend.env
```

---

## Phần 3. Chuyển DNS tên miền sang Cloudflare (làm NGAY, song song Phần 4–5)

DNS `thuanhunglongan.com` đang ở **PA Việt Nam**. Bước này chỉ đổi **nơi giữ danh bạ DNS**. Tên miền vẫn đăng ký / gia hạn
ở PA Việt Nam. Website + email chạy y như cũ nếu chép đủ bản ghi. Xong bước này MES vẫn ở VPS. Chờ Cloudflare kích hoạt có
thể mất tới 24–48 giờ ⇒ làm sớm.

### 3.1 Chụp lại DNS hiện tại
Đăng nhập trang quản lý tên miền PA Việt Nam (tài khoản công ty) › `thuanhunglongan.com` › *Quản lý DNS / Bản ghi* ⇒
**chụp màn hình toàn bộ danh sách**. Danh sách đầy đủ trong trang PA (09/12/2026), 12 bản ghi. Nameserver cũ:
`ns1.pavietnam.vn`, `ns2.pavietnam.vn`, `nsbak.pavietnam.net` (mục *Thay đổi DNS*):

| Loại | Tên | Giá trị | Ghi chú |
|---|---|---|---|
| A | `@` | 103.77.162.35 | website |
| A | `www` | 103.77.162.35 | website |
| A | `*` | 103.77.162.35 | mọi tên con khác (vd `webmail`) |
| A | `mail` | 103.77.162.35 | email |
| A | `ftp` | 103.77.162.35 | |
| A | `mes` | 171.237.176.73 (VPS) | MES ⇒ ngày chuyển sang tunnel |
| A | `api-mes` | 171.237.176.73 (VPS) | API MES cũ ⇒ ngày chuyển sang tunnel |
| A | `api` | 171.237.176.73 (VPS) | tên cũ của MES (URL ảnh đại diện) ⇒ ngày chuyển sang tunnel |
| A | `noibo` | 171.237.176.73 (VPS) | MES, tên website nội bộ ⇒ ngày chuyển sang tunnel |
| MX | `@` | `mail.thuanhunglongan.com` (ưu tiên 10) | email |
| TXT | `@` | `v=spf1 a mx ~all` | email |
| TXT | `@` | `google-site-verification=-7gwjrRbe0sim0yORPi7w1jfwmJBwuCpo7WOmkUeISU` | |

### 3.2 Thêm tên miền vào Cloudflare
1. Tạo tài khoản https://dash.cloudflare.com/sign-up bằng **email công ty** (không dùng email cá nhân, để người khác tiếp
   quản được). Bật xác thực 2 lớp: *My Profile › Authentication*. 🔑
2. *Add a domain* › gõ `thuanhunglongan.com` › *Quick scan for DNS records* › gói **Free**.
3. Cloudflare hiện các bản ghi quét được ⇒ **so từng dòng** với ảnh chụp 3.1. Thiếu dòng nào thì *Add record* thêm tay.
4. Cột *Proxy status*: **tắt hết thành mây xám (DNS only)**: mọi bản ghi A (`@`, `www`, `*`, `mail`, `ftp`, `mes`, `api-mes`, `api`, `noibo`).
   Mây xám = Cloudflare chỉ trả lời "địa chỉ ở đâu", lưu lượng vẫn đi thẳng như cũ. (⚠ `mail` để mây cam là **email hỏng**.)
5. Cloudflare đưa 2 **nameserver** dạng `xxx.ns.cloudflare.com` ⇒ chép lại.

### 3.3 Đổi nameserver ở PA Việt Nam
Trang PA Việt Nam › `thuanhunglongan.com` › *Đổi DNS / Nameserver* (tên mục tùy giao diện) › thay `ns1.pavietnam.vn`,
`ns2.pavietnam.vn`, `nsbak.pavietnam.net` bằng **2 nameserver Cloudflare** › Lưu. Không thấy mục này / tên miền bị khóa
⇒ gọi tổng đài PA Việt Nam nhờ đổi.

Chờ Cloudflare báo **Active** (email / trang tổng quan): thường 15 phút – vài giờ, tối đa 48 giờ. Trong lúc chờ, DNS cũ và
mới trả lời giống nhau ⇒ không gián đoạn.

### 3.4 Kiểm sau khi Active
- Mở website công ty.
- Gửi + nhận thử 1 email với Gmail (cả 2 chiều).
- Mở https://mes.thuanhunglongan.com (vẫn là VPS).

Có gì sai ⇒ sửa / thêm bản ghi trong Cloudflare (hiệu lực sau vài phút).

### 3.5 Cài đặt nên bật (trang tên miền trong Cloudflare)
- *SSL/TLS › Edge Certificates*: **Always Use HTTPS = On**.
- *Speed › Optimization*: **không bật Rocket Loader** (làm hỏng app React).
- (Nên làm) *Security › WAF › Custom rules*: luật **Block** khi `Hostname` *equals* `mes.thuanhunglongan.com` **và**
  `Country` *does not equal* `Vietnam`. Như vậy chỉ người ở Việt Nam vào được MES (đi nước ngoài thì tạm tắt luật).
  Làm sau ngày chuyển cũng được.

---

## Phần 4. Chuẩn bị SV-BACKUP và tạo máy ảo

Mọi lệnh Phần 4 chạy trên **SV-BACKUP**: RDP vào, mở **PowerShell bằng *Run as administrator***.

### 4.1 Kiểm ổ đĩa và RAM
```powershell
Get-PSDrive C,D | Select-Object Name,@{n='TrongGB';e={[math]::Round($_.Free/1GB)}}
Get-CimInstance Win32_OperatingSystem | Select-Object @{n='RamTrongGB';e={[math]::Round($_.FreePhysicalMemory/1MB)}}
```
- C: phải trống **≥ 80 GB** (ổ ảo tối đa 60 GB + chừa ~20 GB cho Windows). Thiếu ⇒ dừng, báo lại.
- RAM trống phải ≥ 18 GB (máy ảo lấy cố định 16 GB).

### 4.2 Giới hạn RAM của SQL Server (hỏi người quản lý ERP trước)
Máy ảo giữ chặt 16 GB. SQL Server mặc định **dùng RAM không giới hạn**, có thể giành RAM với API ERP ⇒ nên đặt trần.
Mở **SQL Server Management Studio** › chuột phải tên server › *Properties › Memory* ›
*Maximum server memory (in MB)*: nếu đang là `2147483647` (không giới hạn) ⇒ đặt **`8192`** (8 GB), hoặc theo ý người
quản lý ERP. Đổi số này **không cần khởi động lại** SQL Server.

### 4.3 Kiểm VirtualBox
Máy có cài VirtualBox. **Bật Hyper-V thì VirtualBox không chạy máy ảo được nữa.** Mở VirtualBox xem có máy ảo nào
**đang dùng** không. Có ⇒ DỪNG, báo lại (đổi sang tạo máy ảo bằng VirtualBox, Phần 5 trở đi giữ nguyên).
Không có / không dùng ⇒ làm tiếp.

### 4.4 Kiểm CPU hỗ trợ ảo hóa
```powershell
systeminfo | Select-String "Hyper-V|Virtualization"
```
Cần thấy `Virtualization Enabled In Firmware: Yes`. Nếu `No` ⇒ phải vào BIOS bật **Intel Virtualization Technology (VT-x)**
(khởi động lại, bấm Del/F2 lúc khởi động, thường ở *Advanced › CPU Configuration*). Gộp vào lần khởi động lại ở 4.5.

### 4.5 Bật Hyper-V (khởi động lại máy, chọn giờ xưởng nghỉ)
```powershell
Install-WindowsFeature -Name Hyper-V -IncludeManagementTools -Restart
```
Máy tự khởi động lại (có thể 2 lần). Xong thì RDP vào lại và kiểm:
- API ERP vẫn chạy: mở `http://localhost:5000` hoặc hỏi người dùng ERP.
- `Get-VM` chạy không báo lỗi (ra danh sách rỗng là đúng).

⚠ Kaspersky trên máy đôi khi chặn card mạng ảo của Hyper-V. Mục 4.6 hoặc 4.9 bị mất mạng mà không rõ lý do ⇒ tạm tắt
*Firewall* của Kaspersky để thử.

### 4.6 Tạo "switch mạng" cho máy ảo dùng chung mạng LAN
⚠ Lúc tạo, mạng của SV-BACKUP **rớt vài giây** (RDP tự nối lại). Nên có người ở cạnh máy phòng khi không nối lại được.

Ghi lại cấu hình mạng hiện tại **(chụp màn hình)**:
```powershell
ipconfig /all       # ghi: IPv4 Address, Subnet Mask, Default Gateway, DNS Servers của card đang dùng
Get-NetAdapter      # ghi TÊN card đang Up (thường "Ethernet")
```
Tạo switch (thay `Ethernet` bằng tên card vừa ghi):
```powershell
New-VMSwitch -Name "LAN" -NetAdapterName "Ethernet" -AllowManagementOS $true
ipconfig            # kiểm: card "vEthernet (LAN)" mang IP 10.84.40.34 như cũ
```
Nếu IP 10.84.40.34 bị mất: *Control Panel › Network Connections › vEthernet (LAN) › Properties › IPv4* đặt lại IP / mask
/ gateway / DNS như đã ghi.

### 4.7 Tải file cài Ubuntu
Trên **máy tính của bạn** (trình duyệt trên Windows 2012 R2 quá cũ, hay lỗi tải): tải **Ubuntu Server 24.04 LTS**
(`ubuntu-24.04.x-live-server-amd64.iso`, ~3 GB) từ https://ubuntu.com/download/server. Chép sang SV-BACKUP vào thư mục
**`D:\ISO\`** (chép qua thư mục chia sẻ hoặc dán qua RDP).

### 4.8 Tạo máy ảo (6 CPU · 16 GB · ổ 60 GB trên C:)
PowerShell (admin) trên SV-BACKUP. Sửa tên file ISO cho đúng bản đã tải:
```powershell
mkdir C:\HyperV -Force
New-VM -Name "MES" -Generation 2 -MemoryStartupBytes 16GB -NewVHDPath "C:\HyperV\MES.vhdx" -NewVHDSizeBytes 60GB -SwitchName "LAN" -Path "C:\HyperV"
Set-VMProcessor -VMName "MES" -Count 6
Set-VMMemory -VMName "MES" -DynamicMemoryEnabled $false
Set-VMNetworkAdapter -VMName "MES" -StaticMacAddress "00155D0A2850"
Set-VMFirmware -VMName "MES" -EnableSecureBoot Off
Add-VMDvdDrive -VMName "MES" -Path "D:\ISO\ubuntu-24.04.3-live-server-amd64.iso"
Set-VMFirmware -VMName "MES" -FirstBootDevice (Get-VMDvdDrive -VMName "MES")
Set-VM -Name "MES" -AutomaticStartAction Start -AutomaticStartDelay 60 -AutomaticStopAction ShutDown
Start-VM -Name "MES"
vmconnect localhost MES
```
- MAC cố định `00:15:5d:0a:28:50` ⇒ FortiGate (DHCP server `edit 6`, cổng `internal`) **giữ chỗ** `10.84.40.250` cho MAC
  này (`config reserved-address` › `edit 8`). Router cấp tự động cả dải `.1–.253`, nên không giữ chỗ thì có ngày IP máy ảo
  bị cấp trùng cho máy khác.
- Ổ ảo **tự giãn**: mới tạo chỉ vài GB, lớn dần tới tối đa 60 GB (MES thực dùng ~15–20 GB). ⚠ C: SV-BACKUP còn ~86 GB trống ⇒ ổ ảo
  giãn hết thì C: còn ~26 GB: thỉnh thoảng xem C: trống, sao lưu luôn đặt ở D:.
- `AutomaticStartAction Start`: SV-BACKUP khởi động lại thì máy ảo tự bật sau 60 giây.
  `AutomaticStopAction ShutDown`: tắt SV-BACKUP thì máy ảo được tắt đúng cách.
- Cửa sổ máy ảo báo không khởi động được từ ISO (*No UEFI-compatible file system*…) ⇒ xóa máy ảo rồi tạo lại bản Gen 1:
  ```powershell
  Stop-VM MES -TurnOff; Remove-VM MES -Force; Remove-Item C:\HyperV\MES.vhdx
  ```
  Chạy lại khối lệnh trên với `-Generation 1` và **bỏ 2 dòng `Set-VMFirmware`**. Với Gen 1, ổ DVD đã có sẵn: thay dòng
  `Add-VMDvdDrive` bằng `Set-VMDvdDrive -VMName "MES" -Path "D:\ISO\ubuntu-…iso"`.

### 4.9 Cài Ubuntu (trong cửa sổ vmconnect)
Màn hình đầu chọn *Try or Install Ubuntu Server* (Enter). Dùng phím mũi tên / Tab / Enter / phím cách để chọn.

| Màn hình | Chọn |
|---|---|
| Language | English |
| Keyboard | English (US) |
| Type of install | **Ubuntu Server** (KHÔNG chọn *minimized*) |
| Network | Chọn card `eth0` › *Edit IPv4* › **Manual**: Subnet `10.84.40.0/24` (theo mask đã ghi: `255.255.255.0` = `/24`) · Address `10.84.40.250` · Gateway (như đã ghi) · Name servers (như đã ghi, cách nhau dấu phẩy; thêm `8.8.8.8`) › Save |
| Proxy | Để trống |
| Mirror | Để mặc định, chờ nó kiểm xong rồi Done |
| Storage | *Use an entire disk* · **BỎ tích** *Set up this disk as an LVM group* (để Ubuntu dùng trọn 60 GB) |
| Profile | Your name `MES` · Server name `mes` · Username **`mesadmin`** · mật khẩu mạnh 🔑 |
| Ubuntu Pro | Skip for now |
| SSH | **Tích *Install OpenSSH server*** |
| Featured snaps | **Không chọn gì** (đừng chọn docker ở đây: bản snap khác bản chuẩn) |

Chờ cài (~10 phút) › *Reboot now*. Nếu báo *remove the installation medium* thì Enter. Đăng nhập thử `mesadmin`.

Kiểm mạng ngay trong cửa sổ máy ảo:
```bash
ip -4 addr show eth0        # thấy 10.84.40.250
ping -c 3 10.84.40.34       # SV-BACKUP
ping -c 3 google.com        # ra internet + DNS
```
Ping không được ⇒ xem lại Gateway / Name servers: `sudo nano /etc/netplan/50-cloud-init.yaml`, sửa xong
`sudo netplan apply`.

Gỡ ISO khỏi máy ảo (trên SV-BACKUP): `Set-VMDvdDrive -VMName MES -Path $null`.

---

## Phần 5. Cài Docker và MES bản thử

### 5.1 Vào máy ảo bằng SSH
Từ máy Windows 10/11 của bạn (PowerShell thường):
```powershell
ssh mesadmin@10.84.40.250
```
Lần đầu hỏi `Are you sure…` ⇒ gõ `yes`, rồi nhập mật khẩu `mesadmin`. **Mọi lệnh Phần 5–8 chạy trong cửa sổ SSH này**
(dấu nhắc dạng `mesadmin@mes:~$`).
Dán lệnh vào cửa sổ SSH: chuột phải. Một số lệnh hỏi mật khẩu `sudo` ⇒ gõ mật khẩu `mesadmin` (gõ không hiện chữ, cứ gõ rồi Enter).

### 5.2 Cập nhật Ubuntu + giờ Việt Nam
```bash
sudo timedatectl set-timezone Asia/Ho_Chi_Minh
sudo apt update && sudo apt -y upgrade
sudo apt -y install git curl nano
date                         # phải ra giờ Việt Nam (+07)
```

### 5.3 Cài Docker
⚠ **Mạng công ty rớt im lặng gói 1500 byte** (`ping -M do -s 1472 8.8.8.8` mất hết, `-s 1372` qua) ⇒ HTTPS treo
(`TLS handshake timeout` khi kéo image). Đặt MTU 1400 cho máy ảo TRƯỚC khi cài Docker:
```bash
printf 'network:\n  version: 2\n  ethernets:\n    eth0:\n      mtu: 1400\n' | sudo tee /etc/netplan/60-mtu.yaml
sudo chmod 600 /etc/netplan/60-mtu.yaml && sudo netplan apply
sudo mkdir -p /etc/docker && echo '{ "mtu": 1400 }' | sudo tee /etc/docker/daemon.json
```
(`docker-compose.yml` cũng đặt MTU 1400 cho mạng giữa các container.) Gốc nằm ở router: nhờ IT kẹp MSS 1452 trên FortiGate
thì mọi máy trong xưởng đều hết lỗi gói lớn.

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker mesadmin
sudo systemctl enable docker
exit
```
SSH vào lại (để quyền nhóm `docker` có hiệu lực) rồi kiểm:
```bash
docker run --rm hello-world     # ra "Hello from Docker!"
docker compose version          # ra "Docker Compose version v2.x" trở lên
```

### 5.4 Kiểm máy ảo gọi được API ERP
Chỉ ĐỌC danh sách nhận vải, không ghi gì:
```bash
curl -sS -m 60 -o /dev/null -w "%{http_code} %{time_total}s\n" "http://10.84.40.34:5000/api/server/backup/mes/phieu-nhan-vai-60?fromDate=$(date +%F)"
```
Ra `200 …s` là thông. Treo / lỗi ⇒ tường lửa Windows trên SV-BACKUP chặn ⇒ trên SV-BACKUP (PowerShell admin):
```powershell
New-NetFirewallRule -DisplayName "MES may ao -> API ERP 5000" -Direction Inbound -Protocol TCP -LocalPort 5000 -RemoteAddress 10.84.40.250 -Action Allow
```
Vẫn chặn ⇒ Kaspersky: thêm luật cho phép cổng 5000 từ 10.84.40.250 trong *Firewall › Packet rules*.

### 5.5 Lấy code từ GitHub
Repo là riêng tư ⇒ tạo token chỉ đọc. GitHub › ảnh đại diện › *Settings › Developer settings › Personal access tokens ›
Fine-grained tokens › Generate new token*:
- Token name `may-ao-MES` · Expiration **1 năm** (ghi lịch gia hạn) 🔑
- Repository access: *Only select repositories* › **MES-api** và **MES**
- Permissions › Repository permissions › **Contents: Read-only**

```bash
sudo mkdir -p /opt/mes && sudo chown mesadmin:mesadmin /opt/mes
git config --global credential.helper store
git clone https://github.com/dinhhuutai/MES-api.git /opt/mes/backend
#   Username: dinhhuutai · Password: DÁN TOKEN (không phải mật khẩu GitHub)
git clone https://github.com/dinhhuutai/MES.git /opt/mes/frontend
ls /opt/mes/backend/deploy          # phải thấy docker-compose.yml, capnhat.sh…
```
(`credential.helper store` lưu token vào máy ảo ⇒ `capnhat.sh` về sau tự kéo code, không hỏi lại.)

### 5.6 Tạo file cấu hình (bản thử)
```bash
cd /opt/mes/backend/deploy
chmod +x *.sh
mkdir -p sao-luu
cp .env.mau .env
cp backend.env.thu.mau backend.env
openssl rand -base64 24 | tr -d '/+='     # chạy 2 lần ⇒ chuỗi 1 (POSTGRES_PASSWORD) và chuỗi 2 (mật khẩu mes_app) 🔑
openssl rand -base64 48 | tr -d '\n'; echo   # chuỗi 3 (JWT_SECRET bản thử)
nano .env
```
Trong `nano .env` điền `POSTGRES_PASSWORD=<chuỗi 1>`. Lưu: `Ctrl+O` › Enter, thoát: `Ctrl+X`.
```bash
nano backend.env
```
Điền:
- `PGPASSWORD=<chuỗi 2>`
- `JWT_SECRET=<chuỗi 3>`
- `PUBLIC_BASE_URL=http://10.84.40.250`

Giữ nguyên các dòng ERP: bản thử trỏ ERP vào địa chỉ không tồn tại, cố ý để không gửi chứng từ thật.

### 5.7 Chép dữ liệu vào máy ảo (chế độ THỬ)
Lấy bản mới nhất thẳng từ VPS:
```bash
docker compose up -d db
docker compose ps                    # db phải "healthy" (chờ ~10 giây)
docker compose exec db pg_dump -h 171.237.176.73 -U claude_agent_mes -d THLA -Fc -f /sao-luu/THLA_vps.dump
ls -lh sao-luu/                      # file ~40–60 MB
```
`pg_dump` hỏi mật khẩu `claude_agent_mes` (trong `backend\.env` máy dev); chạy ~4 phút.
(Hoặc dùng file đã sao lưu ở bước 0: từ máy bạn chạy
`scp D:\saoluu\THLA_xxx.dump mesadmin@10.84.40.250:/opt/mes/backend/deploy/sao-luu/THLA_vps.dump`.)

Nạp vào DB của máy ảo:
```bash
./khoi-phuc-db.sh thu sao-luu/THLA_vps.dump
```
- Gõ `CO` để xác nhận. Khi hỏi mật khẩu mes_app thì dán **đúng chuỗi 2** (trùng `PGPASSWORD` trong `backend.env`).
- Chế độ `thu` **tắt hết công tắc API ERP** trong DB.
- Cuối script in số phần in / số tem / ngày tem mới nhất / dung lượng (~400 MB) ⇒ phải khớp VPS.
- Dòng `(Chưa build backend…)` ở cuối là bình thường: chưa build, mục 5.8 làm.

### 5.8 Build và chạy MES
```bash
./capnhat.sh --khong-pull
```
Lần đầu tải image + build giao diện **~10–20 phút**. Cuối cùng in `{"status":"up",…,"commit":"xxxxxxx"}` và `OK`.
```bash
docker compose ps        # db, api: healthy · web: running
```
Lỗi ⇒ `docker compose logs --tail=100 api` rồi gửi log cho Claude.

### 5.9 Thử trong mạng LAN
Máy tính trong công ty mở **http://10.84.40.250** → đăng nhập bằng tài khoản thật (dữ liệu là bản sao).
⚠ Báo người thử: đây là **bản thử**, làm gì trên đó không vào sổ thật và không sang ERP. Camera quét mã / cài app **không**
chạy trên `http://` (cần HTTPS ở 5.10).

### 5.10 Thử HTTPS từ ngoài công ty (link tạm, chưa cần tên miền)
```bash
docker run --rm -it --network mes_default cloudflare/cloudflared:latest tunnel --no-autoupdate --url http://web:80
```
Trong log có dòng `https://<chuỗi-ngẫu-nhiên>.trycloudflare.com` ⇒ mở trên điện thoại **dùng 4G**. Thử xong `Ctrl+C`
để tắt; mỗi lần chạy link đổi khác.
Log báo không nối được (`failed to dial`, `timeout`) ⇒ tường lửa / router công ty chặn chiều ra **cổng 7844**
(TCP + UDP) tới Cloudflare ⇒ nhờ IT mở chiều đi ra cho IP 10.84.40.250.

### 5.11 Danh sách thử (đánh dấu khi xong)
- [ ] Đăng nhập, Dashboard, danh sách lớn (Đơn hàng, READY, Kế hoạch): tốc độ so với VPS
- [ ] 2 trình duyệt cùng mở 1 màn: thao tác bên này, bên kia tự cập nhật (socket)
- [ ] KCS / Phân loại lỗi / Sửa: tích tem qua hàng đợi chạy xong
- [ ] In tem (ERP tắt ⇒ mã tự sinh `TEM…` là đúng với bản thử), in phiếu, xuất Excel
- [ ] Link HTTPS trên điện thoại: quét camera, cài app vào màn hình chính
- [ ] Trang công khai `/san-luong`; đổi ảnh đại diện
- [ ] `docker compose restart` rồi mở lại vẫn chạy
- [ ] `sudo reboot` máy ảo: 1–2 phút sau MES tự lên lại (SSH vào, `docker compose ps`)

Thử nhiều lần được: muốn lấy dữ liệu VPS mới hơn thì làm lại 5.7 (chỉ phần pg_dump + khoi-phuc-db `thu`).

---

## Phần 6. Đường hầm Cloudflare + thử tên miền `mes-moi`

Cần Phần 3 đã **Active** và Phần 5 chạy ổn.

### 6.1 Tạo đường hầm (Tunnel)
1. https://dash.cloudflare.com › menu trái **Zero Trust**. Lần đầu: đặt tên đội (vd `thla`), chọn gói **Free** (có thể đòi
   thẻ thanh toán dù 0 đồng).
2. *Networks › Tunnels* › **Create a tunnel** › loại **Cloudflared** › tên `mes` › Save tunnel.
3. Màn *Install and run a connector* › chọn **Docker** ⇒ hiện lệnh có đoạn `--token eyJ...` ⇒ **chép riêng chuỗi token**
   (từ `eyJ` đến hết) 🔑. Giữ như mật khẩu, KHÔNG chạy lệnh đó.
4. Trên máy ảo:
```bash
cd /opt/mes/backend/deploy
nano .env                                       # dòng TUNNEL_TOKEN=eyJ...   (dán token)
docker compose --profile tunnel up -d cloudflared
docker compose logs --tail=30 cloudflared       # thấy "Registered tunnel connection" (4 dòng) là nối được
```
5. Quay lại Cloudflare: tunnel `mes` báo **HEALTHY** › Next.

### 6.2 Gắn tên miền thử `mes-moi`
Tunnel `mes` › tab **Public Hostname** › *Add a public hostname*:
- Subdomain `mes-moi` · Domain `thuanhunglongan.com`
- Service: Type **HTTP** · URL **`web:80`**
- Save

Cloudflare tự tạo bản ghi DNS. Sau 1–5 phút mở **https://mes-moi.thuanhunglongan.com** trên điện thoại 4G + máy trong
xưởng ⇒ bản thử MES với tên miền thật, có HTTPS. Thử lại danh sách 5.11 trên địa chỉ này. Thêm các thao tác nặng
(đồng bộ, báo cáo lớn): Cloudflare cắt yêu cầu chạy quá **100 giây**.
Trong lúc này `mes.thuanhunglongan.com` VẪN là VPS: người dùng chưa bị ảnh hưởng.

### 6.3 Đường dẫn: không phải sửa code
- Giao diện bản Docker gọi API **cùng địa chỉ với trang** (`REACT_APP_BASE_URL` rỗng) ⇒ chạy đúng trên `10.84.40.250`,
  `mes-moi…`, `mes…` mà không đổi gì.
- Backend chỉ có `PUBLIC_BASE_URL` trong `backend.env` (đổi ở ngày chuyển).
- `api-mes.thuanhunglongan.com` (địa chỉ API cũ) sẽ trỏ vào cùng máy ở ngày chuyển, cho máy nào còn giữ giao diện cũ.
- ⚠ **Hỏi người làm ERP / IT trước ngày chuyển**: có hệ thống nào **gọi vào** MES (`api-mes…`, `mes…` hoặc IP
  171.237.176.73) không? Có gọi bằng IP thì phải báo họ đổi sang tên miền.

---

## Phần 7. Ngày chuyển thật (ngoài ca, ~30–45 phút)

### 7.1 Chuẩn bị trước (hôm trước)
- Danh sách 5.11 + 6.2 đã đạt hết.
- Đã hỏi xong mục 6.3 (hệ thống gọi vào MES).
- RDP được vào VPS. Mở `C:\THLA\mes\backend_nodejs\.env` trên VPS, **chép sẵn** các giá trị `VAPID_PUBLIC_KEY`,
  `VAPID_PRIVATE_KEY`, các dòng `AI_*` / `GEMINI_API_KEY` (nếu có) 🔑.
- Sinh sẵn `JWT_SECRET` mới (`openssl rand -base64 48 | tr -d '\n'; echo`) 🔑.
- Báo xưởng giờ ngừng MES.

### 7.2 Các bước
1. Báo xưởng **ngừng thao tác MES**.
2. **VPS** (RDP): `pm2 stop mes` (dừng ghi dữ liệu).
3. **Máy ảo** (SSH):
```bash
cd /opt/mes/backend/deploy
cp backend.env backend.env.thu.bak            # giữ bản thử phòng khi cần
cp backend.env.that.mau backend.env
nano backend.env
```
   Điền: `PGPASSWORD` = **chuỗi 2** (giữ nguyên mật khẩu mes_app) · `JWT_SECRET` = chuỗi MỚI ·
   `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `AI_*` chép từ VPS. Lưu.
```bash
docker compose stop api
docker compose exec db pg_dump -h 171.237.176.73 -U claude_agent_mes -d THLA -Fc -f /sao-luu/THLA_chuyen.dump
./khoi-phuc-db.sh that sao-luu/THLA_chuyen.dump     # gõ CO · mật khẩu mes_app = chuỗi 2
./capnhat.sh --khong-pull
```
   Chế độ `that` **giữ nguyên các công tắc API ERP như VPS** ⇒ từ đây máy ảo gửi ERP thật (trong LAN).
4. **Cloudflare**, trang tên miền › *DNS › Records*: **xóa** 4 bản ghi A `mes`, `api-mes`, `api`, `noibo` (đang trỏ VPS).
   Rồi *Zero Trust › Networks › Tunnels › mes › Public Hostname*: thêm 4 tên, mỗi tên → HTTP `web:80`:
   - `mes`, `api-mes`, `api`, `noibo`
   - xóa `mes-moi`

   Hiệu lực sau 1–5 phút.
5. Kiểm:
   - https://mes.thuanhunglongan.com/api/health: `commit` khớp commit đang build
   - Đăng nhập (JWT mới ⇒ ai cũng phải đăng nhập lại 1 lần)
   - *Hệ thống › Cài đặt API*: các công tắc như VPS
   - *Hệ thống › Đồng bộ ERP › Đồng bộ ngay* chạy được
   - Xưởng **in 1 tem thật**, kiểm bên ERP thấy phiếu
6. Báo xưởng dùng lại (app tự tải bản mới).

**Phương án lùi** (chỉ trong giờ đầu, khi VPS còn hạn): VPS `pm2 start mes` + ở Cloudflare xóa 4 public hostname `mes`,
`api-mes`, `api`, `noibo` của tunnel, thêm lại 4 bản ghi A đó → `171.237.176.73` (**mây xám**). Dữ liệu nhập trên máy mới
trong khoảng đó sẽ mất ⇒ quyết nhanh.

### 7.3 Sau khi chạy ổn (trong tuần đầu)

**a) Sao lưu tự động 2 giờ sáng + chép ra ổ D: của SV-BACKUP**

Trên **SV-BACKUP** (PowerShell admin). Tạo thư mục chia sẻ chỉ cho 1 user riêng:
```powershell
mkdir D:\MES-saoluu -Force
net user mesbackup "<MAT_KHAU_MANH>" /add /passwordchg:no /expires:never     # 🔑
WMIC USERACCOUNT WHERE "Name='mesbackup'" SET PasswordExpires=FALSE
icacls D:\MES-saoluu /grant "mesbackup:(OI)(CI)M"
New-SmbShare -Name "MES-saoluu" -Path "D:\MES-saoluu" -FullAccess "mesbackup"
```
Trên **máy ảo**: gắn thư mục chia sẻ vào `/mnt/sv-backup`, tự gắn mỗi lần khởi động:
```bash
sudo apt -y install cifs-utils
sudo mkdir -p /mnt/sv-backup
printf 'username=mesbackup\npassword=<MAT_KHAU_MANH>\n' | sudo tee /root/.smb-sv-backup >/dev/null
sudo chmod 600 /root/.smb-sv-backup
echo '//10.84.40.34/MES-saoluu /mnt/sv-backup cifs credentials=/root/.smb-sv-backup,uid=mesadmin,gid=mesadmin,vers=3.0,_netdev,nofail 0 0' | sudo tee -a /etc/fstab
sudo systemctl daemon-reload && sudo mount -a
touch /mnt/sv-backup/thu && ls /mnt/sv-backup && rm /mnt/sv-backup/thu      # thấy file "thu" là gắn được
```
Chạy thử sao lưu, rồi hẹn giờ:
```bash
cd /opt/mes/backend/deploy && ./sao-luu.sh     # in "đã sao lưu …" và "đã chép ra /mnt/sv-backup"
crontab -e                                     # lần đầu hỏi chọn trình sửa ⇒ gõ 1 (nano)
```
Thêm dòng cuối, lưu:
```
0 2 * * * /opt/mes/backend/deploy/sao-luu.sh >> /opt/mes/backend/deploy/sao-luu/sao-luu.log 2>&1
```
Kết quả: trong máy ảo giữ 14 bản, trên `D:\MES-saoluu` giữ 60 bản. Sáng hôm sau xem `D:\MES-saoluu` có file mới.

**b) Đóng cửa cũ**
- Hỏi người làm API ERP: cổng 5000 của SV-BACKUP có đang mở ra internet (118.69.134.179:5000) không. MES nay gọi trong LAN
  ⇒ nếu không ai khác cần thì **đóng cổng đó** trên router.
- Bật luật chỉ-Việt-Nam ở 3.5 (nếu chưa).
- Ngừng VPS cũ khi chạy ổn 1 tuần (trước đó vẫn để `pm2 stop`, không chạy).

---

## Phần 8. Vận hành hằng ngày

Mọi lệnh đứng ở `/opt/mes/backend/deploy` (`cd /opt/mes/backend/deploy` sau khi SSH vào).

### 8.1 Cập nhật code mới
Quy trình mới thay cho "git pull + pm2 restart" ở VPS:
1. Máy dev: commit + push **cả 2 repo** (backend `MES-api`, giao diện `MES`) lên GitHub.
2. Máy ảo:
```bash
./capnhat.sh
```
Script tự: kéo code 2 repo → build lại `api` + `web` → thay container → chờ `/api/health` → dọn image cũ. Xưởng gián đoạn
~10–30 giây lúc thay container `api`. Build giao diện mất vài phút nhưng trong lúc build bản cũ vẫn chạy.
3. Kiểm `commit` in ra = commit vừa push.

### 8.2 Quay lại bản code trước (khi bản mới lỗi)
```bash
git -C /opt/mes/backend log --oneline -5                # chọn commit muốn quay về
git -C /opt/mes/backend checkout <commit>
./capnhat.sh --khong-pull
```
Sửa xong và push bản đúng ⇒ đưa về nhánh chính: `git -C /opt/mes/backend checkout master` rồi `./capnhat.sh`.
(Giao diện thì làm tương tự với `/opt/mes/frontend`.)

### 8.3 Chạy migration SQL
Từ máy dev chép file vào thư mục `sao-luu/` của VPS (container `db` thấy thư mục này ở `/sao-luu`) rồi chạy bằng user `postgres`:
```powershell
scp D:\THLA\MES\database\migrations\150_xxx.sql root@14.225.210.166:/opt/mes/backend/deploy/sao-luu/150.sql
```
```bash
./sao-luu.sh                                                                 # sao lưu trước khi đổi schema
docker compose exec -T db psql -U postgres -d THLA -v ON_ERROR_STOP=1 -f /sao-luu/150.sql
```
Bảng / hàm mới tự cấp quyền cho `mes_app` (đã đặt sẵn quyền mặc định).

### 8.4 Khôi phục DB từ bản sao lưu (sự cố)
```bash
ls -lh sao-luu/                                           # hoặc /mnt/sv-backup/ (chép file về sao-luu/ trước)
./khoi-phuc-db.sh that sao-luu/THLA_20261220_0200.dump    # ⚠ XÓA DB hiện tại rồi nạp file này
```
Mật khẩu mes_app hỏi lúc chạy = `PGPASSWORD` trong `backend.env`.

### 8.5 Xử lý sự cố thường gặp
| Hiện tượng | Xem / làm |
|---|---|
| Trang báo **502 Bad Gateway** | Backend chết / đang khởi động: `docker compose ps` · `docker compose logs --tail=100 api` · `docker compose restart api` |
| Ngoài công ty không vào được, trong LAN `http://10.84.40.250` vẫn vào | Đường hầm: `docker compose logs --tail=50 cloudflared` · `docker compose --profile tunnel restart cloudflared` · trang Zero Trust › Tunnels xem `mes` có HEALTHY. Mất internet công ty ⇒ chờ mạng |
| Không vào được cả trong LAN | Máy ảo tắt? Trên SV-BACKUP: `Get-VM MES` · `Start-VM MES`. Bật rồi mà vẫn không ⇒ SSH vào `docker compose ps` |
| Gửi ERP lỗi hàng loạt | Từ máy ảo: lệnh kiểm ở 5.4. Không ra 200 ⇒ API ERP trên SV-BACKUP đang ngừng |
| Ổ đầy | `df -h /` · `docker system df` · `docker builder prune -f` (dọn đệm build, an toàn). Tăng ổ: mục 8.6 |
| Giờ sai | `date` trong máy ảo; `sudo timedatectl set-timezone Asia/Ho_Chi_Minh` |
| Quên mật khẩu postgres | Xem `/opt/mes/backend/deploy/.env` |

### 8.6 Tăng dung lượng ổ máy ảo (khi cần)
Trên SV-BACKUP (máy ảo phải tắt ⇒ làm ngoài ca):
```powershell
Stop-VM MES
Resize-VHD -Path C:\HyperV\MES.vhdx -SizeBytes 80GB
Start-VM MES
```
Trong máy ảo: `lsblk` tìm phân vùng gắn ở `/` (phân vùng lớn nhất, thường `sda2`) rồi
`sudo growpart /dev/sda 2 && sudo resize2fs /dev/sda2` (số `2` theo phân vùng vừa tìm).

### 8.7 Khởi động lại SV-BACKUP
Không cần làm gì: máy ảo tự bật sau 60 giây, các container tự chạy lại (`restart: unless-stopped`). Kiểm sau 3 phút:
mở https://mes.thuanhunglongan.com/api/health.
