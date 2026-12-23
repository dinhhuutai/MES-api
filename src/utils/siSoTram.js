'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// "SĨ SỐ" CHECKPOINT — Tồn đầu kỳ · Nhận trong kỳ · Làm được trong kỳ · Tồn cuối kỳ
//
// Hiện ở GÓC TRÊN BÊN PHẢI mỗi màn xác nhận (như viết sĩ số lớp trên bảng); bấm vào mở modal
// danh sách chi tiết + bộ lọc + xuất Excel.
//
// ⚠⚠⚠ TUYỆT ĐỐI KHÔNG DÙNG `lich_su_luan_chuyen` LÀM NGUỒN. Đo prod 16/08/2026:
//   READY **2038/2038 lượt THIẾU mốc vào** · SAN_XUAT chỉ 14 lượt · KIEM/SUA 2 lượt ·
//   **OQC và Giao KHÔNG có dòng nào** · toàn bảng **0 lượt "chưa rời"** (nên không phản ánh được
//   "đang tồn") · lần ghi cuối 14/08. Bảng đó là tracking best-effort — dùng nó thì 4 con số sai và
//   không bao giờ cân. (Cùng lý do, metric `CP_*_VAO_HOM_NAY`/`_ROI_HOM_NAY` của Báo cáo đang rỗng.)
//
// ⚠⚠ MÔ HÌNH: mỗi mục ở 1 trạm quy về **KHOẢNG THỜI GIAN `[tg_vao, tg_ra)`** suy từ MỐC SỰ KIỆN
//   TIN CẬY của chính trạm đó (`ket_qua_checkpoint`, `lenh_san_xuat`, `phieu_san_xuat`, `tem`,
//   `kcs`/`sua`/`oqc`, `giao_hang`, `audit_log`). Từ đó:
//     Tồn đầu(D)  = tg_vao <  đầu D  AND (tg_ra IS NULL OR tg_ra >= đầu D)
//     Nhận(D)     = tg_vao trong D
//     Làm được(D) = tg_ra  trong D
//     Tồn cuối(D) = tg_vao <  cuối D AND (tg_ra IS NULL OR tg_ra >= cuối D)
//   ⇒ **Tồn đầu + Nhận − Làm được = Tồn cuối LUÔN ĐÚNG** theo toán học (không "ép cho khớp"), và
//   xem NGÀY QUÁ KHỨ cũng chính xác chứ không riêng hôm nay.
//
// ⚠ ĐƠN VỊ ĐẾM KHÁC NHAU THEO MÀN (`donVi`) — cố ý, để số khớp ĐÚNG bảng bên dưới của màn đó:
//   READY/QC = PHẦN IN · Release 1 = ĐỢT VẢI · Test Run/Release 2/Chạy/Gia công = LỆNH ·
//   KCS/Sửa/OQC/Giao = TEM. (Bẫy đã ghi ở DATABASE.md §11.5: dashboard đếm phần in nên LUÔN ít hơn
//   màn thao tác — ở đây ta theo đơn vị của MÀN, không theo dominant stage.)
//
// ⚠ 2 TRỤC NGÀY TÁCH BẠCH:
//   · **Kỳ báo cáo** (`tu`/`den`) — luôn theo mốc sự kiện vào/ra trạm. Trục của 4 con số.
//   · **Bộ lọc ngày phụ** (`loaiNgay`+`ngayTu`/`ngayDen`) — chỉ THU HẸP TẬP đang xét (ngày nhận vải ·
//     ngày ERP lên MES · hạn giao · ngày KH sản xuất · ngày release). KHÔNG đụng định nghĩa 4 số.
//
// ⚠⚠ HIỆU NĂNG — BÀI HỌC ĐO THẬT (16/08/2026): bản đầu dùng **7 subquery LATERAL rời** cho mỗi phần
//   in ⇒ `KH_RELEASE1` chạy **247 GIÂY**, `KT_READY` không xong trong 120s. Gộp lại thành **1 LATERAL
//   cho mỗi nhóm dữ liệu** ⇒ còn **321ms**. Luật giữ mãi: mọi tổng hợp trên cùng một bảng phải gộp
//   vào MỘT lateral (`FILTER (WHERE …)`), đừng viết mỗi cột một subquery.
//
// ⚠⚠ ALIAS PHẢI DUY NHẤT giữa scope ngoài và trong LATERAL. Bản đầu đặt `dv` ở CẢ HAI nơi ⇒ subquery
//   tự tham chiếu chính nó (`WHERE dv.id = dv.id`) ⇒ nhân bản thành **395.372 dòng** trên 1.000 đợt
//   vải mà KHÔNG báo lỗi. Trong LATERAL dùng tiền tố `x…` (`xdv`, `xpin`, `xkh`).
//
// ⚠ `audit_log.id_ban_ghi` là **VARCHAR**, không phải UUID ⇒ so sánh phải `= <uuid>::text`
//   (không cast sẽ ném `operator does not exist: character varying = uuid`).
//
// ⚠ SQL ở đây gửi **gộp 1 dòng** (`.replace(/\s+/g,' ')` ở repository, tránh IPS reset) ⇒ TUYỆT ĐỐI
//   không viết comment `-- …` bên trong chuỗi SQL; chú thích để ngoài như file này.
// ─────────────────────────────────────────────────────────────────────────────

const { khongReadyTuDongSql, conDotChuaReadySql, conDotChoQcSql, qcMoLaiSql, mocKtXongDotSql } = require('./tech');
// BTP khác kế hoạch (mig 120): đợt có cờ rời Release 1 khi đã release đủ 2 × SL vải.
const { sucChuaSql } = require('./btpKhacKh');
// Kế hoạch tạm theo công đoạn (mig 128): dải Theo dõi Release 1 / Kế hoạch tạm vẫn chỉ đếm PHẦN IN ⇒ chỉ dòng 'IN'
//   (không lọc thì đợt có thêm kế hoạch tạm phần ép ra 2 dòng ⇒ đếm đôi).
// ⚠ 16/11/2026 (đợt theo công đoạn — `luongSanXuat.gdChinhDotSql`): đợt Ép của phần in kiếng ủi chỉ có phần ép ⇒ "dòng
//   chính" của đợt là công đoạn của chính nó (câu dùng phải có alias `dv` + `pin`).
const { khtLaGdSql, gdChinhDotSql, lenhChinhCuaDotSql } = require('./luongSanXuat');
const { vaoSuaDuocSql, mocVaoLoSuaSql, nhanJ, dangSuaJ, tgNhanJ } = require('./choSua');
const KHT_PHAN_IN = (kt) => khtLaGdSql(kt, gdChinhDotSql('dv', 'pin.luong_sx'));

const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";

// Khách được miễn Khuôn (II/AD) + yêu cầu KT theo tính chất in: luật ở `utils/tech.js` (`mocKtXongDotSql`) — đừng chép ra đây.

// 1 LATERAL gộp MỌI mốc READY của phần in (đủ mục KT + QC). `n_km = 2` nghĩa là có CẢ Khuôn lẫn Mực.
// 16/12/2026: Film là mục bắt buộc riêng (công đoạn In, khách thường) ⇒ có `moc_film`, `moc_dot_kt` gồm cả Film.
const LAT_READY = (pinCol) => `LEFT JOIN LATERAL (
  SELECT count(*) FILTER (WHERE xcp.ma_checkpoint IN ('KHUON','MUC'))::int AS n_km,
         max(xkq.tg_xac_nhan) FILTER (WHERE xcp.ma_checkpoint IN ('KHUON','MUC')) AS moc_km,
         max(xkq.tg_xac_nhan) FILTER (WHERE xcp.ma_checkpoint = 'MUC') AS moc_muc,
         max(xkq.tg_xac_nhan) FILTER (WHERE xcp.ma_checkpoint = 'KHUON') AS moc_khuon,
         max(xkq.tg_xac_nhan) FILTER (WHERE xcp.ma_checkpoint = 'FILM') AS moc_film,
         max(xkq.tg_xac_nhan) FILTER (WHERE xcp.ma_checkpoint = 'QC_XAC_NHAN') AS moc_qc,
         (SELECT max(xd.tg_xac_nhan) FROM ready_xac_nhan_dot xd JOIN checkpoint xdc ON xdc.id = xd.checkpoint_id
           WHERE xd.phan_in_id = ${pinCol} AND xd.trang_thai = 'DAT' AND xdc.ma_checkpoint IN ('KHUON','FILM','MUC')) AS moc_dot_kt,
         (SELECT max(xd.tg_xac_nhan) FROM ready_xac_nhan_dot xd JOIN checkpoint xdc ON xdc.id = xd.checkpoint_id
           WHERE xd.phan_in_id = ${pinCol} AND xd.trang_thai = 'DAT' AND xdc.ma_checkpoint = 'QC_XAC_NHAN') AS moc_dot_qc
    FROM ket_qua_checkpoint xkq JOIN checkpoint xcp ON xcp.id = xkq.checkpoint_id
   WHERE xkq.phan_in_id = ${pinCol} AND xkq.trang_thai = 'DAT'
) rdy ON true`;

// Mốc "kỹ thuật làm xong" — khách II/AD chỉ cần Mực, còn lại cần đủ Khuôn + Film + Mực (Ép/Logo không Film).
// ⚠ Khớp theo `ten_khach_hang` Y HỆT `utils/tech.js` (ERP set ma = ten; đối chiếu prod: đúng 2 khách
//   `II`/`AD`, ma = ten). Trước đây dùng `ma_khach_hang` — cùng kết quả nhưng lệch nguồn luật.
// ⚠ 16/11/2026: theo YÊU CẦU KT của công đoạn Ép/Logo (tính chất in — `tech.mocKtXongDotSql` có phần in); không cần mục nào
//   ⇒ xong lúc đợt sống mới nhất lên READY. Luật chung (Khuôn + Mực; II/AD chỉ Mực) cho ra đúng như công thức cũ
//   (`CASE WHEN khách II/AD THEN moc_muc WHEN n_km = 2 THEN moc_km END`).
const VAO_READY_PIN = `(SELECT max(COALESCE(zvr.tg_chuyen_ready, zvr.created_date)) FROM dot_vai_ve zvr
  WHERE zvr.phan_in_id = pin.id AND zvr.trang_thai NOT IN ('DA_GOP','DA_HUY'))`;
const MOC_KT_XONG = mocKtXongDotSql('kh.ten_khach_hang', 'rdy.moc_khuon', 'rdy.moc_muc', 'pin.id', VAO_READY_PIN, null, false, 'rdy.moc_film');

// ⚠⚠ LỐI THOÁT THỨ HAI CỦA READY — "đã release nên rời màn" (fix 16/08/2026).
// Bản đầu chỉ cho READY một lối ra duy nhất (đủ mục KT / QC xác nhận) ⇒ phần in được release THẲNG
// mà kỹ thuật chưa từng xác nhận mục nào (ERP `KTCankiemtra=0`, hoặc release tay) sẽ **tồn ở READY
// VĨNH VIỄN** dù đã đi tới Release 2 / sản xuất. Đo prod 16/08: sĩ số 191 ↔ màn READY 182, chênh
// **đúng 9 phần in** kiểu này (đều `RELEASE_2`, 0 mục KT, chưa QC).
// `moc_roi` = mốc lệnh CUỐI gắn vào đợt vải của phần in, CHỈ tính khi phần in KHÔNG còn nằm trên màn.
// ⚠ Điều kiện "còn trên màn" phải GƯƠNG Y HỆT `technical.repository.listCandidates` (3 nhánh OR),
//   lệch một nhánh là 2 con số lại đá nhau.
const LAT_ROI_READY = (pinCol) => `LEFT JOIN LATERAL (
  SELECT CASE WHEN EXISTS (SELECT 1 FROM dot_vai_ve rdva WHERE rdva.phan_in_id = ${pinCol}
                             AND rdva.trang_thai NOT IN ('DA_GOP','DA_HUY') AND rdva.tg_chuyen_ready IS NOT NULL
                             AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai rlsa
                                  JOIN lenh_san_xuat rla ON rla.id = rlsa.lenh_san_xuat_id
                                 WHERE rlsa.dot_vai_ve_id = rdva.id AND rla.trang_thai <> 'HUY'))
               OR EXISTS (SELECT 1 FROM dot_vai_ve rdvc
                            JOIN lenh_sx_dot_vai rlsc ON rlsc.dot_vai_ve_id = rdvc.id
                            JOIN lenh_san_xuat rlc ON rlc.id = rlsc.lenh_san_xuat_id
                                 AND rlc.trang_thai = 'RELEASE_1'
                           WHERE rdvc.phan_in_id = ${pinCol} AND rdvc.trang_thai NOT IN ('DA_GOP','DA_HUY')
                             AND rdvc.tg_chuyen_ready IS NOT NULL
                             AND NOT EXISTS (SELECT 1 FROM phieu_san_xuat rpsc
                                             WHERE rpsc.lenh_san_xuat_id = rlc.id))
              THEN NULL
              ELSE (SELECT max(rld.created_date) FROM dot_vai_ve rdvd
                      JOIN lenh_sx_dot_vai rlsd ON rlsd.dot_vai_ve_id = rdvd.id
                      JOIN lenh_san_xuat rld ON rld.id = rlsd.lenh_san_xuat_id
                           AND rld.trang_thai <> 'HUY'
                     WHERE rdvd.phan_in_id = ${pinCol}) END AS moc_roi
) roi ON true`;

