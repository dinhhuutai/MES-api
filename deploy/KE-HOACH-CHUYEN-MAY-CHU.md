# Kế hoạch chuyển hệ thống MES về máy chủ nội bộ công ty

> Tài liệu giải thích để trình bày với cấp trên: **vì sao chuyển, dùng gì, mỗi thứ để làm gì, chi phí, rủi ro, lịch làm**.
> Hướng dẫn thao tác kỹ thuật từng lệnh: `HUONG-DAN-DOCKER.md` (cùng thư mục).

---

## 1. Tóm tắt 1 phút

- Máy chủ thuê bên ngoài (VPS) đang chạy MES **không gia hạn được**. Toàn bộ dữ liệu MES nằm trên máy đó ⇒ hết hạn là mất.
- Kiểm tra VPS phát hiện **dấu hiệu bị xâm nhập** (4 tài khoản quản trị cơ sở dữ liệu lạ) ⇒ càng nên rời VPS.
- Đề xuất: chạy MES trên **máy chủ SV-BACKUP có sẵn ở công ty** (mạnh hơn VPS, đang chạy cổng kết nối ERP), đưa ra internet qua **Cloudflare** (miễn phí, có HTTPS, không phải mở cổng mạng công ty).
- **Chi phí phần mềm: 0 đồng.** Người dùng vẫn vào đúng địa chỉ cũ `mes.thuanhunglongan.com`.
- Xưởng chỉ phải ngừng MES **khoảng 30–45 phút** vào ngày chuyển (làm ngoài ca). Trước đó chạy thử song song, không ảnh hưởng sản xuất.

---

## 2. Vì sao phải chuyển

| Lý do | Chi tiết |
|---|---|
| VPS không gia hạn được | Hết hạn ⇒ MES ngừng và **mất toàn bộ dữ liệu** (đơn hàng, tem, KCS, OQC, giao hàng…) vì cơ sở dữ liệu nằm trên VPS. |
| VPS có dấu hiệu bị xâm nhập | Cơ sở dữ liệu trên VPS mở ra internet; có 4 tài khoản quản trị không rõ ai tạo (`priv_esc`, `oqslgfl1vj29`, `wog`, `so`) — kiểu tài khoản do công cụ tấn công tự động tạo. Đã kiểm: dữ liệu MES chưa bị chèn gì lạ, nhưng không nên dùng tiếp máy này. |
| MES gọi ERP nhanh hơn | ERP ở ngay trong công ty. Hiện MES ở VPS phải gọi ERP qua internet ⇒ đôi lúc chậm / quá thời gian chờ (in tem, gửi KCS, OQC…). Đặt MES cạnh ERP ⇒ gọi trong mạng nội bộ, nhanh và ổn định hơn. |

---

## 3. Máy chủ SV-BACKUP có đủ sức không

| | VPS đang thuê | SV-BACKUP (có sẵn) |
|---|---|---|
| CPU | 8 nhân ảo | Intel i5-10400 — 6 nhân / 12 luồng thật |
| RAM | 8 GB | 32 GB (đang trống 27 GB) |
| Ổ cứng | — | SSD 224 GB + HDD 1,8 TB |
| Tải hiện tại | — | gần 0% CPU |

Dữ liệu MES hiện khoảng 400 MB ⇒ SV-BACKUP dư sức. Máy ảo MES được cấp **6 luồng CPU, 16 GB RAM, ổ 60 GB trên SSD (C:)** —
khoảng một nửa tài nguyên máy; phần còn lại cho API ERP và SQL Server.

---

## 4. Các thành phần dùng — mỗi thứ để làm gì, vì sao chọn

### 4.1 Máy ảo (Hyper-V) chạy Ubuntu
- **Là gì:** Hyper-V là tính năng có sẵn của Windows Server, cho phép tạo "máy ảo" — một máy tính riêng chạy bên trong máy SV-BACKUP, có IP riêng, hệ điều hành riêng. Ubuntu là hệ điều hành Linux miễn phí, rất phổ biến cho máy chủ.
- **Vì sao cần:** SV-BACKUP chạy Windows Server 2012 R2 — bản cũ, Microsoft đã ngừng hỗ trợ từ 2023; các công cụ hiện đại (Docker, Cloudflare) **không cài được** trên bản này. Máy ảo Ubuntu giải quyết việc đó mà **không phải cài lại Windows**, không đụng tới ERP đang chạy.
- **Lợi ích thêm:** MES tách riêng khỏi phần ERP trên cùng máy — MES có sự cố không kéo ERP theo và ngược lại.
- **Chi phí:** 0 — bản Windows Server Datacenter của công ty cho phép chạy máy ảo không giới hạn; Ubuntu miễn phí.