// 1 LATERAL gộp mọi tổng hợp trên đợt vải của 1 phần in.
const LAT_DOT_CUA_PIN = (pinCol) => `LEFT JOIN LATERAL (
  SELECT max(xdv.tg_chuyen_ready) AS tg_ready, min(xdv.han_giao_hang) AS han_giao_hang,
         min(xdv.ngay_vai_ve) AS ngay_vai_ve, min(xdv.created_date) AS tg_len_mes,
         sum(xdv.so_luong_vai_ve)::int AS so_luong_vai_ve,
         string_agg(DISTINCT xdv.ma_dot_vai, ', ') AS ma_dot_vai,
         string_agg(DISTINCT xdv.nha_gia_cong, ', ') AS nha_gia_cong,
         (array_agg(xldv.ten_loai ORDER BY xdv.created_date DESC))[1] AS ten_loai_dot_vai
    FROM dot_vai_ve xdv LEFT JOIN loai_dot_vai xldv ON xldv.id = xdv.loai_dot_vai_id
   WHERE xdv.phan_in_id = ${pinCol} AND xdv.trang_thai NOT IN ('DA_GOP','DA_HUY')
) dvs ON true`;

const LAT_HSKT = (pinCol) => `LEFT JOIN LATERAL (
  SELECT xh.phuong_an_in FROM hskt_phan_in xhp JOIN ho_so_ky_thuat xh ON xh.id = xhp.hskt_id
   WHERE xhp.phan_in_id = ${pinCol} AND xhp.dang_hoat_dong AND xh.dang_hoat_dong
   ORDER BY xh.phien_ban DESC LIMIT 1
) hs ON true`;

// Mốc audit gần nhất của 1 lệnh. ⚠ `id_ban_ghi` là VARCHAR ⇒ BẮT BUỘC cast `::text`.
const MOC_AUDIT = (lenhCol, hanhDong) => `(SELECT max(xa.thoi_gian) FROM audit_log xa
   WHERE xa.ten_bang = 'lenh_san_xuat' AND xa.id_ban_ghi = ${lenhCol}::text
     AND xa.hanh_dong = '${hanhDong}')`;

const JOIN_PIN = `JOIN ma_hang mh ON mh.id = pin.ma_hang_id
  JOIN don_hang dh ON dh.id = mh.don_hang_id
  JOIN khach_hang kh ON kh.id = dh.khach_hang_id`;

// ─── NGUỒN MỐC MỨC ĐƠN VỊ (phần in / đợt vải / lệnh / tem) ───────────────────
// ⚠⚠ MỌI MÀN ĐỀU ĐẾM THEO **PHẦN IN** (chốt 16/08/2026). Trạm nào vận hành theo ĐỢT VẢI / LỆNH /
//   TEM thì các đơn vị con đó được **GOM VỀ PHẦN IN** bằng `gomTheoPin` — xem luật gộp ngay dưới.
//   Trước đây mỗi màn đếm theo đơn vị riêng (đợt vải / lệnh / tem) nên 11 con số không so được với
//   nhau và không so được với dashboard.
//
// ⚠⚠ MỘT PHẦN IN CÓ THỂ ĐỒNG THỜI Ở NHIỀU CHECKPOINT — **CỐ Ý**, người dùng chốt. Mỗi checkpoint
//   tính khoảng `[tg_vao, tg_ra)` ĐỘC LẬP nên phần in mới release một phần vẫn **TỒN ở Release 1**
//   trong khi đã được **NHẬN ở Test Run**. Đây KHÔNG phải dominant stage của dashboard (mỗi phần in
//   1 trạm — DATABASE.md §11.5) ⇒ **Σ 11 màn > tổng số phần in là ĐÚNG**, đừng "sửa cho khớp".
//
// Mỗi nguồn trả: `phan_in_id, tg_vao, tg_ra` + nhãn (`ma_lenh_san_xuat`, `ten_chuyen`,
// `ngay_ke_hoach`, `ngay_release`, `ma_tem`). Trạm không có nhãn nào thì khai `NULL::<kiểu>`.
// ⚠⚠ `ma_chuyen` + `ma_loai_chuyen` KHÔNG HIỆN TRÊN BẢNG — chỉ để LỌC theo dải chip của trang
//   (loại chuyền · khu bàn) khi dải "Theo dõi" bám bộ lọc trang. Trạm trước release chưa có chuyền
//   nên luôn NULL ⇒ chip loại chuyền tự khớp rỗng, đúng bản chất (xem `dungLoc`).
const NHAN_TRONG = `NULL::text AS ma_lenh_san_xuat, NULL::text AS ten_chuyen,
  NULL::text AS ma_chuyen, NULL::text AS ma_loai_chuyen,
  NULL::date AS ngay_ke_hoach, NULL::timestamptz AS ngay_release, NULL::text AS ma_tem`;

// Khung nguồn theo LỆNH: 1 dòng / (lệnh × đợt vải) → gom lại thành 1 dòng / phần in.
const NGUON_LENH = ({ tgVao, tgRa, dk, them = '' }) => `SELECT dv.phan_in_id, ${tgVao} AS tg_vao,
    ${tgRa} AS tg_ra, ls.ma_lenh_san_xuat, cs.ten_chuyen, cs.ma_chuyen, lct.ma_loai AS ma_loai_chuyen,
    ls.ngay_ke_hoach, ls.created_date AS ngay_release, NULL::text AS ma_tem, dv.ma_dot_vai
  FROM lenh_san_xuat ls
  JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
  JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
  JOIN phan_in pin ON pin.id = dv.phan_in_id AND pin.dang_hoat_dong
  LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
  LEFT JOIN loai_chuyen lct ON lct.id = cs.loai_chuyen_id
  ${them}
  WHERE ${dk}`;

// Khung nguồn theo TEM.
// ⚠ GIỚI HẠN ĐÃ BIẾT (DATABASE.md §4): `tem` KHÔNG lưu đợt vải/phần in ⇒ với lệnh GOM SET, MỌI tem
//   của lệnh được quy cho MỌI phần in trong lệnh. Ảnh hưởng 5 trạm theo tem. Muốn chính xác thì
//   phải thêm cột `tem.dot_vai_ve_id`.
const NGUON_TEM = ({ tgVao, tgRa, dk, them = '' }) => `SELECT dv.phan_in_id, ${tgVao} AS tg_vao,
    ${tgRa} AS tg_ra, ls.ma_lenh_san_xuat, cs.ten_chuyen, cs.ma_chuyen, lct.ma_loai AS ma_loai_chuyen,
    ls.ngay_ke_hoach, ls.created_date AS ngay_release, t.ma_tem, dv.ma_dot_vai
  FROM tem t
  JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
  JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
  JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
  JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
  JOIN phan_in pin ON pin.id = dv.phan_in_id AND pin.dang_hoat_dong
  LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, ls.chuyen_id)
  LEFT JOIN loai_chuyen lct ON lct.id = cs.loai_chuyen_id
  ${them}
  WHERE ${dk}`;
// ↑ Tem thuộc chuyền THỰC TẾ của phiếu (27/10/2026 — Sản xuất không còn ghi đè chuyền kế hoạch của lệnh).

// ⚠⚠ MỐC VÀO TRẠM CỦA 1 TEM (02/10/2026) — NGUỒN DUY NHẤT cho CẢ sĩ số/bảng theo dõi (`DV.KIEM/SUA/OQC/GIAO`
//   dưới đây) LẪN đồng hồ SLA tô đỏ của 4 màn KCS · Sửa · OQC · Giao (`quality.repository TEM_CTX`,
//   `delivery.repository listTemGiao`). Trước đó 4 màn đo từ `ton_tram` của CẢ LỆNH (trạm hiện tại của đợt
//   vải + SLA của trạm đó) ⇒ tem ở KCS mà đợt đã có tem khác sang OQC thì bị đo bằng mốc/SLA của OQC, và
//   tem mới in của lệnh cũ bị tính từ lúc lệnh vào trạm từ nhiều ngày trước — nghẽn oan, lệch bảng theo dõi.
//   `t` = alias bảng `tem`. Alias con `zmt*` đặt hiếm để không đụng alias bọc ngoài.
const MOC_VAO_TEM = {
  // KCS: tem KHÔ xong (vào hàng đợi kiểm); chưa qua xe phơi ⇒ lúc in tem.
  KIEM: (t) => `COALESCE((SELECT max(zmt1.tg_kt_phoi) FROM tem_xe_phoi zmt1 WHERE zmt1.tem_id = ${t}.id), ${t}.created_date)`,
  // Sửa (14/11/2026): tem chỉ vào Sửa khi đã PHÂN LOẠI LỖI + NHẬN SỬA ⇒ mốc = lượt nhận mở lô đang sửa (`tem.tg_nhan_sua`,
  //   mig 132); chưa có ⇒ lúc phân loại xong (luật trước mig 132). Luật ở `utils/choSua.js`.
  SUA: (t) => mocVaoLoSuaSql(t),
  // OQC: lần ĐẦU có hàng ĐẠT (KCS hoặc Sửa). Hàng GIA CÔNG không có dòng `kcs` (seed sẵn `sl_kcs_dat`) ⇒ mốc in tem.
  // ⚠ Bỏ lượt KCS một phần đã tách sang tem 17 (mig 122): hàng lượt đó đi OQC trên tem 17 (mốc = lúc tạo tem 17). Không bỏ
  //   thì phần còn lại của tem gốc bị đo từ lượt đầu ⇒ vừa kiểm xong đã "nghẽn" ở OQC.
  OQC: (t) => `COALESCE(LEAST(
    (SELECT min(zmt3.created_date) FROM kcs zmt3 WHERE zmt3.tem_id = ${t}.id AND COALESCE(zmt3.so_luong_dat,0) > 0
      AND NOT EXISTS (SELECT 1 FROM tem zmtc WHERE zmtc.tem_goc_id = ${t}.id AND zmtc.trang_thai <> 'HUY'
                        AND to_jsonb(zmtc)->>'kcs_tach_id' = zmt3.id::text)),
    (SELECT min(zmt4.created_date) FROM sua zmt4 WHERE zmt4.tem_id = ${t}.id AND COALESCE(zmt4.so_luong_sua_dat,0) > 0)),
    ${t}.created_date)`,
  // Giao: lúc GN TÍCH TEM (`tem.tg_tich_giao`, mig 092 — bỏ tích ⇒ NULL); chưa tích ⇒ OQC cho qua giao lần ĐẦU (lùi về lượt
  //   OQC đầu). Màn Giao chỉ hiện tem đã tích ⇒ đồng hồ SLA ở đó luôn chạy từ lúc tích; sĩ số trạm Giao còn gồm tem chưa tích.
  GIAO: (t) => `COALESCE(${t}.tg_tich_giao, (SELECT COALESCE(min(zmt5.created_date) FILTER (WHERE COALESCE(zmt5.sl_qua_giao,0) > 0), min(zmt5.created_date))
    FROM oqc zmt5 WHERE zmt5.tem_id = ${t}.id))`,
};

const LAT_TEST_QA = `LEFT JOIN LATERAL (
  SELECT max(xkq.tg_xac_nhan) AS moc_qa FROM ket_qua_checkpoint xkq
    JOIN checkpoint xcp ON xcp.id = xkq.checkpoint_id
   WHERE xkq.lenh_san_xuat_id = ls.id AND xkq.trang_thai = 'DAT' AND xcp.ma_checkpoint = 'TEST_QA'
) tq ON true`;

// ⚠⚠ LỐI THOÁT THỨ HAI CỦA TEST RUN & RELEASE 2 — "lệnh đã rời chặng RELEASE_1" (fix 16/08/2026).
// Cùng họ lỗi với `LAT_ROI_READY`: nếu Test Run chỉ có lối ra là `TEST_QA` và Release 2 chỉ có lối
// ra là audit `RELEASE_2` thì lệnh **đi tắt Test Run** (SL < 100 / đang in tem → tạo thẳng
// `RELEASE_2`, không hề có `TEST_QA`) và lệnh **cũ không có audit** sẽ tồn ở 2 trạm đó VĨNH VIỄN.
// Đo prod 16/08: Test Run sĩ số 1381 ↔ màn 784; Release 2 sĩ số 1379 ↔ màn 0 (217 lệnh đi tắt +
// 216 lệnh thiếu audit `RELEASE_2`).
// ⚠ `GREATEST(...)` ở nhánh lùi là BẮT BUỘC: thiếu audit mà lấy thẳng `created_date` thì `tg_ra`
//   nhỏ hơn `tg_vao` (= mốc QA) ⇒ điều kiện nền `NEN` loại dòng đó khỏi CẢ 4 ô, mất hàng im lặng.
const MOC_ROI_R1 = `CASE WHEN ls.trang_thai = 'RELEASE_1' THEN NULL
  ELSE COALESCE(${MOC_AUDIT('ls.id', 'RELEASE_2')}, GREATEST(tq.moc_qa, ls.created_date)) END`;