### 4.2 Docker
- **Là gì:** công cụ "đóng gói" phần mềm: mỗi phần của MES (giao diện, máy xử lý, cơ sở dữ liệu) được đóng thành một "hộp" (container) chứa sẵn mọi thứ nó cần.
- **Vì sao dùng:**
  - Cài đặt / cập nhật MES bằng **1 lệnh**, giống nhau mọi lần ⇒ ít sai sót do thao tác tay.
  - Muốn chuyển sang máy khác sau này (máy mới, thuê cloud…) chỉ cần chép cấu hình + dữ liệu, chạy lại là xong.
  - Hộp nào lỗi tự khởi động lại; khởi động lại máy thì MES tự chạy lên.
- **Chi phí:** 0 (miễn phí cho máy chủ Linux).

### 4.3 Bốn "hộp" của MES
| Hộp | Làm gì |
|---|---|
| **web** (nginx) | Trả giao diện MES cho trình duyệt, chuyển các yêu cầu dữ liệu vào hộp api. |
| **api** (Node.js) | Bộ xử lý nghiệp vụ MES: đăng nhập, in tem, KCS, OQC, giao hàng, gọi ERP… |
| **db** (PostgreSQL) | Cơ sở dữ liệu MES. **Không mở ra ngoài** — chỉ hộp api nói chuyện được (rút kinh nghiệm vụ VPS). |
| **cloudflared** | "Đường hầm" ra Cloudflare để người ngoài công ty vào được (mục 4.4). |

### 4.4 Làm sao người ngoài công ty vào được MES (mở online)
**Vấn đề:** máy trong công ty dùng địa chỉ nội bộ (10.84.40.x). Từ internet không ai "thấy" địa chỉ này. Cách truyền thống là nhờ IT **mở cổng** trên router công ty cho người ngoài đi vào — nhưng như vậy là mở cửa mạng công ty ra internet (đúng kiểu VPS đã bị tấn công).

**Cách dùng: Cloudflare Tunnel ("đường hầm")**
```
Người dùng (điện thoại 4G, máy ngoài công ty, máy trong xưởng)
      │  mở https://mes.thuanhunglongan.com
      ▼
  Cloudflare (mạng toàn cầu, kiểm tra + mã hóa)
      ▲
      │  đường hầm do CHÍNH máy chủ công ty chủ động nối ra (chiều đi ra)
      │
  Máy ảo MES trong công ty ──(mạng nội bộ)──► ERP
```
- Máy chủ công ty **tự nối ra** Cloudflare và giữ đường hầm đó. Người dùng vào Cloudflare, Cloudflare đưa yêu cầu qua đường hầm vào máy chủ.
- **Router công ty không phải mở cổng nào** ⇒ từ internet không có cửa nào để dò / tấn công trực tiếp vào máy chủ.

### 4.5 Vì sao chọn Cloudflare
| Lợi ích | Giải thích |
|---|---|
| Miễn phí | Gói Free đủ dùng cho MES (không giới hạn lượt truy cập). |
| An toàn | Không mở cổng mạng công ty; IP công ty được giấu; Cloudflare chặn sẵn tấn công làm nghẽn (DDoS). Có thể đặt thêm luật chỉ cho truy cập từ Việt Nam. |
| HTTPS tự động | Địa chỉ có ổ khóa, dữ liệu mã hóa. **Bắt buộc** để dùng camera quét mã tem, cài MES như ứng dụng trên điện thoại, nhận thông báo. Cloudflare tự cấp và gia hạn chứng chỉ. |
| Không cần IP tĩnh, không cần IT cấu hình router | Đổi nhà mạng / đổi IP công ty vẫn chạy. |
| Dễ đổi máy chủ sau này | Chuyển MES sang máy khác chỉ cần chạy đường hầm ở máy mới — người dùng không thấy khác gì. |
| Phổ biến, ổn định | Cloudflare phục vụ khoảng 1/5 các trang web trên thế giới. |

### 4.6 Vì sao phải chuyển phần "DNS" của tên miền sang Cloudflare — email có sao không
- **DNS** là "danh bạ" của tên miền: cho biết `mes.thuanhunglongan.com` ở đâu, email `@thuanhunglongan.com` gửi tới máy nào, website ở đâu.
- Cloudflare chỉ làm đường hầm cho tên miền mà **nó quản lý danh bạ**. Gói miễn phí không cho tách riêng `mes` ⇒ phải chuyển cả danh bạ `thuanhunglongan.com` sang Cloudflare.
- **Tên miền vẫn đăng ký và gia hạn ở PA Việt Nam như cũ** — chỉ đổi nơi giữ danh bạ.
- **Website và email không đổi gì**: chép nguyên các dòng danh bạ hiện có sang (website, mail, webmail, MX, SPF…), để chế độ "chỉ DNS" ⇒ thư vẫn đi thẳng tới máy chủ email cũ, Cloudflare không chạm vào thư. Lúc chuyển, danh bạ cũ và mới trả lời giống nhau nên không có lúc nào gián đoạn. Việc chép làm cùng IT, so từng dòng.