const DV = {
  // READY (Kỹ thuật): vào = đợt vải lên READY, ra = kỹ thuật đủ mục (hoặc rời READY vì release thẳng).
  // ⚠⚠ LOẠI PHẦN IN DO HỆ THỐNG TỰ XÁC NHẬN READY (ERP `KTCankiemtra=0`) — người dùng chốt
  //   19/08/2026. Nhóm này đi thẳng Release 1, kỹ thuật không làm gì; tính vào đây là thổi phồng
  //   khối lượng việc của tổ kỹ thuật. Luật + cách nhận diện ở `utils/tech.js khongReadyTuDongSql`.
  //   Áp cho CẢ 3 nguồn READY (Kỹ thuật · QC · dòng chảy báo cáo) để 3 nơi không ra 3 số.
  // ⚠ 02/10/2026: mốc RA = GREATEST(KT xong ở dòng TỔNG, KT theo ĐỢT `moc_dot_kt`). Đợt mới xác nhận THEO ĐỢT
  //   (mig 098) không ghi lại dòng tổng ⇒ chỉ đọc dòng tổng thì mốc ra là của chu kỳ CŨ (< mốc vào của đợt mới)
  //   ⇒ `NEN` loại hẳn phần in khỏi trạm, mất khỏi cả Nhận lẫn Xong.
  READY_KT: `SELECT pin.id AS phan_in_id, dvs.tg_ready AS tg_vao,
      CASE WHEN ${conDotChuaReadySql('pin.id')} THEN NULL
           ELSE COALESCE(GREATEST(${MOC_KT_XONG}, rdy.moc_dot_kt), roi.moc_roi) END AS tg_ra, ${NHAN_TRONG}
    FROM phan_in pin ${JOIN_PIN}
    ${LAT_DOT_CUA_PIN('pin.id')} ${LAT_READY('pin.id')} ${LAT_ROI_READY('pin.id')}
    WHERE pin.dang_hoat_dong AND ${khongReadyTuDongSql('pin.id')}`,

  // QC chuẩn bị kỹ thuật: **HÀNG ĐỢI CỦA QC** — vào = KỸ THUẬT ĐÃ XÁC NHẬN XONG HẾT MỤC, ra = QC
  // xác nhận (hoặc rời READY vì đã release thẳng).
  // ⚠⚠ ĐỔI 18/08/2026 (người dùng chốt) — ĐẢO lại quyết định 16/08 "vào = tg_chuyen_ready".
  //   Lý do đổi: `listCandidates` phục vụ CẢ 2 màn và lọc y hệt nhau (`onlyQcReady` chỉ đổi cách tính
  //   SLA), nên lấy mốc vào = lúc lên READY thì ô "Nhận" của QC đếm cả phần in KỸ THUẬT CHƯA ĐỤNG TỚI
  //   — không phải việc của QC. Nay 4 số phản ánh đúng việc QC phải làm.
  // ⚠ Ghi chú cũ "đổi vì 4 số ra 0/0/0/0" KHÔNG còn đúng: đo lại prod 13→17/08 cho ra
  //   Nhận = 197 · 175 · 142 · 0 · 145 (ngày 16/08 nghỉ). Tồn ≈ 0 là ĐÚNG BẢN CHẤT — QC duyệt ngay
  //   sau khi kỹ thuật xong, không tồn đọng; đừng thấy tồn nhỏ mà tưởng hỏng.
  // ⚠⚠ BẮT BUỘC có `${JOIN_PIN}`: `MOC_KT_XONG` đọc `kh.ten_khach_hang` (khách II/AD miễn Khuôn).
  //   Bản cũ KHÔNG join vì không cần `kh` — bỏ quên là lỗi `missing FROM-clause entry for table "kh"`.
  // ⚠⚠⚠ ĐỔI 21/09/2026 — QC XÁC NHẬN THEO ĐỢT VẢI + HÀNG ĐỢI QC CHỈ GỒM ĐỢT KỸ THUẬT ĐÃ XONG.
  //   Bản cũ: tg_vao = mốc KT xong ở dòng TỔNG (có thể là của đợt CŨ) và tg_ra = NULL hễ còn đợt chưa
  //   Ready ⇒ phần in có đợt vải MỚI mà kỹ thuật CHƯA đụng tới vẫn bị đếm vào ô TỒN CUỐI của QC (lỗi
  //   người dùng báo). Nay gương `technical.repository` OUTER_WHERE màn QC: đang ở hàng đợi QC ⇔ còn
  //   đợt đang chờ mà KT đã xong + QC chưa xác nhận (`conDotChoQcSql`).
  // ⚠ 02/10/2026: nhánh "hết hàng đợi" cũng lấy GREATEST(dòng tổng, KT theo đợt) — chỉ đọc dòng tổng thì đợt
  //   mới QC xong hôm nay bị tính "vào hàng đợi" từ chu kỳ cũ (tồn đầu từ tháng trước).
  READY_QC: `SELECT pin.id AS phan_in_id,
      CASE WHEN ${conDotChoQcSql('pin.id', 'kh.ten_khach_hang')} THEN GREATEST(${MOC_KT_XONG}, rdy.moc_dot_kt, ${qcMoLaiSql('pin.id')})
           ELSE GREATEST(${MOC_KT_XONG}, rdy.moc_dot_kt) END AS tg_vao,
      CASE WHEN ${conDotChoQcSql('pin.id', 'kh.ten_khach_hang')} THEN NULL
           ELSE COALESCE(GREATEST(rdy.moc_qc, rdy.moc_dot_qc), roi.moc_roi) END AS tg_ra, ${NHAN_TRONG}
    FROM phan_in pin ${JOIN_PIN}
    ${LAT_READY('pin.id')} ${LAT_ROI_READY('pin.id')}
    WHERE pin.dang_hoat_dong AND ${khongReadyTuDongSql('pin.id')}`,

  // ⚠⚠ 2 NGUỒN TRÊN BỌC `CASE WHEN conDotChuaReady THEN NULL` (16/09/2026): READY đi theo ĐỢT VẢI nên
  //   mốc RA cũ (đủ mục KT / QC xác nhận — đều ở mức PHẦN IN) vẫn còn nguyên từ đợt TRƯỚC khi đợt vải
  //   MỚI về ⇒ dải "Theo dõi" báo phần in ĐÃ RỜI READY trong khi bảng bên dưới vẫn đang hiện nó.
  //   Bọc lại thì phần in quay về ô *Tồn* đúng lúc nó quay lại màn — 2 con số không đá nhau.
  // ⚠ `READY_DONG_CHAY` ngay dưới CỐ Ý KHÔNG bọc: nó phục vụ metric báo cáo `CP_READY_VAO_HOM_NAY` /
  //   `CP_READY_ROI_HOM_NAY` (đo DÒNG CHẢY "vào READY → QC duyệt"), bọc vào là đổi nghĩa con số đó.
  // READY theo nghĩa DÒNG CHẢY (vào = đợt vải lên READY, ra = QC xác nhận) — CHỈ dùng cho **Báo cáo**
  // (`CP_PHAN_IN.READY`), KHÔNG phải cho màn nào.
  // ⚠⚠ TÁCH RIÊNG 18/08/2026, đừng gộp lại với `READY_QC`: metric `CP_READY_VAO_HOM_NAY` phải trả lời
  //   "hôm nay có bao nhiêu phần in VÀO READY" (đo 17/08: 145). Nếu để nó dùng chung `READY_QC` mới thì
  //   con số biến thành "bao nhiêu phần in KỸ THUẬT LÀM XONG" — cùng ngày ra 10, lệch hẳn ý nghĩa.
  READY_DONG_CHAY: `SELECT pin.id AS phan_in_id, dvs.tg_ready AS tg_vao,
      COALESCE(rdy.moc_qc, roi.moc_roi) AS tg_ra, ${NHAN_TRONG}
    FROM phan_in pin
    ${LAT_DOT_CUA_PIN('pin.id')} ${LAT_READY('pin.id')} ${LAT_ROI_READY('pin.id')}
    WHERE pin.dang_hoat_dong AND ${khongReadyTuDongSql('pin.id')}`,

  // Release 1: đơn vị ĐỢT VẢI. Vào = đợt vải lên READY (có mặt trên màn Release 1);
  // ra = đã release HẾT số lượng (`con_release` = 0).
  // ⚠⚠ BỎ ĐIỀU KIỆN READY 18/08/2026 (người dùng chốt): bản cũ `GREATEST(tg_chuyen_ready, moc_qc)`
  //   đẩy mốc vào tới lúc QC xác nhận. Nhưng **màn Release 1 KHÔNG đòi QC** —
  //   `listRelease1Candidates` chỉ lọc `tg_chuyen_ready IS NOT NULL` + `con_release > 0` và hiện badge
  //   "Đã Ready"/"Chờ Ready" (bỏ bắt buộc QC từ khi có Kế hoạch tạm, mig 058) ⇒ sĩ số đang đếm THIẾU
  //   so với chính bảng bên dưới. Đo prod: tồn cuối 15/08 **159 → 194**, 14/08 **195 → 264**.
  // ⚠ `GREATEST` bỏ qua NULL nên bản cũ vẫn lọt phần in chưa QC vào ô "Nhận" ở mốc `tg_chuyen_ready`
  //   — tức 2 ô "Nhận"/"Tồn" đang tính theo 2 mốc khác nhau. Nay chỉ còn MỘT mốc, hết mâu thuẫn.
  // ⚠⚠ 2 LỐI RA — thiếu lối thứ 2 là số sĩ số vô nghĩa: đợt vải được LẬP KẾ HOẠCH TẠM sẽ **biến mất
  //   khỏi màn Release 1** (`listRelease1Candidates` loại `ke_hoach_tam` 'CHO') nhưng vẫn còn
  //   `con_release > 0`. Đo prod 18/08: **161/165 đợt còn release đang nằm ở Kế hoạch tạm** ⇒ nếu chỉ
  //   có lối ra "release hết SL" thì sĩ số báo **159 phần in** trong khi bảng chỉ hiện **4**.
  // ⚠ Mốc rời dùng `kht.created_date` (lúc lập kế hoạch tạm), bọc `GREATEST` để giữ bất biến
  //   `tg_ra >= tg_vao`. Ưu tiên nhánh "đã release hết" trước — đó mới là rời THẬT khỏi chặng.
  // ⚠ Điều kiện "đang ở Kế hoạch tạm" đọc TRẠNG THÁI SỐNG (`kht.id IS NOT NULL`), không phải mốc lịch
  //   sử ⇒ xóa kế hoạch tạm là đợt **tự quay lại** ô Tồn ngay, không cần bản ghi "vào lại".
  RELEASE_1: `SELECT dv.phan_in_id, dv.ma_dot_vai, dv.tg_chuyen_ready AS tg_vao,
      COALESCE(
        CASE WHEN ${sucChuaSql('dv')} - COALESCE(rel.da_release,0) <= 0
             THEN rel.tg_release_cuoi END,
        CASE WHEN kht.id IS NOT NULL
             THEN GREATEST(dv.tg_chuyen_ready, kht.created_date) END) AS tg_ra,
      NULL::text AS ma_lenh_san_xuat, NULL::text AS ten_chuyen,
      NULL::text AS ma_chuyen, NULL::text AS ma_loai_chuyen, NULL::date AS ngay_ke_hoach,
      rel.tg_release_cuoi AS ngay_release, NULL::text AS ma_tem
    FROM dot_vai_ve dv
    JOIN phan_in pin ON pin.id = dv.phan_in_id AND pin.dang_hoat_dong
    LEFT JOIN ke_hoach_tam kht ON kht.dot_vai_ve_id = dv.id AND kht.trang_thai = 'CHO' AND ${KHT_PHAN_IN('kht')}
    LEFT JOIN LATERAL (SELECT sum(xlsd.so_luong)::int AS da_release,
        max(xls.created_date) AS tg_release_cuoi
      FROM lenh_sx_dot_vai xlsd JOIN lenh_san_xuat xls ON xls.id = xlsd.lenh_san_xuat_id
      WHERE xlsd.dot_vai_ve_id = dv.id AND xls.trang_thai <> 'HUY' AND ${lenhChinhCuaDotSql('xls', 'dv', 'pin.luong_sx')}) rel ON true
    WHERE dv.trang_thai NOT IN ('DA_GOP','DA_HUY') AND dv.tg_chuyen_ready IS NOT NULL`,

  // KẾ HOẠCH TẠM (mig 058): lập kế hoạch SỚM cho đợt vải chưa QC. Vào = lần LƯU gần nhất,
  // ra = xác nhận Release 1 / xóa kế hoạch tạm.
  // ⚠⚠ DÒNG `ke_hoach_tam` BỊ XÓA KHI XONG ⇒ mốc phải lấy từ `audit_log` (`ten_bang='ke_hoach_tam'`,
  //   `id_ban_ghi` = **dot_vai_ve_id**, kiểu VARCHAR nên phải so `dv.id::text`).
  // ⚠⚠ NHƯNG KHÔNG ĐƯỢC TIN AUDIT MỘT MÌNH ĐỂ SUY "ĐÃ RỜI": có **2 đường xóa KHÔNG ghi audit** —
  //   (a) `releaseSet` → `deleteKeHoachTamByDotVai` (dọn kế hoạch tạm khi release theo gom set);
  //   (b) nhánh `da_don` của `confirmKeHoachTam` (dòng chết của dữ liệu cũ, return sớm).
  //   Chỉ dựa vào audit thì tồn cuối ra **340** trong khi thực tế chỉ **156** phần in còn kế hoạch tạm.
  //   ⇒ Còn nằm ở màn hay không phải hỏi CHÍNH BẢNG `ke_hoach_tam` (`kht.id IS NOT NULL`).
  // ⚠ `GREATEST(moc_vao, …)` giữ bất biến `tg_ra >= tg_vao`; thứ tự lùi: audit XÁC NHẬN/XÓA → mốc tạo
  //   lệnh của đợt (đường `releaseSet`) → chính `moc_vao` (đã rời nhưng không rõ lúc nào ⇒ coi như rời
  //   ngay, 4 số vẫn cân). Đối chiếu prod 18/08: tồn cuối **156 = 156** phần in trên màn.
  KE_HOACH_TAM: `SELECT dv.phan_in_id, dv.ma_dot_vai, kt.moc_vao AS tg_vao,
      CASE WHEN kht.id IS NOT NULL THEN NULL
           ELSE GREATEST(kt.moc_vao, COALESCE(kt.moc_ra, rel.tg_release_cuoi)) END AS tg_ra,
      NULL::text AS ma_lenh_san_xuat, cs.ten_chuyen,
      cs.ma_chuyen, lct.ma_loai AS ma_loai_chuyen,
      COALESCE(kht.ngay_ke_hoach, kt.ngay_kh_audit) AS ngay_ke_hoach,
      rel.tg_release_cuoi AS ngay_release, NULL::text AS ma_tem
    FROM (SELECT xa.id_ban_ghi, COALESCE(xa.gia_tri_moi->>'giai_doan', 'IN') AS gd,
            max(xa.thoi_gian) FILTER (WHERE xa.hanh_dong = 'LUU_KE_HOACH_TAM') AS moc_vao,
            max(xa.thoi_gian) FILTER (WHERE xa.hanh_dong IN ('XAC_NHAN_KE_HOACH_TAM','XOA_KE_HOACH_TAM')) AS moc_ra,
            (array_agg((xa.gia_tri_moi->>'ngay_ke_hoach')::date ORDER BY xa.thoi_gian DESC)
               FILTER (WHERE xa.gia_tri_moi->>'ngay_ke_hoach' IS NOT NULL))[1] AS ngay_kh_audit,
            (array_agg(xa.gia_tri_moi->>'chuyen_id' ORDER BY xa.thoi_gian DESC)
               FILTER (WHERE xa.gia_tri_moi->>'chuyen_id' IS NOT NULL))[1] AS chuyen_id_audit
          FROM audit_log xa WHERE xa.ten_bang = 'ke_hoach_tam'
          GROUP BY xa.id_ban_ghi, 2) kt
    JOIN dot_vai_ve dv ON dv.id::text = kt.id_ban_ghi
    JOIN phan_in pin ON pin.id = dv.phan_in_id AND pin.dang_hoat_dong AND kt.gd = ${gdChinhDotSql('dv', 'pin.luong_sx')}
    LEFT JOIN ke_hoach_tam kht ON kht.dot_vai_ve_id = dv.id AND kht.trang_thai = 'CHO' AND ${KHT_PHAN_IN('kht')}
    LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(kht.chuyen_id, kt.chuyen_id_audit::uuid)
    LEFT JOIN loai_chuyen lct ON lct.id = cs.loai_chuyen_id
    LEFT JOIN LATERAL (SELECT max(xls.created_date) AS tg_release_cuoi
      FROM lenh_sx_dot_vai xlsd JOIN lenh_san_xuat xls ON xls.id = xlsd.lenh_san_xuat_id
      WHERE xlsd.dot_vai_ve_id = dv.id AND xls.trang_thai <> 'HUY') rel ON true
    WHERE dv.trang_thai NOT IN ('DA_GOP','DA_HUY') AND kt.moc_vao IS NOT NULL`,

  // Test Run: vào = lệnh Release 1 tạo ra, ra = QA xác nhận đạt (hoặc lệnh đã rời chặng RELEASE_1).
  // ⚠ Lệnh **ĐI TẮT Test Run** (chưa từng có `TEST_QA` mà đã rời `RELEASE_1`) bị loại HẲN khỏi trạm
  //   này (`tg_vao` NULL ⇒ `gomTheoPin` bỏ dòng) — nó không hề đi qua Test Run, đếm vào là sai.
  TEST_RUN: NGUON_LENH({
    tgVao: "CASE WHEN tq.moc_qa IS NOT NULL OR ls.trang_thai = 'RELEASE_1' THEN ls.created_date END",
    tgRa: `COALESCE(tq.moc_qa, ${MOC_ROI_R1})`,
    them: LAT_TEST_QA, dk: "ls.trang_thai <> 'HUY'",
  }),

  // Release 2: vào = test xong (lệnh đi tắt Test Run thì lấy mốc tạo lệnh), ra = duyệt Release 2.
  // ⚠ Lệnh còn `RELEASE_1` mà CHƯA test thì chưa tới Release 2 ⇒ `tg_vao` NULL, bị loại khỏi trạm
  //   này (trước đây lấy `created_date` nên lệnh đang chờ test bị đếm nhầm là tồn ở Release 2).
  RELEASE_2: NGUON_LENH({
    tgVao: "COALESCE(tq.moc_qa, CASE WHEN ls.trang_thai <> 'RELEASE_1' THEN ls.created_date END)",
    tgRa: MOC_ROI_R1, them: LAT_TEST_QA, dk: "ls.trang_thai <> 'HUY'",
  }),

  // Xác nhận chạy — gộp CẢ "Chờ chạy" LẪN "Đang chạy" (màn có 2 bảng, 1 sĩ số cho cả màn).
  // ⚠ 02/10/2026: lệnh "Ngừng lệnh chạy" quay về `RELEASE_2` (phiếu cũ `HOAN_TAT`) hoặc còn phiếu `DANG_CHAY`
  //   (chạy lại / đổi chuyền) thì CHƯA rời trạm — màn Xác nhận chạy vẫn hiện nó. Bản cũ lấy mốc phiếu hoàn tất
  //   ⇒ lệnh biến khỏi sĩ số + bảng theo dõi trong khi vẫn nằm trên màn. (Lệnh chạy xong trên prod GIỮ
  //   `SAN_XUAT` — đo 02/10: 7 lệnh — nên KHÔNG được đòi `trang_thai = 'HOAN_TAT'` mới cho rời.)
  SAN_XUAT: NGUON_LENH({
    tgVao: `COALESCE(${MOC_AUDIT('ls.id', 'RELEASE_2')}, ls.created_date)`,
    tgRa: "CASE WHEN ls.trang_thai = 'RELEASE_2' OR ph.co_chay THEN NULL ELSE ph.moc_xong END",
    them: `LEFT JOIN LATERAL (SELECT max(xps.tg_kt) FILTER (WHERE xps.trang_thai = 'HOAN_TAT') AS moc_xong,
               bool_or(xps.trang_thai = 'DANG_CHAY') AS co_chay FROM phieu_san_xuat xps
             WHERE xps.lenh_san_xuat_id = ls.id) ph ON true`,
    dk: "ls.trang_thai IN ('RELEASE_2','SAN_XUAT','HOAN_TAT')",
  }),

  // Gia công: vào = lệnh gia công tạo ra, ra = nhận ĐỦ hàng về (lệnh rời màn sang OQC).
  // ⚠ Nhánh lùi `GREATEST(updated_date, created_date)`: lệnh đã rời trạng thái `GIA_CONG` mà thiếu
  //   audit `GIA_CONG_CHUYEN_OQC` (dữ liệu cũ) thì không có mốc ra ⇒ tồn vĩnh viễn.
  GIA_CONG: NGUON_LENH({
    tgVao: 'ls.created_date',
    tgRa: `CASE WHEN ls.trang_thai <> 'GIA_CONG' THEN COALESCE(
             ${MOC_AUDIT('ls.id', 'GIA_CONG_CHUYEN_OQC')},
             GREATEST(ls.updated_date, ls.created_date)) END`,
    them: "JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id AND lc.ma_loai = 'GIA_CONG'",
    dk: "ls.trang_thai <> 'HUY'",
  }),

  // Chờ khô: vào = in tem, ra = tem khô. (Màn "Quét chờ khô" đã gỡ, chỉ báo cáo dùng.)
  CHO_KHO: NGUON_TEM({
    tgVao: 't.created_date', tgRa: 'xp.moc_kho', dk: "t.trang_thai <> 'HUY'",
    them: `LEFT JOIN LATERAL (SELECT max(xtxp.tg_kt_phoi) AS moc_kho FROM tem_xe_phoi xtxp
             WHERE xtxp.tem_id = t.id) xp ON true`,
  }),

  // KCS: vào = tem KHÔ xong (vào hàng đợi kiểm), ra = kiểm hết phần còn lại.
  // ⚠ Mig 126: tem công đoạn đầu (`cong_doan_dau` — in kiếng / in trước khi ép) không vào KCS ⇒ loại khỏi trạm.
  // ⚠ 23/12/2026: tem KHÔNG ĐI KCS cũng loại — tem con 17 (phần đạt tách ra, `conKcsSql` = 0) và tem đã đủ sổ KCS mà không có
  //   lượt kiểm nào (hàng gia công ghi sẵn `sl_kcs_dat` lúc nhận). Bản cũ mốc ra của chúng NULL ⇒ "đang chờ kiểm" vĩnh viễn
  //   (prod: ~5.100 tem kẹt so với 188 tem chờ kiểm thật).
  KIEM: NGUON_TEM({
    tgVao: MOC_VAO_TEM.KIEM('t'),
    tgRa: `CASE WHEN (COALESCE(t.so_luong,0) + COALESCE(t.sl_chenh_lech,0))
                     - (COALESCE(t.sl_kcs_dat,0)+COALESCE(t.sl_kcs_sua,0)+COALESCE(t.sl_kcs_huy,0)) <= 0
                THEN kc.moc_kcs END`,
    dk: `t.trang_thai <> 'HUY' AND NOT t.cong_doan_dau AND t.tem_goc_id IS NULL
      AND (kc.moc_kcs IS NOT NULL OR (COALESCE(t.so_luong,0) + COALESCE(t.sl_chenh_lech,0))
           - (COALESCE(t.sl_kcs_dat,0)+COALESCE(t.sl_kcs_sua,0)+COALESCE(t.sl_kcs_huy,0)) > 0)`,
    them: `LEFT JOIN LATERAL (SELECT max(xk.created_date) AS moc_kcs FROM kcs xk
             WHERE xk.tem_id = t.id) kc ON true`,
  }),

  // Sửa (14/11/2026 — luật `utils/choSua.js`): chỉ hàng ĐÃ NHẬN SỬA. Vào = lượt nhận mở lô đang sửa (`tg_nhan_sua`),
  //   ra = sửa hết phần đã nhận (phần CHỜ NHẬN không tính — nó ở trang Chờ nhận sửa). Chưa chạy mig 132 ⇒ đã nhận =
  //   toàn bộ phần sửa (luật cũ). Tem nhận nhiều lô: khoảng đo theo lô HIỆN TẠI (ngày cũ là xấp xỉ, như OQC trả về).
  SUA: NGUON_TEM({
    tgVao: MOC_VAO_TEM.SUA('t'),
    tgRa: `CASE WHEN ${dangSuaJ('t')} <= 0 THEN COALESCE(GREATEST(sa.moc_sua, ${tgNhanJ('t')}), t.updated_date) END`,
    dk: `t.trang_thai <> 'HUY' AND COALESCE(t.sl_kcs_sua,0) > 0 AND ${nhanJ('t')} > 0 AND ${vaoSuaDuocSql('t')}`,
    them: `LEFT JOIN LATERAL (SELECT max(xs.created_date) AS moc_sua FROM sua xs
             WHERE xs.tem_id = t.id) sa ON true`,
  }),

  // OQC: vào = lần đầu có hàng ĐẠT (từ KCS hoặc từ Sửa), ra = OQC duyệt hết phần chờ.
  // ⚠ COALESCE về mốc tạo tem cho **hàng GIA CÔNG**: tem gia công được seed sẵn `sl_kcs_dat` mà
  //   KHÔNG có dòng `kcs` nào (§5) ⇒ không có mốc vào, thiếu COALESCE là biến mất khỏi sĩ số OQC.
  OQC: NGUON_TEM({
    tgVao: MOC_VAO_TEM.OQC('t'),
    // ⚠⚠ TRỪ `sl_sua_tach` (mig 091) ở CẢ `dk` LẪN `tgRa` — phần sửa đạt đã tách sang TEM CON.
    //   Thiếu ở `dk`: tem gốc chỉ có hàng sửa (đã tách hết) vẫn lọt phạm vi OQC, mà mọi dòng `oqc`
    //   lại nằm trên tem CON ⇒ `moc_oqc` NULL ⇒ **kẹt "đang ở OQC" VĨNH VIỄN**, ô Tồn phình mãi.
    //   Thiếu ở `tgRa`: tem gốc đã tách xong vẫn bị coi là còn hàng chờ ⇒ không bao giờ rời trạm.
    tgRa: `CASE WHEN (COALESCE(t.sl_kcs_dat,0)+COALESCE(t.sl_sua_dat,0)-COALESCE(t.sl_sua_tach,0)) - COALESCE(t.sl_oqc_dat,0) <= 0
                THEN oq.moc_oqc END`,
    dk: "t.trang_thai <> 'HUY' AND (COALESCE(t.sl_kcs_dat,0)+COALESCE(t.sl_sua_dat,0)-COALESCE(t.sl_sua_tach,0)) > 0",
    them: `LEFT JOIN LATERAL (SELECT max(xo.created_date) AS moc_oqc FROM oqc xo
             WHERE xo.tem_id = t.id) oq ON true`,
  }),

  // Giao hàng: vào = OQC cho qua giao lần đầu, ra = giao hết phần còn lại.
  GIAO: NGUON_TEM({
    tgVao: MOC_VAO_TEM.GIAO('t'),
    tgRa: 'CASE WHEN COALESCE(t.sl_oqc_dat,0) - COALESCE(t.sl_da_giao,0) <= 0 THEN gh.moc_giao END',
    dk: "t.trang_thai <> 'HUY' AND COALESCE(t.sl_oqc_dat,0) > 0",
    them: `LEFT JOIN LATERAL (SELECT max(xgh.created_date) AS moc_giao FROM giao_hang_tem xght
               JOIN giao_hang xgh ON xgh.id = xght.giao_hang_id
              WHERE xght.tem_id = t.id) gh ON true`,
  }),
};

// ─── GOM ĐƠN VỊ CON VỀ PHẦN IN ──────────────────────────────────────────────
// ⚠⚠ LUẬT GỘP: phần in **VÀO** trạm ở mốc SỚM NHẤT của các đơn vị con (`min`), và chỉ **RỜI** trạm
//   khi **MỌI** đơn vị con đã rời (`count(*) FILTER (WHERE tg_ra IS NULL) = 0` rồi mới `max`).
//   Còn 1 tem/lệnh/đợt chưa xong thì phần in vẫn đang ở trạm — đúng cách người dùng hiểu.
// ⚠ Bất biến `tg_ra >= tg_vao` vẫn giữ sau khi gộp: `max(tg_ra) >= tg_ra` của đơn vị vào sớm nhất
//   `>= min(tg_vao)` — nên "Tồn đầu + Nhận − Làm được = Tồn cuối" không bao giờ vỡ vì phép gộp.
// ⚠⚠ LOẠI đơn vị `tg_vao IS NULL` (chưa từng vào trạm) — giữ lại thì nó ép `tg_ra` của CẢ NHÓM
//   thành NULL và phần in tồn ở trạm vĩnh viễn.
//
// ⚠⚠ `ma_chuyen`/`ma_loai_chuyen` CHỈ GOM TỪ ĐƠN VỊ **CÒN Ở TRẠM** (`tg_ra IS NULL`), lùi về gom tất
//   cả khi mọi đơn vị đã rời (fix 19/08/2026 — người dùng bắt được qua chip loại chuyền).
//   Lý do: gom từ MỌI lệnh thì phần in có lệnh Bàn đang chờ test + lệnh Máy ĐÃ test xong sẽ mang
//   chuỗi `"BAN,MAY"` ⇒ lọt vào CẢ chip Máy, trong khi bảng chỉ vẽ nó ở dòng Bàn (dòng lệnh Máy đã
//   bị ô tích "Chỉ chờ QA" ẩn đi) ⇒ chip Máy của sĩ số đếm THỪA. Đo prod: Máy 139 vs bảng 127.
//   Nhánh `COALESCE` lùi là BẮT BUỘC: ô "Làm được"/"Tồn đầu" gồm phần in đã rời hết, không có nhánh
//   này thì cột rỗng và chip lọc sẽ làm mất sạch hàng ở các ô đó.
// ⚠⚠ TỔNG QUÁT HÓA 21/08/2026 — gom được về BẤT KỲ đơn vị nào (phần in · đợt vải · lệnh · tem),
//   phục vụ nút chuyển đơn vị trên dải "Theo dõi". LUẬT GỘP Ở TRÊN GIỮ NGUYÊN 100% cho mọi đơn vị.
// ⚠ `khoa` là CỘT MÃ (`x.ma_lenh_san_xuat` / `x.ma_tem` / `x.ma_dot_vai`) chứ không phải uuid — 3 mã
//   này đều có UNIQUE index (đã đối chiếu prod) nên gom theo mã là chuẩn xác, mà lại KHÔNG phải thêm
//   cột uuid vào cả 12 nguồn (nguồn nào cũng đã sẵn `ma_lenh_san_xuat`/`ma_tem` nhờ `NHAN_TRONG`).
// ⚠⚠ `pin_ids` LÀ CỘT MỚI BẮT BUỘC: gom theo lệnh/tem thì 1 dòng ứng NHIỀU phần in, tầng ngoài phải
//   `unnest` ra mới lấy được khách/đơn/mã hàng/màu/kích. Consumer cũ (`CP_PHAN_IN` → báo cáo) chỉ
//   SELECT đúng `phan_in_id, tg_vao, tg_ra` nên thêm cột này KHÔNG ảnh hưởng gì (đã rà 2 file).
// ⚠ `so_phan_in` = count DISTINCT phần in ⇒ ở đơn vị PHẦN IN luôn ra 1 (khớp `1 AS so_phan_in` cũ),
//   ở đơn vị LỆNH/TEM là số phần in gom set thật ⇒ badge "gom set N" trên bảng modal tự đúng.
// ⚠⚠ `canPinIds = false` cho nhánh GOM VỀ PHẦN IN: ở đó `pin_ids` luôn là mảng 1 phần tử (chính khóa
//   gom) và `so_phan_in` luôn = 1, mà `manTheoPin` KHÔNG dùng cột nào trong hai cột đó. Quan trọng
//   hơn: nhánh này là đường NÓNG — `CP_PHAN_IN` dùng cho MỌI metric/dataset báo cáo — nên đừng bắt
//   nó gánh thêm `array_agg(DISTINCT …)` + `count(DISTINCT …)` (2 phép sort/dedup) chỉ để bỏ đi.
// ⚠⚠ RÀO `OFFSET 0` QUANH NGUỒN CON (01/10/2026 — hiệu năng, KHÔNG đổi kết quả): nguồn `trong` không
//   GROUP BY nên Postgres "kéo phẳng" nó lên tầng này rồi CHÉP biểu thức `tg_vao`/`tg_ra` vào từng chỗ
//   nhắc (`x.tg_ra` 4 lần, `x.tg_vao` 2 lần) ⇒ các subquery nặng trong đó (vd hàng đợi QC
//   `conDotChoQcSql`) bị tính lại 4–6 lần/dòng. Subquery có `OFFSET` thì planner KHÔNG kéo phẳng ⇒ mỗi
//   cột tính đúng 1 lần. Hàm này là đường chung của dải Theo dõi 12 màn + bảng theo dõi + metric/dataset
//   báo cáo (`CP_PHAN_IN`) ⇒ sửa 1 chỗ lợi cho tất cả. Đã so trước/sau trên THLA_TEST: 118 mục y hệt.
//   Đừng gỡ rào để "gọn": không có lỗi nào, chỉ chậm đi âm thầm (DATABASE.md §15).
const gomTheo = (khoa, alias, trong, canPinIds = true) => `SELECT ${khoa} AS ${alias},
  ${canPinIds ? 'array_agg(DISTINCT x.phan_in_id) AS pin_ids, count(DISTINCT x.phan_in_id)::int AS so_phan_in,' : ''}
  min(x.tg_vao) AS tg_vao,
  CASE WHEN count(*) FILTER (WHERE x.tg_ra IS NULL) = 0 THEN max(x.tg_ra) END AS tg_ra,
  count(*)::int AS so_don_vi,
  string_agg(DISTINCT x.ma_lenh_san_xuat, ', ') AS ma_lenh_san_xuat,
  string_agg(DISTINCT x.ten_chuyen, ', ') AS ten_chuyen,
  string_agg(DISTINCT x.ma_tem, ', ') AS ma_tem,
  COALESCE(string_agg(DISTINCT x.ma_chuyen, ',') FILTER (WHERE x.tg_ra IS NULL),
           string_agg(DISTINCT x.ma_chuyen, ',')) AS ma_chuyen,
  COALESCE(string_agg(DISTINCT x.ma_loai_chuyen, ',') FILTER (WHERE x.tg_ra IS NULL),
           string_agg(DISTINCT x.ma_loai_chuyen, ',')) AS ma_loai_chuyen,
  min(x.ngay_ke_hoach) AS ngay_ke_hoach, min(x.ngay_release) AS ngay_release
  FROM (SELECT * FROM (${trong}) x0 OFFSET 0) x
  WHERE ${khoa} IS NOT NULL AND x.phan_in_id IS NOT NULL AND x.tg_vao IS NOT NULL
  GROUP BY ${khoa}`;