### 4.7 Sao lưu
- Mỗi đêm 2 giờ tự sao lưu toàn bộ dữ liệu MES, giữ 14 ngày gần nhất.
- Mỗi bản sao lưu tự chép thêm ra ổ D: của SV-BACKUP (ngoài máy ảo, giữ 60 ngày) ⇒ máy ảo hỏng vẫn khôi phục được.
- (VPS cũ **chưa từng có** sao lưu dữ liệu MES.)

---

## 5. Chi phí

| Hạng mục | Chi phí |
|---|---|
| Ubuntu, Docker, PostgreSQL, nginx, Node.js | 0 (mã nguồn mở) |
| Hyper-V | 0 (có sẵn trong bản quyền Windows Server Datacenter) |
| Cloudflare (DNS + Tunnel) | 0 (gói Free) |
| Máy chủ | Dùng máy có sẵn |
| Thuê VPS | **Bỏ được** khoản thuê hằng tháng/năm |

---

## 6. Rủi ro và cách giảm

| Rủi ro | Mức | Cách giảm |
|---|---|---|
| Mất điện / mất internet ở công ty ⇒ người **ngoài** công ty không vào được MES (VPS ở trung tâm dữ liệu thì không bị) | Trung bình | UPS cho SV-BACKUP + router. Mất internet nhưng còn điện: trong xưởng vẫn vào được bằng địa chỉ nội bộ `http://10.84.40.250` (không dùng được camera quét). |
| SV-BACKUP hỏng phần cứng ⇒ cả ERP-API và MES cùng ngừng | Thấp | Sao lưu hằng ngày + chép ra ngoài hằng tuần; dựng lại trên máy khác bằng Docker trong vài giờ. |
| Windows Server 2012 R2 hết hỗ trợ bảo mật | Trung bình | MES nằm trong máy ảo Ubuntu riêng, không mở cổng nào ra internet. Về lâu dài nên nâng cấp Windows của SV-BACKUP. |
| Chép thiếu dòng DNS làm hỏng email/website | Thấp | Làm cùng IT, so từng dòng trước khi đổi; Cloudflare tự quét sẵn phần lớn. |
| Cloudflare cắt yêu cầu chạy quá 100 giây | Thấp | Gần như mọi thao tác MES dưới vài giây; sẽ thử các thao tác nặng (đồng bộ ERP, báo cáo lớn) ở giai đoạn thử. |
| Bật Hyper-V cần khởi động lại SV-BACKUP | Thấp | Làm 1 lần, ngoài giờ; ERP-API ngừng ~5 phút. |

---

## 7. Lịch làm

| Bước | Việc | Thời gian | Ảnh hưởng xưởng |
|---|---|---|---|
| A | Sao lưu dữ liệu VPS ngay · bật Hyper-V · tạo máy ảo · cài Ubuntu | ~ nửa ngày | Khởi động lại SV-BACKUP 1 lần ngoài giờ |
| B | Cài MES **bản thử** (bản sao dữ liệu, không gửi ERP) · thử trong công ty + thử trên điện thoại | 1–3 ngày | Không |
| C1 | Chuyển DNS sang Cloudflare (cùng IT) · thử tên miền phụ `mes-moi.thuanhunglongan.com` | ~1 giờ + chờ tối đa 24 giờ | Không (website/email chạy bình thường) |
| C2 | **Ngày chuyển**: dừng VPS · chép dữ liệu mới nhất · bật ERP · trỏ `mes.thuanhunglongan.com` sang máy mới | 30–45 phút | **Ngừng MES** — làm ngoài ca |
| D | Theo dõi 1 tuần · bật sao lưu tự động · thôi thuê VPS | — | Không |

**Phương án lùi:** trong giờ đầu sau khi chuyển, nếu có sự cố lớn thì bật lại VPS và trỏ tên miền về như cũ (khi VPS còn hạn).

---

## 8. Cần cấp trên / IT hỗ trợ
1. Duyệt khởi động lại SV-BACKUP 1 lần (ngoài giờ) để bật Hyper-V.
2. IT cấp 1 địa chỉ IP nội bộ cố định cho máy ảo MES (vd `10.84.40.250`).
3. Tài khoản quản lý tên miền ở PA Việt Nam (để đổi nơi giữ DNS) + IT cùng kiểm danh bạ DNS email/website.
4. Chốt giờ ngừng MES 30–45 phút ngoài ca cho ngày chuyển.
5. (Nên có) UPS cho SV-BACKUP và router.