// Bản gom về PHẦN IN — giữ NGUYÊN tên cột `phan_in_id` vì `CP_PHAN_IN` (báo cáo) đang đọc đúng tên đó,
// và KHÔNG sinh `pin_ids`/`so_phan_in` ⇒ câu SQL của đường phần in **y hệt trước 21/08/2026**.
const gomTheoPin = (trong) => gomTheo('x.phan_in_id', 'phan_in_id', trong, false);

// BẢN ĐẾM GỌN của 4 ô sĩ số (03/11/2026, chỉ `demSiSo` dùng, khi KHÔNG lọc gì và đơn vị đếm đối tượng).
// 4 ô chỉ cần `tg_vao`/`tg_ra`, mà `q` là CTE MATERIALIZED nên bản đủ cột phải tính tên khách, phương án in, gom set,
// `string_agg`… cho MỌI phần in rồi bỏ đi. Cùng số dòng với bản đủ cột vì `manTheoPin`/`manTheoDonVi` chỉ thêm:
// JOIN theo FK NOT NULL (phan_in → ma_hang → don_hang → khach_hang) và LEFT JOIN LATERAL trả tối đa 1 dòng.
// ⚠ Thêm INNER JOIN có điều kiện lọc vào 2 hàm đó thì phải thêm vào đây, không thì số 4 ô lệch với modal chi tiết.
const demGon = (khoa, trong) => `SELECT ${khoa} AS id, min(x.tg_vao) AS tg_vao,
  CASE WHEN count(*) FILTER (WHERE x.tg_ra IS NULL) = 0 THEN max(x.tg_ra) END AS tg_ra
  FROM (SELECT * FROM (${trong}) x0 OFFSET 0) x
  WHERE ${khoa} IS NOT NULL AND x.phan_in_id IS NOT NULL AND x.tg_vao IS NOT NULL
  GROUP BY ${khoa}`;

// Bộ cột hiển thị chuẩn — MỌI màn trả CÙNG bộ này ⇒ FE dựng 1 bảng + 1 hàm Excel.
// ⚠ `so_phan_in` LUÔN = 1: đơn vị đếm nay là PHẦN IN nên badge "gom set N" không còn nghĩa; số
//   lệnh/tem của phần in đọc được ở cột Mã đợt SX / Mã tem (đã `string_agg`).
const COT_PIN_GOM = `kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, pin.ma_phan, pin.barcode AS barcode_phan_in, pin.mau_vai,
  pin.kich_vai, pin.kich_phim, pin.tinh_chat_in, pin.so_luong_don_hang,
  dvs.ten_loai_dot_vai, hs.phuong_an_in, dvs.nha_gia_cong, dvs.so_luong_vai_ve,
  dvs.han_giao_hang, dvs.ngay_vai_ve, dvs.tg_len_mes, dvs.ma_dot_vai,
  g.ma_lenh_san_xuat, g.ten_chuyen, g.ngay_ke_hoach, g.ngay_release, g.ma_tem, 1 AS so_phan_in,
  g.ma_chuyen, g.ma_loai_chuyen`;

// ─── CỘT PHỤC VỤ CÁC Ô TÍCH CỦA TRANG (dải "Theo dõi" bám luôn ô tích — 18/08/2026) ─────────
// ⚠⚠ TÍNH Ở TẦNG NGOÀI (theo `pin.id`), KHÔNG nhét vào từng nguồn: 3 thứ dưới đây đều là thuộc
//   tính của PHẦN IN, mà mỗi màn lại có nguồn mốc riêng — thêm vào từng nguồn là phải sửa 12 chỗ
//   và rất dễ sót (đúng lỗi `column x.ma_chuyen does not exist` đã mắc khi thêm cột loại chuyền).
// ⚠ Cột nào màn không dùng thì bộ lọc không đụng tới, nên chi phí chỉ là LATERAL/EXISTS nhẹ theo
//   khóa chính. KHÔNG bỏ đi để "tối ưu": bỏ là bộ lọc im lặng không ăn.

// "Đã Ready" = QC đã xác nhận READY (ô tích *Đã Ready / Chờ Ready* ở màn Release 1).
// ⚠⚠ THEO ĐỢT VẢI (16/09/2026): phần in coi là "đã Ready" khi KHÔNG CÒN đợt vải đang chờ nào chưa
//   được QC phủ. Trước đây chỉ hỏi "có dòng QC DAT không" ⇒ phần in vừa nhận đợt vải MỚI (chưa ai làm)
//   vẫn bị tính là Đã Ready ⇒ ô tích trên màn Release 1 lọc ra một tập, dải "Theo dõi" lọc ra tập khác.
//   Nguồn luật: `utils/tech.js conDotChuaReadySql` — cùng biểu thức màn READY dùng để giữ phần in lại.
const LAT_QC_DONE = `LEFT JOIN LATERAL (
  SELECT NOT ${conDotChuaReadySql('pin.id')} AS qc_done
) qcd ON true`;

// ⚠⚠ ĐÃ GỠ `LAT_CHO_QA` + cột `cho_qa` (20/08/2026) cùng với ô tích "Chỉ chờ QA" ở màn Test Run - QA.
//   Lý do KHÔNG chỉ là "ô tích không còn": mốc RA của trạm `CL_TEST_RUN` vốn đã là *TEST_QA đạt hoặc
//   lệnh rời chặng RELEASE_1* ⇒ ô **Tồn** tự bằng đúng tập bảng đang hiện, lọc thêm `cho_qa` là thừa.
//   Tệ hơn: nó làm HỎNG 2 ô còn lại — phần in VÀO rồi RA ngay trong kỳ sẽ có `cho_qa = false` nên bị
//   loại khỏi CẢ "Nhận trong kỳ" LẪN "Làm được trong kỳ" ⇒ "Làm được" gần như luôn ra 0.
//   Gỡ luôn được một LATERAL khỏi MỌI truy vấn sĩ số của cả 12 màn. Đừng nối lại.

// Mã gom set đang MỞ của phần in (ô lọc *Gom set* ở màn Kế hoạch tạm).
const LAT_MA_SET = `LEFT JOIN LATERAL (
  SELECT string_agg(DISTINCT xgs.ma_set, ', ') AS ma_set
    FROM gom_set_dot_vai xgsd
    JOIN gom_set xgs ON xgs.id = xgsd.gom_set_id AND xgs.trang_thai = 'MO'
    JOIN dot_vai_ve xdv ON xdv.id = xgsd.dot_vai_ve_id
   WHERE xdv.phan_in_id = pin.id
) gs ON true`;

// ⚠⚠ "BỊ TRẢ VỀ" KHÁC NHAU TỪNG MÀN — phải khai riêng, dùng chung một định nghĩa là số sĩ số lệch
//   với chính ô tích trên màn đó:
//     READY / QC READY : `qc_tra_ve.phan_in_id`, loai READY · RELEASE1 · TEST_RUN_KT (3 nguồn)
//     Release 1        : `qc_tra_ve.dot_vai_ve_id`, loai TEST_RUN
//     KCS              : `qc_tra_ve.tem_id`, loai OQC
//   Màn không có ô tích này thì để `false` (bộ lọc gửi lên cũng chỉ khớp rỗng, không sai số).
// ⚠ Trả MỐC TRẢ VỀ GẦN NHẤT (timestamptz) chứ không phải EXISTS: từ đó suy được CẢ cờ `bi_tra_ve`
//   LẪN cột ngày cho bộ lọc `NGAY_TRA_VE` — đúng khoảng ngày mà ô tích trên màn đang dùng.
const TV = {
  PHAN_IN: `(SELECT max(xq.created_date) FROM qc_tra_ve xq WHERE xq.phan_in_id = pin.id
    AND xq.da_xu_ly = false AND xq.loai IN ('READY','RELEASE1','TEST_RUN_KT'))`,
  DOT_VAI_TEST_RUN: `(SELECT max(xq.created_date) FROM qc_tra_ve xq
    JOIN dot_vai_ve xdv ON xdv.id = xq.dot_vai_ve_id
    WHERE xdv.phan_in_id = pin.id AND xq.da_xu_ly = false AND xq.loai = 'TEST_RUN')`,
  TEM_OQC: `(SELECT max(xq.created_date) FROM qc_tra_ve xq JOIN tem xt ON xt.id = xq.tem_id
    JOIN phieu_san_xuat xps ON xps.id = xt.phieu_san_xuat_id
    JOIN lenh_sx_dot_vai xlsd ON xlsd.lenh_san_xuat_id = xps.lenh_san_xuat_id
    JOIN dot_vai_ve xdv ON xdv.id = xlsd.dot_vai_ve_id
    WHERE xdv.phan_in_id = pin.id AND xq.da_xu_ly = false AND xq.loai = 'OQC')`,
  KHONG: 'NULL::timestamptz',
};

const manTheoPin = (trong, { traVe = TV.KHONG } = {}) => `SELECT pin.id, ${COT_PIN_GOM}, g.tg_vao, g.tg_ra,
  COALESCE(qcd.qc_done, false) AS qc_done, gs.ma_set,
  (${traVe}) AS tg_tra_ve, ((${traVe}) IS NOT NULL) AS bi_tra_ve
  FROM (${gomTheoPin(trong)}) g
  JOIN phan_in pin ON pin.id = g.phan_in_id
  ${JOIN_PIN} ${LAT_DOT_CUA_PIN('pin.id')} ${LAT_HSKT('pin.id')} ${LAT_QC_DONE} ${LAT_MA_SET}`;

// Bản cột tối thiểu cho 1 DÒNG bảng theo dõi (`siso.repository motDongBang`, 03/11/2026): chỉ các cột mà điều kiện ô + biểu
// thức SL (`utils/bangTheoDoi.js DO_SL`) đọc. Bỏ phương án in · qc_done · gom set · trả về (nặng, bảng này không dùng).
// ⚠ Thêm cột `q.xxx` vào `DO_SL` thì phải thêm vào đây. `dsDongBang` (modal chi tiết) vẫn dùng bản đủ cột.
const manTheoPinBang = (trong) => `SELECT pin.id, kh.ten_khach_hang, g.ma_lenh_san_xuat, g.ma_tem, g.tg_vao, g.tg_ra,
  dvs.so_luong_vai_ve
  FROM (${gomTheoPin(trong)}) g
  JOIN phan_in pin ON pin.id = g.phan_in_id
  ${JOIN_PIN} ${LAT_DOT_CUA_PIN('pin.id')}`;

// ─── HÀNG "OPEN" CỦA BẢNG THEO DÕI DASHBOARD (02/10/2026) ─────────────────────────────────────
// Đầu vào mỗi ngày = đợt vải ERP đưa lên MES (`tg_chuyen_ready`). Đợt vào THẲNG READY nên mỗi đợt là một
// khoảng RỖNG `[lên MES, lên MES]` ⇒ Nhận = Xong, Tồn đầu = Tồn cuối = 0 (người dùng chốt).
// ⚠ CHỈ lấy đợt lên MES TRONG KỲ — gộp cả đợt cũ thì `gomTheo` ra khoảng [đợt cũ, đợt mới] ⇒ thành "tồn đầu".
// ⚠ Phần in KHÔNG có đợt mới trong kỳ nhưng có lỗi OPEN (đánh dấu Bất thường / trả về GN — xem
//   `siso.repository NGHEN_CON.OPEN`) vẫn phải CÓ dòng để đếm Nghẽn ⇒ lấy các đợt cũ của nó (khoảng nằm hẳn
//   trước kỳ ⇒ không rơi vào ô nào trong 4 ô).
// ⚠⚠ Chỉ chạy được trong câu có CTE `ky` (siso.repository `CTE_KY`) — vì vậy KHÔNG đặt vào `DV`.
// ⚠ Nhánh "chỉ góp mặt vì Nghẽn" lùi mốc về `created_date` khi đợt thiếu `tg_chuyen_ready` (dữ liệu cũ) — không
//   có dòng thì lỗi OPEN của phần in đó mất khỏi bảng.
const OPEN_TRONG = `SELECT dv.phan_in_id, COALESCE(dv.tg_chuyen_ready, dv.created_date) AS tg_vao,
    COALESCE(dv.tg_chuyen_ready, dv.created_date) AS tg_ra, ${NHAN_TRONG}, dv.ma_dot_vai
  FROM dot_vai_ve dv JOIN phan_in pin ON pin.id = dv.phan_in_id AND pin.dang_hoat_dong
  WHERE dv.trang_thai NOT IN ('DA_GOP','DA_HUY')
    AND ((dv.tg_chuyen_ready >= (SELECT tu FROM ky) AND dv.tg_chuyen_ready < (SELECT den FROM ky))
      OR (COALESCE(dv.tg_chuyen_ready, dv.created_date) < (SELECT tu FROM ky) AND NOT EXISTS (SELECT 1 FROM dot_vai_ve xo WHERE xo.phan_in_id = dv.phan_in_id AND xo.trang_thai NOT IN ('DA_GOP','DA_HUY')
                        AND xo.tg_chuyen_ready >= (SELECT tu FROM ky) AND xo.tg_chuyen_ready < (SELECT den FROM ky))
          AND (EXISTS (SELECT 1 FROM phan_in_ghi_chu xg WHERE xg.phan_in_id = dv.phan_in_id AND xg.loai = 'BAT_THUONG')
               OR EXISTS (SELECT 1 FROM qc_tra_ve xq WHERE xq.phan_in_id = dv.phan_in_id AND xq.loai = 'TRA_VE_GN'))))`;
const OPEN_PIN_SQL = manTheoPin(OPEN_TRONG);
const OPEN_PIN_BANG = manTheoPinBang(OPEN_TRONG);

// ─── TẦNG NGOÀI CHO ĐƠN VỊ KHÁC PHẦN IN (đợt vải · lệnh SX · tem) — 21/08/2026 ───────────────
// ⚠⚠ TRẢ ĐÚNG BỘ CỘT NHƯ `manTheoPin` (xem `COT_DS` ở siso.repository) ⇒ repository/service/FE
//   KHÔNG phải biết đang đếm theo đơn vị nào, chỉ đổi đúng chuỗi SQL. Thiếu 1 cột là bộ lọc của
//   trang im lặng không ăn (bẫy đã ghi ở `COT_DS`).
// ⚠⚠ 1 LỆNH / 1 TEM CÓ THỂ ỨNG NHIỀU PHẦN IN (gom set) ⇒ phải `unnest(pin_ids)` rồi GROUP BY lại.
//   Các cột mức PHẦN IN vì thế là **GỘP** (`string_agg DISTINCT`), không phải giá trị của một phần
//   in đại diện — đúng tinh thần "đừng lấy `LIMIT 1` rồi giấu mất phần in thứ hai" (§6).
// ⚠ Dùng lại NGUYÊN `JOIN_PIN` + 4 LATERAL của bản theo phần in ⇒ 2 đường không thể lệch luật.
// ⚠ `phuong_an_in` lấy `min` (chip PA in so BẰNG một số): lệnh gom set mà 2 phần in khác PA thì chip
//   chỉ khớp PA nhỏ hơn — chấp nhận, vì PA là thuộc tính của PHẦN IN chứ không của lệnh.
// ⚠ `traVe` xuất hiện 2 lần y như `manTheoPin` (1 lần lấy mốc, 1 lần suy cờ) — giữ đối xứng để sửa
//   luật chỉ phải sửa 1 chỗ; Postgres tự gộp 2 subquery giống hệt nhau.
const manTheoDonVi = (khoa, trong, { traVe = TV.KHONG, laDotVai = false } = {}) => `SELECT g.dv_id AS id,
  string_agg(DISTINCT kh.ten_khach_hang, ', ') AS ten_khach_hang,
  string_agg(DISTINCT dh.ma_don_hang, ', ') AS ma_don_hang,
  string_agg(DISTINCT mh.ma_hang, ', ') AS ma_hang,
  string_agg(DISTINCT pin.ma_phan, ', ') AS ma_phan,
  string_agg(DISTINCT pin.barcode, ', ') AS barcode_phan_in,
  string_agg(DISTINCT pin.mau_vai, ', ') AS mau_vai,
  string_agg(DISTINCT pin.kich_vai, ', ') AS kich_vai,
  string_agg(DISTINCT pin.kich_phim, ', ') AS kich_phim,
  string_agg(DISTINCT pin.tinh_chat_in, ', ') AS tinh_chat_in,
  sum(pin.so_luong_don_hang)::int AS so_luong_don_hang,
  string_agg(DISTINCT dvs.ten_loai_dot_vai, ', ') AS ten_loai_dot_vai,
  min(hs.phuong_an_in)::int AS phuong_an_in,
  string_agg(DISTINCT dvs.nha_gia_cong, ', ') AS nha_gia_cong,
  sum(dvs.so_luong_vai_ve)::int AS so_luong_vai_ve,
  min(dvs.han_giao_hang) AS han_giao_hang, min(dvs.ngay_vai_ve) AS ngay_vai_ve,
  min(dvs.tg_len_mes) AS tg_len_mes,
  ${laDotVai ? 'g.dv_id' : "string_agg(DISTINCT dvs.ma_dot_vai, ', ')"} AS ma_dot_vai,
  g.ma_lenh_san_xuat, g.ten_chuyen, g.ngay_ke_hoach, g.ngay_release, g.ma_tem, g.so_phan_in,
  g.ma_chuyen, g.ma_loai_chuyen, g.tg_vao, g.tg_ra,
  bool_or(COALESCE(qcd.qc_done, false)) AS qc_done,
  string_agg(DISTINCT gs.ma_set, ', ') AS ma_set,
  max(${traVe}) AS tg_tra_ve, (max(${traVe}) IS NOT NULL) AS bi_tra_ve
  FROM (${gomTheo(khoa, 'dv_id', trong)}) g
  CROSS JOIN LATERAL unnest(g.pin_ids) AS u(pin_id)
  JOIN phan_in pin ON pin.id = u.pin_id
  ${JOIN_PIN} ${LAT_DOT_CUA_PIN('pin.id')} ${LAT_HSKT('pin.id')} ${LAT_QC_DONE} ${LAT_MA_SET}
  GROUP BY g.dv_id, g.ma_lenh_san_xuat, g.ten_chuyen, g.ngay_ke_hoach, g.ngay_release, g.ma_tem,
    g.so_phan_in, g.ma_chuyen, g.ma_loai_chuyen, g.tg_vao, g.tg_ra`;

// ─── DANH MỤC ĐƠN VỊ ĐẾM ─────────────────────────────────────────────────────
// ⚠⚠ TOGGLE ĐỔI ĐƠN VỊ (21/08/2026, người dùng chốt) — mỗi màn khai những đơn vị NÓ THẬT SỰ CÓ, và
//   MẶC ĐỊNH = đơn vị mà BẢNG bên dưới đang vẽ, để 2 con số trên cùng màn không đá nhau.
// ⚠⚠ ĐÁNH ĐỔI ĐÃ BÁO VÀ NGƯỜI DÙNG CHẤP NHẬN: mỗi màn một đơn vị thì 12 con số KHÔNG so trực tiếp
//   với nhau được nữa (đó chính là lý do chốt "mọi màn theo phần in" hồi 16/08). Muốn so ngang thì
//   bấm toggle về "phần in" ở mọi màn — đơn vị đó vẫn còn nguyên ở CẢ 12 màn.
// ⚠ 2 màn READY chỉ có PHẦN IN: `ket_qua_checkpoint` không có `dot_vai_ve_id` (khuôn/film/mực dùng
//   chung mọi đợt vải) và lúc đó chưa có lệnh/tem ⇒ không có gì để chọn, FE tự ẩn nút.
// ⚠⚠ Ở 4 màn THEO TEM, đơn vị "phần in" là SUY ĐOÁN qua lệnh: bảng `tem` KHÔNG lưu phần in/đợt vải
//   (DATABASE.md §4) nên tem của lệnh GOM SET bị quy cho MỌI phần in trong lệnh ⇒ số phần in PHÓNG
//   ĐẠI. Đo prod 21/08: OQC có 3 tem mà ra 5 phần in. Muốn chính xác phải thêm `tem.dot_vai_ve_id`.
//
// ⚠⚠⚠ 2 ĐƠN VỊ ĐO THEO **SỐ LƯỢNG** (04/09/2026, người dùng yêu cầu ở màn Release 1 / Release 2):
//   `sl_vai` (SL vải) và `sl_dh` (SL đơn hàng) — ⚠ CẢ HAI đơn vị đều là **pcs** (người dùng chốt lại
//   09/09/2026: `dot_vai_ve.so_luong_vai_ve` đếm TẤM, không phải mét — nhãn cũ ghi "(m)" là SAI).
//   Khác hẳn 4 đơn vị trên ở chỗ 4 ô KHÔNG
//   đếm số đối tượng nữa mà **CỘNG một cột số lượng** (`sum` thay cho `count(*)`) — xem `do` bên dưới
//   và `demSiSo` ở `siso.repository`. Bất biến `Tồn đầu + Nhận − Làm được = Tồn cuối` vẫn đúng vì
//   mỗi đối tượng đóng góp CÙNG một con số vào mọi ô mà nó thuộc về.
// ⚠⚠ CẢ HAI ĐỀU GOM VỀ **PHẦN IN** (`khoa: 'x.phan_in_id'`), KHÔNG gom theo lệnh/tem — nếu gom theo
//   lệnh thì `manTheoDonVi` phải `unnest(pin_ids)` rồi `sum`, mà một phần in nằm trong nhiều lệnh sẽ
//   được cộng NHIỀU LẦN ⇒ tổng phóng đại. Gom về phần in thì mỗi phần in đúng một dòng, một lần cộng.
// ⚠ `so_luong_vai_ve` = Σ SL vải về của MỌI đợt vải còn hiệu lực của phần in (`LAT_DOT_CUA_PIN`) —
//   đây là "số lượng tấm vải đưa vào SX" theo cách gọi của người dùng. Nó KHÔNG phải
//   `lenh_san_xuat.so_luong_release`: ở Release 1 thì phần in còn CHƯA có lệnh nào, mà đó lại chính
//   là màn cần con số này nhất.
// ⚠ Số lượng có thể NULL (phần in chưa có đợt vải) ⇒ `COALESCE(...,0)` ngay trong biểu thức đo.
const DON_VI = {
  pin: { nhan: 'phần in', khoa: 'x.phan_in_id' },
  dot_vai: { nhan: 'đợt vải', khoa: 'x.ma_dot_vai' },
  lenh: { nhan: 'lệnh SX', khoa: 'x.ma_lenh_san_xuat' },
  tem: { nhan: 'tem', khoa: 'x.ma_tem' },
  sl_vai: { nhan: 'SL vải (pcs)', khoa: 'x.phan_in_id', do: 'COALESCE(q.so_luong_vai_ve,0)', donViSo: 'pcs' },
  sl_dh: { nhan: 'SL đơn hàng (pcs)', khoa: 'x.phan_in_id', do: 'COALESCE(q.so_luong_don_hang,0)', donViSo: 'pcs' },
};

// Dựng 1 màn: sinh sẵn SQL cho MỌI đơn vị màn đó hỗ trợ (chỉ là chuỗi, không tốn gì lúc nạp module).
const man = (ten, quyen, trong, { traVe = TV.KHONG, dv = ['pin'], macDinh = 'pin' } = {}) => ({
  ten,
  quyen,
  macDinh,
  // 2 khóa cũ `donVi`/`nhan` = đơn vị MẶC ĐỊNH — giữ để chỗ nào chưa truyền `donVi` vẫn chạy như xưa.
  donVi: macDinh,
  nhan: DON_VI[macDinh].nhan,
  donVis: Object.fromEntries(dv.map((k) => [k, {
    nhan: DON_VI[k].nhan,
    // `do` = biểu thức CỘNG cho 4 ô (đơn vị số lượng); thiếu ⇒ đếm số đối tượng như cũ.
    do: DON_VI[k].do || null,
    donViSo: DON_VI[k].donViSo || null,
    // 2 đơn vị số lượng gom về PHẦN IN nên dùng chung đúng câu SQL của đơn vị `pin`.
    sql: DON_VI[k].khoa === 'x.phan_in_id'
      ? manTheoPin(trong, { traVe })
      : manTheoDonVi(DON_VI[k].khoa, trong, { traVe, laDotVai: k === 'dot_vai' }),
    // Đơn vị CỘNG số lượng cần cột của phần in ⇒ không có bản gọn.
    sqlDem: DON_VI[k].do ? null : demGon(DON_VI[k].khoa, trong),
    sqlBang: k === 'pin' ? manTheoPinBang(trong) : null,
  }])),
});

// ─── 11 MÀN XÁC NHẬN ─────────────────────────────────────────────────────────
// `ma` khớp `TRANG_PAIN` (utils/phuongAnIn.js) để FE truyền đúng MỘT mã cho cả 2 tính năng.
// ⚠ `donVi`/`nhan` nay GIỐNG NHAU ở cả 11 màn — giữ 2 khóa này để FE không phải sửa, và để sau muốn
//   đổi lại đơn vị của một màn nào đó thì có sẵn chỗ.
// ⚠ Cột `Mặc định` dưới đây = ĐƠN VỊ MÀ BẢNG CỦA MÀN ĐANG VẼ (người dùng chốt 21/08/2026):
//     READY · QC READY      → phần in  (bảng 1 dòng / phần in; không có đơn vị nào khác)
//     Release 1 · KH tạm    → đợt vải  (bảng 1 dòng / đợt vải)
//     Test Run · Release 2 · Xác nhận chạy · Gia công → LỆNH SX (đơn vị điều hành: xếp chuyền theo lệnh)
//     KCS · Sửa · OQC · Giao → tem     (bảng 1 dòng / tem)
const MAN = {
  KT_READY: man('Xác nhận READY (Kỹ thuật)',
    ['READY_VIEW', 'READY_KHUON', 'READY_FILM', 'READY_MUC'], DV.READY_KT,
    { traVe: TV.PHAN_IN, dv: ['pin'], macDinh: 'pin' }),

  CL_QC_READY: man('QC chuẩn bị kỹ thuật', ['READY_QC'], DV.READY_QC,
    { traVe: TV.PHAN_IN, dv: ['pin'], macDinh: 'pin' }),

  // ⚠ 2 màn Release có thêm **SL vải (pcs)** + **SL đơn hàng (pcs)** — người dùng cần theo dõi khối
  //   lượng chứ không chỉ số đầu mục (04/09/2026). Thứ tự trong `dv` = thứ tự nút toggle xoay vòng.
  KH_RELEASE1: man('Release 1', ['RELEASE1'], DV.RELEASE_1,
    { traVe: TV.DOT_VAI_TEST_RUN, dv: ['dot_vai', 'pin', 'sl_vai', 'sl_dh'], macDinh: 'dot_vai' }),

  CL_TEST_RUN: man('Test Run - QA', ['TESTRUN_QA'], DV.TEST_RUN,
    { dv: ['lenh', 'pin'], macDinh: 'lenh' }),

  KH_RELEASE2: man('Release 2', ['RELEASE2'], DV.RELEASE_2,
    { dv: ['lenh', 'pin', 'sl_vai', 'sl_dh'], macDinh: 'lenh' }),

  // ⚠ Quyền khớp menu (`constants/modules.js`: Kế hoạch tạm mở cho RELEASE1 hoặc RELEASE2).
  KH_TAM: man('Kế hoạch tạm', ['RELEASE1', 'RELEASE2'], DV.KE_HOACH_TAM,
    { dv: ['dot_vai', 'pin'], macDinh: 'dot_vai' }),

  SX_CHO_CHAY: man('Xác nhận chạy', ['PROD_RUN', 'PROD_MONITOR'], DV.SAN_XUAT,
    { dv: ['lenh', 'pin'], macDinh: 'lenh' }),

  KH_GIA_CONG: man('Gia công', ['RELEASE1', 'RELEASE2'], DV.GIA_CONG,
    { dv: ['lenh', 'pin'], macDinh: 'lenh' }),

  SX_KCS: man('KCS (kiểm)', ['KCS'], DV.KIEM,
    { traVe: TV.TEM_OQC, dv: ['tem', 'pin'], macDinh: 'tem' }),

  SX_SUA: man('Sửa', ['SUA'], DV.SUA, { dv: ['tem', 'pin'], macDinh: 'tem' }),

  CL_OQC: man('OQC', ['OQC'], DV.OQC, { dv: ['tem', 'pin'], macDinh: 'tem' }),

  GH_TEM: man('Giao hàng', ['DELIVERY'], DV.GIAO, { dv: ['tem', 'pin'], macDinh: 'tem' }),

  // ⚠ TRẠM FINISH (17/12/2026 — Danh sách chưa finish · Danh sách đã finish): nguồn mốc cần luật 7 điều kiện, mà câu đọc của nó
  //   dựng BẤT ĐỒNG BỘ (dò cột / bảng) ⇒ khai NẠP LƯỜI: `nguonLuoi` trả chuỗi `trong`, `napManLuoi` dựng lại `donVis` trước mỗi
  //   lượt đọc (siso.service). Câu nặng (~4 s, mọi phần in đã xác nhận chạy) — FE tải dải này SAU trang (`siSoTre`).
  FINISH: {
    ...man('Finish', ['PROD_RUN', 'PROD_MONITOR', 'OQC', 'FINISH_VIEW'],
      'SELECT NULL::uuid AS phan_in_id, NULL::timestamptz AS tg_vao, NULL::timestamptz AS tg_ra WHERE false',
      { dv: ['pin', 'sl_dh'], macDinh: 'pin' }),
    nguonLuoi: () => require('../modules/quality/finishPhanIn').nguonSiSoFinish(),
    tuyChon: { dv: ['pin', 'sl_dh'], macDinh: 'pin' },
  },
};

// Dựng lại SQL của màn nạp lười (chỉ chuỗi; nguồn đổi — vd vừa có cột mới — thì lần sau dựng theo nguồn mới).
async function napManLuoi(maTrang) {
  const m = MAN[maTrang];
  if (!m || !m.nguonLuoi) return;
  const trong = await m.nguonLuoi();
  if (m.trongDaNap === trong) return;
  m.donVis = man(m.ten, m.quyen, trong, m.tuyChon).donVis;
  // ⚠ Bỏ bản đếm gọn `demGon` (đo prod 17/12/2026: Finish gọn 13 s · đủ cột 3,3 s, số y hệt — Postgres lập kế hoạch tệ khi
  //   GROUP BY thẳng trên câu đọc finish) ⇒ 4 ô đi đường đủ cột.
  Object.values(m.donVis).forEach((d) => { d.sqlDem = null; });
  m.trongDaNap = trong;
}

// ─── NGUỒN MỐC MỨC PHẦN IN CHO BÁO CÁO ──────────────────────────────────────
// Metric `CP_*_VAO_HOM_NAY` / `_ROI_HOM_NAY` / `SLDON_XN_*` và dataset `DS_PHAN_IN_VAO_TRAM` đếm
// theo PHẦN IN — nay DÙNG CHUNG đúng các nguồn `DV` ở trên nên Báo cáo và sĩ số màn KHÔNG THỂ lệch.
// ⚠ Khóa ở đây là **`tram.ma_tram`** (khớp hằng `CP_FLOW` của `bao-cao/metrics.js`), không phải mã trang.
// ⚠ `READY` dùng `DV.READY_QC` (mốc ra = `QC_XAC_NHAN`) — đó mới là "READY hoàn tất" theo nghĩa dòng chảy.
const CP_PHAN_IN = {
  // ⚠⚠ DÙNG `READY_DONG_CHAY`, KHÔNG dùng `READY_QC`: từ 18/08/2026 `READY_QC` mang nghĩa "hàng đợi
  //   của QC" (vào = kỹ thuật xong hết) — hợp cho MÀN, sai cho báo cáo dòng chảy. Xem chú thích ở `DV`.
  READY: gomTheoPin(DV.READY_DONG_CHAY),
  RELEASE_1: gomTheoPin(DV.RELEASE_1),
  TEST_RUN: gomTheoPin(DV.TEST_RUN),
  RELEASE_2: gomTheoPin(DV.RELEASE_2),
  SAN_XUAT: gomTheoPin(DV.SAN_XUAT),
  CHO_KHO: gomTheoPin(DV.CHO_KHO),
  KIEM: gomTheoPin(DV.KIEM),
  SUA: gomTheoPin(DV.SUA),
  OQC: gomTheoPin(DV.OQC),
  FINISH: gomTheoPin(DV.GIAO),
};

// SQL `(phan_in_id, tg_vao, tg_ra)` cho 1 trạm. Trạm lạ → null để bên gọi tự lùi về hành vi cũ.
const nguonPhanIn = (maTram) => CP_PHAN_IN[maTram] || null;

// ─── Bộ lọc NGÀY PHỤ (thu hẹp tập đang xét — KHÔNG đụng định nghĩa 4 số) ─────
// ⚠ Whitelist CỨNG: giá trị từ client chỉ dùng để TRA khóa, không bao giờ nội suy vào SQL.
const LOAI_NGAY = {
  NGAY_VAI_VE: { ten: 'Ngày nhận vải', col: 'q.ngay_vai_ve', kieu: 'date' },
  TG_LEN_MES: { ten: 'Ngày ERP lên MES', col: 'q.tg_len_mes', kieu: 'ts' },
  HAN_GIAO: { ten: 'Hạn giao hàng', col: 'q.han_giao_hang', kieu: 'date' },
  NGAY_KE_HOACH: { ten: 'Ngày KH sản xuất', col: 'q.ngay_ke_hoach', kieu: 'date' },
  NGAY_RELEASE: { ten: 'Ngày release', col: 'q.ngay_release', kieu: 'ts' },
  NGAY_TRA_VE: { ten: 'Ngày trả về', col: 'q.tg_tra_ve', kieu: 'ts' },
};

// 4 ô. `ton_dau`/`ton_cuoi` là ẢNH CHỤP tại một mốc; `nhan`/`lam_duoc` là SỰ KIỆN trong kỳ.
const O_SI_SO = {
  ton_dau: { ten: 'Tồn đầu kỳ', dk: 'q.tg_vao < $1 AND (q.tg_ra IS NULL OR q.tg_ra >= $1)' },
  nhan: { ten: 'Nhận trong kỳ', dk: 'q.tg_vao >= $1 AND q.tg_vao < $2' },
  lam_duoc: { ten: 'Làm được trong kỳ', dk: 'q.tg_ra IS NOT NULL AND q.tg_ra >= $1 AND q.tg_ra < $2' },
  ton_cuoi: { ten: 'Tồn cuối kỳ', dk: 'q.tg_vao < $2 AND (q.tg_ra IS NULL OR q.tg_ra >= $2)' },
};

// `DV` export thêm 15/09/2026 cho trang *Dashboard › Thời gian trạm* (`modules/thoigiantram`) — đo thời
// gian ở từng trạm bằng ĐÚNG các nguồn mốc vào/ra này, để 2 tính năng không thể lệch luật.
// ⚠ `NGUON_LENH`/`NGUON_TEM` nay trả thêm `dv.ma_dot_vai` (trang đó cần hiện đợt vải của từng lệnh/tem);
//   `gomTheo`/`manTheoDonVi` SELECT cột tường minh nên thêm cột KHÔNG ảnh hưởng sĩ số/báo cáo.
module.exports = { MAN, napManLuoi, LOAI_NGAY, O_SI_SO, VN, CP_PHAN_IN, nguonPhanIn, DV, MOC_VAO_TEM, OPEN_PIN_SQL, OPEN_PIN_BANG };
