'use strict';

const { query } = require('../../config/db');
const { chuyenTemSql, chotChuyenTemTx } = require('../../utils/temChuyen');
const env = require('../../config/env');
const { lenhPhanInMatch } = require('../../utils/search');
// Hiển thị theo PHƯƠNG ÁN IN — cấu hình động từng trang (mig 067), mặc định BẬT HẾT = không lọc.
const { dkTrang } = require('../../utils/phuongAnIn');
const { hanSxDangChay } = require('../../utils/slaTheoGio');
const SX_CANH_BAO_PHUT = 30; // cảnh báo trước hạn Lead time V.1 của lệnh đang chạy
const { mauTim } = require('../../utils/timKiem');
const { maToInTuToCsx } = require('../../utils/toIn');
// Gõ mã trên nhãn (`16…`/`17…`) phải tra ra tem gốc (`15…`) — xem `utils/temPrefix.js`.
const { timTem } = require('../../utils/temPrefix');
// Ghi vết lượt gọi API ERP (nguồn cho nút "Lịch sử" ở trang Cài đặt API).
const { ghiLog } = require('../../utils/erpApiLog');
const { thuCua } = require('../../utils/erpThuLai');
// Trạng thái báo ERP hủy phiếu in tem (nút "Hủy lại ERP" của admin ở Danh sách tem in — 26/11/2026).
const { HUY_ERP_LATERAL } = require('../../utils/erpChoHuy');
// Cấp mã IDMES (dãy dùng chung mọi chiều đẩy ERP) — nguồn luật ở `utils/idMes.js`.
const { capIdMes: capIdMesChung } = require('../../utils/idMes');
// Lệnh có phần in đang ở Giao nhận (trả về GN) ⇒ tạm rời danh sách Chờ chạy (06/10/2026, `utils/traVeGn.js`).
const { LENH_CHO_GN_SQL } = require('../../utils/traVeGn');
const { coCotThoInKh } = require('../../utils/thoInKeHoach');
// Mã LÔ của tem sản xuất (mig 114) — cấu trúc mã ở `utils/maLo.js`, cấp số ở `capMaLo` bên dưới.
const { khoaDemLo, dungMaLo, chuanNgayCa } = require('../../utils/maLo');
// Cấp mã tăng dần PSX/TEM — không cắt khi vượt số chữ số (sự cố LSX10000 → LSX1000 ngày 21/10/2026).
const { maKeTiepSql } = require('../../utils/maKeTiep');
const { khoaNgcLenhSql, khoaNgcSql } = require('../../utils/nhaGiaCong'); // đợt khác NGC không gộp (27/10/2026)
// Mốc tuyệt đối của giờ SX nhập ở ô In tem (ngày ca + giờ, ca đêm qua nửa đêm +1 ngày) — dùng chung Báo cáo sản xuất.
const { MOC_TEM } = require('./baoCaoSanXuat');
const { chuanMaChuyen, chuanMaChuyenSql } = require('../../utils/maChuyen');
const { loaiChuyenTinhCaSql } = require('../../utils/ca');
const { lenhInKiengSql } = require('../../utils/luongSanXuat');
const { laTemSuaSql } = require('../../utils/temCon');
const { docLocSoLuong, dkSoLuongSql } = require('../../utils/locSoLuong');
// Tem ĐÃ KHÓA (tự động sau 48 giờ / admin khóa tay từng tem) ⇒ khóa sửa / hủy / mở lại, trừ admin — luật ở `utils/khoaTem.js`.
const { temDaKhoaSql, khoaLucSql, khoaTaySql, khoaTayHdSql } = require('../../utils/khoaTem');

const PHAN_AGG = `(SELECT string_agg(DISTINCT pin.ma_phan, ', ')
    FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    WHERE lsd.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id))`;

// NHÀ GIA CÔNG (mig 072) ở mức LỆNH — gộp DISTINCT vì 1 lệnh có thể gộp nhiều đợt vải khác nhà.
// (Lệnh ép ủi in kiếng đọc theo lệnh IN gốc qua `lenh_lien_ket_id`, giống PHAN_AGG/PHAN_INFO_LATERAL.)
// MỌI MÃ QUÉT của lệnh (01/10/2026) — để ô tìm màn Xác nhận chạy khớp được theo mã vạch: mã TDTHĐH của
// TỪNG phần in (`phan_in.barcode`, ERP BarcodePTHDH — 1–1 với code phần, có thể là danh sách) + mã HSKT
// (BarcodeHKT — mức HỒ SƠ, 1 mã có thể phủ tới 6 code phần). `PHAN_INFO_LATERAL` chỉ mang mã của phần in
// ĐẠI DIỆN nên lệnh gom set sẽ hụt — phải gom riêng. Ngăn bằng dấu phẩy, FE tìm kiểu "chứa".
const MA_QUET_LENH = (lenhCol) => `(SELECT concat_ws(',', string_agg(DISTINCT pin_q.barcode, ','), string_agg(DISTINCT h_q.barcode_hskt, ','))
    FROM lenh_sx_dot_vai lsd_q JOIN dot_vai_ve dv_q ON dv_q.id = lsd_q.dot_vai_ve_id
    JOIN phan_in pin_q ON pin_q.id = dv_q.phan_in_id
    LEFT JOIN hskt_phan_in hp_q ON hp_q.phan_in_id = pin_q.id AND hp_q.dang_hoat_dong
    LEFT JOIN ho_so_ky_thuat h_q ON h_q.id = hp_q.hskt_id AND h_q.dang_hoat_dong
   WHERE lsd_q.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ${lenhCol}))`.replace(/\s+/g, ' ');
// CHỈ mã TDTHĐH (08/10/2026) — modal Chờ chạy + ô tìm bảng Đang chạy QUÉT để tích: mã phần in (1–1 code phần) ưu tiên trước mã HSKT
// (1 mã phủ nhiều code phần — đo prod 08/10: 143/612 mã HSKT của lệnh chờ chạy phủ >1 phần in) nên phải tách.
const MA_VACH_PIN_LENH = (lenhCol) => `(SELECT string_agg(DISTINCT pin_v.barcode, ',')
    FROM lenh_sx_dot_vai lsd_v JOIN dot_vai_ve dv_v ON dv_v.id = lsd_v.dot_vai_ve_id
    JOIN phan_in pin_v ON pin_v.id = dv_v.phan_in_id
   WHERE lsd_v.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ${lenhCol}))`.replace(/\s+/g, ' ');

const NGC_LENH = (lenhCol) => `(SELECT string_agg(DISTINCT dvg.nha_gia_cong, ', ')
    FROM lenh_sx_dot_vai lsg JOIN dot_vai_ve dvg ON dvg.id = lsg.dot_vai_ve_id
   WHERE lsg.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ${lenhCol}) AND dvg.nha_gia_cong IS NOT NULL)`
  .replace(/\s+/g, ' ');

// ─── PHÂN CÔNG RIÊNG CỦA 1 TEM (28/10/2026, người dùng: "Sửa tem ở Danh sách tem in cho sửa thông tin phân công") ──────
// Phân công thật nằm ở PHIẾU (`phieu_san_xuat` ca trưởng / chuyền trưởng / tổ in + `phan_cong_san_xuat.tho_in`), mà 1
// phiếu in qua nhiều ca (phân công đầu ca áp lại vào phiếu trước mỗi lần in) ⇒ sửa phiếu là đổi luôn người của các tem
// ca khác. Sửa ở tem ⇒ GHI ĐÈ RIÊNG tem đó: `audit_log ten_bang='tem_phan_cong'`, `id_ban_ghi` = tem GỐC, hành động
// `SUA_PHAN_CONG_TEM`, dòng MỚI NHẤT = giá trị (`gia_tri_moi {ca_truong_id, chuyen_truong, tho_in, to_in_id?}`). ⚠ 27/11/2026:
// lúc in tem ghi sẵn 1 dòng `CHOT_PHAN_CONG_LUC_IN` (ảnh chụp phân công phiếu lúc in — `chotPhanCongTemTx`) ⇒ tem in từ bản này
// luôn có dòng; tem cũ thiếu dòng (chưa chạy `database/scripts/chot_phan_cong_tem_luc_in_2711.sql`) ⇒ phân công của phiếu như cũ. Đọc ở nhãn tem (`getTemLabelData`) + ERP (`duLieuGhiInTem` — gửi lại phiếu in tem /
// kiểm phẩm / sửa đạt của tem). Tem 17 đọc phân công riêng của tem gốc. CHƯA áp: các báo cáo / Nhật ký in (theo phiếu).
// Cần alias `t` (tem) và `ps` (phiếu) trong câu.
const PCT_LATERAL = `LEFT JOIN LATERAL (SELECT a_pct.gia_tri_moi AS g, a_pct.hanh_dong AS hd FROM audit_log a_pct
    WHERE a_pct.ten_bang = 'tem_phan_cong' AND a_pct.id_ban_ghi = COALESCE(t.tem_goc_id, t.id)::text
    ORDER BY a_pct.thoi_gian DESC LIMIT 1) pct ON true`.replace(/\s+/g, ' ');
const PCT_CA_ID = "(CASE WHEN pct.g IS NOT NULL THEN NULLIF(pct.g->>'ca_truong_id', '')::uuid ELSE ps.ca_truong_id END)";
const PCT_CHUYEN_TRUONG = "(CASE WHEN pct.g IS NOT NULL THEN NULLIF(pct.g->>'chuyen_truong', '') ELSE ps.chuyen_truong END)";
const PCT_TO_ID = "(CASE WHEN pct.g ? 'to_in_id' THEN NULLIF(pct.g->>'to_in_id', '')::uuid ELSE ps.to_in_id END)";
const PCT_THO_IN = (ngan) => `(CASE WHEN pct.g IS NOT NULL THEN NULLIF(pct.g->>'tho_in', '')
    ELSE (SELECT string_agg(DISTINCT pc.tho_in, '${ngan}') FROM phan_cong_san_xuat pc
           WHERE pc.phieu_san_xuat_id = ps.id AND COALESCE(pc.tho_in,'') <> '') END)`.replace(/\s+/g, ' ');

// Thông tin phần in đại diện của 1 lệnh (mỗi đợt vải = 1 LSX → ánh xạ 1-1).
const PHAN_INFO_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, dh.bo_phan_bh,
           pin.id AS phan_in_id,
           pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.ma_phan, pin.so_luong_don_hang,
           pin.tinh_chat_in, pin.mau_in, pin.do_in, pin.luong_sx,
           dv.han_giao_hang, dv.so_luong_vai_ve, dv.nha_gia_cong
    FROM lenh_sx_dot_vai lsd
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    WHERE lsd.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id)
    ORDER BY pin.ma_phan, dv.ma_dot_vai
    LIMIT 1
  ) info ON true`;

// SLA trạm hiện tại của đợt vải (ton_tram) cho các màn theo tem — tô màu cảnh báo SLA.
const SLA_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT tt.tg_vao, tr.thoi_gian_quy_dinh_phut AS sla_phut, tr.canh_bao_truoc_phut
    FROM lenh_sx_dot_vai lsd JOIN ton_tram tt ON tt.dot_vai_ve_id = lsd.dot_vai_ve_id
    JOIN tram tr ON tr.id = tt.tram_id
    WHERE lsd.lenh_san_xuat_id = ls.id ORDER BY tt.tg_vao LIMIT 1
  ) sla ON true`;
const SLA_COLS = 'sla.tg_vao, sla.sla_phut, sla.canh_bao_truoc_phut,';

// ----- XÁC NHẬN CHẠY -----
// Loại chuyền KHÔNG hiện ở danh sách "Chờ chạy" (chốt nghiệp vụ 2026-08-03: màn Sản xuất chỉ điều hành
// chuyền MÁY; Bàn/Robot không xác nhận chạy trên MES). Cố ý loại trừ theo DANH SÁCH ĐEN chứ không lọc
// `ma_loai='MAY'`: lệnh ÉP ỦI của phần in in kiếng (giai_doan='EP_UI') nằm trên chuyền loại `EP` và
// PHẢI còn hiện, nếu whitelist theo MAY thì luồng in kiếng đứt giữa chừng.
// ⚠ CHỈ lọc danh sách CHỜ CHẠY — lệnh ĐANG CHẠY (monitorRunning) giữ nguyên để hàng lỡ chạy còn
// in nốt tem / bấm "Chạy hoàn tất".
// (ĐÃ GỠ 2026-08-04 theo yêu cầu "mở lại hết") Trước đây danh sách "Chờ chạy" ẩn lệnh trên chuyền
// loại BAN/ROBOT. Nay việc ẩn/hiện làm bằng cấu hình **Hệ thống > Hiển thị theo phương án in**
// (mig 067) — theo PHƯƠNG ÁN IN của phần in, không theo loại chuyền.

// Cột thêm cho Excel màn Xác nhận chạy (26/10/2026, người dùng: "thêm SLĐH, SL nhận, SL đã in, giờ kế hoạch, giờ thực
//   hiện"): SL nhận vải = Σ SL vải của MỌI đợt trong lệnh (lệnh gom nhiều đợt — `info.so_luong_vai_ve` chỉ là đợt đầu;
//   lệnh ép ủi in kiếng đọc đợt của lệnh liên kết) · giờ BĐ/KT kế hoạch của lệnh.
const SL_NHAN_VAI_LENH = `(SELECT COALESCE(SUM(x.sl), 0)::int FROM (SELECT DISTINCT dvx.id, dvx.so_luong_vai_ve AS sl
    FROM lenh_sx_dot_vai lsx JOIN dot_vai_ve dvx ON dvx.id = lsx.dot_vai_ve_id
   WHERE lsx.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id)) x)`;
const COT_THEM_XAC_NHAN_CHAY = `info.so_luong_don_hang, ${SL_NHAN_VAI_LENH} AS sl_nhan_vai, ls.tg_bd_kh, ls.tg_kt_kh`;
// ⚠ SỐ LƯỢNG / BỔ SUNG của lệnh (26/11/2026, người dùng: "Xác nhận chạy tách 2 dòng nếu là bổ sung và số lượng, đang gộp số lượng
//   vào nhau" — ca LSX13237: đợt SO_LUONG 1512 + đợt BO_SUNG 143 cộng thẳng vào lệnh đang chạy). `sl_release_bs` = phần SL
//   release thuộc đợt MÃ loại `BO_SUNG` (không so tên — cùng luật Danh sách release SX); phần số lượng = SL release − phần này.
//   `printed_bs` / `da_in_truoc_bs` = Σ SL bổ sung (công ty + khách — mig 135) CỦA TEM đã in ⇒ đã in phần SL = đã in − phần này.
//   FE (`utils/locLenhChay.js loaiSlBs`) gom dòng theo loại + tách lệnh lẫn cả 2 thành 2 dòng con.
const SL_RELEASE_BS_LENH = `(SELECT COALESCE(SUM(lsb.so_luong), 0)::int FROM lenh_sx_dot_vai lsb
    JOIN dot_vai_ve dvb ON dvb.id = lsb.dot_vai_ve_id
    JOIN loai_dot_vai ldb ON ldb.id = dvb.loai_dot_vai_id AND ldb.ma_loai = 'BO_SUNG'
   WHERE lsb.lenh_san_xuat_id = ls.id)`;
// `dk` = điều kiện lọc tem (bí danh `tb`). Thiếu cột mig 135 ⇒ 0.
const slInBsSql = (coBs, dk) => (coBs
  ? `(SELECT COALESCE(SUM(COALESCE(tb.sl_bo_sung_cty, 0) + COALESCE(tb.sl_bo_sung_khach, 0)), 0)::int FROM tem tb
       WHERE ${dk} AND tb.trang_thai <> 'HUY' AND tb.tem_goc_id IS NULL)`
  : '0');

// ─── CHẠY HOÀN TẤT TỪNG PHẦN — lệnh lẫn SỐ LƯỢNG + BỔ SUNG (02/12/2026) ─────────────────────────────────────────────
// Người dùng: "in bổ sung xong rồi mà không xác nhận hoàn tất được — tách ra cho chạy hoàn tất mà không bị ảnh hưởng bởi số
//   lượng hoặc bổ sung khác" (ca LSX11375 SL-2609-001-A02-F02-C05: đợt SO_LUONG 1.200 chưa in + đợt BO_SUNG 42 đã in, gộp lúc
//   Xác nhận chạy). Mỗi phần ('SL' | 'BS') hoàn tất RIÊNG: vết `audit_log` `lenh_san_xuat` · `HOAN_TAT_PHAN` / `MO_LAI_HOAN_TAT_PHAN`
//   (`gia_tri_moi.phan`). Phần ĐÃ hoàn tất ⟺ dòng MỚI NHẤT của phần đó là HOAN_TAT_PHAN và sau nó không có lượt Mở lại phiếu
//   (`MO_LAI_LENH_SX` của bất kỳ phiếu nào của lệnh — mở lại phiếu đã hoàn tất = chạy tiếp cả lệnh). Alias lệnh `ls`; ra text[].
const PHAN_HOAN_TAT_SQL = `(SELECT COALESCE(array_agg(x.phan ORDER BY x.phan), '{}'::text[]) FROM (
    SELECT DISTINCT ON (a.gia_tri_moi->>'phan') a.gia_tri_moi->>'phan' AS phan, a.hanh_dong, a.thoi_gian
      FROM audit_log a
     WHERE a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = ls.id::text
       AND a.hanh_dong IN ('HOAN_TAT_PHAN', 'MO_LAI_HOAN_TAT_PHAN')
     ORDER BY a.gia_tri_moi->>'phan', a.thoi_gian DESC) x
   WHERE x.hanh_dong = 'HOAN_TAT_PHAN'
     AND NOT EXISTS (SELECT 1 FROM phieu_san_xuat p9
                       JOIN audit_log m9 ON m9.ten_bang = 'phieu_san_xuat' AND m9.id_ban_ghi = p9.id::text AND m9.hanh_dong = 'MO_LAI_LENH_SX'
                      WHERE p9.lenh_san_xuat_id = ls.id AND m9.thoi_gian > x.thoi_gian))`;

// Số TỪNG PHẦN của 1 lệnh — MỌI phiếu chưa HỦY của lệnh (lệnh ngừng rồi chạy lại vẫn đủ số):
//   · release: SL release cả lệnh / phần BS = Σ đợt mã loại `BO_SUNG` (kẹp ≤ cả lệnh) / phần SL = phần còn lại.
//   · đã in: Σ SL tem chưa HỦY / phần BS = Σ SL bổ sung (công ty + khách) CỦA TEM (kẹp ≤ đã in) / phần SL = phần còn lại.
//   · vải hủy: `vai_huy` loại HUY (bỏ dòng gắn tem đã HỦY — như `getRun.printed_huy`), chia theo LOẠI ĐỢT của dòng; dòng không
//     gắn đợt ⇒ phần SL.
//   `la_mix` = 1 phần in, có cả 2 phần ⇒ hoàn tất từng phần được. `client` (tùy chọn) = đọc TRONG transaction.
async function soPhanSlBs(lenhId, client = null) {
  const [coBs, coTem] = await Promise.all([temCoCotBoSung(), vaiHuyCoCotTem()]);
  const PHIEU_LENH = "SELECT p.id FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ls.id AND p.trang_thai <> 'HUY'";
  const huy = (dk) => `GREATEST(0, (SELECT COALESCE(SUM(vh.so_luong), 0) FROM vai_huy vh
      LEFT JOIN dot_vai_ve dvh ON dvh.id = vh.dot_vai_ve_id LEFT JOIN loai_dot_vai ldh ON ldh.id = dvh.loai_dot_vai_id
      ${coTem ? 'LEFT JOIN tem tvh ON tvh.id = vh.tem_id' : ''}
     WHERE vh.lenh_san_xuat_id = ls.id AND COALESCE(vh.loai, 'HUY') = 'HUY'
       ${coTem ? "AND tvh.trang_thai IS DISTINCT FROM 'HUY'" : ''} AND ${dk}))::int`;
  const { rows } = await (client || { query }).query(
    `SELECT COALESCE(ls.so_luong_release, 0)::int AS release, ${SL_RELEASE_BS_LENH} AS release_bs,
            (SELECT count(DISTINCT dvp.phan_in_id) FROM lenh_sx_dot_vai lsp JOIN dot_vai_ve dvp ON dvp.id = lsp.dot_vai_ve_id
              WHERE lsp.lenh_san_xuat_id = ls.id)::int AS so_phan_in,
            (SELECT COALESCE(SUM(t.so_luong), 0) FROM tem t
              WHERE t.phieu_san_xuat_id IN (${PHIEU_LENH}) AND t.trang_thai <> 'HUY')::int AS da_in,
            ${slInBsSql(coBs, `tb.phieu_san_xuat_id IN (${PHIEU_LENH})`)} AS da_in_bs,
            ${huy("ldh.ma_loai = 'BO_SUNG'")} AS huy_bs,
            ${huy("ldh.ma_loai IS DISTINCT FROM 'BO_SUNG'")} AS huy_sl,
            ${PHAN_HOAN_TAT_SQL} AS hoan_tat
       FROM lenh_san_xuat ls WHERE ls.id = $1`.replace(/\s+/g, ' '),
    [lenhId]
  );
  const r = rows[0];
  if (!r) return null;
  const releaseBs = Math.min(r.release_bs, r.release);
  const daInBs = Math.min(r.da_in_bs, r.da_in);
  const hoanTat = Array.isArray(r.hoan_tat) ? r.hoan_tat : [];
  return {
    la_mix: r.so_phan_in <= 1 && releaseBs > 0 && releaseBs < r.release,
    hoan_tat: hoanTat,
    sl: { release: r.release - releaseBs, da_in: r.da_in - daInBs, huy: r.huy_sl, hoan_tat: hoanTat.includes('SL') },
    bs: { release: releaseBs, da_in: daInBs, huy: r.huy_bs, hoan_tat: hoanTat.includes('BS') },
  };
}

// Vết hoàn tất / mở lại 1 phần (`hanhDong` 'HOAN_TAT_PHAN' | 'MO_LAI_HOAN_TAT_PHAN') — `clock_timestamp()` để 2 lượt trong cùng
//   transaction không trùng mốc (dòng mới nhất thắng).
async function ghiVetPhanTx(client, lenhId, hanhDong, giaTri, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, $2, $3::jsonb, $4, clock_timestamp(), $4)`.replace(/\s+/g, ' '),
    [String(lenhId), hanhDong, JSON.stringify(giaTri), actorId]
  );
}

async function listProductionCandidates({ search = '', offset = 0, limit = 20 }) {
  const tim = mauTim(search);
  const dkPain = await dkTrang('SX_CHO_CHAY', 'lenh', 'ls.id');
  const coBs = await temCoCotBoSung();
  const FROM = `
    FROM lenh_san_xuat ls
    JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
    ${PHAN_INFO_LATERAL}
    WHERE ls.trang_thai = 'RELEASE_2'
      AND ${dkPain}
      AND NOT ${LENH_CHO_GN_SQL('COALESCE(ls.lenh_lien_ket_id, ls.id)')}
      AND ($1 = '' OR ls.ma_lenh_san_xuat ~* $1 OR ${lenhPhanInMatch('ls.id', '$1')})`;
  const dataSql = `
    SELECT ls.id, ls.ma_lenh_san_xuat, ls.so_luong_release, ls.chuyen_id, ls.ngay_ke_hoach, ls.giai_doan, info.luong_sx,
           (CASE WHEN info.luong_sx = 'KIENG_EP_IN' THEN ${lenhInKiengSql('ls')} END) AS in_kieng,
           cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen, lc.ten_loai AS ten_loai_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.phan_in_id,
           info.mau_vai, info.kich_vai, info.kich_phim, info.ma_phan,
           info.han_giao_hang, info.so_luong_vai_ve, ${COT_THEM_XAC_NHAN_CHAY},
           ${NGC_LENH('ls.id')} AS nha_gia_cong, ${khoaNgcLenhSql('ls.id')} AS ngc_khoa, ${MA_QUET_LENH('ls.id')} AS ma_quet, ${MA_VACH_PIN_LENH('ls.id')} AS ma_vach_pin,
           (SELECT count(*) FROM lenh_sx_dot_vai lsd WHERE lsd.lenh_san_xuat_id = ls.id)::int AS so_dot_vai,
           (SELECT count(DISTINCT dv.phan_in_id) FROM lenh_sx_dot_vai lsd2 JOIN dot_vai_ve dv ON dv.id = lsd2.dot_vai_ve_id WHERE lsd2.lenh_san_xuat_id = ls.id)::int AS so_phan_in,
           (SELECT COALESCE(SUM(t.so_luong),0)::int FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
              WHERE ps.lenh_san_xuat_id = ls.id AND t.trang_thai <> 'HUY') AS da_in_truoc,
           ${SL_RELEASE_BS_LENH} AS sl_release_bs,
           ${slInBsSql(coBs, 'tb.phieu_san_xuat_id IN (SELECT psb.id FROM phieu_san_xuat psb WHERE psb.lenh_san_xuat_id = ls.id)')} AS da_in_truoc_bs,
           (SELECT a.thoi_gian FROM audit_log a WHERE a.ten_bang = 'lenh_san_xuat'
              AND a.hanh_dong = 'NGUNG_LENH_CHAY' AND a.id_ban_ghi = ls.id::text
              ORDER BY a.thoi_gian DESC LIMIT 1) AS tg_ngung,
           ${PHAN_AGG} AS phan_list
    ${FROM}
    ORDER BY ls.ngay_ke_hoach NULLS LAST, ls.created_date
    LIMIT $2 OFFSET $3`;
  const countSql = `SELECT count(*)::int AS total ${FROM}`;
  const [data, count] = await Promise.all([
    query(dataSql, [tim, limit, offset]),
    query(countSql, [tim]),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

// Tổng số lượng đã in của 1 phiếu (cho luật tối đa 110% SL release). Bỏ tem đã HỦY.
// `client` (tùy chọn) = đọc TRONG transaction in tem (sau khi giữ khóa phiếu — xem `kiemTran110Tx` ở service).
async function getPrintedTotal(phieuId, client = null) {
  const { rows } = await (client || { query }).query(
    "SELECT COALESCE(SUM(so_luong),0)::int AS printed FROM tem WHERE phieu_san_xuat_id = $1 AND trang_thai <> 'HUY'",
    [phieuId]
  );
  return rows[0].printed;
}

// Như `getPrintedTotal` nhưng TÁCH tem "BTP trước" (29/10/2026 — trần in tem: tem BTP trước có trần riêng, xem
// `production.service kiemTranIn`). `thuong` = tem không tích BTP trước, `btp` = tem tích BTP trước.
async function getPrintedTach(phieuId, client = null) {
  const { rows } = await (client || { query }).query(
    `SELECT COALESCE(SUM(so_luong) FILTER (WHERE NOT COALESCE(btp_truoc, false)), 0)::int AS thuong,
            COALESCE(SUM(so_luong) FILTER (WHERE COALESCE(btp_truoc, false)), 0)::int AS btp
       FROM tem WHERE phieu_san_xuat_id = $1 AND trang_thai <> 'HUY'`.replace(/\s+/g, ' '),
    [phieuId]
  );
  return { thuong: rows[0].thuong, btp: rows[0].btp };
}

// Xe phơi mặc định (xe hoạt động đầu tiên) — dùng khi in tem tự đưa vào xe.
async function getDefaultXePhoi() {
  const { rows } = await query(
    'SELECT id, ma_xe_phoi FROM xe_phoi WHERE dang_hoat_dong = true ORDER BY ma_xe_phoi LIMIT 1'
  );
  return rows[0] || null;
}

async function nextMaPhieu() {
  // Chỉ tính mã chuẩn '^PSX<digits>$', ép số TRƯỚC khi MAX (cùng lý do như nextMaTem).
  const { rows } = await query(
    maKeTiepSql('phieu_san_xuat', 'ma_phieu_san_xuat', 'PSX', 4) // không cắt khi qua PSX9999 (sự cố LSX 21/10/2026)
  );
  return rows[0].ma;
}

// ⚠⚠ CHỐNG XÁC NHẬN CHẠY 2 LẦN (25/11/2026 — prod có 10 lệnh mang 2 phiếu DANG_CHAY: 2 yêu cầu "Xác nhận chạy" song song
//   (bấm / Enter 2 lần) cùng đọc lệnh RELEASE_2 NGOÀI transaction rồi cùng tạo phiếu; ca 25/11 10:41 LSX14045/46/47 ⇒ sidebar
//   thấy 2 "lệnh" cùng code phần, gộp báo "Chọn ít nhất 2 lệnh để gộp"). Khóa dòng LỆNH trong transaction rồi mới tạo phiếu:
//   yêu cầu thứ 2 chờ khóa, sau đó thấy phiếu đang chạy của yêu cầu 1 ⇒ 409 `DA_CHAY`. Dùng chung mọi đường tạo phiếu DANG_CHAY
//   (Xác nhận chạy · chạy đặc biệt) — lệnh hợp lệ để chạy (RELEASE_2 / RELEASE_1) không bao giờ đã có phiếu đang chạy.
//   ⚠ Kiểm phiếu ở CÂU RIÊNG sau câu khóa: READ COMMITTED — câu `FOR UPDATE` chờ khóa xong vẫn đọc bảng khác theo ảnh chụp
//   lúc câu BẮT ĐẦU (chưa thấy phiếu vừa commit); câu sau lấy ảnh chụp mới.
async function createPhieu(client, { lenhId, chuyenId, maPhieu }, actorId) {
  const { rows: [l] } = await client.query('SELECT ma_lenh_san_xuat FROM lenh_san_xuat WHERE id = $1 FOR UPDATE', [lenhId]);
  const { rows: [dc] } = await client.query(
    "SELECT EXISTS (SELECT 1 FROM phieu_san_xuat WHERE lenh_san_xuat_id = $1 AND trang_thai = 'DANG_CHAY') AS co", [lenhId]);
  if (l && dc.co) {
    const AppError = require('../../utils/AppError');
    throw new AppError(`Lệnh ${l.ma_lenh_san_xuat} vừa được xác nhận chạy (có thể bấm 2 lần) — tải lại màn hình`, { status: 409, errorCode: 'DA_CHAY' });
  }
  const { rows } = await client.query(
    `INSERT INTO phieu_san_xuat (lenh_san_xuat_id, chuyen_id, ma_phieu_san_xuat, trang_thai, tg_bd, created_by)
     VALUES ($1,$2,$3,'DANG_CHAY',CURRENT_TIMESTAMP,$4) RETURNING id`,
    [lenhId, chuyenId, maPhieu, actorId]
  );
  return rows[0].id;
}

// Sinh mã phiếu/tem TRONG transaction (thấy các bản INSERT của cùng client) — cho vòng lặp tạo nhiều lệnh.
async function nextMaPhieuTx(client) {
  const { rows } = await client.query(
    maKeTiepSql('phieu_san_xuat', 'ma_phieu_san_xuat', 'PSX', 4) // không cắt khi qua PSX9999 (sự cố LSX 21/10/2026)
  );
  return rows[0].ma;
}
// ⚠⚠ KHÔNG CÒN DÙNG từ 07/08/2026 — xem ghi chú ở `nextMaTem`. Mã tem lấy từ ERP, và phải lấy
// TRƯỚC khi mở transaction (gọi HTTP trong transaction sẽ giữ khóa bảng `tem` suốt thời gian chờ).
async function nextMaTemTx(client) {
  const { rows } = await client.query(
    maKeTiepSql('tem', 'ma_tem', 'TEM', 5)
  );
  return rows[0].ma;
}

// GIA CÔNG: phiếu SX tạo ở trạng thái HOÀN TẤT (không DANG_CHAY) — vì hàng gia công không in trong xưởng.
// ⚠ Bắt buộc HOAN_TAT: dotStageCase/flowRows ưu tiên phiếu DANG_CHAY → 'SAN_XUAT' TRƯỚC khi xét tem CHO_OQC.
async function createPhieuDone(client, { lenhId, chuyenId, maPhieu, soLuong }, actorId) {
  const { rows } = await client.query(
    `INSERT INTO phieu_san_xuat (lenh_san_xuat_id, chuyen_id, ma_phieu_san_xuat, trang_thai, tg_bd, tg_kt, so_luong_in, created_by)
     VALUES ($1,$2,$3,'HOAN_TAT',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,$4,$5) RETURNING id`,
    [lenhId, chuyenId, maPhieu, soLuong, actorId]
  );
  return rows[0].id;
}

// GIA CÔNG: tem tạo THẲNG ở CHO_OQC, seed sl_kcs_dat = SL (coi như đã KCS đạt) ⇒ con_oqc = SL > 0.
// KHÔNG dùng createTem (set 'IN') và KHÔNG dựa recomputeTemStage (bỏ qua tem 'IN'). Nguồn OQC = KCS.
//
// ⚠⚠ `dotVaiVeId` (mig 095) = ĐỢT VẢI của tem này ⇒ suy ra CODE PHẦN. Bắt buộc phải ghi thì màn
//   *Gia công* mới biết lượt nhận vừa rồi thuộc code phần nào, và mới trừ đúng phần còn lại của
//   RIÊNG code phần đó (yêu cầu 09/09/2026). Thiếu cột (chưa chạy mig 095) ⇒ bỏ qua, lùi về nhận ở
//   MỨC LỆNH y như trước.
// ⚠ DÒ CỘT chứ KHÔNG try/catch quanh INSERT: hàm này chạy TRONG transaction, lỗi 42703 làm ABORT cả
//   transaction nên câu "thử lại" sẽ chết tiếp với 25P02 (bẫy đã ghi ở mig 066).
let coCotTemDotVai = null;
async function temCoCotDotVai(client) {
  if (coCotTemDotVai) return true; // chỉ cache khi ĐÃ có ⇒ chạy migration xong nhận ngay, khỏi restart
  const { rows } = await client.query(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema='public' AND table_name='tem' AND column_name='dot_vai_ve_id'`.replace(/\s+/g, ' ')
  );
  coCotTemDotVai = rows[0].n === 1;
  return coCotTemDotVai;
}

// ⚠⚠ `soLuong` = SL **ĐẠT** (phần dùng được, đi tiếp OQC) · `slHuy` = SL **HỦY** (hàng hỏng nhà gia
//   công trả về, loại hẳn). `tem.so_luong` = ĐẠT + HỦY vì đó là lượng vải THỰC SỰ nhận về — nhờ vậy
//   `GIA_CONG_DA_CHUYEN` (Σ `so_luong`) trừ đúng phần còn phải nhận. Sổ cái khi đó:
//     con_kcs = (đạt+hủy) − (đạt + 0 + hủy) = 0   ⇒ KHÔNG lọt màn KCS (đúng: gia công không qua KCS)
//     con_oqc = (đạt + 0) − 0 − 0 = đạt           ⇒ CHỈ phần đạt đi OQC
//   ⇒ đặt `sl_kcs_huy` sai (vd nhét hủy vào `so_luong` mà quên cột hủy) là tem kẹt ở màn KCS.
// ⚠⚠ THÊM 02/10/2026 — `slLoiVai` (LỖI VẢI) và `slThieu` (THIẾU), KHÔNG cần migration, đi ĐÚNG quy ước sổ cái tem:
//   · Lỗi vải = vải nhận về nhưng không dùng được ⇒ cộng vào `so_luong` VÀ `sl_kcs_huy` (như hủy, không sang OQC).
//   · Thiếu  = nhà gia công trả THIẾU ⇒ cộng vào `so_luong` + `sl_chenh_lech = −thiếu` — y như "thiếu" ở KCS
//     (số thực có = so_luong + sl_chenh_lech). Nhờ vậy Σ `so_luong` (`GIA_CONG_DA_CHUYEN`, `giaCongPhanInRows`)
//     trừ cả phần thiếu khỏi "còn phải nhận" — code phần đóng được — mà không phải sửa công thức nào.
//     con_kcs = (đạt+hủy+lv+thiếu − thiếu) − (đạt + hủy+lv) = 0 · con_oqc = đạt.
//   Số tách riêng của từng lượt (hủy / lỗi vải / thiếu / SL 1 bó) nằm ở audit `GIA_CONG_CHUYEN_OQC`.
async function createTemGiaCongOqc(client, {
  phieuId, maTem, soLuong, slHuy = 0, slLoiVai = 0, slThieu = 0, dotVaiVeId = null,
}, actorId) {
  const coCot = await temCoCotDotVai(client);
  const nguyen = (v) => Math.max(0, Math.trunc(Number(v) || 0));
  const huy = nguyen(slHuy) + nguyen(slLoiVai);
  const thieu = nguyen(slThieu);
  const tong = (Number(soLuong) || 0) + huy + thieu;
  const { rows } = coCot
    ? await client.query(
      `INSERT INTO tem (phieu_san_xuat_id, ma_tem, so_luong, trang_thai, sl_kcs_dat, sl_kcs_huy, sl_chenh_lech, dot_vai_ve_id, created_by)
       VALUES ($1,$2,$3,'CHO_OQC',$4,$5,$6,$7,$8) RETURNING id`,
      [phieuId, maTem, tong, soLuong, huy, -thieu, dotVaiVeId, actorId]
    )
    : await client.query(
      `INSERT INTO tem (phieu_san_xuat_id, ma_tem, so_luong, trang_thai, sl_kcs_dat, sl_kcs_huy, sl_chenh_lech, created_by)
       VALUES ($1,$2,$3,'CHO_OQC',$4,$5,$6,$7) RETURNING id`,
      [phieuId, maTem, tong, soLuong, huy, -thieu, actorId]
    );
  await chotChuyenTemTx(client, rows[0].id); // chuyền lúc nhận hàng gia công (23/11/2026)
  return rows[0].id;
}

async function setLenhChuyen(client, lenhId, chuyenId, actorId) {
  await client.query(
    'UPDATE lenh_san_xuat SET chuyen_id=$2, updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1',
    [lenhId, chuyenId, actorId]
  );
}

// ĐỔI CHUYỀN của lượt chạy: phiếu đang chạy được chuyển sang chuyền khác (máy hỏng, dồn tải…).
// Đổi cả `phieu_san_xuat.chuyen_id` (chuyền THỰC TẾ đang in) lẫn `lenh_san_xuat.chuyen_id` (để mọi màn
// theo lệnh — Theo dõi chuyền, Excel, dashboard — cùng thấy chuyền mới, không lệch nhau).
async function setPhieuChuyen(client, phieuId, chuyenId, actorId) {
  await client.query(
    'UPDATE phieu_san_xuat SET chuyen_id=$2, updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1',
    [phieuId, chuyenId, actorId]
  );
}

// Chuyền đích có tồn tại & còn hoạt động không (chặn gán vào chuyền đã ngừng).
async function getChuyenById(chuyenId) {
  const { rows } = await query(
    `SELECT cs.id, cs.ma_chuyen, cs.ten_chuyen, cs.dang_hoat_dong, lc.ma_loai AS ma_loai_chuyen
       FROM chuyen_san_xuat cs LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id WHERE cs.id = $1`,
    [chuyenId]
  );
  return rows[0] || null;
}

// Audit đổi chuyền — ghi ở mức PHIẾU, lưu cả chuyền cũ → mới để tra ngược được.
async function logDoiChuyen(phieuId, payload, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('phieu_san_xuat', $1, 'DOI_CHUYEN', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(phieuId), JSON.stringify(payload), actorId]
  );
}

async function setLenhTrangThai(client, lenhId, trangThai, actorId) {
  await client.query(
    'UPDATE lenh_san_xuat SET trang_thai=$2, updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1',
    [lenhId, trangThai, actorId]
  );
}

// `tho_in_kh` (mig 111) = thợ in KẾ HOẠCH chọn lúc Release 1 — RunPanel điền sẵn vào khối Phân công khi chưa
//   phân công (chưa chạy migration ⇒ NULL).
// ⚠⚠ 27/10/2026 (người dùng chốt: "kế hoạch ghi nhận theo thông tin kế hoạch, sản xuất ghi nhận thực tế — chuyền lúc kế
//   hoạch với chuyền lúc sản xuất là 2 trường khác nhau"): `chuyen_id` / `ma_chuyen` / `ten_chuyen` ở đây = CHUYỀN THỰC TẾ
//   (phiếu đang chạy; chưa chạy ⇒ chuyền kế hoạch) — mọi thao tác Sản xuất (RunPanel, phân công đầu ca theo chuyền, đổi
//   chuyền…) đọc nó. Chuyền KẾ HOẠCH giữ nguyên ở `lenh_san_xuat.chuyen_id`, trả kèm `chuyen_kh_id` / `ma_chuyen_kh` /
//   `ten_chuyen_kh`. Sản xuất KHÔNG còn ghi đè `lenh_san_xuat.chuyen_id`.
async function getLenhBasic(lenhId) {
  const colTho = (await coCotThoInKh()) ? 'ls.tho_in_kh' : 'NULL::text AS tho_in_kh';
  const { rows } = await query(
    `SELECT ls.id, ls.ma_lenh_san_xuat, ls.so_luong_release, ls.trang_thai, COALESCE(ps.chuyen_id, ls.chuyen_id) AS chuyen_id, ${colTho},
            cs.ma_chuyen, cs.ten_chuyen, ls.chuyen_id AS chuyen_kh_id, ck.ma_chuyen AS ma_chuyen_kh, ck.ten_chuyen AS ten_chuyen_kh,
            ${PHAN_AGG} AS phan_list,
            (CASE WHEN ls.giai_doan = 'EP_UI' THEN 'EP_UI' ELSE 'IN' END) AS giai_doan, ls.la_cong_doan_dau,
            ${lenhInKiengSql('ls')} AS in_kieng,
            (SELECT pl.luong_sx FROM lenh_sx_dot_vai ll JOIN dot_vai_ve dl ON dl.id = ll.dot_vai_ve_id
               JOIN phan_in pl ON pl.id = dl.phan_in_id
              WHERE ll.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id) ORDER BY pl.ma_phan LIMIT 1) AS luong_sx
     FROM lenh_san_xuat ls
     LEFT JOIN LATERAL (SELECT p.chuyen_id FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ls.id AND p.trang_thai = 'DANG_CHAY'
                         ORDER BY p.created_date DESC LIMIT 1) ps ON true
     LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, ls.chuyen_id)
     LEFT JOIN chuyen_san_xuat ck ON ck.id = ls.chuyen_id
     WHERE ls.id = $1`.replace(/\s+/g, ' '),
    [lenhId]
  );
  return rows[0] || null;
}

// LỆNH CÔNG ĐOẠN CÒN LẠI của cùng phần in (phần in 2 công đoạn: in kiếng / in + ép, mig 126) — sidebar Sản xuất hiện để
//   người in thấy rõ mình đang ở công đoạn nào và lệnh kia đang ở đâu (bấm nhầm lệnh ép khi định in kiếng). Chỉ lệnh sống.
async function lenhCongDoanKhac(lenhId, giaiDoan) {
  const gdKhac = giaiDoan === 'EP_UI' ? 'IN' : 'EP_UI';
  const { rows } = await query(
    `SELECT ls2.id, ls2.ma_lenh_san_xuat, ls2.trang_thai, ls2.so_luong_release, ls2.la_cong_doan_dau,
            (CASE WHEN ls2.giai_doan = 'EP_UI' THEN 'EP_UI' ELSE 'IN' END) AS giai_doan,
            COALESCE(ps.chuyen_id, ls2.chuyen_id) AS chuyen_id, cs.ma_chuyen, cs.ten_chuyen, (ps.id IS NOT NULL) AS dang_chay
       FROM lenh_san_xuat ls2
       LEFT JOIN LATERAL (SELECT p.id, p.chuyen_id FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ls2.id AND p.trang_thai = 'DANG_CHAY'
                           ORDER BY p.created_date DESC LIMIT 1) ps ON true
       LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, ls2.chuyen_id)
      WHERE ls2.id <> $1 AND ls2.trang_thai <> 'HUY'
        AND (CASE WHEN ls2.giai_doan = 'EP_UI' THEN 'EP_UI' ELSE 'IN' END) = $2
        AND EXISTS (SELECT 1 FROM lenh_sx_dot_vai a JOIN dot_vai_ve da ON da.id = a.dot_vai_ve_id
                     JOIN dot_vai_ve db ON db.phan_in_id = da.phan_in_id
                     JOIN lenh_sx_dot_vai b ON b.dot_vai_ve_id = db.id AND b.lenh_san_xuat_id = ls2.id
                    WHERE a.lenh_san_xuat_id = $1)
      ORDER BY (ps.id IS NOT NULL) DESC, ls2.created_date DESC LIMIT 5`.replace(/\s+/g, ' '),
    [lenhId, gdKhac]
  );
  return rows;
}

// Danh sách đợt vải / phần in của 1 lệnh. Dùng cho: ô chọn "vải hủy/thiếu theo phần in",
// modal IN TEM theo gom set và modal PHÂN CÔNG (mỗi phần in 1 dòng: khách hàng → loại đợt vải).
// `sl_vao_sx` = SL vải của đợt đó đưa vào đợt SX (lenh_sx_dot_vai.so_luong) → trần in tem TỪNG đợt.
async function getLenhDotVaiList(lenhId) {
  const { rows } = await query(
    `SELECT dv.id AS dot_vai_ve_id, dv.ma_dot_vai, dv.so_luong_vai_ve, dv.han_giao_hang,
            COALESCE(lsd.so_luong, dv.so_luong_vai_ve)::int AS sl_vao_sx,
            pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim,
            pin.tinh_chat_in, pin.so_luong_don_hang,
            kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, ldv.ten_loai AS ten_loai_dot_vai,
            ldv.ma_loai AS ma_loai_dot_vai, dv.nha_gia_cong, ${khoaNgcSql('dv.nha_gia_cong')} AS ngc_khoa
     FROM lenh_sx_dot_vai lsd
     JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
     JOIN phan_in pin ON pin.id = dv.phan_in_id
     JOIN ma_hang mh ON mh.id = pin.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
     WHERE lsd.lenh_san_xuat_id = $1
     ORDER BY pin.ma_phan, dv.ma_dot_vai`.replace(/\s+/g, ' '),
    [lenhId]
  );
  return rows;
}

// Danh sách phần in của NHIỀU lệnh trong 1 lượt (cho màn Xác nhận chạy tách dòng theo phần in khi
// lệnh là GOM SET). Gộp 1 query thay vì gọi `getLenhDotVaiList` cho từng lệnh (N+1 → IPS reset).
async function phanInRowsByLenh(lenhIds = []) {
  if (!lenhIds.length) return [];
  const { rows } = await query(
    `SELECT lsd.lenh_san_xuat_id, dv.id AS dot_vai_ve_id, dv.ma_dot_vai, dv.han_giao_hang,
            COALESCE(lsd.so_luong, dv.so_luong_vai_ve)::int AS sl_vao_sx,
            pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim,
            kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang
     FROM lenh_sx_dot_vai lsd
     JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
     JOIN phan_in pin ON pin.id = dv.phan_in_id
     JOIN ma_hang mh ON mh.id = pin.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE lsd.lenh_san_xuat_id = ANY($1::uuid[])
     ORDER BY pin.ma_phan, dv.ma_dot_vai`.replace(/\s+/g, ' '),
    [lenhIds]
  );
  return rows;
}

// VẢI HỦY / THIẾU GẮN THEO TEM (mig 118, 21/10/2026 — `vai_huy.tem_id`). Dò cột; nhớ "đã có" mãi, "chưa có" dò lại.
let _vaiCoCotTem = false;
async function vaiHuyCoCotTem() {
  if (_vaiCoCotTem) return true;
  try {
    const { rows } = await query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='vai_huy' AND column_name='tem_id' LIMIT 1`.replace(/\s+/g, ' ')
    );
    _vaiCoCotTem = rows.length > 0;
  } catch { _vaiCoCotTem = false; }
  return _vaiCoCotTem;
}

// VẢI HỦY / THIẾU CỦA TEM (21/10/2026) — mảnh SQL (alias tem `t`), dùng chung Danh sách tem in + Nhật ký in (26/10/2026):
//   có dòng sổ gắn tem (mig 118) ⇒ cộng sổ; không có (tem in trước mig 118 / chưa chạy mig) ⇒ số đã gửi ERP cùng tem
//   (`Soluongloi` / `SOLUONGTHIEU` lượt "Báo ERP mỗi lần in tem" — thành công trước, không có thì lượt lỗi). Không lượt
//   nào ⇒ 0. `ERP_VAI_LATERAL` (alias `erpv`, cột `gui` · `id_mes`) phải JOIN vào câu dùng `soVai`.
async function vaiTemSql() {
  const coVaiTem = await vaiHuyCoCotTem();
  const soVai = (loai, khoaErp) => `CASE WHEN ${coVaiTem ? 'EXISTS (SELECT 1 FROM vai_huy vx WHERE vx.tem_id = t.id)' : 'false'}
      THEN ${coVaiTem ? `(SELECT COALESCE(SUM(vx.so_luong),0) FROM vai_huy vx WHERE vx.tem_id = t.id AND COALESCE(vx.loai,'HUY') = '${loai}')` : '0'}
      ELSE COALESCE(NULLIF(erpv.gui->>'${khoaErp}','')::numeric, 0) END::int`;
  const ERP_VAI_LATERAL = `LEFT JOIN LATERAL (SELECT a.gia_tri_moi->'gui' AS gui, a.gia_tri_moi->>'id_mes' AS id_mes,
      (a.hanh_dong = 'ERP_GHI_IN_TEM') AS erp_ok FROM audit_log a
      WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = t.id::text AND a.hanh_dong IN ('ERP_GHI_IN_TEM', 'ERP_GHI_IN_TEM_LOI')
      ORDER BY (a.hanh_dong = 'ERP_GHI_IN_TEM') DESC, a.thoi_gian DESC LIMIT 1) erpv ON true`;
  return { soVai, ERP_VAI_LATERAL };
}

// SỐ VẢI HỦY / THIẾU "CHỜ GẮN TEM" CỦA 1 PHIẾU (21/10/2026, người dùng chốt): ô Vải hủy / thiếu ở sidebar 1 lệnh LƯU
//   1 giá trị (lưu lại = thay), tới lượt in tem kế tiếp thì gắn vào tem đó rồi XÓA. Nhớ ở `audit_log`
//   (`ten_bang='vai_cho_tem'`, `id_ban_ghi` = phiếu, dòng MỚI NHẤT = giá trị đang chờ) — cùng khuôn `docDauCa`.
//   `gia_tri_moi` = { huy, thieu, dot_vai_ve_id, ly_do_huy, ly_do_thieu, gan_tem_id? (lúc bị gắn/bỏ), bo_qua? }.
//   `client` (tùy chọn) = đọc/ghi TRONG transaction in tem (khóa `pg_advisory_xact_lock` ở service).
async function docVaiChoTem(phieuId, client = null) {
  const q = client ? client.query.bind(client) : query;
  const { rows } = await q(
    `SELECT a.gia_tri_moi AS v, a.thoi_gian, nd.ho_ten AS nguoi FROM audit_log a
       LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
      WHERE a.ten_bang = 'vai_cho_tem' AND a.id_ban_ghi = $1 AND a.hanh_dong = 'VAI_CHO_TEM'
      ORDER BY a.thoi_gian DESC, a.id DESC LIMIT 1`.replace(/\s+/g, ' '),
    [String(phieuId)]
  );
  if (!rows[0]) return null;
  const v = rows[0].v || {};
  return {
    huy: Number(v.huy) || 0, thieu: Number(v.thieu) || 0, dot_vai_ve_id: v.dot_vai_ve_id || null,
    ly_do_huy: v.ly_do_huy || null, ly_do_thieu: v.ly_do_thieu || null, nguoi: rows[0].nguoi, tg: rows[0].thoi_gian,
  };
}
async function ghiVaiChoTem(phieuId, v, actorId, client = null) {
  const q = client ? client.query.bind(client) : query;
  await q(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('vai_cho_tem', $1, 'VAI_CHO_TEM', $2::jsonb, $3, clock_timestamp(), $3)`.replace(/\s+/g, ' '),
    [String(phieuId), JSON.stringify(v), actorId || null]
  );
}

// Vải hủy / thiếu ĐANG GẮN 1 tem (mig 118) — Σ theo loại (sổ có dòng điều chỉnh âm). Chưa có cột ⇒ null.
async function vaiCuaTem(temId) {
  if (!(await vaiHuyCoCotTem())) return null;
  const { rows } = await query(
    `SELECT COALESCE(SUM(so_luong) FILTER (WHERE COALESCE(loai,'HUY') = 'HUY'), 0)::int AS huy,
            COALESCE(SUM(so_luong) FILTER (WHERE loai = 'THIEU'), 0)::int AS thieu,
            (array_agg(dot_vai_ve_id ORDER BY created_date DESC))[1] AS dot_vai_ve_id,
            count(*)::int AS so_dong
       FROM vai_huy WHERE tem_id = $1`.replace(/\s+/g, ' '),
    [temId]
  );
  return rows[0] || { huy: 0, thieu: 0, dot_vai_ve_id: null, so_dong: 0 };
}

// Số hủy / thiếu đã gửi ERP ở lượt ghi-in-tem gần nhất của tem — dùng cho tem CHƯA có dòng vải gắn tem
// (in trước mig 118: số nằm ở sổ đợt, không biết thuộc tem nào). Không có lượt gửi ⇒ null.
async function vaiErpCuaTem(temId) {
  const { rows } = await query(
    `SELECT COALESCE(NULLIF(a.gia_tri_moi->'gui'->>'Soluongloi','')::numeric, 0)::int AS huy,
            COALESCE(NULLIF(a.gia_tri_moi->'gui'->>'SOLUONGTHIEU','')::numeric, 0)::int AS thieu
       FROM audit_log a WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = $1 AND a.hanh_dong IN ('ERP_GHI_IN_TEM', 'ERP_GHI_IN_TEM_LOI')
      ORDER BY (a.hanh_dong = 'ERP_GHI_IN_TEM') DESC, a.thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '),
    [String(temId)]
  );
  return rows[0] || null;
}

// Vết "nhập / sửa vải hủy – thiếu ở tem" (21/10/2026) — số cũ / mới + lý do.
async function logSuaVaiTem(temId, v, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem', $1, 'SUA_VAI_THEO_TEM', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`.replace(/\s+/g, ' '),
    [String(temId), JSON.stringify(v.cu || {}), JSON.stringify(v.moi || {}), actorId || null]
  );
}

// Ghi 1 lần vải hủy / vải thiếu (cùng sổ `vai_huy`, phân biệt bằng cột `loai` — mig 063).
// Best-effort: bảng/cột chưa có (migration 039/063 chưa chạy) → ném lỗi để service báo.
// `temId` (mig 118) = tem đi kèm; chưa có cột ⇒ ghi như cũ (không gắn tem).
async function insertVaiHuy({ phieuId, lenhId, dotVaiId, phanInId, soLuong, lyDo, loai, temId = null }, actorId) {
  const isThieu = loai === 'THIEU';
  const base = [phieuId || null, lenhId || null, dotVaiId || null, phanInId || null, soLuong, lyDo || null];
  try {
    const coTem = !!temId && (await vaiHuyCoCotTem());
    const { rows } = await query(
      `INSERT INTO vai_huy (phieu_san_xuat_id, lenh_san_xuat_id, dot_vai_ve_id, phan_in_id, so_luong, ly_do, loai, created_by${coTem ? ', tem_id' : ''})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8${coTem ? ',$9' : ''}) RETURNING id`,
      [...base, isThieu ? 'THIEU' : 'HUY', actorId, ...(coTem ? [temId] : [])]
    );
    return rows[0].id;
  } catch (e) {
    // mig 063 chưa chạy (chưa có cột `loai`): VẪN ghi được vải hủy như trước để không phá tính năng cũ;
    // riêng vải THIẾU thì không thể phân biệt → báo rõ để người vận hành chạy migration.
    if (isThieu) throw e;
    const { rows } = await query(
      `INSERT INTO vai_huy (phieu_san_xuat_id, lenh_san_xuat_id, dot_vai_ve_id, phan_in_id, so_luong, ly_do, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [...base, actorId]
    );
    return rows[0].id;
  }
}

// Lịch sử vải hủy + vải thiếu của 1 lệnh (best-effort: bảng chưa có → trả []).
// Cột `loai` do mig 063 thêm → nếu chưa chạy, fallback query không có cột đó (mọi dòng coi là HUY).
async function listVaiHuyByLenh(lenhId) {
  // mig 118: kèm mã tem đi kèm lần ghi (`ma_tem` NULL = ghi trước mig 118 / không gắn tem).
  const coTem = await vaiHuyCoCotTem();
  const SEL = (loaiCol) => `
      SELECT vh.id, vh.so_luong, vh.ly_do, vh.created_date, ${loaiCol} AS loai,
             pin.ma_phan, pin.mau_vai, dv.ma_dot_vai, nd.ho_ten AS nguoi,
             ${coTem ? 'tv.ma_tem, tv.trang_thai AS tt_tem' : 'NULL::text AS ma_tem, NULL::text AS tt_tem'}
       FROM vai_huy vh
       LEFT JOIN phan_in pin ON pin.id = vh.phan_in_id
       LEFT JOIN dot_vai_ve dv ON dv.id = vh.dot_vai_ve_id
       LEFT JOIN nguoi_dung nd ON nd.id = vh.created_by
       ${coTem ? 'LEFT JOIN tem tv ON tv.id = vh.tem_id' : ''}
       WHERE vh.lenh_san_xuat_id = $1
       ORDER BY vh.created_date DESC`.replace(/\s+/g, ' ');
  try {
    const { rows } = await query(SEL('vh.loai'), [lenhId]);
    return rows;
  } catch (e) {
    try {
      const { rows } = await query(SEL("'HUY'"), [lenhId]); // mig 063 chưa chạy
      return rows;
    } catch (e2) {
      return []; // mig 039 chưa chạy
    }
  }
}

// ----- PHÂN CÔNG SẢN XUẤT (mig 063) -----
// Mức PHIẾU: ca trưởng (tài khoản) + chuyền trưởng (chữ). Mức ĐỢT VẢI: thợ in.
// ⚠ `to_in_id` (mig 084) chỉ ghi khi ĐÃ có cột — dò trước, KHÔNG try/catch: hàm này chạy trong
//   transaction của `savePhanCong` nên lỗi 42703 abort cả transaction (xem `phieuCoCotToIn`).
async function setPhieuTruong(client, phieuId, { caTruongId, chuyenTruong, toInId }, actorId) {
  const themTo = (toInId !== undefined) && (await phieuCoCotToIn());
  await client.query(
    `UPDATE phieu_san_xuat SET ca_truong_id=$2, chuyen_truong=$3${themTo ? ', to_in_id=$5' : ''},
       updated_by=$4, updated_date=CURRENT_TIMESTAMP
     WHERE id=$1`,
    themTo
      ? [phieuId, caTruongId || null, chuyenTruong || null, actorId, toInId || null]
      : [phieuId, caTruongId || null, chuyenTruong || null, actorId]
  );
}

async function upsertPhanCong(client, { phieuId, dotVaiId, phanInId, thoIn }, actorId) {
  await client.query(
    `INSERT INTO phan_cong_san_xuat (phieu_san_xuat_id, dot_vai_ve_id, phan_in_id, tho_in, created_by)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (phieu_san_xuat_id, dot_vai_ve_id)
     DO UPDATE SET tho_in = EXCLUDED.tho_in, phan_in_id = EXCLUDED.phan_in_id,
                   updated_by = EXCLUDED.created_by, updated_date = CURRENT_TIMESTAMP`,
    [phieuId, dotVaiId || null, phanInId || null, (thoIn || '').trim() || null, actorId]
  );
}

// Phân công hiện tại của 1 phiếu (best-effort: mig 063 chưa chạy → trả rỗng).
async function getPhanCongByPhieu(phieuId) {
  try {
    const [head, items] = await Promise.all([
      // ⚠ Cột `to_in_id` (mig 084) chỉ SELECT khi đã có — thiếu migration thì khối Phân công vẫn
      //   chạy y như cũ, chỉ không hiện ô Tổ in.
      phieuCoCotToIn().then((coTo) => query(
        `SELECT ps.ca_truong_id, nd.ho_ten AS ca_truong_ten, ps.chuyen_truong
                ${coTo ? ', ps.to_in_id, ti.ma_to, ti.ten_to' : ''}
         FROM phieu_san_xuat ps LEFT JOIN nguoi_dung nd ON nd.id = ps.ca_truong_id
         ${coTo ? 'LEFT JOIN to_in ti ON ti.id = ps.to_in_id' : ''}
         WHERE ps.id = $1`.replace(/\s+/g, ' '),
        [phieuId]
      )),
      query(
        'SELECT dot_vai_ve_id, phan_in_id, tho_in FROM phan_cong_san_xuat WHERE phieu_san_xuat_id = $1',
        [phieuId]
      ),
    ]);
    // `tho_in` mức PHIẾU: từ 2026-08-05 màn Sản xuất nhập 1 ô "danh sách thợ in trên chuyền" và BE ghi
    // CÙNG chuỗi cho mọi đợt vải ⇒ lấy giá trị đầu tiên khác rỗng. (Dữ liệu cũ phân công lẻ từng phần in
    // thì `items` vẫn còn đủ để tra.)
    const thoIn = (items.rows.find((r) => (r.tho_in || '').trim()) || {}).tho_in || null;
    return { ...(head.rows[0] || {}), tho_in: thoIn, items: items.rows };
  } catch (e) {
    return { items: [] };
  }
}

// `chuyen_id` / `ma_chuyen` / `ten_chuyen` (24/11/2026) = chuyền THỰC TẾ của chính phiếu — panel Sản xuất của phiếu đã
//   Hoàn tất hiện đúng chuyền đã chạy (trước lùi về chuyền kế hoạch của lệnh vì `getLenhBasic` chỉ xét phiếu DANG_CHAY).
// ⚠ 25/11/2026: ưu tiên phiếu KHÔNG HỦY, rồi phiếu ĐANG CHẠY, rồi mới nhất. Trước đây lấy phiếu mới nhất bất kể trạng thái ⇒
//   lệnh có phiếu HỦY tạo sau phiếu đang chạy (dọn phiếu trùng do Xác nhận chạy 2 lần — ca LSX14045/46/47) mở panel Sản xuất
//   ra phiếu HỦY ("Đã hoàn tất", không in được). Lệnh chỉ còn phiếu HỦY ⇒ vẫn trả phiếu HỦY mới nhất như cũ.
async function getActivePhieu(lenhId) {
  const { rows } = await query(
    `SELECT p.id, p.ma_phieu_san_xuat, p.trang_thai, p.so_luong_in, p.tg_bd, p.tg_kt,
            p.chuyen_id, cs.ma_chuyen, cs.ten_chuyen
       FROM phieu_san_xuat p LEFT JOIN chuyen_san_xuat cs ON cs.id = p.chuyen_id
      WHERE p.lenh_san_xuat_id = $1
      ORDER BY (p.trang_thai = 'HUY'), (p.trang_thai = 'DANG_CHAY') DESC, p.created_date DESC LIMIT 1`.replace(/\s+/g, ' '),
    [lenhId]
  );
  return rows[0] || null;
}

async function getPhieuById(phieuId) {
  const { rows } = await query('SELECT id, lenh_san_xuat_id, trang_thai, chuyen_id FROM phieu_san_xuat WHERE id=$1', [phieuId]);
  return rows[0] || null;
}

async function getTemsByPhieu(phieuId) {
  // SL bổ sung của tem (mig 135) — sidebar Sản xuất tách "đã in" phần số lượng / bổ sung của lệnh lẫn cả hai (26/11/2026).
  const colBs = (await temCoCotBoSung()) ? 't.sl_bo_sung_cty, t.sl_bo_sung_khach' : 'NULL::int AS sl_bo_sung_cty, NULL::int AS sl_bo_sung_khach';
  const { rows } = await query(
    `SELECT t.id, t.ma_tem, t.so_luong, t.trang_thai, t.created_date, COALESCE(t.btp_truoc, false) AS btp_truoc, ${colBs},
            (SELECT COALESCE(MAX(lt.so_lan_in),1) FROM log_tem lt WHERE lt.tem_id = t.id)::int AS so_lan_in,
            (COALESCE(t.sl_kcs_dat,0) + COALESCE(t.sl_kcs_sua,0) + COALESCE(t.sl_kcs_huy,0)
              + COALESCE(t.sl_oqc_dat,0) + COALESCE(t.sl_da_giao,0)) > 0 AS da_kiem,
            COALESCE(${MO_LAI_DUOC_SQL}, false) AS mo_lai_duoc, ${temDaKhoaSql('t')} AS da_khoa
     FROM tem t
     JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     ${SU_KIEN_CUOI_LATERAL}
     WHERE t.phieu_san_xuat_id=$1 ORDER BY t.created_date`.replace(/\s+/g, ' '),
    [phieuId]
  );
  return rows;
}

// Ngữ cảnh tem (để in lại + reload đúng lệnh).
async function getTemContext(temId) {
  const { rows } = await query(
    `SELECT t.id, t.ma_tem, t.so_luong, t.trang_thai, t.phieu_san_xuat_id,
            ps.lenh_san_xuat_id, ps.trang_thai AS phieu_trang_thai
     FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id WHERE t.id=$1`,
    [temId]
  );
  return rows[0] || null;
}

// Hủy tem (khi in lại) — đánh dấu HUY + gỡ khỏi xe phơi đang phơi.
// Trả `{ xe_phoi_ids }` = các phiên phơi vừa bị gỡ ⇒ "Mở lại tem" (14/10/2026) trả đúng các phiên đó về DANG_PHOI.
async function cancelTem(client, temId, actorId) {
  await client.query(
    "UPDATE tem SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1",
    [temId, actorId]
  );
  const { rows } = await client.query(
    "UPDATE tem_xe_phoi SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE tem_id=$1 AND trang_thai='DANG_PHOI' RETURNING id",
    [temId, actorId]
  );
  return { xe_phoi_ids: rows.map((r) => r.id) };
}

// ─── MỞ LẠI TEM IN ĐÃ HỦY (14/10/2026, người dùng yêu cầu) ─────────────────────────────────────────────────
// Chỉ tem SẢN XUẤT bị hủy bằng "Hủy lệnh in tem" / nút Hủy ở "Tem đã in" — sự kiện CUỐI của tem trong audit là
// `HUY_IN_TEM` (chưa `MO_LAI_TEM_IN`). Tem HỦY theo đường khác (hủy phần in / hủy lệnh tùy chọn / gộp tem KCS / tem
// gia công) KHÔNG mở ở đây: các đường đó còn đụng lệnh/sổ cái, mở riêng tem là lệch.
// `SU_KIEN_TEM` = hành động audit mức tem có nghĩa với vòng hủy/mở (bỏ các dòng ERP_*).
const SU_KIEN_TEM = "('HUY_IN_TEM','MO_LAI_TEM_IN','HUY_TEM_GIA_CONG')";
const SU_KIEN_CUOI_LATERAL = `LEFT JOIN LATERAL (
    SELECT a.hanh_dong, a.thoi_gian, a.gia_tri_moi, a.nguoi_thuc_hien_id FROM audit_log a
     WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = t.id::text AND a.hanh_dong IN ${SU_KIEN_TEM}
     ORDER BY a.thoi_gian DESC LIMIT 1) h ON true`;
// Điều kiện "mở lại được" dùng chung danh sách + guard: hủy bằng HUY_IN_TEM, không bị đụng SAU lần hủy (cancelTem ghi
// `updated_date` trước rồi audit mới ghi ⇒ updated_date ≤ lúc ghi audit), lệnh/phiếu còn sống, tem gốc (không phải 17).
const MO_LAI_DUOC_SQL = `(t.trang_thai = 'HUY' AND t.tem_goc_id IS NULL AND h.hanh_dong = 'HUY_IN_TEM'
    AND t.updated_date <= h.thoi_gian + interval '2 seconds'
    AND ps.trang_thai <> 'HUY' AND ls.trang_thai <> 'HUY')`;

async function listReopenableTem({ search = '', offset = 0, limit = 50 }) {
  const tim = mauTim(search);
  const FROM = `
    FROM tem t
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql({ ls: null })}
    ${SU_KIEN_CUOI_LATERAL}
    ${PHAN_INFO_LATERAL}
    WHERE t.trang_thai = 'HUY' AND ${MO_LAI_DUOC_SQL}
      AND ($1='' OR t.ma_tem ~* $1 OR ls.ma_lenh_san_xuat ~* $1 OR ${lenhPhanInMatch('ls.id', '$1')})`;
  const dataSql = `
    SELECT t.id, t.ma_tem, t.so_luong, t.trang_thai, t.created_date,
           ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.trang_thai AS lenh_trang_thai, ps.id AS phieu_id,
           ps.trang_thai AS phieu_trang_thai, cs.ma_chuyen, cs.ten_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan,
           info.mau_vai, info.kich_vai, info.kich_phim,
           h.thoi_gian AS tg_huy, h.gia_tri_moi->>'ly_do' AS ly_do_huy,
           (SELECT ndh.ho_ten FROM nguoi_dung ndh WHERE ndh.id = h.nguoi_thuc_hien_id) AS nguoi_huy
    ${FROM}
    ORDER BY h.thoi_gian DESC
    LIMIT $2 OFFSET $3`;
  const countSql = `SELECT count(*)::int AS total ${FROM}`;
  const [data, count] = await Promise.all([
    query(dataSql.replace(/\s+/g, ' '), [tim, limit, offset]),
    query(countSql.replace(/\s+/g, ' '), [tim]),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

// Tem + bối cảnh để guard trước khi mở lại. `xe_huy_ids` = phiên phơi bị gỡ CÙNG transaction hủy (cùng
// `updated_date` với tem) — dùng cho tem hủy TRƯỚC 14/10 (audit chưa có ảnh chụp `xe_phoi_ids`).
async function getTemForReopen(temId) {
  const { rows } = await query(
    `SELECT t.id, t.ma_tem, t.so_luong, t.trang_thai, t.tem_goc_id, t.phieu_san_xuat_id, t.updated_date,
            COALESCE(t.btp_truoc, false) AS btp_truoc, ${temDaKhoaSql('t')} AS da_khoa, COALESCE(t.cong_doan_dau, false) AS cong_doan_dau,
            ps.lenh_san_xuat_id, ps.trang_thai AS phieu_trang_thai, ls.ma_lenh_san_xuat, ls.trang_thai AS lenh_trang_thai,
            COALESCE(t.sl_kcs_dat,0) + COALESCE(t.sl_kcs_sua,0) + COALESCE(t.sl_kcs_huy,0)
              + COALESCE(t.sl_oqc_dat,0) + COALESCE(t.sl_da_giao,0) AS so_da_kiem,
            h.hanh_dong AS su_kien_cuoi, h.thoi_gian AS tg_huy, h.gia_tri_moi AS huy_moi,
            ${MO_LAI_DUOC_SQL} AS mo_lai_duoc,
            (SELECT COALESCE(array_agg(x.id), '{}') FROM tem_xe_phoi x WHERE x.tem_id = t.id AND x.trang_thai = 'HUY'
               AND abs(EXTRACT(EPOCH FROM (x.updated_date - t.updated_date))) < 1) AS xe_huy_ids,
            EXISTS (SELECT 1 FROM tem_xe_phoi x WHERE x.tem_id = t.id AND x.trang_thai = 'XONG') AS da_phoi_xong
       FROM tem t
       JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
       JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
       ${SU_KIEN_CUOI_LATERAL}
      WHERE t.id = $1`.replace(/\s+/g, ' '),
    [temId]
  );
  return rows[0] || null;
}

// Trả tem về trạng thái trước khi hủy + trả các phiên phơi bị gỡ về DANG_PHOI. Guard NGAY TRONG câu UPDATE
// (`trang_thai='HUY'`) ⇒ 2 người cùng bấm thì người sau `rowCount = 0`.
async function reopenTem(client, temId, { trangThai, xePhoiIds = [] }, actorId) {
  const { rowCount } = await client.query(
    "UPDATE tem SET trang_thai=$2, updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1 AND trang_thai='HUY'",
    [temId, trangThai, actorId]
  );
  if (!rowCount) return false;
  if (xePhoiIds.length) {
    await client.query(
      `UPDATE tem_xe_phoi SET trang_thai='DANG_PHOI', updated_by=$3, updated_date=CURRENT_TIMESTAMP
        WHERE tem_id=$1 AND id = ANY($2::uuid[]) AND trang_thai='HUY'`.replace(/\s+/g, ' '),
      [temId, xePhoiIds, actorId]
    );
  }
  return true;
}

async function logTemReopen(temId, maTem, lyDo, actorId, extra = {}) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem', $1, 'MO_LAI_TEM_IN', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`.replace(/\s+/g, ' '),
    [String(temId), JSON.stringify({ ma_tem: maTem, ly_do: lyDo || null, ...extra }), actorId]
  );
}

// Dòng lịch sử "Báo ERP mỗi lần in tem" để gửi lại khi mở tem: ưu tiên lần THÀNH CÔNG cuối, không có thì lần lỗi cuối
// (vẫn mang IDMES). Không có dòng nào ⇒ tem chưa từng gửi ERP (API tắt / mã MES) ⇒ không gửi.
async function dongGhiInTemCuoi(temId) {
  const { rows } = await query(
    `SELECT id, hanh_dong,
        replace(left(COALESCE(gia_tri_moi->'gui'->>'Ngayct', gia_tri_moi->'payload'->>'Ngayct'), 10), '/', '-') AS ngay_ct
       FROM audit_log WHERE ten_bang = 'tem' AND id_ban_ghi = $1
        AND hanh_dong IN ('ERP_GHI_IN_TEM', 'ERP_GHI_IN_TEM_LOI')
      ORDER BY (hanh_dong = 'ERP_GHI_IN_TEM') DESC, thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '),
    [String(temId)]
  );
  return rows[0] || null;
}

// Các LƯỢT đã gửi ERP SAU in tem của 1 tem gốc (08/11/2026): kiểm phẩm Sh6 (`kcs`) · sửa đạt SK6 (`sua` — lượt Sửa
//   của tem + lượt KCS kiểm một phần tách tem 17, khóa = `kcs.id`) · OQC QO6 (`oqc` — của tem gốc lẫn tem 17).
//   Các phiếu này cũng mang `banin` / `dsthoin` / chuyền trưởng ⇒ Sửa tem đổi chuyền / phân công phải gửi lại.
//   1 dòng / lượt = dòng audit để "Gửi lại" (thành công mới nhất, chưa có thì dòng lỗi mới nhất); lượt đã HỦY
//   xác nhận bị `guiLai` từ chối (409) — bên gọi nuốt lỗi.
async function luotErpSauInCuaTem(temId) {
  const { rows } = await query(
    `WITH tems AS (SELECT t.id FROM tem t WHERE t.id = $1 OR t.tem_goc_id = $1),
          bg AS (
            SELECT 'kcs'::text AS bang, k.id::text AS id FROM kcs k WHERE k.tem_id = $1
            UNION ALL SELECT 'sua', k.id::text FROM kcs k WHERE k.tem_id = $1
            UNION ALL SELECT 'sua', s.id::text FROM sua s WHERE s.tem_id = $1
            UNION ALL SELECT 'oqc', o.id::text FROM oqc o WHERE o.tem_id IN (SELECT id FROM tems))
     SELECT DISTINCT ON (a.ten_bang, a.id_ban_ghi) a.id, regexp_replace(a.hanh_dong, '_LOI$', '') AS ma
       FROM bg JOIN audit_log a ON a.ten_bang = bg.bang AND a.id_ban_ghi = bg.id
      WHERE a.hanh_dong IN ('ERP_GUI_KIEM_PHAM', 'ERP_GUI_KIEM_PHAM_LOI', 'ERP_GUI_SUA_DAT', 'ERP_GUI_SUA_DAT_LOI',
                            'ERP_GUI_OQC', 'ERP_GUI_OQC_LOI')
        AND (a.ten_bang <> 'kcs' OR a.hanh_dong LIKE 'ERP_GUI_KIEM_PHAM%')
        AND (a.ten_bang <> 'sua' OR a.hanh_dong LIKE 'ERP_GUI_SUA_DAT%')
        AND (a.ten_bang <> 'oqc' OR a.hanh_dong LIKE 'ERP_GUI_OQC%')
      ORDER BY a.ten_bang, a.id_ban_ghi, (a.hanh_dong !~ '_LOI$') DESC, a.thoi_gian DESC`.replace(/\s+/g, ' '),
    [temId]
  );
  return rows;
}

// ----- HỦY LỆNH IN TEM (tem chưa kiểm) -----
// Danh sách tem đã in còn hủy được: chưa HỦY, đang IN/phơi/khô, sổ cái KCS/OQC/giao = 0 (chưa kiểm).
async function listCancelableTem({ search = '', offset = 0, limit = 50 }) {
  const tim = mauTim(search);
  const FROM = `
    FROM tem t
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql({ ls: null })}
    ${PHAN_INFO_LATERAL}
    WHERE t.trang_thai IN ('IN','DANG_PHOI','DA_KHO','CHO_CD_SAU')
      AND COALESCE(t.sl_kcs_dat,0)=0 AND COALESCE(t.sl_kcs_sua,0)=0 AND COALESCE(t.sl_kcs_huy,0)=0
      AND COALESCE(t.sl_oqc_dat,0)=0 AND COALESCE(t.sl_da_giao,0)=0
      AND ($1='' OR t.ma_tem ~* $1 OR ls.ma_lenh_san_xuat ~* $1
           OR ${lenhPhanInMatch('ls.id', '$1')})`;
  const dataSql = `
    SELECT t.id, t.ma_tem, t.so_luong, t.trang_thai, t.created_date,
           ls.id AS lenh_id, ls.ma_lenh_san_xuat, ps.id AS phieu_id, ls.giai_doan, info.luong_sx,
           cs.ma_chuyen, cs.ten_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan,
           info.mau_vai, info.kich_vai, info.kich_phim,
           (SELECT nd.ho_ten FROM log_tem lt LEFT JOIN nguoi_dung nd ON nd.id = lt.nguoi_in_id
            WHERE lt.tem_id = t.id ORDER BY lt.tg_in LIMIT 1) AS nguoi_in
    ${FROM}
    ORDER BY t.created_date DESC
    LIMIT $2 OFFSET $3`;
  const countSql = `SELECT count(*)::int AS total ${FROM}`;
  const [data, count] = await Promise.all([
    query(dataSql.replace(/\s+/g, ' '), [tim, limit, offset]),
    query(countSql.replace(/\s+/g, ' '), [tim]),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

// ─── DANH SÁCH TEM ĐÃ IN (04/09/2026) — xem thông tin tem mà KHÔNG phải in ra giấy ─────────────
// Dùng chung 2 trang: *Sản xuất › Danh sách tem in* (tem sản xuất 15/16) và
// *Kế hoạch › Danh sách tem gia công* (tem 13 — tem "TH VỀ" của lệnh gia công).
// Phân biệt bằng `laGiaCong`: tem thuộc lệnh trên chuyền loại `GIA_CONG` hay không.
//
// ⚠ Bộ lọc rời từng trường (khách · đơn · mã hàng · code phần · mã tem · chuyền) chồng AND với ô tìm
//   chung — cùng khuôn `dungLoc` của các màn khác. Ô nào không nhập thì KHÔNG sinh điều kiện (giữ
//   query gọn, IPS-safe) — đúng bài học ở `quality.listCandByCon`.
// ⚠ MÃ TEM tìm bằng `timTem()`: người dùng gõ mã trên nhãn (`16…`/`17…`) mà DB lưu mã gốc `15…`.
// ⚠ KHÔNG viết comment `--` trong 2 chuỗi SQL bên dưới (chúng bị gộp 1 dòng).
// 14/10/2026 (người dùng yêu cầu): lọc NGÀY CA (`ngayCaTu`/`ngayCaDen` trên `tem.ngay_ca` — ngày SX nhập lúc in, khác
//   ngày in tem khi in bù / ca đêm) + `maNgayCa` (chuỗi trong `tem.ma_ngay_ca`, vd `261013D2` / `D2`); mỗi dòng trả thêm
//   `da_kiem` + `mo_lai_duoc` (cùng luật nút Hủy / Mở lại ở "Tem đã in" — `getTemsByPhieu`) cho nút Hủy / Mở lại ở bảng.
async function listTemDaIn({
  laGiaCong = false, search = '', ngayTu = '', ngayDen = '', ngayCaTu = '', ngayCaDen = '', maNgayCa = '', ca = '',
  khach = '', don = '', maHang = '', codePhan = '', maTem = '', chuyen = '', chuyenId = '',
  loaiChuyen = '', maChuyenDs = '',
  mauVai = '', kichVai = '', kichPhim = '', maLenh = '', maLo = '', nhaGiaCong = '', trangThai = [],
  soLuong = '', cuaToi = '', offset = 0, limit = 20,
}) {
  const dk = [];
  const p = [];
  // SL IN (06/11/2026) — `500` · `100-500` · `>500`… (`utils/locSoLuong.js`), so đúng cột "SL in" của bảng (`tem.so_luong`;
  //   tem 17 mang 0 — SL thật của nó ở `sl_kcs_dat`).
  const dkSl = dkSoLuongSql('t.so_luong', docLocSoLuong(soLuong), p);
  if (dkSl) dk.push(dkSl);
  // TEM CỦA TÔI (28/10/2026) — tem do CHÍNH tài khoản đang xem in ra (`tem.created_by` = người bấm In tem lần đầu;
  //   in lại chỉ ghi `log_tem`). `cuaToi` = id người dùng do controller lấy từ `req.user`, không nhận từ query.
  if (cuaToi) { p.push(cuaToi); dk.push(`t.created_by = $${p.length}::uuid`); }
  // Ô CHỌN chuyền (21/10/2026) — khớp ĐÚNG chuyền chạy phiếu (ô chữ `chuyen` khớp gần đúng: "M1" ra cả M10A).
  if (chuyenId && /^[0-9a-f-]{36}$/i.test(String(chuyenId))) { p.push(chuyenId); dk.push(`cs.id = $${p.length}::uuid`); }
  const them = (val, bieuThuc) => {
    if (!val) return;
    p.push(mauTim(val));
    dk.push(bieuThuc(`$${p.length}`));
  };
  // ⚠⚠ MỖI DÒNG = 1 TEM GỐC 15 (01/12/2026, người dùng: "MÃ TEM thì chỉ là tem 15 thôi") — tem 17 (con, `tem_goc_id`) KHÔNG
  //   còn là dòng riêng: nó hiện trong cột Trạng thái của tem 15 (`utils/trangThaiNhanTem.js`). Gõ mã 17 / lọc trạng thái mà
  //   chỉ tem 17 khớp ⇒ ra tem 15 gốc của nó (`conKhop`). Trang tem gia công giữ nguyên.
  const conKhop = (dieuKien) => (laGiaCong ? 'FALSE'
    : `EXISTS (SELECT 1 FROM tem tc WHERE tc.tem_goc_id = t.id AND tc.trang_thai <> 'HUY' AND ${dieuKien})`);
  if (!laGiaCong) dk.push('t.tem_goc_id IS NULL');
  them(search, (n) => `(t.ma_tem ~* ${n} OR ${conKhop(`tc.ma_tem ~* ${n}`)} OR ls.ma_lenh_san_xuat ~* ${n} OR ${lenhPhanInMatch('ls.id', n)})`);
  them(khach, (n) => `info.ten_khach_hang ~* ${n}`);
  them(don, (n) => `info.ma_don_hang ~* ${n}`);
  them(maHang, (n) => `info.ma_hang ~* ${n}`);
  them(codePhan, (n) => `info.ma_phan ~* ${n}`);
  them(chuyen, (n) => `(cs.ma_chuyen ~* ${n} OR cs.ten_chuyen ~* ${n})`);
  // 27/10/2026: màu · kích vải · kích phim (phần in đại diện, như khách/đơn) · mã lệnh · NGC (BẤT KỲ đợt của lệnh) ·
  //   mã lô (mig 114, dò cột) · trạng thái tem (danh sách mã, đã lọc ở controller).
  them(mauVai, (n) => `info.mau_vai ~* ${n}`);
  them(kichVai, (n) => `info.kich_vai ~* ${n}`);
  them(kichPhim, (n) => `info.kich_phim ~* ${n}`);
  them(maLenh, (n) => `ls.ma_lenh_san_xuat ~* ${n}`);
  them(nhaGiaCong, (n) => `EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsg JOIN dot_vai_ve dvg ON dvg.id = lsg.dot_vai_ve_id
    WHERE lsg.lenh_san_xuat_id = ls.id AND dvg.nha_gia_cong ~* ${n})`);
  if (maLo && await temCoCot('ma_lo')) them(maLo, (n) => `t.ma_lo ~* ${n}`);
  if (Array.isArray(trangThai) && trangThai.length) {
    p.push(trangThai);
    dk.push(`(t.trang_thai = ANY($${p.length}::text[]) OR ${conKhop(`tc.trang_thai = ANY($${p.length}::text[])`)})`);
  }
  if (maTem) {
    p.push(`%${timTem(maTem)}%`);
    dk.push(`(t.ma_tem ILIKE $${p.length} OR ${conKhop(`tc.ma_tem ILIKE $${p.length}`)})`);
  }
  const VN2 = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
  if (ngayTu) { p.push(ngayTu); dk.push(`((t.created_date ${VN2})::date) >= $${p.length}::date`); }
  if (ngayDen) { p.push(ngayDen); dk.push(`((t.created_date ${VN2})::date) <= $${p.length}::date`); }
  // Ngày ca (mig 066 `tem.ngay_ca` DATE) + mã ngày ca (mig 068) — dò cột, thiếu thì bỏ lọc (không lỗi).
  if ((ngayCaTu || ngayCaDen) && await temCoCotNgayCa()) {
    if (ngayCaTu) { p.push(ngayCaTu); dk.push(`t.ngay_ca >= $${p.length}::date`); }
    if (ngayCaDen) { p.push(ngayCaDen); dk.push(`t.ngay_ca <= $${p.length}::date`); }
  }
  if (maNgayCa && await temCoCotMaNgayCa()) { p.push(mauTim(maNgayCa)); dk.push(`t.ma_ngay_ca ~* $${p.length}`); }
  // Ô CA (26/10/2026, người dùng: "chọn ngày rồi chọn ca") — 2 ký tự cuối mã ngày ca: HC · C1 · C2 · C3 · D1 · D2
  //   (`ca` nhận mã ô lọc HC/CA1/CA2/CA3/D1/D2, quy đổi ở controller qua `utils/ca.js HAU_TO_CA`).
  if (ca && await temCoCotMaNgayCa()) { p.push(ca); dk.push(`upper(right(COALESCE(t.ma_ngay_ca, ''), 2)) = $${p.length}`); }
  // KHU CHUYỀN (26/10/2026, người dùng: "thêm khu chuyền ở Danh sách tem in") — cùng dải chip `LOAI_TABS` của FE, gửi
  //   như dải Theo dõi (`locSiSoTheoChip`): chip loại ⇒ `loaiChuyen` (mã loại) · chip khu ⇒ `maChuyenDs` (danh sách mã
  //   chuyền ERP của khu, so qua `chuanMaChuyenSql` ⇒ khớp cả mã cũ `M4A-4B`).
  if (loaiChuyen) { p.push(String(loaiChuyen).toUpperCase()); dk.push(`lc.ma_loai = $${p.length}`); }
  const dsMa = String(maChuyenDs || '').split(',').map((x) => chuanMaChuyen(x)).filter(Boolean);
  if (dsMa.length) { p.push(dsMa); dk.push(`${chuanMaChuyenSql('cs.ma_chuyen')} = ANY($${p.length}::text[])`); }

  // `JOIN_GOC` + `WHERE_GOC` tách riêng để câu ĐẾM không phải chạy LATERAL sự kiện hủy (chỉ dòng của trang cần).
  const JOIN_GOC = `
    FROM tem t
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
    ${PHAN_INFO_LATERAL}`;
  const WHERE_GOC = `
    WHERE COALESCE(lc.ma_loai,'') ${laGiaCong ? '=' : '<>'} 'GIA_CONG'
      ${dk.length ? `AND ${dk.join(' AND ')}` : ''}`;
  // Câu đếm + bước chọn trang chỉ kèm `info` khi có điều kiện lọc đọc nó (03/11/2026): LEFT JOIN LATERAL … LIMIT 1 trả đúng
  //   1 dòng nên bỏ đi không đổi số dòng, mà giữ lại là ~11.000 tem mỗi tem 1 lượt tra phần in để lấy 20 dòng.
  const JOIN_KHUNG = dk.some((x) => /\binfo\./.test(x)) ? JOIN_GOC : JOIN_GOC.replace(PHAN_INFO_LATERAL, '');
  const FROM = `${JOIN_KHUNG} ${WHERE_GOC}`;
  const cotMaLo = (await temCoCot('ma_lo')) ? 't.ma_lo' : 'NULL::text AS ma_lo';   // mig 114
  // SL bổ sung do công ty / khách CỦA TEM (mig 135) + lệnh có SỐ LƯỢNG của đợt vải BỔ SUNG không (sidebar + Sửa tem chỉ hiện
  //   khi có) — gương FE `RunPanel laDotCoSlBoSung` (mã loại BO_SUNG + SL của đợt trong lệnh > 0).
  const coBsTem = await temCoCotBoSung();
  const cotBsTem = `${coBsTem ? 't.sl_bo_sung_cty, t.sl_bo_sung_khach' : 'NULL::int AS sl_bo_sung_cty, NULL::int AS sl_bo_sung_khach'},
           ${coBsTem} AS co_bs_tem,
           EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsb JOIN dot_vai_ve dvb ON dvb.id = lsb.dot_vai_ve_id
                     JOIN loai_dot_vai ldb ON ldb.id = dvb.loai_dot_vai_id AND ldb.ma_loai = 'BO_SUNG'
                    WHERE lsb.lenh_san_xuat_id = ls.id
                      AND COALESCE(lsb.so_luong, dvb.so_luong_vai_ve) > 0) AS co_dot_bo_sung`;
  const { soVai, ERP_VAI_LATERAL } = await vaiTemSql();
  // KIẾNG của tem (06/12/2026, người dùng: badge "In kiếng" ở Danh sách tem in hiện tên + hệ số kiếng thư ký nhập lúc in)
  //   — `tem.loai_kieng_id` (mig 126) → danh mục `loai_kieng`, `he_so_kieng` (mig 126), `so_luong_kieng` (mig 127); dò cột.
  const coKieng = await temCoCot('loai_kieng_id');
  const cotKieng = coKieng
    ? `t.loai_kieng_id, lkt.ma_hang_hoa AS ma_kieng, lkt.ten AS ten_kieng, t.he_so_kieng::float AS he_so_kieng,
       ${(await temCoCot('so_luong_kieng')) ? 't.so_luong_kieng' : 'NULL::int'} AS so_luong_kieng`
    : 'NULL::uuid AS loai_kieng_id, NULL::text AS ma_kieng, NULL::text AS ten_kieng, NULL::float AS he_so_kieng, NULL::int AS so_luong_kieng';
  const JOIN_KIENG = coKieng ? 'LEFT JOIN loai_kieng lkt ON lkt.id = t.loai_kieng_id' : '';
  // Chọn trang TRƯỚC (chỉ khóa + cột sắp xếp), rồi mới tính nhãn phần in · sự kiện hủy · số ERP cho đúng các tem của trang.
  // `ngay_ct` = ngày CT đã gửi ERP (chỉ tem có dòng ERP — ô Sửa tem dựa vào nó) · `ngay_ct_hien` (21/12/2026, cột "Ngày chứng từ"
  //   của bảng + Excel) = ngày CT ghi LÚC IN (`NGAY_CT_TEM`) / sửa / gửi ERP, tem 17 lấy của tem gốc — tem chưa kịp gửi ERP vẫn có.
  const dataSql = `
    WITH trang AS MATERIALIZED (
      SELECT t.id, row_number() OVER (ORDER BY t.created_date DESC, t.id) AS stt ${FROM}
      ORDER BY t.created_date DESC, t.id
      LIMIT $${p.length + 1} OFFSET $${p.length + 2}
    )
    SELECT t.id, t.ma_tem, t.so_luong, t.trang_thai, t.created_date, t.ma_ngay_ca, t.ngay_ca, ${cotMaLo},
           ${soVai('HUY', 'Soluongloi')} AS sl_vai_huy_tem, ${soVai('THIEU', 'SOLUONGTHIEU')} AS sl_vai_thieu_tem,
           (COALESCE(t.sl_kcs_dat,0) + COALESCE(t.sl_kcs_sua,0) + COALESCE(t.sl_kcs_huy,0)
             + COALESCE(t.sl_oqc_dat,0) + COALESCE(t.sl_da_giao,0)) > 0 AS da_kiem,
           COALESCE(${MO_LAI_DUOC_SQL}, false) AS mo_lai_duoc,
           COALESCE(herp.co_sf0, false) AS huy_lai_erp_duoc, COALESCE(herp.chua_huy, false) AS erp_chua_huy,
           ${temDaKhoaSql('t')} AS da_khoa, ${khoaLucSql('t')} AS khoa_luc, ${khoaTaySql('t')} AS khoa_tay,
           to_char(t.gio_sx_bd, 'HH24:MI') AS gio_sx_bd, to_char(t.gio_sx_kt, 'HH24:MI') AS gio_sx_kt,
           t.btp_truoc, t.btp_cuoi, t.gc_mau_vai, ${cotBsTem}, ${cotKieng},
           (COALESCE(t.cong_doan_dau, false) AND t.tem_goc_id IS NULL) AS an_kcs,
           (CASE WHEN COALESCE(t.cong_doan_dau, false) THEN (SELECT jsonb_build_object('boi_ma_tem', aan.gia_tri_moi->>'boi_ma_tem',
              'cong_doan_boi', aan.gia_tri_moi->>'cong_doan_boi', 'nguon', aan.gia_tri_moi->>'nguon', 'luc', aan.thoi_gian)
              FROM audit_log aan WHERE aan.ten_bang = 'tem' AND aan.id_ban_ghi = t.id::text AND aan.hanh_dong = 'AN_KCS_CONG_DOAN_KHAC'
             ORDER BY aan.thoi_gian DESC LIMIT 1) END) AS an_kcs_ly_do,
           t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat, t.sl_sua_huy,
           t.sl_oqc_dat, t.sl_da_giao, t.sl_chenh_lech,
           ls.id AS lenh_id, ls.ma_lenh_san_xuat, ps.id AS phieu_id, ls.giai_doan, info.luong_sx,
           cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen,
           info.phan_in_id, info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan,
           info.mau_vai, info.kich_vai, info.kich_phim, info.tinh_chat_in, info.mau_in, info.do_in,
           info.so_luong_don_hang, info.han_giao_hang, info.nha_gia_cong,
           (SELECT nd.ho_ten FROM log_tem lt LEFT JOIN nguoi_dung nd ON nd.id = lt.nguoi_in_id
             WHERE lt.tem_id = t.id ORDER BY lt.tg_in LIMIT 1) AS nguoi_in,
           (SELECT count(*) FROM log_tem lt2 WHERE lt2.tem_id = t.id)::int AS so_lan_in,
           (SELECT replace(left(${NGAY_CT_COT}, 10), '/', '-')
              FROM audit_log a WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = t.id::text
               AND a.hanh_dong IN ('SUA_TEM', 'ERP_GHI_IN_TEM', 'ERP_GHI_IN_TEM_LOI') AND ${NGAY_CT_COT} IS NOT NULL
             ORDER BY a.thoi_gian DESC LIMIT 1) AS ngay_ct,
           left(${NGAY_CT_TEM_SQL}, 10) AS ngay_ct_hien
    ${JOIN_GOC.replace('FROM tem t', 'FROM trang JOIN tem t ON t.id = trang.id')}
    ${JOIN_KIENG}
    ${SU_KIEN_CUOI_LATERAL}
    ${ERP_VAI_LATERAL}
    ${HUY_ERP_LATERAL('t')}
    ORDER BY trang.stt`;
  // TỔNG SL IN theo đúng bộ lọc (08/11/2026, người dùng: "cho thêm tổng số lượng in ở Danh sách tem in, theo lọc luôn")
  //   — cùng câu đếm, KHÔNG tính tem HỦY (tem đã hủy không còn là hàng in; số của chúng trả riêng để báo).
  const countSql = `SELECT count(*)::int AS total,
      COALESCE(SUM(t.so_luong) FILTER (WHERE t.trang_thai <> 'HUY'), 0)::bigint AS tong_sl,
      count(*) FILTER (WHERE t.trang_thai <> 'HUY')::int AS so_tem_song,
      count(*) FILTER (WHERE t.trang_thai = 'HUY')::int AS so_tem_huy,
      COALESCE(SUM(t.so_luong) FILTER (WHERE t.trang_thai = 'HUY'), 0)::bigint AS sl_huy ${FROM}`;
  const [data, count] = await Promise.all([
    query(dataSql.replace(/\s+/g, ' '), [...p, limit, offset]),
    query(countSql.replace(/\s+/g, ' '), p),
  ]);
  const c = count.rows[0];
  return {
    rows: data.rows, total: c.total,
    tong: { sl: Number(c.tong_sl) || 0, so_tem: c.so_tem_song, so_tem_huy: c.so_tem_huy, sl_huy: Number(c.sl_huy) || 0 },
  };
}

// Tem + sổ cái để validate trước khi hủy lệnh in tem.
// ─── GỘP LỆNH CÙNG CODE PHẦN + CÙNG CHUYỀN (25/10/2026) ──────────────────────────────────────────────────────
// Khóa + đọc các lệnh cần gộp (FOR UPDATE lệnh): trạng thái, chuyền, SL release, phiếu đang chạy, đã in, phần in.
async function docLenhGopTx(client, ids) {
  const { rows } = await client.query(
    `SELECT ls.id, ls.ma_lenh_san_xuat, ls.trang_thai, COALESCE(ps.chuyen_id, ls.chuyen_id) AS chuyen_id,
            COALESCE(ls.so_luong_release,0)::int AS so_luong_release,
            (CASE WHEN ls.giai_doan = 'EP_UI' THEN 'EP_UI' ELSE 'IN' END) AS giai_doan, ls.la_cong_doan_dau,
            ${lenhInKiengSql('ls')} AS in_kieng,
            ps.id AS phieu_id,
            COALESCE((SELECT SUM(t.so_luong) FROM tem t WHERE t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY'), 0)::int AS da_in,
            (SELECT COUNT(*) FROM phieu_san_xuat p2 WHERE p2.lenh_san_xuat_id = ls.id AND p2.trang_thai <> 'HUY')::int AS so_phieu,
            (SELECT array_agg(DISTINCT dv.phan_in_id::text) FROM lenh_sx_dot_vai x JOIN dot_vai_ve dv ON dv.id = x.dot_vai_ve_id
              WHERE x.lenh_san_xuat_id = ls.id) AS phan_in_ids,
            ${khoaNgcLenhSql('ls.id')} AS ngc_khoa
       FROM lenh_san_xuat ls
       LEFT JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = ls.id AND ps.trang_thai = 'DANG_CHAY'
      WHERE ls.id = ANY($1::uuid[])
      ORDER BY ls.ma_lenh_san_xuat
      FOR UPDATE OF ls`.replace(/\s+/g, ' '),
    [ids]
  );
  return rows;
}

// Gộp lệnh NGUỒN `s` vào lệnh ĐÍCH `t` (cả hai đã khóa). Không xóa gì (quyền DELETE không có ở các bảng này):
//   · mỗi dòng `lenh_sx_dot_vai` của s ⇒ cộng vào dòng cùng đợt của t (chưa có thì thêm dòng) — dòng của s ở lại với s
//     (s thành HUY ⇒ bị loại khỏi mọi tổng "đã release");
//   · tem của phiếu đang chạy của s ⇒ chuyển sang phiếu của t; phiếu s ⇒ HUY;
//   · lệnh s ⇒ HUY; t.so_luong_release = Σ dòng của t.
async function gopLenhTx(client, t, s, actorId) {
  const { rows: dong } = await client.query(
    'SELECT dot_vai_ve_id, COALESCE(so_luong,0)::int AS so_luong FROM lenh_sx_dot_vai WHERE lenh_san_xuat_id = $1', [s.id]);
  for (const d of dong) {
    // eslint-disable-next-line no-await-in-loop
    const up = await client.query(
      `UPDATE lenh_sx_dot_vai SET so_luong = COALESCE(so_luong,0) + $3, updated_date = CURRENT_TIMESTAMP, updated_by = $4
        WHERE lenh_san_xuat_id = $1 AND dot_vai_ve_id = $2`, [t.id, d.dot_vai_ve_id, d.so_luong, actorId]);
    if (!up.rowCount) {
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        `INSERT INTO lenh_sx_dot_vai (lenh_san_xuat_id, dot_vai_ve_id, so_luong, ghi_chu, created_by)
         VALUES ($1, $2, $3, $4, $5)`, [t.id, d.dot_vai_ve_id, d.so_luong, `Gộp từ ${s.ma_lenh_san_xuat}`, actorId]);
    }
  }
  let soTem = 0;
  if (s.phieu_id) {
    if (t.phieu_id) {
      const mv = await client.query(
        `UPDATE tem SET phieu_san_xuat_id = $2, updated_date = CURRENT_TIMESTAMP, updated_by = $3
          WHERE phieu_san_xuat_id = $1`, [s.phieu_id, t.phieu_id, actorId]);
      soTem = mv.rowCount;
    }
    await client.query(
      `UPDATE phieu_san_xuat SET trang_thai = 'HUY', tg_kt = COALESCE(tg_kt, CURRENT_TIMESTAMP),
              ghi_chu = TRIM(BOTH ' ' FROM COALESCE(ghi_chu,'') || ' ' || $2), updated_date = CURRENT_TIMESTAMP, updated_by = $3
        WHERE id = $1`, [s.phieu_id, `[Gộp vào lệnh ${t.ma_lenh_san_xuat}]`, actorId]);
  }
  await client.query(
    `UPDATE lenh_san_xuat SET trang_thai = 'HUY', updated_date = CURRENT_TIMESTAMP, updated_by = $2 WHERE id = $1`, [s.id, actorId]);
  await client.query(
    `UPDATE lenh_san_xuat SET so_luong_release = (SELECT COALESCE(SUM(so_luong),0) FROM lenh_sx_dot_vai WHERE lenh_san_xuat_id = $1),
            updated_date = CURRENT_TIMESTAMP, updated_by = $2 WHERE id = $1`, [t.id, actorId]);
  return { soTem };
}

// ─── TÁCH LỆNH THEO NHÀ GIA CÔNG (27/10/2026, người dùng chốt) ───────────────────────────────────────────────
// Khóa + đọc lệnh cần tách: trạng thái, phiếu (đang chạy / số phiếu sống / số tem sống), in kiếng, các đợt (SL > 0) + NGC.
async function docLenhTachTx(client, lenhId) {
  const { rows: [l] } = await client.query(
    `SELECT ls.id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.chuyen_id, ls.lenh_lien_ket_id,
            COALESCE(ls.so_luong_release,0)::int AS so_luong_release,
            (SELECT p.id FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ls.id AND p.trang_thai = 'DANG_CHAY' LIMIT 1) AS phieu_id,
            (SELECT COUNT(*) FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ls.id AND p.trang_thai <> 'HUY')::int AS so_phieu,
            (SELECT COUNT(*) FROM tem t JOIN phieu_san_xuat p ON p.id = t.phieu_san_xuat_id
              WHERE p.lenh_san_xuat_id = ls.id AND t.trang_thai <> 'HUY')::int AS so_tem,
            EXISTS (SELECT 1 FROM lenh_san_xuat le WHERE le.lenh_lien_ket_id = ls.id AND le.trang_thai <> 'HUY') AS co_lenh_ep_ui
       FROM lenh_san_xuat ls WHERE ls.id = $1 FOR UPDATE OF ls`.replace(/\s+/g, ' '), [lenhId]);
  if (!l) return null;
  const { rows: dots } = await client.query(
    `SELECT lsd.dot_vai_ve_id::text AS dot_vai_ve_id, COALESCE(lsd.so_luong,0)::int AS so_luong, dv.ma_dot_vai,
            dv.phan_in_id::text AS phan_in_id, dv.nha_gia_cong, ${khoaNgcSql('dv.nha_gia_cong')} AS ngc_khoa
       FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
      WHERE lsd.lenh_san_xuat_id = $1 AND COALESCE(lsd.so_luong,0) > 0
      ORDER BY dv.created_date, dv.ma_dot_vai`.replace(/\s+/g, ' '), [lenhId]);
  return { ...l, dots };
}

// Chuyển các đợt `dotIds` của lệnh gốc `g` sang 1 LỆNH MỚI (mã `maLenh`) cùng kế hoạch + trạng thái. Không xóa gì:
//   · lệnh mới chép mọi cột kế hoạch của lệnh gốc; dòng `lenh_sx_dot_vai` của các đợt đổi `lenh_san_xuat_id` sang lệnh mới;
//     SL release 2 lệnh = Σ dòng của chính nó;
//   · kết quả test mức LỆNH (`ket_qua_checkpoint` không gắn đợt/tem · `test_run`) CHÉP sang lệnh mới (cùng lần test) ⇒
//     lệnh mới không quay lại Test Run; dòng gắn đợt bị chuyển (`ket_qua_checkpoint` · `ton_tram` · `qc_tra_ve` ·
//     `ly_do_nghen` · `vai_huy`) đổi lệnh theo đợt;
//   · lệnh gốc đang chạy (`maPhieu`) ⇒ lệnh mới có phiếu DANG_CHAY riêng cùng chuyền / giờ chạy / ca trưởng / chuyền
//     trưởng / tổ in; phân công (phiếu × đợt) của các đợt chuyển sang phiếu mới.
// Trả { id, phieuId }.
async function tachLenhNgcTx(client, g, dotIds, { maLenh, maPhieu, coThoIn, coToIn, ghiChu }, actorId) {
  const { rows: [moi] } = await client.query(
    `INSERT INTO lenh_san_xuat (workflow_version_id, ma_lenh_san_xuat, chuyen_id, so_luong_release, tg_bd_kh, tg_kt_kh,
            ngay_ke_hoach, trang_thai, la_in_lai, lenh_san_xuat_goc_id, ghi_chu, giai_doan${coThoIn ? ', tho_in_kh' : ''}, created_by)
     SELECT workflow_version_id, $2, chuyen_id, 0, tg_bd_kh, tg_kt_kh, ngay_ke_hoach, trang_thai, la_in_lai,
            lenh_san_xuat_goc_id, TRIM(BOTH ' ' FROM COALESCE(ghi_chu,'') || ' ' || $3), giai_doan${coThoIn ? ', tho_in_kh' : ''}, $4
       FROM lenh_san_xuat WHERE id = $1 RETURNING id`.replace(/\s+/g, ' '), [g.id, maLenh, ghiChu, actorId]);
  const id = moi.id;
  await client.query(
    `UPDATE lenh_sx_dot_vai SET lenh_san_xuat_id = $2, updated_date = CURRENT_TIMESTAMP, updated_by = $4,
            ghi_chu = TRIM(BOTH ' ' FROM COALESCE(ghi_chu,'') || ' ' || $5)
      WHERE lenh_san_xuat_id = $1 AND dot_vai_ve_id = ANY($3::uuid[])`.replace(/\s+/g, ' '),
    [g.id, id, dotIds, actorId, `[Tách từ ${g.ma_lenh_san_xuat}]`]);
  for (const lid of [g.id, id]) {
    // eslint-disable-next-line no-await-in-loop
    await client.query(
      `UPDATE lenh_san_xuat SET so_luong_release = (SELECT COALESCE(SUM(so_luong),0) FROM lenh_sx_dot_vai WHERE lenh_san_xuat_id = $1),
              updated_date = CURRENT_TIMESTAMP, updated_by = $2 WHERE id = $1`.replace(/\s+/g, ' '), [lid, actorId]);
  }
  await client.query(
    `INSERT INTO ket_qua_checkpoint (checkpoint_id, phan_in_id, dot_vai_ve_id, lenh_san_xuat_id, tem_id, trang_thai,
            gia_tri_text, gia_tri_so, gia_tri_ngay, gia_tri_json, bang_chung, nguoi_bat_dau_id, tg_bat_dau,
            nguoi_xac_nhan_id, tg_xac_nhan, tg_ket_thuc, ghi_chu, created_date, created_by, updated_date, updated_by)
     SELECT checkpoint_id, phan_in_id, dot_vai_ve_id, $2, tem_id, trang_thai, gia_tri_text, gia_tri_so, gia_tri_ngay,
            gia_tri_json, bang_chung, nguoi_bat_dau_id, tg_bat_dau, nguoi_xac_nhan_id, tg_xac_nhan, tg_ket_thuc, ghi_chu,
            created_date, created_by, CURRENT_TIMESTAMP, $3
       FROM ket_qua_checkpoint WHERE lenh_san_xuat_id = $1 AND dot_vai_ve_id IS NULL AND tem_id IS NULL`.replace(/\s+/g, ' '),
    [g.id, id, actorId]);
  await client.query(
    `INSERT INTO test_run (lenh_san_xuat_id, lan_test, so_luong, ket_qua, tg_bd_test, tg_kt_test, ghi_chu,
            created_date, created_by, updated_date, updated_by)
     SELECT $2, lan_test, so_luong, ket_qua, tg_bd_test, tg_kt_test, ghi_chu, created_date, created_by, CURRENT_TIMESTAMP, $3
       FROM test_run WHERE lenh_san_xuat_id = $1`.replace(/\s+/g, ' '), [g.id, id, actorId]);
  // Lượt duyệt Release 2 (mốc vào chờ chạy) cũng là của lệnh mới — chép, bỏ cờ `bo_test_run` để Lịch sử Test Run không đếm đôi.
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     SELECT ten_bang, $2::text, hanh_dong, gia_tri_cu,
            (COALESCE(gia_tri_moi, '{}'::jsonb) - 'bo_test_run')
              || jsonb_build_object('tach_tu_lenh', $3::text, 'bo_test_run_goc', gia_tri_moi->'bo_test_run'),
            nguoi_thuc_hien_id, thoi_gian, created_by
       FROM audit_log WHERE ten_bang = 'lenh_san_xuat' AND id_ban_ghi = $1::text AND hanh_dong = 'RELEASE_2'`.replace(/\s+/g, ' '),
    [g.id, id, g.ma_lenh_san_xuat]);
  for (const bang of ['ket_qua_checkpoint', 'ton_tram', 'qc_tra_ve', 'ly_do_nghen']) {
    // eslint-disable-next-line no-await-in-loop
    await client.query(`UPDATE ${bang} SET lenh_san_xuat_id = $2 WHERE lenh_san_xuat_id = $1 AND dot_vai_ve_id = ANY($3::uuid[])`,
      [g.id, id, dotIds]);
  }
  let phieuId = null;
  if (g.phieu_id && maPhieu) {
    const { rows: [p] } = await client.query(
      `INSERT INTO phieu_san_xuat (lenh_san_xuat_id, chuyen_id, ma_phieu_san_xuat, trang_thai, tg_bd, ca_truong_id, chuyen_truong${coToIn ? ', to_in_id' : ''},
              ghi_chu, created_by)
       SELECT $2, chuyen_id, $3, 'DANG_CHAY', tg_bd, ca_truong_id, chuyen_truong${coToIn ? ', to_in_id' : ''}, $4, $5
         FROM phieu_san_xuat WHERE id = $1 RETURNING id`.replace(/\s+/g, ' '),
      [g.phieu_id, id, maPhieu, `[Tách từ ${g.ma_lenh_san_xuat} — khác nhà gia công]`, actorId]);
    phieuId = p.id;
    await client.query(
      `UPDATE phan_cong_san_xuat SET phieu_san_xuat_id = $2, updated_date = CURRENT_TIMESTAMP, updated_by = $4
        WHERE phieu_san_xuat_id = $1 AND dot_vai_ve_id = ANY($3::uuid[])`.replace(/\s+/g, ' '),
      [g.phieu_id, phieuId, dotIds, actorId]);
  }
  await client.query(
    `UPDATE vai_huy SET lenh_san_xuat_id = $2, phieu_san_xuat_id = COALESCE($4, phieu_san_xuat_id)
      WHERE lenh_san_xuat_id = $1 AND dot_vai_ve_id = ANY($3::uuid[])`.replace(/\s+/g, ' '), [g.id, id, dotIds, phieuId]);
  return { id, phieuId };
}

// ─── TÁCH 1 LỆNH RA KHỎI LỆNH GỘP (19/11/2026) ───────────────────────────────────────────────────────────────
// Lệnh ĐÍCH (khóa khi có `client`): SL = Σ dòng đợt · đã in = Σ tem sống (mọi phiếu, cùng luật `manualentry.updateReleaseTx`).
async function docDichTachGop(lenhId, client = null) {
  const sql = `SELECT ls.id::text AS id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.ngay_ke_hoach, ls.giai_doan,
            COALESCE((SELECT SUM(COALESCE(x.so_luong,0)) FROM lenh_sx_dot_vai x WHERE x.lenh_san_xuat_id = ls.id),0)::int AS sl,
            COALESCE((SELECT SUM(t.so_luong) FROM phieu_san_xuat p JOIN tem t ON t.phieu_san_xuat_id = p.id
              WHERE p.lenh_san_xuat_id = ls.id AND t.trang_thai <> 'HUY'),0)::int AS da_in
       FROM lenh_san_xuat ls WHERE ls.id = $1${client ? ' FOR UPDATE OF ls' : ''}`.replace(/\s+/g, ' ');
  const { rows } = await (client || { query }).query(sql, [lenhId]);
  return rows[0] || null;
}

// Lệnh nguồn CÒN ĐANG GỘP trong đích `dichId`: id nằm trong `GOP_LENH_SX.tu_lenh_ids` của đích, đang HUY, lần gộp MỚI
//   NHẤT (`GOP_VAO_LENH`) trỏ về đích, chưa có `TACH_LENH_GOP` / `HUY_KE_HOACH_GOP` (kế hoạch đã hủy, giữ sản xuất —
//   `planning.huyKeHoachGop`) sau lần gộp đó. `cu_gop` = ảnh chụp nguồn lúc gộp
//   (`phieu_id` có ⇒ nguồn đang chạy, tem đã chuyển sang phiếu đích). `nguonId` lọc 1 lệnh; có `client` ⇒ khóa nguồn.
async function nguonDangGop(dichId, { client = null, nguonId = null } = {}) {
  const sql = `SELECT s.id::text AS id, s.ma_lenh_san_xuat, s.trang_thai, s.ngay_ke_hoach, s.tg_bd_kh, s.tg_kt_kh,
            g.thoi_gian AS tg_gop, g.gia_tri_cu AS cu_gop,
            COALESCE((SELECT SUM(COALESCE(x.so_luong,0)) FROM lenh_sx_dot_vai x WHERE x.lenh_san_xuat_id = s.id),0)::int AS sl
       FROM lenh_san_xuat s
       JOIN LATERAL (SELECT a.thoi_gian, a.gia_tri_cu, a.gia_tri_moi FROM audit_log a
                      WHERE a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = s.id::text AND a.hanh_dong = 'GOP_VAO_LENH'
                      ORDER BY a.thoi_gian DESC LIMIT 1) g ON true
      WHERE s.id IN (SELECT (jsonb_array_elements_text(a2.gia_tri_moi->'tu_lenh_ids'))::uuid FROM audit_log a2
                      WHERE a2.ten_bang = 'lenh_san_xuat' AND a2.id_ban_ghi = $1::text AND a2.hanh_dong = 'GOP_LENH_SX')
        AND s.trang_thai = 'HUY' AND g.gia_tri_moi->>'vao_lenh_id' = $1::text
        AND NOT EXISTS (SELECT 1 FROM audit_log t WHERE t.ten_bang = 'lenh_san_xuat' AND t.id_ban_ghi = s.id::text
                         AND t.hanh_dong IN ('TACH_LENH_GOP', 'HUY_KE_HOACH_GOP') AND t.thoi_gian > g.thoi_gian)
        AND ($2::uuid IS NULL OR s.id = $2::uuid)
      ORDER BY s.ngay_ke_hoach NULLS LAST, s.tg_bd_kh NULLS LAST, s.ma_lenh_san_xuat${client ? ' FOR UPDATE OF s' : ''}`.replace(/\s+/g, ' ');
  const { rows } = await (client || { query }).query(sql, [String(dichId), nguonId]);
  return rows;
}

// Dòng đợt (SL > 0) của các lệnh `ids`: [{ lenh_id, dot_vai_ve_id, so_luong }].
async function dongDotCacLenh(ids, client = null) {
  if (!ids || !ids.length) return [];
  const { rows } = await (client || { query }).query(
    `SELECT lenh_san_xuat_id::text AS lenh_id, dot_vai_ve_id::text AS dot_vai_ve_id, COALESCE(so_luong,0)::int AS so_luong
       FROM lenh_sx_dot_vai WHERE lenh_san_xuat_id = ANY($1::uuid[]) AND COALESCE(so_luong,0) > 0`.replace(/\s+/g, ' '), [ids]);
  return rows;
}

// Đảo 1 lần gộp (cả hai lệnh đã khóa, service đã kiểm đủ SL): mỗi dòng đợt của nguồn TRỪ khỏi dòng cùng đợt của đích
//   (dòng về 0 ở lại — không có quyền DELETE, như `updateReleaseTx`); nguồn sống lại `trangThai`; SL release 2 lệnh = Σ dòng.
async function tachLenhGopTx(client, dich, s, dongNguon, trangThai, actorId) {
  for (const d of dongNguon) {
    // eslint-disable-next-line no-await-in-loop
    const up = await client.query(
      `UPDATE lenh_sx_dot_vai SET so_luong = COALESCE(so_luong,0) - $3, updated_date = CURRENT_TIMESTAMP, updated_by = $4
        WHERE lenh_san_xuat_id = $1 AND dot_vai_ve_id = $2 AND COALESCE(so_luong,0) >= $3`.replace(/\s+/g, ' '),
      [dich.id, d.dot_vai_ve_id, d.so_luong, actorId]);
    if (!up.rowCount) return { thieuDot: d.dot_vai_ve_id };
  }
  await client.query(
    `UPDATE lenh_san_xuat SET trang_thai = $2, updated_date = CURRENT_TIMESTAMP, updated_by = $3 WHERE id = $1`,
    [s.id, trangThai, actorId]);
  for (const lid of [dich.id, s.id]) {
    // eslint-disable-next-line no-await-in-loop
    await client.query(
      `UPDATE lenh_san_xuat SET so_luong_release = (SELECT COALESCE(SUM(so_luong),0) FROM lenh_sx_dot_vai WHERE lenh_san_xuat_id = $1),
              updated_date = CURRENT_TIMESTAMP, updated_by = $2 WHERE id = $1`.replace(/\s+/g, ' '), [lid, actorId]);
  }
  return { thieuDot: null };
}

async function logGopLenhTx(client, lenhId, hanhDong, cu, moi, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, $2, $3::jsonb, $4::jsonb, $5, CURRENT_TIMESTAMP, $5)`.replace(/\s+/g, ' '),
    [String(lenhId), hanhDong, JSON.stringify(cu), JSON.stringify(moi), actorId]
  );
}

// ─── SỬA TEM Ở DANH SÁCH TEM IN (25/10/2026) ─────────────────────────────────────────────────────────────────
// Đọc + KHÓA tem trong transaction (FOR UPDATE) — guard "chưa kiểm" phải kiểm lại sau khi khóa (CLAUDE.md §9).
// `co_kcs` = còn lượt KCS CÒN HIỆU LỰC (hủy xác nhận KCS vẫn giữ dòng `kcs`, chỉ thêm vết HUY_XAC_NHAN ⇒ phải trừ ra).
async function docTemSuaTx(client, temId) {
  const cotLo = (await temCoCot('ma_lo')) ? 't.ma_lo' : 'NULL::text AS ma_lo';
  const cotGc = (await temCoCotGcMauVai()) ? 't.gc_mau_vai' : 'NULL::text AS gc_mau_vai';
  const cotBs = (await temCoCotBoSung()) ? 't.sl_bo_sung_cty, t.sl_bo_sung_khach' : 'NULL::int AS sl_bo_sung_cty, NULL::int AS sl_bo_sung_khach';
  const { rows } = await client.query(
    `SELECT t.id, t.ma_tem, t.so_luong, t.trang_thai, t.phieu_san_xuat_id, t.tem_goc_id, t.ma_ngay_ca, ${cotLo}, ${cotGc}, ${cotBs},
            COALESCE(t.btp_truoc, false) AS btp_truoc, COALESCE(t.btp_cuoi, false) AS btp_cuoi, ${temDaKhoaSql('t')} AS da_khoa,
            to_char(t.ngay_ca, 'YYYY-MM-DD') AS ngay_ca,
            to_char(t.gio_sx_bd, 'HH24:MI') AS gio_sx_bd, to_char(t.gio_sx_kt, 'HH24:MI') AS gio_sx_kt,
            ps.lenh_san_xuat_id, ls.ma_lenh_san_xuat, ls.trang_thai AS lenh_trang_thai,
            ps.chuyen_id AS chuyen_phieu_id, ${await chuyenTemSql()} AS chuyen_id,
            (COALESCE(t.sl_kcs_dat,0) + COALESCE(t.sl_kcs_sua,0) + COALESCE(t.sl_kcs_huy,0)
              + COALESCE(t.sl_oqc_dat,0) + COALESCE(t.sl_da_giao,0)) > 0 AS da_kiem,
            EXISTS (SELECT 1 FROM kcs k WHERE k.tem_id = t.id AND NOT EXISTS (SELECT 1 FROM audit_log zh
              WHERE zh.ten_bang = 'kcs' AND zh.hanh_dong = 'HUY_XAC_NHAN' AND zh.id_ban_ghi = k.id::text)) AS co_kcs
       FROM tem t
       JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
       JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
      WHERE t.id = $1
      FOR UPDATE OF t`.replace(/\s+/g, ' '),
    [temId]
  );
  return rows[0] || null;
}

// Ghi các trường đã sửa (chỉ trường có trong `d`) + đổi SL phơi của phiên đang phơi theo SL mới.
async function capNhatTemSuaTx(client, temId, d, actorId) {
  const sets = [];
  const p = [temId, actorId];
  const dat = (cot, v, ep = '') => { p.push(v); sets.push(`${cot} = $${p.length}${ep}`); };
  if ('soLuong' in d) dat('so_luong', d.soLuong);
  if ('maNgayCa' in d) { dat('ma_ngay_ca', d.maNgayCa); dat('ngay_ca', d.ngayCa, '::date'); }
  if ('gioBd' in d) dat('gio_sx_bd', d.gioBd, '::time');
  if ('gioKt' in d) dat('gio_sx_kt', d.gioKt, '::time');
  if ('chuyenRiengId' in d) dat('chuyen_id', d.chuyenRiengId, '::uuid');
  if ('gcMauVai' in d) dat('gc_mau_vai', d.gcMauVai);
  // SL bổ sung do công ty / khách CỦA TEM (mig 135) — service đã kiểm có cột.
  if ('slBsCty' in d) dat('sl_bo_sung_cty', d.slBsCty);
  if ('slBsKhach' in d) dat('sl_bo_sung_khach', d.slBsKhach);
  // Cờ BTP (22/12/2026 — Sửa tem chọn Thường / BTP trước / BTP cuối): luôn ghi CẶP, không bao giờ cả 2 cùng true.
  if ('btpTruoc' in d) { dat('btp_truoc', !!d.btpTruoc); dat('btp_cuoi', !!d.btpCuoi); }
  if (!sets.length) return;
  await client.query(`UPDATE tem SET ${sets.join(', ')}, updated_date = CURRENT_TIMESTAMP, updated_by = $2 WHERE id = $1`, p);
  // Tem 17 của tem này đi cùng chuyền (cùng phiếu, mỗi tem con mang giá trị riêng).
  if ('chuyenRiengId' in d) {
    await client.query('UPDATE tem SET chuyen_id = $2::uuid, updated_date = CURRENT_TIMESTAMP, updated_by = $3 WHERE tem_goc_id = $1',
      [temId, d.chuyenRiengId, actorId]);
  }
  if ('soLuong' in d) {
    await client.query(
      `UPDATE tem_xe_phoi SET so_luong_phoi = $2, updated_date = CURRENT_TIMESTAMP, updated_by = $3
        WHERE tem_id = $1 AND trang_thai = 'DANG_PHOI'`, [temId, d.soLuong, actorId]);
  }
}

// ĐỔI MÃ LÔ THEO MÃ NGÀY CA MỚI (28/10/2026 — lỗi "mã lô không theo ngày ca người dùng nhập": Sửa tem đổi `ma_ngay_ca`
//   mà giữ `ma_lo` lúc in). Cùng NGÀY (6 số đầu) ⇒ chỉ thay phần mã ngày ca, GIỮ 4 số thứ tự; khác ngày ⇒ cấp số mới ở bộ
//   đếm của ngày mới (`capMaLo`) — giữ số cũ có thể trùng mã lô tem in ngày đó. Tem chưa có mã lô ⇒ không cấp. Gương:
//   script `database/scripts/sua_ma_lo_theo_ngay_ca.sql`. Trả { cu, moi } hoặc null (không đổi).
async function doiMaLoTheoNgayCaTx(client, { id, ma_tem: maTem, ma_lo: cu }, maNgayCaMoi) {
  if (!cu || !(await coMaLo())) return null;
  const m = /^L([^-]*)-(.+)$/.exec(String(cu));
  const moiCa = chuanNgayCa(maNgayCaMoi);
  if (!moiCa) return null;
  let moi;
  if (m && khoaDemLo(m[1]) === khoaDemLo(moiCa)) moi = `L${moiCa}-${m[2]}`;
  else moi = await capMaLo(client, { maNgayCa: moiCa, maTem });
  if (!moi || moi === cu) return null;
  await client.query('UPDATE tem SET ma_lo = $2 WHERE id = $1', [id, moi]);
  return { cu, moi };
}

// CHỐT PHÂN CÔNG LÚC IN (27/11/2026, người dùng chốt: "tem ở sản xuất lấy theo phân công thợ ở tem in"): ngay khi tạo tem
//   (phân công đầu ca đã áp vào phiếu ở `kiemThoInPhanCong`) chụp ca trưởng · chuyền trưởng · thợ in · tổ in của PHIẾU lúc đó
//   vào `tem_phan_cong` · `CHOT_PHAN_CONG_LUC_IN` ⇒ `PCT_LATERAL` đọc ảnh chụp này thay cho phân công HIỆN TẠI của phiếu (phân
//   công đầu ca sau ghi đè phiếu đang chạy — ca thật 152608087214: in lúc ca Huỳnh Tấn Khá, sáng sau phiếu thành Chau Sao).
//   Sửa tem (`SUA_PHAN_CONG_TEM`, mới hơn) vẫn thắng. KHÔNG phải "phân công riêng" (`phanCongSf0.rieng` chỉ xét SUA_…).
//   Chỉ tem GỐC; bọc SAVEPOINT — lỗi ghi vết không được làm hỏng lượt in.
async function chotPhanCongTemTx(client, temId, actorId) {
  try {
    await client.query('SAVEPOINT chot_pc_tem');
    await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
       SELECT 'tem_phan_cong', t.id::text, 'CHOT_PHAN_CONG_LUC_IN',
              jsonb_build_object('ca_truong_id', ps.ca_truong_id, 'chuyen_truong', ps.chuyen_truong,
                'tho_in', (SELECT string_agg(DISTINCT pc.tho_in, ', ') FROM phan_cong_san_xuat pc
                            WHERE pc.phieu_san_xuat_id = ps.id AND COALESCE(pc.tho_in, '') <> ''),
                'to_in_id', to_jsonb(ps)->>'to_in_id', 'nguon', 'LUC_IN'),
              $2, CURRENT_TIMESTAMP, $2
         FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
        WHERE t.id = $1 AND t.tem_goc_id IS NULL`.replace(/\s+/g, ' '),
      [temId, actorId || null]);
    await client.query('RELEASE SAVEPOINT chot_pc_tem');
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT chot_pc_tem').catch(() => {});
    console.error(`[chot-phan-cong-tem] ✗ Không chốt được phân công lúc in của tem ${temId}: ${e.message}`);
  }
}

// Ghi PHÂN CÔNG RIÊNG của tem (gốc) — xem `PCT_LATERAL`. `pc` = { ca_truong_id, chuyen_truong, tho_in, to_in_id? }.
async function ghiPhanCongTemTx(client, temId, pc, cu, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem_phan_cong', $1, 'SUA_PHAN_CONG_TEM', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`.replace(/\s+/g, ' '),
    [String(temId), JSON.stringify(cu || {}), JSON.stringify(pc), actorId]
  );
}

async function logSuaTemTx(client, temId, cu, moi, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem', $1, 'SUA_TEM', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`.replace(/\s+/g, ' '),
    [String(temId), JSON.stringify(cu), JSON.stringify(moi), actorId]
  );
}

async function getTemForCancel(temId) {
  const { rows } = await query(
    `SELECT t.id, t.ma_tem, t.so_luong, t.trang_thai, t.phieu_san_xuat_id, ${temDaKhoaSql('t')} AS da_khoa,
            ps.lenh_san_xuat_id, ls.ma_lenh_san_xuat,
            COALESCE(t.sl_kcs_dat,0) AS sl_kcs_dat, COALESCE(t.sl_kcs_sua,0) AS sl_kcs_sua,
            COALESCE(t.sl_kcs_huy,0) AS sl_kcs_huy, COALESCE(t.sl_oqc_dat,0) AS sl_oqc_dat,
            COALESCE(t.sl_da_giao,0) AS sl_da_giao
     FROM tem t
     JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     WHERE t.id = $1`.replace(/\s+/g, ' '),
    [temId]
  );
  return rows[0] || null;
}

// KHÓA / MỞ KHÓA TAY THEO TỪNG TEM (18/11/2026, `utils/khoaTem.js`): trạng thái hiện tại của các tem + ghi lượt đổi.
async function getTemKhoaMany(temIds) {
  const { rows } = await query(
    `SELECT t.id, t.ma_tem, ${temDaKhoaSql('t')} AS da_khoa, ${khoaTayHdSql('t')} AS khoa_tay_hd
       FROM tem t WHERE t.id::text = ANY($1::text[])`.replace(/\s+/g, ' '),
    [temIds]
  );
  return rows;
}
async function ghiKhoaTem(tems, { bang, hd, khoa, ly, actorId }) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian)
     SELECT $1, x.id, $2, jsonb_build_object('da_khoa', x.cu),
            jsonb_build_object('ma_tem', x.ma, 'da_khoa', $3::boolean, 'ly_do', $4::text), $5, CURRENT_TIMESTAMP
       FROM unnest($6::text[], $7::text[], $8::boolean[]) AS x(id, ma, cu)`.replace(/\s+/g, ' '),
    [bang, hd, khoa, ly, actorId, tems.map((t) => String(t.id)), tems.map((t) => t.ma_tem), tems.map((t) => !!t.da_khoa)]
  );
}

// Ghi audit_log hủy lệnh in tem (forward-only).
// `extra` (14/10/2026) = ảnh chụp để "Mở lại tem": `trang_thai_cu` (IN/DANG_PHOI/DA_KHO) + `xe_phoi_ids` vừa gỡ.
async function logTemCancel(temId, maTem, lyDo, actorId, extra = {}) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem', $1, 'HUY_IN_TEM', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(temId), JSON.stringify({ ma_tem: maTem, ly_do: lyDo || null, ...extra }), actorId]
  );
}

// Hủy xác nhận chạy (bấm nhầm): soft-cancel phiếu → HUY (không xóa vì thiếu quyền DELETE).
async function cancelPhieuStart(client, phieuId, actorId) {
  await client.query(
    "UPDATE phieu_san_xuat SET trang_thai='HUY', tg_kt=CURRENT_TIMESTAMP, updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1",
    [phieuId, actorId]
  );
}

// Ghi audit_log hủy xác nhận chạy (đưa lệnh về chờ chạy).
async function logUndoStart(phieuId, maLenh, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('phieu_san_xuat', $1, 'HUY_XAC_NHAN_CHAY', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(phieuId), JSON.stringify({ ma_lenh: maLenh || null }), actorId]
  );
}

// Ghi audit_log chạy đặc biệt (bỏ Test Run — chỉ thị đặc biệt, khởi chạy từ RELEASE_1).
async function logChayDacBiet(lenhId, maLenh, lyDo, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, 'CHAY_DAC_BIET_BO_TEST', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(lenhId), JSON.stringify({ ma_lenh: maLenh || null, ly_do: lyDo || null }), actorId]
  );
}

// Ghi audit_log đóng lệnh sản xuất (Chạy hoàn tất cưỡng bức khi lệch số lượng).
async function logCloseProduction(phieuId, maLenh, lyDo, printed, target, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('phieu_san_xuat', $1, 'DONG_LENH_SX', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(phieuId), JSON.stringify({ ma_lenh: maLenh || null, ly_do: lyDo || null, da_in: printed, sl_release: target }), actorId]
  );
}

// ----- MỞ LẠI LỆNH SẢN XUẤT (đóng nhầm / cần in tiếp) — trong 2 ngày gần nhất -----
// Phiếu đã HOÀN TẤT gần đây (≤ 2 ngày) — mở lại được để in tiếp, giữ nguyên số liệu.
async function listReopenCandidates() {
  const { rows } = await query(
    `SELECT ps.id AS phieu_id, ps.ma_phieu_san_xuat, ps.tg_kt, ls.id AS lenh_id, ls.ma_lenh_san_xuat,
            ls.so_luong_release AS target, cs.ma_chuyen, cs.ten_chuyen,
            info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan,
            info.mau_vai, info.kich_vai, info.kich_phim,
            (SELECT COALESCE(SUM(t.so_luong),0)::int FROM tem t
               WHERE t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY') AS printed
     FROM phieu_san_xuat ps
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     JOIN chuyen_san_xuat cs ON cs.id = ps.chuyen_id
     ${PHAN_INFO_LATERAL}
     WHERE ps.trang_thai = 'HOAN_TAT' AND ps.tg_kt >= now() - interval '2 days'
     ORDER BY ps.tg_kt DESC`
  );
  return rows;
}

// ─── LỊCH SỬ CHẠY HOÀN TẤT (28/10/2026, người dùng: "cho thêm lịch sử phần in bấm đã hoàn tất, bấm để mở lại, có bộ lọc,
// lọc theo barcode đầy đủ") ────────────────────────────────────────────────────────────────────────────────────────────
// 1 dòng / PHIẾU đang HOAN_TAT có `tg_kt` trong khoảng ngày (giờ VN). Lọc server + phân trang.
//   · `barcode` = KHỚP CHÍNH XÁC 1 mã quét: mã tem bất kỳ của phiếu (12 số ⇒ so 10 số sau, nhãn 15/16/17 cùng tem) ·
//     code phần · mã TDTHĐH (từng mã trong danh sách — `sqlKhopMa`) · mã HSKT · mã đợt READY · mã lệnh · mã phiếu.
//   · `search` = gần đúng (`mauTim`) trên code phần · mã hàng · màu · kích · khách · đơn · mã lệnh · chuyền.
//   · `kieu` = cách phiếu kết thúc: NGUNG (Ngừng lệnh chạy) · TRA_VE (Trả về Kế hoạch khi đang chạy) · HOAN_TAT.
//   · `mo_lai_duoc` = gương guard `docMoLaiPhieuTx`: lệnh chưa HUY, không phiếu nào khác của lệnh đang chạy, đây là phiếu
//     mới nhất (không HUY) của lệnh.
const MO_LAI_PHIEU_SQL = `(ls.trang_thai <> 'HUY'
    AND NOT EXISTS (SELECT 1 FROM phieu_san_xuat p2 WHERE p2.lenh_san_xuat_id = ls.id AND p2.id <> ps.id AND p2.trang_thai = 'DANG_CHAY')
    AND NOT EXISTS (SELECT 1 FROM phieu_san_xuat p3 WHERE p3.lenh_san_xuat_id = ls.id AND p3.id <> ps.id
                      AND p3.trang_thai <> 'HUY' AND p3.created_date > ps.created_date))`.replace(/\s+/g, ' ');
async function listLichSuHoanTat({ tuNgay, denNgay, barcode = '', search = '', chuyenId = '', limit = 20, offset = 0 }) {
  const { sqlKhopMa } = require('../../utils/maPhanIn');
  const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
  const p = [];
  const dk = ["ps.trang_thai = 'HOAN_TAT'"];
  const b = String(barcode || '').trim();
  // Quét barcode = tìm 1 phần in cụ thể ⇒ BỎ lọc ngày (phiếu hoàn tất ngày nào cũng ra).
  if (!b) { p.push(tuNgay, denNgay); dk.push(`(ps.tg_kt ${VN})::date BETWEEN $1::date AND $2::date`); }
  if (b) {
    p.push(b); const i = `$${p.length}`;
    dk.push(`(ls.ma_lenh_san_xuat = ${i} OR ps.ma_phieu_san_xuat = ${i}
      OR EXISTS (SELECT 1 FROM tem tb WHERE tb.phieu_san_xuat_id = ps.id
                  AND (tb.ma_tem = ${i} OR (${i} ~ '^[0-9]{12}$' AND tb.ma_tem ~ '^[0-9]{12}$' AND right(tb.ma_tem, 10) = right(${i}, 10))))
      OR EXISTS (SELECT 1 FROM lenh_sx_dot_vai lb JOIN dot_vai_ve db ON db.id = lb.dot_vai_ve_id
                  JOIN phan_in pb ON pb.id = db.phan_in_id
                  LEFT JOIN hskt_phan_in hb ON hb.phan_in_id = pb.id AND hb.dang_hoat_dong
                  LEFT JOIN ho_so_ky_thuat sb ON sb.id = hb.hskt_id AND sb.dang_hoat_dong
                 WHERE lb.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id)
                   AND (upper(pb.ma_phan) = upper(${i}) OR ${sqlKhopMa('pb.barcode', i)} OR db.barcode = ${i} OR sb.barcode_hskt = ${i})))`);
  }
  const s = String(search || '').trim();
  if (s) {
    p.push(mauTim(s)); const i = `$${p.length}`;
    dk.push(`(ls.ma_lenh_san_xuat ~* ${i} OR COALESCE(cs.ma_chuyen,'') ~* ${i} OR COALESCE(cs.ten_chuyen,'') ~* ${i}
      OR EXISTS (SELECT 1 FROM lenh_sx_dot_vai ls_s JOIN dot_vai_ve dv_s ON dv_s.id = ls_s.dot_vai_ve_id
                  JOIN phan_in pin_s ON pin_s.id = dv_s.phan_in_id JOIN ma_hang mh_s ON mh_s.id = pin_s.ma_hang_id
                  JOIN don_hang dh_s ON dh_s.id = mh_s.don_hang_id JOIN khach_hang kh_s ON kh_s.id = dh_s.khach_hang_id
                 WHERE ls_s.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id)
                   AND concat_ws(' ', pin_s.ma_phan, mh_s.ma_hang, pin_s.mau_vai, pin_s.kich_vai, pin_s.kich_phim,
                                 kh_s.ten_khach_hang, dh_s.ma_don_hang, dh_s.so_po) ~* ${i}))`);
  }
  if (chuyenId) { p.push(chuyenId); dk.push(`ps.chuyen_id = $${p.length}::uuid`); }
  const where = dk.join(' AND ');
  const FROM = `FROM phieu_san_xuat ps
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, ls.chuyen_id)`;
  const [{ rows: dem }, { rows }] = await Promise.all([
    query(`SELECT count(*)::int AS n ${FROM} WHERE ${where}`.replace(/\s+/g, ' '), p),
    query(`SELECT ps.id AS phieu_id, ps.ma_phieu_san_xuat, ps.tg_bd, ps.tg_kt, ls.id AS lenh_id, ls.ma_lenh_san_xuat,
            ls.trang_thai AS lenh_trang_thai, ls.so_luong_release AS target, cs.ma_chuyen, cs.ten_chuyen,
            info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai, info.kich_phim,
            ${PHAN_AGG} AS ds_ma_phan, ${MA_VACH_PIN_LENH('ls.id')} AS ma_vach_pin,
            (SELECT COALESCE(SUM(t.so_luong),0)::int FROM tem t
               WHERE t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY' AND t.tem_goc_id IS NULL) AS printed,
            (SELECT count(*)::int FROM tem t WHERE t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY' AND t.tem_goc_id IS NULL) AS so_tem,
            COALESCE(ht.nguoi, ndu.ho_ten) AS nguoi_hoan_tat,
            CASE WHEN EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = ls.id::text
                                AND a.hanh_dong = 'TRA_VE_KE_HOACH_SX' AND a.thoi_gian BETWEEN ps.tg_kt - interval '1 minute' AND ps.tg_kt + interval '1 minute')
                 THEN 'TRA_VE'
                 WHEN EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = ls.id::text
                                AND a.hanh_dong = 'NGUNG_LENH_CHAY' AND a.thoi_gian BETWEEN ps.tg_kt - interval '1 minute' AND ps.tg_kt + interval '1 minute')
                 THEN 'NGUNG' ELSE 'HOAN_TAT' END AS kieu,
            ${MO_LAI_PHIEU_SQL} AS mo_lai_duoc
     ${FROM}
     LEFT JOIN nguoi_dung ndu ON ndu.id = ps.updated_by
     LEFT JOIN LATERAL (
       SELECT CASE WHEN a.gia_tri_moi->>'tu_dong' = 'true' THEN 'Hệ thống (tự động)' ELSE nd.ho_ten END AS nguoi
         FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
        WHERE a.ten_bang = 'phieu_san_xuat' AND a.id_ban_ghi = ps.id::text AND a.hanh_dong = 'CHAY_HOAN_TAT'
        ORDER BY a.thoi_gian DESC LIMIT 1
     ) ht ON true
     ${PHAN_INFO_LATERAL}
     WHERE ${where}
     ORDER BY ps.tg_kt DESC, ps.id
     LIMIT ${Number(limit) || 20} OFFSET ${Number(offset) || 0}`.replace(/\s+/g, ' '), p),
  ]);
  return { rows, total: dem[0] ? dem[0].n : 0 };
}

// Mở lại phiếu từ LỊCH SỬ (28/10/2026): khóa LỆNH rồi đọc lại TRONG transaction — guard đối xứng `MO_LAI_PHIEU_SQL`.
async function docMoLaiPhieuTx(client, phieuId) {
  const { rows: [ph] } = await client.query('SELECT lenh_san_xuat_id FROM phieu_san_xuat WHERE id = $1', [phieuId]);
  if (!ph) return null;
  await client.query('SELECT 1 FROM lenh_san_xuat WHERE id = $1 FOR UPDATE', [ph.lenh_san_xuat_id]);
  const { rows } = await client.query(
    `SELECT ps.id, ps.trang_thai, ps.tg_kt, ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.trang_thai AS lenh_trang_thai,
            ${MO_LAI_PHIEU_SQL} AS mo_lai_duoc
       FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id WHERE ps.id = $1`.replace(/\s+/g, ' '),
    [phieuId]);
  return rows[0] || null;
}

// Ghi vết bấm Chạy hoàn tất (28/10/2026) — nguồn cột "Người hoàn tất" của Lịch sử hoàn tất (trước đó chỉ có `updated_by`).
async function logChayHoanTat(phieuId, maLenh, daIn, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('phieu_san_xuat', $1, 'CHAY_HOAN_TAT', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(phieuId), JSON.stringify({ ma_lenh: maLenh || null, da_in: daIn }), actorId]
  );
}

// Phiếu + thông tin lệnh (để mở lại / ngừng lệnh chạy).
async function getPhieuFull(phieuId) {
  const { rows } = await query(
    `SELECT ps.id, ps.trang_thai, ps.tg_kt, ps.lenh_san_xuat_id, ls.ma_lenh_san_xuat, ls.trang_thai AS lenh_trang_thai
     FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     WHERE ps.id = $1`.replace(/\s+/g, ' '),
    [phieuId]
  );
  return rows[0] || null;
}

// Mở lại 1 phiếu đã hoàn tất: phiếu HOAN_TAT → DANG_CHAY (giữ tem/số lượng) + lệnh về SAN_XUAT.
async function reopenPhieuTx(client, phieuId, lenhId, actorId) {
  await client.query(
    "UPDATE phieu_san_xuat SET trang_thai='DANG_CHAY', tg_kt=NULL, updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1",
    [phieuId, actorId]
  );
  await client.query(
    "UPDATE lenh_san_xuat SET trang_thai='SAN_XUAT', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1",
    [lenhId, actorId]
  );
}

// Ghi audit_log mở lại lệnh sản xuất. `extra` (28/10/2026, Lịch sử hoàn tất) = { ly_do, nguon }.
async function logReopenProduction(phieuId, maLenh, actorId, extra = {}) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('phieu_san_xuat', $1, 'MO_LAI_LENH_SX', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(phieuId), JSON.stringify({ ma_lenh: maLenh || null, ...extra }), actorId]
  );
}

// MỞ LẠI PHIẾU ĐÃ HỦY (24/12/2026 — đảo `cancelPhieuStart`): khóa lệnh rồi phiếu, trả trạng thái để service kiểm.
async function docPhieuHuyTx(client, phieuId) {
  const { rows: [ph] } = await client.query('SELECT lenh_san_xuat_id FROM phieu_san_xuat WHERE id = $1', [phieuId]);
  if (!ph) return null;
  await client.query('SELECT 1 FROM lenh_san_xuat WHERE id = $1 FOR UPDATE', [ph.lenh_san_xuat_id]);
  const { rows } = await client.query(
    `SELECT ps.id, ps.ma_phieu_san_xuat, ps.trang_thai, ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.trang_thai AS lenh_trang_thai,
            EXISTS (SELECT 1 FROM phieu_san_xuat p2 WHERE p2.lenh_san_xuat_id = ls.id AND p2.id <> ps.id AND p2.trang_thai = 'DANG_CHAY') AS co_phieu_chay
       FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id WHERE ps.id = $1`.replace(/\s+/g, ' '), [phieuId]);
  return rows[0] || null;
}
async function moLaiPhieuHuyTx(client, { phieuId, lenhId, trangThai, tgKt, maLenh, lyDo }, actorId) {
  await client.query(
    'UPDATE phieu_san_xuat SET trang_thai = $2, tg_kt = $3::timestamptz, updated_by = $4, updated_date = CURRENT_TIMESTAMP WHERE id = $1',
    [phieuId, trangThai, trangThai === 'HOAN_TAT' ? (tgKt || new Date()) : null, actorId]);
  await client.query(
    "UPDATE lenh_san_xuat SET trang_thai = 'SAN_XUAT', updated_by = $2, updated_date = CURRENT_TIMESTAMP WHERE id = $1", [lenhId, actorId]);
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('phieu_san_xuat', $1, 'MO_LAI_XAC_NHAN_CHAY', $2::jsonb, $3, clock_timestamp(), $3)`.replace(/\s+/g, ' '),
    [String(phieuId), JSON.stringify({ ma_lenh: maLenh, trang_thai: trangThai, ly_do: lyDo }), actorId]);
}

// Ghi audit_log ngừng lệnh chạy (đưa lệnh về chờ chạy để in hàng gấp) — kèm SL đã in + thời điểm.
async function logPauseLenhChay(lenhId, maLenh, printed, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, 'NGUNG_LENH_CHAY', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(lenhId), JSON.stringify({ ma_lenh: maLenh || null, da_in: printed }), actorId]
  );
}

// Dữ liệu in NHÃN TEM (thông tin tem + phần in + lệnh + người in).
// Giờ/tuần VN của 1 tem (để suy ca) — query nhẹ riêng, tách khỏi query nhãn (IPS-safe).
// `loai_chuyen` (mig 112): loại chuyền của LỆNH (cùng nguồn `duLieuGhiInTem`) — tuần có cài ca riêng
// Máy/Bàn/Robot thì ca suy theo loại đó (`utils/ca.js loaiCaCua`).
async function caPartsForTem(temId) {
  const { rows } = await query(
    `SELECT EXTRACT(HOUR    FROM t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS ca_gio,
            EXTRACT(MINUTE  FROM t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS ca_phut,
            EXTRACT(ISOYEAR FROM t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS ca_nam,
            EXTRACT(WEEK    FROM t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS ca_tuan,
            ${loaiChuyenTinhCaSql('lc.ma_loai', 'cs.ma_chuyen')} AS loai_chuyen
     FROM tem t
     LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
     LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
     WHERE t.id = $1`.replace(/\s+/g, ' '),
    [temId]
  );
  return rows[0] || {};
}

// Dữ liệu nhãn tem. `dotVaiId` (tùy chọn) = in tem cho ĐỢT VẢI cụ thể của lệnh GOM SET → nhãn lấy
// đúng khách/đơn/mã hàng/màu/kích của phần in đó thay vì phần in đại diện (PHAN_INFO_LATERAL LIMIT 1).
// ⚠ Bảng `tem` KHÔNG lưu đợt vải (theo chốt "giữ schema như cũ") ⇒ chỉ nhãn IN NGAY LÚC ĐÓ mới đúng
// phần in; in lại từ danh sách "Tem đã in" (không truyền dotVaiId) sẽ hiện phần in đại diện.
// NGÀY CHỨNG TỪ của tem (trường tem `ngay_ct`, 02/11/2026): tem không có cột này ⇒ lấy dòng audit MỚI NHẤT mang ngày CT:
// `NGAY_CT_TEM` (ghi cùng transaction in tem — vì lượt báo ERP chạy NGẦM, lúc in nhãn có thể chưa có dòng ERP) ·
// `SUA_TEM` (Sửa tem đổi ngày CT) · `ERP_GHI_IN_TEM(_LOI)` (tem in trước đó + "Sửa & gửi"; `gui.Ngayct` có 2 dạng
// `YYYY/MM/DD…` và `YYYY-MM-DDT…Z` = giờ VN). Tem 17 lấy của TEM GỐC. Trả chuỗi không múi giờ ⇒ JS đọc đúng 00:00 local.
const NGAY_CT_TEM_SQL = `(SELECT replace(left(COALESCE(a.gia_tri_moi->>'ngay_ct', a.gia_tri_moi->'gui'->>'Ngayct', a.gia_tri_moi->'payload'->>'Ngayct'), 10), '/', '-') || 'T00:00:00'
  FROM audit_log a WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = COALESCE(t.tem_goc_id, t.id)::text
    AND a.hanh_dong IN ('NGAY_CT_TEM', 'SUA_TEM', 'ERP_GHI_IN_TEM', 'ERP_GHI_IN_TEM_LOI')
    AND COALESCE(a.gia_tri_moi->>'ngay_ct', a.gia_tri_moi->'gui'->>'Ngayct', a.gia_tri_moi->'payload'->>'Ngayct') IS NOT NULL
  ORDER BY a.thoi_gian DESC LIMIT 1)`;

// NGÀY CHỨNG TỪ HIỆN TẠI của 1 tem ('YYYY-MM-DD') — cùng luật `NGAY_CT_TEM_SQL` (dòng audit MỚI NHẤT mang ngày CT); không có dòng
//   nào ⇒ ngày in lần đầu (`log_tem`) ⇒ ngày tạo tem. Dùng khi GỬI LẠI SF0 mà người dùng KHÔNG đổi ngày CT (Sửa tem, mở lại tem,
//   vải theo tem…) ⇒ ERP giữ nguyên ngày cũ. Trước đây lấy `Ngayct` của dòng SF0 thành công cuối: dòng đó thiếu ngày ⇒ `now()`
//   (đổi sang hôm nay), và đổi ngày CT mà lượt gửi lỗi ⇒ lần sửa sau quay về ngày cũ hơn.
const NGAY_CT_COT = "COALESCE(a.gia_tri_moi->>'ngay_ct', a.gia_tri_moi->'gui'->>'Ngayct', a.gia_tri_moi->'payload'->>'Ngayct')";
async function ngayCtHienTaiCuaTem(temId) {
  const { rows } = await query(
    `SELECT COALESCE(
        (SELECT replace(left(${NGAY_CT_COT}, 10), '/', '-') FROM audit_log a
          WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = COALESCE(t.tem_goc_id, t.id)::text
            AND a.hanh_dong IN ('NGAY_CT_TEM', 'SUA_TEM', 'ERP_GHI_IN_TEM', 'ERP_GHI_IN_TEM_LOI') AND ${NGAY_CT_COT} IS NOT NULL
          ORDER BY a.thoi_gian DESC LIMIT 1),
        (SELECT to_char((min(lt.tg_in) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') FROM log_tem lt WHERE lt.tem_id = t.id),
        to_char((t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD')) AS ngay_ct
       FROM tem t WHERE t.id = $1::uuid`.replace(/\s+/g, ' '),
    [String(temId)]
  );
  const v = rows[0] && rows[0].ngay_ct;
  return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

// Ghi ngày CT người in vừa nhập, TRONG transaction in tem. Không có giá trị (đường không qua guard) ⇒ bỏ qua.
async function logNgayCtTem(client, temId, ngayCt, actorId) {
  const v = String(ngayCt || '').trim().slice(0, 10);
  if (!v) return;
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem', $1, 'NGAY_CT_TEM', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(temId), JSON.stringify({ ngay_ct: v }), actorId]
  );
}

async function getTemLabelData(temId, dotVaiId = null) {
  const INFO = dotVaiId
    ? `
  LEFT JOIN LATERAL (
    SELECT kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, dh.bo_phan_bh,
           pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.ma_phan, pin.so_luong_don_hang,
           dv.nha_gia_cong, dv.so_luong_vai_ve
    FROM lenh_sx_dot_vai lsd
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    WHERE lsd.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id) AND dv.id = $2::uuid
    LIMIT 1
  ) info ON true`
    : PHAN_INFO_LATERAL;
  const params = dotVaiId ? [temId, dotVaiId] : [temId];
  // Mã lô (mig 114): tem 17 (sửa đạt) không có mã riêng ⇒ lấy lô của TEM GỐC để nhãn tem sửa vẫn in được lô.
  const cotMaLo = (await temCoCot('ma_lo'))
    ? 'COALESCE(t.ma_lo, (SELECT tg.ma_lo FROM tem tg WHERE tg.id = t.tem_goc_id))'
    : 'NULL::text';
  // Mã TỔ IN của phiếu (mig 084, trường tem `ma_to` — 14/10/2026). Dò cột: chưa có ⇒ NULL (ô tem in trống).
  // 28/10/2026: phân công RIÊNG của tem (Sửa tem) thắng phân công phiếu — `PCT_*`.
  const coTo = await phieuCoCotToIn();
  const cotMaTo = coTo ? `(SELECT ti.ma_to FROM to_in ti WHERE ti.id = ${PCT_TO_ID})` : 'NULL::text';
  const { rows } = await query(
    `SELECT t.id, t.ma_tem, t.so_luong, t.trang_thai, t.created_date, ${cotMaLo} AS ma_lo, ${cotMaTo} AS ma_to,
            ${PCT_CA_ID} AS ca_truong_id, ${coTo ? PCT_TO_ID : 'NULL::uuid'} AS to_in_id, (pct.hd = 'SUA_PHAN_CONG_TEM') AS phan_cong_rieng,
            ls.ma_lenh_san_xuat, cs.id AS chuyen_id, cs.ma_chuyen, cs.ten_chuyen, ps.tg_bd AS tg_bd_in,
            info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan,
            info.mau_vai, info.kich_vai, info.kich_phim, info.so_luong_don_hang,
            info.nha_gia_cong, info.so_luong_vai_ve, info.bo_phan_bh,
            t.gc_mau_vai, t.ma_ngay_ca, t.ngay_ca, ${NGAY_CT_TEM_SQL} AS ngay_ct,
            to_char(t.gio_sx_bd, 'HH24:MI') AS gio_sx_bd,
            to_char(t.gio_sx_kt, 'HH24:MI') AS gio_sx_kt,
            ${PCT_CHUYEN_TRUONG} AS chuyen_truong, ndct.ho_ten AS ca_truong,
            ${PCT_THO_IN(', ')} AS tho_in,
            phoi.tg_bd_phoi, phoi.tg_kt_phoi,
            CASE WHEN phoi.tg_kt_phoi IS NULL THEN NULL
                 ELSE GREATEST(0, ROUND(EXTRACT(EPOCH FROM (phoi.tg_kt_phoi - phoi.tg_bd_phoi)) / 60))::int END AS so_phut_phoi,
            (SELECT nd.ho_ten FROM log_tem lt LEFT JOIN nguoi_dung nd ON nd.id = lt.nguoi_in_id
             WHERE lt.tem_id = t.id ORDER BY lt.tg_in LIMIT 1) AS nguoi_in
     FROM tem t
     JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql({ ls: null })}
     ${PCT_LATERAL}
     LEFT JOIN nguoi_dung ndct ON ndct.id = ${PCT_CA_ID}
     LEFT JOIN LATERAL (
       SELECT txp.tg_bd_phoi, txp.tg_kt_phoi FROM tem_xe_phoi txp
        WHERE txp.tem_id = COALESCE(t.tem_goc_id, t.id)
        ORDER BY txp.tg_bd_phoi DESC LIMIT 1
     ) phoi ON true
     ${INFO}
     WHERE t.id = $1`,
    params
  );
  return rows[0] || null;
}

// Lịch sử in tem của 1 phiếu (in lần đầu + in lại), mới nhất trước.
// Kèm trạng thái tem + thông tin HỦY lệnh in tem (lý do/người/thời gian) từ audit_log.
async function listTemLogByPhieu(phieuId) {
  const { rows } = await query(
    `SELECT lt.id, lt.ma_tem, lt.so_lan_in, lt.ly_do_in_lai, lt.tg_in, nd.ho_ten AS nguoi,
            t.trang_thai AS tem_trang_thai,
            hy.ly_do_huy, hy.nguoi_huy, hy.tg_huy
     FROM log_tem lt
     JOIN tem t ON t.id = lt.tem_id
     LEFT JOIN nguoi_dung nd ON nd.id = lt.nguoi_in_id
     LEFT JOIN LATERAL (
       SELECT a.gia_tri_moi->>'ly_do' AS ly_do_huy, ndh.ho_ten AS nguoi_huy, a.thoi_gian AS tg_huy
       FROM audit_log a LEFT JOIN nguoi_dung ndh ON ndh.id = a.nguoi_thuc_hien_id
       WHERE a.ten_bang='tem' AND a.hanh_dong='HUY_IN_TEM' AND a.id_ban_ghi = t.id::text
       ORDER BY a.thoi_gian DESC LIMIT 1
     ) hy ON true
     WHERE t.phieu_san_xuat_id = $1
     ORDER BY lt.tg_in DESC, lt.so_lan_in DESC`.replace(/\s+/g, ' '),
    [phieuId]
  );
  return rows;
}

async function nextReprint(temId) {
  const { rows } = await query(
    'SELECT COALESCE(MAX(so_lan_in),0)+1 AS lan FROM log_tem WHERE tem_id=$1',
    [temId]
  );
  return rows[0].lan;
}

async function logReprint(temId, maTem, lyDo, soLan, actorId) {
  await query(
    `INSERT INTO log_tem (tem_id, ma_tem, nguoi_in_id, tg_in, so_lan_in, ly_do_in_lai, created_by)
     VALUES ($1,$2,$3,CURRENT_TIMESTAMP,$4,$5,$3)`,
    [temId, maTem, actorId, soLan, lyDo || null]
  );
}

// ĐƯỜNG DỰ PHÒNG khi API mã tem bị TẮT ở Hệ thống > Cài đặt API (mig 083).
// Mặc định mã tem LẤY TỪ ERP (`utils/erpTemBarcode.layBarcodeTem`, barcode 12 số sẵn tiền tố `15`);
// chỉ khi người dùng CHỦ ĐỘNG tắt thì mới rơi về dãy `TEM00123` này.
// ⚠ Tem mang mã này KHÔNG quét được bằng máy quét của ERP (không đúng 12 số) — trong MES thì vẫn
//   quét/tra cứu bình thường nhờ `utils/temPrefix.js` nhận cả 2 định dạng.
async function nextMaTem() {
  // CHỈ tính mã chuẩn '^TEM<digits>$' và ép KIỂU SỐ TRƯỚC khi MAX (tránh so sánh chuỗi '2' > '00003'
  // → sinh mã trùng). Mã tem seed/khác định dạng bị bỏ qua để không làm lệch số.
  const { rows } = await query(
    maKeTiepSql('tem', 'ma_tem', 'TEM', 5)
  );
  return rows[0].ma;
}

// Sinh N mã `TEM00123` LIÊN TIẾP trong 1 lượt — cho lệnh gom set khi API mã tem đang tắt.
// ⚠ Phải có hàm riêng: `nextMaTem()` dùng POOL (không phải client của transaction) nên gọi N lần
//   trước khi mở transaction sẽ trả về **CÙNG một mã** N lần → trùng khóa UNIQUE `ma_tem`.
// ⚠ Vẫn có kẽ hở nếu 2 máy in cùng lúc (dãy này không có bộ đếm nguyên tử như mã ERP) — lúc đó
//   UNIQUE sẽ chặn và lượt in báo lỗi trùng khóa. Chấp nhận: đây là đường dự phòng tạm thời.
async function nextMaTemNhieu(n) {
  const { rows } = await query(
    `SELECT COALESCE(MAX(substring(ma_tem from 4)::int) FILTER (WHERE ma_tem ~ '^TEM[0-9]+$'),0) AS m FROM tem`
  );
  const base = Number(rows[0].m) || 0;
  return Array.from({ length: n }, (_, i) => `TEM${String(base + i + 1).padStart(5, '0')}`);
}

// Đường dự phòng khi CHƯA chạy mig 066: DÒ CỘT TRƯỚC, không try/catch quanh INSERT.
// ⚠ `createTem` chạy TRONG transaction — một lỗi SQL (42703) làm ABORT cả transaction, câu INSERT
// "thử lại" sau đó sẽ chết với 25P02 chứ không cứu được gì. Phải biết trước rồi mới chọn câu lệnh.
// Cache khi ĐÃ có cột (khỏi hỏi lại mỗi lần in); chưa có thì dò lại — sau khi chạy mig 066 là nhận ngay,
// không cần restart BE.
const coCot = {}; // { ten_cot: true } — chỉ cache khi ĐÃ có cột
async function temCoCot(ten) {
  if (coCot[ten]) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='tem' AND column_name=$1 LIMIT 1`.replace(/\s+/g, ' '),
    [ten]
  );
  coCot[ten] = rows.length > 0;
  return coCot[ten];
}
const temCoCotNgayCa = () => temCoCot('ngay_ca');       // mig 066
const temCoCotMaNgayCa = () => temCoCot('ma_ngay_ca');  // mig 068
const temCoCotGcMauVai = () => temCoCot('gc_mau_vai');  // mig 071
// SL bổ sung do công ty / khách THEO TỪNG TEM (mig 135, 16/11/2026) — trước đó số nằm ở đợt vải (`dot_vai_ve.sl_bo_sung_*`).
const temCoCotBoSung = () => temCoCot('sl_bo_sung_cty');

// ─── MÃ LÔ của tem sản xuất (mig 114: cột `tem.ma_lo` + bảng đếm `tem_lo_counter`, 13/10/2026) ───────────────
// Cả cột lẫn bảng đếm cùng 1 migration; chỉ nhớ khi ĐÃ có (chạy mig xong là nhận ngay, không cần restart BE).
let coBangDemLo = false;
async function coMaLo() {
  if (!(await temCoCot('ma_lo'))) return false;
  if (coBangDemLo) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.tables
      WHERE table_schema='public' AND table_name='tem_lo_counter' LIMIT 1`.replace(/\s+/g, ' ')
  );
  coBangDemLo = rows.length > 0;
  return coBangDemLo;
}

// Cấp 1 mã lô cho tem SẮP tạo — chạy TRONG transaction in tem (`client`) ⇒ lượt in rollback thì số cũng trả lại
// (không thủng dãy), 2 máy in cùng lúc xếp hàng trên dòng đếm của ngày đó nên không bao giờ trùng số.
// ⚠ Tính năng PHỤ — không được chặn in tem: bọc SAVEPOINT (lỗi SQL trong transaction là abort cả transaction),
//   hỏng thì lùi về savepoint, ghi log và trả null ⇒ tem vẫn in, chỉ thiếu mã lô. Chưa chạy mig 114 ⇒ null.
async function capMaLo(client, { maNgayCa, maTem }) {
  if (!(await coMaLo())) return null;
  const HOM_NAY = "to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYMMDD')";
  try {
    await client.query('SAVEPOINT sp_ma_lo');
    const { rows } = await client.query(
      `INSERT INTO tem_lo_counter (khoa, so_thu_tu) VALUES (COALESCE($1::varchar, ${HOM_NAY}), 1)
       ON CONFLICT (khoa) DO UPDATE SET so_thu_tu = tem_lo_counter.so_thu_tu + 1, updated_date = now()
       RETURNING khoa, so_thu_tu, ${HOM_NAY} AS ymd`.replace(/\s+/g, ' '),
      [khoaDemLo(maNgayCa)]
    );
    await client.query('RELEASE SAVEPOINT sp_ma_lo');
    const r = rows[0];
    return r ? dungMaLo({ maNgayCa, maTem, stt: r.so_thu_tu, khoa: r.khoa, ymd: r.ymd }) : null;
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT sp_ma_lo').catch(() => {});
    console.error(`[ma-lo] ✗ Không cấp được mã lô cho tem ${maTem} (tem vẫn in, không có mã lô): ${e.message}`);
    return null;
  }
}

// Tạo tem + (mig 066) ngày ca · giờ SX từ→đến · cờ BTP trước/cuối + (mig 068) mã ngày ca
// + (mig 071) GC màu vải + (mig 114) mã lô — tất cả của LƯỢT IN này.
// `congDoanDau` · `loaiKiengId` · `heSoKieng` (mig 126) · `slKieng` (mig 127): tem công đoạn đầu (không vào KCS) + loại /
//   hệ số / SL kiếng người in nhập của tem in kiếng — chỉ ghi cột khi có giá trị (tem thường không đụng cột mới);
//   chưa chạy mig 127 ⇒ bỏ cột SL kiếng (tem vẫn in, ERP nhận số tự tính — `erpGhiInTem.taoPayload`).
// `slBsCty` · `slBsKhach` (mig 135): SL bổ sung do công ty / khách của CHÍNH tem này (null = không nhập).
async function createTem(client, { phieuId, maTem, soLuong, ngayCa, maNgayCa, gioBd, gioKt, btpTruoc, btpCuoi, gcMauVai, congDoanDau, loaiKiengId, heSoKieng, slKieng, slBsCty, slBsKhach }, actorId) {
  const base = [phieuId, maTem, soLuong, actorId];
  if (await temCoCotNgayCa()) {
    const coMa = await temCoCotMaNgayCa();
    const coGc = await temCoCotGcMauVai();
    // Dựng danh sách cột/tham số động theo migration đã chạy (dò cột TRƯỚC, không try/catch quanh INSERT).
    const cot = []; const val = [];
    if (coMa) { cot.push('ma_ngay_ca'); val.push(maNgayCa || null); }
    if (coGc) { cot.push('gc_mau_vai'); val.push((gcMauVai || '').trim() || null); }
    if (congDoanDau) { cot.push('cong_doan_dau'); val.push(true); }
    if (loaiKiengId) {
      cot.push('loai_kieng_id'); val.push(loaiKiengId); cot.push('he_so_kieng'); val.push(heSoKieng);
      if (slKieng != null && (await temCoCot('so_luong_kieng'))) { cot.push('so_luong_kieng'); val.push(slKieng); }
    }
    if ((slBsCty != null || slBsKhach != null) && (await temCoCotBoSung())) {
      cot.push('sl_bo_sung_cty'); val.push(slBsCty ?? null); cot.push('sl_bo_sung_khach'); val.push(slBsKhach ?? null);
    }
    const maLo = await capMaLo(client, { maNgayCa, maTem });
    if (maLo) { cot.push('ma_lo'); val.push(maLo); }
    const themCot = cot.length ? `, ${cot.join(', ')}` : '';
    const themTham = cot.map((_, i) => `,$${10 + i}`).join('');
    const { rows } = await client.query(
      `INSERT INTO tem (phieu_san_xuat_id, ma_tem, so_luong, trang_thai, created_by,
         ngay_ca, gio_sx_bd, gio_sx_kt, btp_truoc, btp_cuoi${themCot})
       VALUES ($1,$2,$3,'IN',$4,$5,$6,$7,$8,$9${themTham}) RETURNING id`,
      [...base, ngayCa || null, gioBd || null, gioKt || null, !!btpTruoc, !!btpCuoi, ...val]
    );
    await chotChuyenTemTx(client, rows[0].id); // chuyền LÚC IN — đổi chuyền phiếu sau này không kéo tem (23/11/2026)
    await chotPhanCongTemTx(client, rows[0].id, actorId); // người LÚC IN — phân công đầu ca sau không kéo tem (27/11/2026)
    return rows[0].id;
  }
  const { rows } = await client.query(
    `INSERT INTO tem (phieu_san_xuat_id, ma_tem, so_luong, trang_thai, created_by)
     VALUES ($1,$2,$3,'IN',$4) RETURNING id`,
    base
  );
  await chotChuyenTemTx(client, rows[0].id);
  await chotPhanCongTemTx(client, rows[0].id, actorId);
  return rows[0].id;
}

// GỢI Ý "ngày ca · giờ SX" cho LƯỢT IN kế tiếp của 1 lệnh (FE điền sẵn, người dùng sửa được).
//   · Ngày ca  ← **BÂY GIỜ** (lúc mở sidebar Sản xuất): ngày hôm nay + ca suy từ giờ hiện tại & loại ca
//                của tuần ISO đó (service ghép). ⚠ CỐ Ý KHÔNG lấy theo `ngay_ke_hoach`/`tg_bd_kh` của
//                lệnh (bản đầu 05/08 lấy theo kế hoạch — SAI): tem in lúc nào thì thuộc ngày ca lúc đó,
//                kế hoạch có thể lệch ngày/ca so với lúc chạy thật.
//   · Giờ BĐ   ← mốc KẾT THÚC của lượt in TRƯỚC (ưu tiên `gio_sx_kt` người nhập, không có thì lấy
//                giờ in tem gần nhất); chưa in tem nào → giờ bắt đầu chạy phiếu.
//   · Giờ KT   ← bây giờ.
// Mọi mốc quy về giờ VN ngay trong SQL (server có thể chạy múi giờ khác — đừng new Date() ở JS).
async function goiYTemMeta(lenhId, phieuId) {
  const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
  const gioKtTem = (await temCoCotNgayCa()) ? "to_char(t.gio_sx_kt,'HH24:MI')" : 'NULL';
  // ⚠ 30/09/2026: CHỈ lấy mốc của HÔM NAY (giờ VN) — tem trước / giờ chạy phiếu từ hôm khác làm "Từ giờ"
  //   thành giờ của ngày cũ (ca thật: tem in 14:19 ngày 18/09 mang từ 15:47 của tem ngày 17/09). Không có
  //   mốc hôm nay ⇒ `gio_bd` NULL, service lùi về GIỜ BẮT ĐẦU CA hiện tại (`utils/ca.js gioBatDauCa`).
  const sql = `WITH p AS (SELECT tg_bd FROM phieu_san_xuat WHERE id=$2::uuid AND (tg_bd ${VN})::date = (now() ${VN})::date),
      t AS (SELECT ${gioKtTem} AS gio_kt_nhap, to_char(t.created_date ${VN},'HH24:MI') AS gio_in
              FROM tem t JOIN phieu_san_xuat ps ON ps.id=t.phieu_san_xuat_id
             WHERE ps.lenh_san_xuat_id=$1 AND t.trang_thai<>'HUY'
               AND (t.created_date ${VN})::date = (now() ${VN})::date
             ORDER BY t.created_date DESC LIMIT 1),
      b AS (SELECT (now() ${VN})::date AS ngay, (now() ${VN}) AS tg),
      lc AS (SELECT ${loaiChuyenTinhCaSql('lc.ma_loai', 'cs.ma_chuyen')} AS ma_loai FROM lenh_san_xuat ls
               LEFT JOIN phieu_san_xuat psc ON psc.id = $2::uuid
               JOIN chuyen_san_xuat cs ON cs.id = COALESCE(psc.chuyen_id, ls.chuyen_id)
               JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id WHERE ls.id = $1)
    SELECT to_char(b.ngay,'YYMMDD') AS ymd, (SELECT ma_loai FROM lc) AS loai_chuyen,
           EXTRACT(HOUR    FROM b.tg)::int    AS gio,
           EXTRACT(MINUTE  FROM b.tg)::int    AS phut,
           EXTRACT(ISOYEAR FROM b.ngay)::int  AS nam,
           EXTRACT(WEEK    FROM b.ngay)::int  AS tuan,
           to_char(b.tg - interval '6 hours','YYMMDD') AS ymd_sx,
           EXTRACT(ISOYEAR FROM (b.tg - interval '6 hours'))::int AS nam_sx,
           EXTRACT(WEEK    FROM (b.tg - interval '6 hours'))::int AS tuan_sx,
           COALESCE(t.gio_kt_nhap, t.gio_in, to_char(p.tg_bd ${VN},'HH24:MI')) AS gio_bd,
           to_char(now() ${VN},'HH24:MI') AS gio_kt
      FROM b LEFT JOIN t ON true LEFT JOIN p ON true`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [lenhId, phieuId || null]);
  return rows[0] || null;
}

// ─── "NHẬP ĐẦU CA": Ngày ca của màn In tem (13/10/2026, người dùng chốt) ───────────────────────────────────────
// Ô này KHÔNG điền sẵn theo giờ: người in nhập 1 LẦN ĐẦU CA, các lượt in sau trong ca điền lại giá trị đó, hết ca thì
// trống lại. Nơi nhớ = `audit_log` (không migration; có sẵn index `(ten_bang, id_ban_ghi)`):
//   ten_bang 'ca_in_tem' · id_ban_ghi = KHÓA LƯỢT CA `<nhóm ca>|<YYMMDD><mã ca>` (vd `MAY|261013C2`, nhóm ca =
//   `utils/ca.js khoaNhomCa` — Máy / Bàn / Robot / Khác cài ca riêng nên nhớ riêng) · hanh_dong 'DAU_CA_IN_TEM' ·
//   gia_tri_moi { ngay_ca }. Dòng MỚI NHẤT của khóa là giá trị đang nhớ (sửa giữa ca ⇒ thêm dòng mới).
// ⚠ Dòng trước 03/11/2026 còn khóa `ngay_ct` — không ai đọc nữa: Ngày chứng từ không còn kế thừa theo ca.
const BANG_DAU_CA = 'ca_in_tem';
async function docDauCa(khoa) {
  const { rows } = await query(
    `SELECT a.gia_tri_moi->>'ngay_ca' AS ngay_ca, a.thoi_gian, nd.ho_ten AS nguoi
       FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
      WHERE a.ten_bang = '${BANG_DAU_CA}' AND a.id_ban_ghi = $1 AND a.hanh_dong = 'DAU_CA_IN_TEM'
      ORDER BY a.thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '),
    [String(khoa)]
  );
  return rows[0] || null;
}
async function ghiDauCa(khoa, { ngayCa }, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('${BANG_DAU_CA}', $1, 'DAU_CA_IN_TEM', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`.replace(/\s+/g, ' '),
    [String(khoa), JSON.stringify({ ngay_ca: ngayCa }), actorId]
  );
}

// ─── PHÂN CÔNG ĐẦU CA THEO CHUYỀN (19/10/2026, người dùng chốt) ─────────────────────────────────────────────────
// "Phân công đầu ca, máy nào nhớ phân công máy đó, sang ca khác mới phân công lại": nhớ ca trưởng / chuyền trưởng /
// thợ in / tổ in theo CHUYỀN × LƯỢT CA. Cùng khuôn `docDauCa` (audit_log, không migration):
//   ten_bang 'phan_cong_dau_ca' · id_ban_ghi = `<chuyen_id>|<nhóm ca>|<YYMMDD><mã ca>` · hanh_dong 'DAU_CA_PHAN_CONG'
//   · gia_tri_moi { ca_truong_id, ca_truong_ten, chuyen_truong, tho_in, co_to_in, to_in_id, ma_to, ten_to }.
// Dòng MỚI NHẤT của khóa là phân công đang nhớ (sửa giữa ca ⇒ thêm dòng mới). Hàm đọc NÉM lỗi — bên gọi tự lùi về
// phân công của chính phiếu (đừng coi lỗi đọc là "chưa phân công" mà chặn in).
const BANG_PC_DAU_CA = 'phan_cong_dau_ca';
async function docPhanCongDauCa(khoa) {
  const { rows } = await query(
    `SELECT a.gia_tri_moi AS pc, a.thoi_gian, nd.ho_ten AS nguoi
       FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
      WHERE a.ten_bang = '${BANG_PC_DAU_CA}' AND a.id_ban_ghi = $1 AND a.hanh_dong = 'DAU_CA_PHAN_CONG'
      ORDER BY a.thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '),
    [String(khoa)]
  );
  return rows[0] ? { ...(rows[0].pc || {}), nguoi: rows[0].nguoi, thoi_gian: rows[0].thoi_gian } : null;
}
async function ghiPhanCongDauCa(khoa, pc, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('${BANG_PC_DAU_CA}', $1, 'DAU_CA_PHAN_CONG', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`.replace(/\s+/g, ' '),
    [String(khoa), JSON.stringify(pc), actorId]
  );
}
// Phiếu ĐANG CHẠY của 1 chuyền (để Lưu phân công ở 1 lệnh áp luôn cho các lệnh khác cùng chuyền trong ca).
async function phieuDangChayCuaChuyen(chuyenId) {
  const { rows } = await query(
    `SELECT ps.id, ps.lenh_san_xuat_id FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
      WHERE ps.trang_thai = 'DANG_CHAY' AND COALESCE(ps.chuyen_id, ls.chuyen_id) = $1`.replace(/\s+/g, ' '),
    [chuyenId]
  );
  return rows;
}

// ─────────────────────────────────────────────────────────────────────────────
// BÁO NGƯỢC LÊN ERP MỖI LẦN IN TEM (`POST /ghi-in-tem` → proc `MES_spr_MES2SF0`, mig 082)
// ─────────────────────────────────────────────────────────────────────────────

// Cấp mã `IDMES` DUY NHẤT — luật + cảnh báo nay ở NGUỒN CHUNG `utils/idMes.js` (dùng chung với chiều
// đẩy phân loại lỗi). Giữ tên hàm ở đây để 2 call-site cũ của `production.service` không phải sửa.
const capIdMes = () => capIdMesChung('ghi-in-tem');

// Gom đủ 20 trường ERP cần, cho NHIỀU tem trong 1 LƯỢT QUERY (lệnh gom set in N tem ⇒ tránh N+1
// làm IPS reset — cùng lý do với `phanInRowsByLenh`).
// `capTem` = [{ temId, dotVaiId }] ; `dotVaiId` null thì lấy đợt vải đại diện của lệnh.
//   · printTemBatch (gom set) LUÔN truyền `dotVaiId` ⇒ chính xác tuyệt đối theo từng dòng.
//   · printTem (lệnh thường) không có ⇒ lấy đợt đầu theo `ma_dot_vai`. An toàn trên thực tế: đo prod
//     14/08/2026 có 687/888 lệnh đúng 1 đợt + 1 phần in, và 0 lệnh nào 1 phần in mà nhiều đợt vải.
//     Vẫn trả `so_dot_cua_lenh` để service cảnh báo nếu về sau xuất hiện ca đó.
// Ngày giờ ghép NGAY TRONG SQL theo giờ VN (server có thể chạy múi giờ khác — đừng new Date() ở JS):
//   · Ngayct = ngày in tem  · Tugio/Dengio = ngày của `ma_ngay_ca` (cột `ngay_ca` đã tách sẵn) + giờ SX
//   · `gio_kt < gio_bd` VÀ mã ca là ca ĐÊM thật (`C3` 22–06 · `D2` 18–06) ⇒ Dengio +1 ngày.
//     ⚠ 30/09/2026: bản cũ cộng ngày cho MỌI ca ⇒ tem ca ngày có giờ gợi ý lệch (vd từ 15:47 tem hôm
//     trước → đến 14:18) bị gửi ERP thành khoảng ~23 giờ sang hôm sau. Ca ngày giờ ngược ⇒ GỬI ĐÚNG SỐ
//     ĐÃ NHẬP, không bịa ngày.
//   · `ngay_ca` NULL (mã ngày ca sai định dạng) ⇒ lùi về ngày in tem, KHÔNG bịa ngày
//   · ⚠ 08/11/2026 CA ĐÊM (C3 / D2) có giờ BĐ (LATERAL `gb`): mốc BĐ = ngày ca + giờ, giờ < 06:00 ⇒ đã sang hôm sau
//     (bản cũ quên phần này: BĐ 02:00 ra ngày hôm trước); Dengio = cùng ngày với mốc BĐ, nhỏ hơn BĐ ⇒ +1 ngày. Tuần cài
//     "ca trước" (mig 125) thì ngày trong mã = ngày KẾT THÚC ca ⇒ mốc BĐ rơi SAU lúc in tem ⇒ lùi cả 2 mốc 1 ngày
//     (`gb.lui`). Đoán theo dữ liệu, không đọc cài đặt: hàng in xong mới in tem nên giờ BĐ không thể sau lúc in quá
//     2 giờ. Gương `production/baoCaoSanXuat.js MOC_TEM`.
// `ngayCt` (tùy chọn, 'YYYY-MM-DD' — thêm 04/09/2026): NGÀY CHỨNG TỪ do người in tự đặt, dùng khi
// muốn ghi lượt in vào một ngày khác hôm nay (in bù, chốt sổ cuối ngày…). Bỏ trống ⇒ `now()` như cũ.
// ⚠ Ép `::date` rồi `to_char` để chuỗi sai định dạng bị Postgres từ chối ngay tại đây, không lọt sang
//   ERP thành ngày rác; và KHÔNG nội suy chuỗi client vào SQL (luôn qua tham số).
async function duLieuGhiInTem(capTem = [], ngayCt = null) {
  if (!capTem.length) return [];
  const temIds = capTem.map((x) => x.temId);
  const dotVaiIds = capTem.map((x) => x.dotVaiId || null);
  const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
  // TỔ IN (mig 084) — gửi `ma_to` lên ERP qua `@pToin`. Chưa chạy migration ⇒ trả NULL, service
  // chuẩn hóa thành '' ⇒ đúng bằng hiện trạng trước mig này.
  const coTo = await phieuCoCotToIn();
  // SL kiếng người in nhập (mig 127) — chưa có cột ⇒ NULL, `taoPayload` lùi về ⌈SL ÷ hệ số⌉.
  const cotSlKieng = (await temCoCot('so_luong_kieng')) ? 't.so_luong_kieng' : 'NULL::int';
  // SL BỔ SUNG CÔNG TY / KHÁCH (proc SF0 12/11/2026, `@pSLBSCty` · `@pSLBSKhachHang`): số nhập theo ĐỢT VẢI bổ sung (mig 079)
  //   ⇒ Σ các đợt BO_SUNG của lệnh và CHỈ TEM ĐẦU mang số (`la_tem_dau_dot` = tem 15 sống sớm nhất của lệnh). Lệnh GOM SET
  //   nhiều phần in + lượt in chỉ định đợt (`pv`) ⇒ chỉ đợt đó, tem đầu = sớm nhất trong các tem đã gửi SF0 cùng
  //   `IDDotNhanvai`. Lệnh 1 phần in luôn xét MỨC LỆNH (khớp "Gửi lại" — `guiLai` không truyền đợt; và in nhiều tem 1 lượt
  //   chưa có dòng SF0 của tem cùng lượt). Tem bị hủy ⇒ tem kế tiếp thành tem đầu (lần gửi sau). Chưa có cột ⇒ 0.
  const coSlBs = await coCotSlBoSung();
  // ⚠ 16/11/2026 (mig 135, người dùng chốt "theo từng 1 tem"): có cột `tem.sl_bo_sung_*` ⇒ MỖI TEM gửi số của CHÍNH nó
  //   (`co_bs_tem`, `erpGhiInTem.taoPayload`); luật "Σ đợt ở tem đầu" bên dưới chỉ còn cho DB chưa chạy mig 135.
  const coBsTem = await temCoCotBoSung();
  const cotBsTem = coBsTem ? 't.sl_bo_sung_cty AS tem_bs_cty, t.sl_bo_sung_khach AS tem_bs_khach, true AS co_bs_tem'
    : 'NULL::int AS tem_bs_cty, NULL::int AS tem_bs_khach, false AS co_bs_tem';
  const cotBs = coSlBs
    ? 'COALESCE(SUM(dv.sl_bo_sung_cty), 0)::int AS cty, COALESCE(SUM(dv.sl_bo_sung_khach), 0)::int AS khach'
    : '0 AS cty, 0 AS khach';
  // ⚠ `ddh_sub_id` đọc từ **PHẦN IN** (mig 088), không còn ở `dot_vai_ve`: DDHSUBID ứng 1:1 với phần
  //   in (= 3 số cuối của `BarcodePTHDH`). Lệnh gom set vẫn lấy đúng subID của phần in mà lượt in
  //   chỉ định qua `dotVaiId`, vì LATERAL `info` đã lọc theo đợt vải đó rồi mới lấy `pin.*`.
  // ⚠⚠ `so_luong` PHẢI LẤY `sl_kcs_dat` CHO TEM CON (nhãn 17, mig 091): tem con cố ý có
  //   `so_luong = 0` (nó KHÔNG in thêm mét vải nào) nên gửi thẳng cột đó là ERP nhận `Soluong = 0`.
  //   Số lượng thật của lô sửa đạt nằm ở `sl_kcs_dat` — cùng khuôn tem 13 gia công.
  // ⚠ Mọi trường KHÔNG CÓ dữ liệu (ngày ca / giờ SX / chuyền trưởng / tổ in / bàn in… của tem 13,
  //   tem 17) trả về NULL và `chuanHoa` của `utils/erpGhiInTem.js` đổi thành GIÁ TRỊ RỖNG đúng kiểu
  //   (chuỗi `''`, số `0`, ngày `null`) — ĐỂ TRỐNG, không bịa và không chặn lượt gửi.
  // `ma_tem_goc` (14/10/2026) = mã tem GỐC của tem 17 — proc sửa đạt `MES2SK6` nhận nhãn 16 suy từ mã này.
  // ⚠ KHÔNG đặt comment `--` bên trong chuỗi SQL dưới đây — nó bị `.replace(/\s+/g,' ')` gộp 1 dòng.
  const sql = `
    WITH inp AS (SELECT * FROM unnest($1::uuid[], $2::uuid[]) AS x(tem_id, dot_vai_id))
    SELECT t.id AS tem_id, t.ma_tem, t.ma_ngay_ca, t.gc_mau_vai,
           COALESCE(t.btp_truoc, false) AS btp_truoc, COALESCE(t.btp_cuoi, false) AS btp_cuoi,
           (SELECT lk.ma_hang_hoa FROM loai_kieng lk WHERE lk.id = t.loai_kieng_id) AS ma_kieng, t.he_so_kieng::float AS he_so_kieng,
           ${cotSlKieng} AS so_luong_kieng,
           ${laTemSuaSql('t')} AS la_tem_sua,
           (SELECT tg.ma_tem FROM tem tg WHERE tg.id = t.tem_goc_id) AS ma_tem_goc,
           CASE WHEN t.tem_goc_id IS NOT NULL THEN t.sl_kcs_dat ELSE t.so_luong END AS so_luong,
           info.ma_phan,
           ls.ma_lenh_san_xuat, cs.ma_chuyen, ${loaiChuyenTinhCaSql('lc.ma_loai', 'cs.ma_chuyen')} AS loai_chuyen,
           ${coTo ? 'ti.ma_to' : 'NULL::varchar'} AS ma_to,
           ${PCT_CHUYEN_TRUONG} AS chuyen_truong, ndct.ho_ten AS ca_truong, ndct.ten_dang_nhap AS ca_truong_msnv,
           ${PCT_THO_IN(',')} AS tho_in,
           info.barcode AS id_dot_nhan_vai, info.ddh_sub_id, info.ddh_id, info.la_bo_sung,
           bs.cty AS sl_bs_cty, bs.khach AS sl_bs_khach, ${cotBsTem},
           (t.tem_goc_id IS NULL AND NOT EXISTS (
              SELECT 1 FROM tem t2 JOIN phieu_san_xuat p2 ON p2.id = t2.phieu_san_xuat_id
               WHERE p2.lenh_san_xuat_id = ps.lenh_san_xuat_id AND t2.id <> t.id AND t2.tem_goc_id IS NULL
                 AND t2.trang_thai <> 'HUY' AND t2.ma_tem NOT LIKE 'HT-%'
                 AND (t2.created_date < t.created_date OR (t2.created_date = t.created_date AND t2.id < t.id))
                 AND (pv.dot_vai_id IS NULL OR EXISTS (
                   SELECT 1 FROM audit_log a2 WHERE a2.ten_bang = 'tem' AND a2.id_ban_ghi = t2.id::text
                      AND a2.hanh_dong IN ('ERP_GHI_IN_TEM', 'ERP_GHI_IN_TEM_LOI')
                      AND COALESCE(a2.gia_tri_moi->'gui'->>'IDDotNhanvai', a2.gia_tri_moi->'payload'->>'IDDotNhanvai') = info.barcode))
           )) AS la_tem_dau_dot,
           (SELECT count(*) FROM lenh_sx_dot_vai l2
             WHERE l2.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id))::int AS so_dot_cua_lenh,
           to_char(COALESCE($3::date, (now() ${VN})::date), 'YYYY/MM/DD') AS ngay_ct,
           to_char(t.created_date ${VN}, 'YYYY/MM/DD HH24:MI:SS') AS moc_tao,
           CASE WHEN t.gio_sx_bd IS NULL THEN NULL
                WHEN gb.bd IS NOT NULL THEN to_char(gb.bd - gb.lui, 'YYYY/MM/DD HH24:MI:SS')
                ELSE to_char(nen.ngay + t.gio_sx_bd, 'YYYY/MM/DD HH24:MI:SS') END AS tu_gio,
           CASE WHEN t.gio_sx_kt IS NULL THEN NULL
                WHEN gb.bd IS NOT NULL THEN to_char(gb.bd::date + t.gio_sx_kt
                       + CASE WHEN gb.bd::date + t.gio_sx_kt < gb.bd THEN interval '1 day' ELSE interval '0' END - gb.lui,
                     'YYYY/MM/DD HH24:MI:SS')
                ELSE to_char(nen.ngay + t.gio_sx_kt
                       + CASE WHEN t.gio_sx_bd IS NOT NULL AND t.gio_sx_kt < t.gio_sx_bd
                                   AND right(COALESCE(t.ma_ngay_ca, ''), 2) IN ('C3', 'D2')
                              THEN interval '1 day' ELSE interval '0' END,
                     'YYYY/MM/DD HH24:MI:SS') END AS den_gio
      FROM inp
      JOIN tem t ON t.id = inp.tem_id
      JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
      JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
      LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
      LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
      ${PCT_LATERAL}
      ${coTo ? `LEFT JOIN to_in ti ON ti.id = ${PCT_TO_ID}` : ''}
      LEFT JOIN nguoi_dung ndct ON ndct.id = ${PCT_CA_ID}
      CROSS JOIN LATERAL (
        SELECT COALESCE(t.ngay_ca, (t.created_date ${VN})::date) AS ngay
      ) nen
      CROSS JOIN LATERAL (
        SELECT CASE WHEN (SELECT count(DISTINCT dvp.phan_in_id) FROM lenh_sx_dot_vai lp JOIN dot_vai_ve dvp ON dvp.id = lp.dot_vai_ve_id
                          WHERE lp.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id)) > 1
                    THEN inp.dot_vai_id ELSE NULL END AS dot_vai_id
      ) pv
      LEFT JOIN LATERAL (
        SELECT x.bd, CASE WHEN (x.bd ${VN}) > t.created_date + interval '2 hours' THEN interval '1 day' ELSE interval '0' END AS lui
          FROM (SELECT nen.ngay + t.gio_sx_bd
                       + CASE WHEN t.gio_sx_bd < time '06:00' THEN interval '1 day' ELSE interval '0' END AS bd) x
         WHERE right(COALESCE(t.ma_ngay_ca, ''), 2) IN ('C3', 'D2') AND t.gio_sx_bd IS NOT NULL
      ) gb ON true
      LEFT JOIN LATERAL (
        SELECT dv.barcode, pin.ddh_sub_id, dh.ddh_id, pin.ma_phan, (ldv.ma_loai = 'BO_SUNG') AS la_bo_sung
        FROM lenh_sx_dot_vai lsd
        JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
        JOIN phan_in pin ON pin.id = dv.phan_in_id
        JOIN ma_hang mh ON mh.id = pin.ma_hang_id
        JOIN don_hang dh ON dh.id = mh.don_hang_id
        LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
        WHERE lsd.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id)
          AND (inp.dot_vai_id IS NULL OR dv.id = inp.dot_vai_id)
        ORDER BY dv.ma_dot_vai LIMIT 1
      ) info ON true
      LEFT JOIN LATERAL (
        SELECT ${cotBs}
        FROM lenh_sx_dot_vai lsd
        JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
        JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id AND ldv.ma_loai = 'BO_SUNG'
        WHERE lsd.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id)
          AND (pv.dot_vai_id IS NULL OR dv.id = pv.dot_vai_id)
      ) bs ON true`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [temIds, dotVaiIds, ngayCt || null]);
  return rows;
}

// Ghi vết mỗi lần báo ERP (forward-only, không cần bảng mới) — nguồn cho nút "Lịch sử" ở trang
// *Hệ thống > Cài đặt API*. Dùng chung bộ ghi `utils/erpApiLog` để hình dạng JSON GIỐNG HỆT lịch sử
// của API lấy mã tem ⇒ màn lịch sử chỉ cần một cách đọc.
// ⚠⚠ LƯU NGUYÊN PAYLOAD CẢ KHI THÀNH CÔNG (đổi 15/08/2026): bản cũ chỉ lưu {id_mes, ma_tem} nên
//   không trả lời được câu "lượt in đó đã gửi những gì lên ERP" — mà đó chính là thứ cần khi 2 bên
//   lệch số liệu. Khối lượng không đáng ngại: ~1 dòng / 1 tem in ra.
// ⚠ `IDMES` là KHÓA ĐỐI SOÁT MES ↔ ERP nên luôn được nâng lên mức trên cùng của JSON (cả 2 nhánh),
//   để màn lịch sử tìm theo IDMES không phải lặn vào `payload`.
// ⚠ Bọc try/catch (trong `ghiLog`): đây là bước GHI VẾT, hỏng nó không được kéo theo lỗi khi in tem.
// ⚠⚠ NÂNG `message` + `returnValue` LÊN MỨC TRÊN CÙNG (19/08/2026) — cùng lý do đã làm với `IDMES`:
//   màn *Lịch sử* phải đọc được ngay, khỏi lặn vào `nhan`. Hai thứ này là câu trả lời của ERP cho
//   câu hỏi "lượt in đó ERP nói gì", và có ở CẢ nhánh thành công lẫn thất bại.
// ⚠ `returnValue` là mã RETURN của stored procedure. Router ERP luôn trả `success: true` khi
//   `execute()` không ném ⇒ proc trả mã khác 0 (lỗi nghiệp vụ) vẫn được coi là thành công. Lưu tách
//   ra thì mới rà được về sau.
// `maApi` (27/09/2026): tem 13 gia công ghi dưới mã `ERP_GUI_TEM_GIA_CONG` (proc JQ6) — mặc định giữ
// `ERP_GHI_IN_TEM` nên mọi call-site cũ không đổi.
// `kq` (tùy chọn, 26/10/2026) = kết quả `ghiInTem` ⇒ ghi kèm số lần thử + các lần thử hỏng (`erpThuLai.thuCua`).
async function logGhiInTem(temId, thanhCong, payload, loi, actorId, phanHoi = null, maApi = 'ERP_GHI_IN_TEM', kq = null) {
  const p = phanHoi && typeof phanHoi === 'object' ? phanHoi : null;
  await ghiLog(maApi, {
    ...thuCua(kq),
    thanhCong,
    idBanGhi: temId,
    idMes: payload?.IDMES ?? null,
    maTem: payload?.BarcodeIn ?? null,
    url: maApi === 'ERP_GUI_TEM_GIA_CONG' ? env.erp.guiTemGiaCongUrl : env.erp.ghiInTemUrl,
    gui: payload || null,
    nhan: phanHoi,
    // Thông điệp ERP trả về — nhánh lỗi thì router ERP để câu SQL Server ở khóa `error`.
    erpMessage: p ? (p.message ?? null) : null,
    erpError: p ? (p.error ?? null) : null,
    erpReturnValue: p && p.returnValue != null ? p.returnValue : null,
    loi: loi || null,
    actorId,
  });
}

async function logTemPrint(client, { temId, maTem, actorId, lyDo = null }) {
  await client.query(
    `INSERT INTO log_tem (tem_id, ma_tem, nguoi_in_id, tg_in, so_lan_in, ly_do_in_lai, created_by)
     VALUES ($1,$2,$3,CURRENT_TIMESTAMP,1,$4,$3)`,
    [temId, maTem, actorId, lyDo]
  );
}

// `client` (tùy chọn) = đóng phiếu TRONG transaction của bên gọi (Trả về Kế hoạch khi đang chạy — 22/10/2026).
async function finishPhieu(phieuId, actorId, client = null) {
  await (client || { query }).query(
    `UPDATE phieu_san_xuat SET trang_thai='HOAN_TAT', tg_kt=CURRENT_TIMESTAMP,
       so_luong_in=(SELECT COALESCE(SUM(so_luong),0) FROM tem WHERE phieu_san_xuat_id=$1),
       updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [phieuId, actorId]
  );
}

// TRẢ VỀ KẾ HOẠCH KHI ĐANG CHẠY (22/10/2026): khóa lệnh rồi đọc lại TRONG transaction — trạng thái lệnh + phiếu, các
// đợt vải gắn lệnh (đợt gắn SAU CÙNG đứng đầu — rút SL từ đó trước) và tổng đã in mọi phiếu của lệnh.
async function docTraVeKeHoachTx(client, lenhId, phieuId) {
  const l = (await client.query('SELECT trang_thai FROM lenh_san_xuat WHERE id = $1 FOR UPDATE', [lenhId])).rows[0];
  const p = (await client.query('SELECT trang_thai FROM phieu_san_xuat WHERE id = $1', [phieuId])).rows[0];
  const dots = (await client.query(
    'SELECT dot_vai_ve_id, COALESCE(so_luong, 0)::int AS so_luong FROM lenh_sx_dot_vai WHERE lenh_san_xuat_id = $1 ORDER BY created_date DESC, id DESC',
    [lenhId])).rows;
  const printed = (await client.query(
    "SELECT COALESCE(SUM(t.so_luong),0)::int AS v FROM phieu_san_xuat ps JOIN tem t ON t.phieu_san_xuat_id = ps.id WHERE ps.lenh_san_xuat_id = $1 AND t.trang_thai <> 'HUY'",
    [lenhId])).rows[0].v;
  return { tt_lenh: l ? l.trang_thai : null, tt_phieu: p ? p.trang_thai : null, dots, printed };
}
async function logTraVeKeHoachSx(client, lenhId, cu, moi, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, 'TRA_VE_KE_HOACH_SX', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`.replace(/\s+/g, ' '),
    [String(lenhId), JSON.stringify(cu), JSON.stringify(moi), actorId]
  );
}

// ----- THEO DÕI CHUYỀN -----
// ⚠ 11/10/2026 — thêm cột cho Excel "Đang sản xuất" theo mẫu sổ xưởng (người dùng gửi ảnh tiêu đề vàng):
//   Màu in / Độ in / Tính chất in (phần in đại diện) · SLVH (`sl_vai_huy` = Σ vải HỦY của phiếu, không gồm vải
//   thiếu) · Phút (`phut_in` = Σ giờ SX nhập ở ô In tem — mỗi khoảng (ngày ca, từ giờ, đến giờ) tính 1 LẦN vì in
//   nhiều tem một lượt mang chung khoảng giờ; qua nửa đêm +1 ngày; chưa tem nào có giờ ⇒
//   FE lùi về số phút từ lúc xác nhận chạy trừ thời gian ngừng) · Tổ in · Thợ (phân công; chuyền MÁY lấy chuyền
//   trưởng — `thoInHienThi` ở FE) · ca + ngày ca (mã ngày ca của tem). Chỉ là cột đọc thêm, không đổi luật nào.
async function monitorRunning() {
  const dkPain = await dkTrang('SX_DANG_CHAY', 'lenh', 'ls.id');
  const colThoKh = (await coCotThoInKh()) ? 'ls.tho_in_kh' : 'NULL::text AS tho_in_kh';
  const coBs = await temCoCotBoSung();
  const { rows } = await query(
    `SELECT ps.id AS phieu_id, ls.id AS lenh_id, cs.id AS chuyen_id, cs.ma_chuyen, cs.ten_chuyen,
            lc.ma_loai AS ma_loai_chuyen, lc.ten_loai AS ten_loai_chuyen,
            cs.dinh_muc_gio, ps.tg_bd, ls.ma_lenh_san_xuat, ls.ngay_ke_hoach,
            ls.giai_doan, info.luong_sx,
            ls.so_luong_release AS target, ${PHAN_AGG} AS phan_list,
            (SELECT count(*) FROM lenh_sx_dot_vai lsd WHERE lsd.lenh_san_xuat_id = ls.id)::int AS so_dot_vai,
            (SELECT count(DISTINCT dv2.phan_in_id) FROM lenh_sx_dot_vai lsd2 JOIN dot_vai_ve dv2 ON dv2.id = lsd2.dot_vai_ve_id WHERE lsd2.lenh_san_xuat_id = ls.id)::int AS so_phan_in,
            info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai, info.kich_phim,
            info.tinh_chat_in, info.mau_in, info.do_in,
            info.han_giao_hang, ${NGC_LENH('ls.id')} AS nha_gia_cong, ${khoaNgcLenhSql('ls.id')} AS ngc_khoa, ${MA_QUET_LENH('ls.id')} AS ma_quet,
            ${MA_VACH_PIN_LENH('ls.id')} AS ma_vach_pin,
            ps.chuyen_truong, ${colThoKh}, ${COT_THEM_XAC_NHAN_CHAY},
            (SELECT min(${MOC_TEM('t.gio_sx_bd')}) FROM tem t WHERE t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY' AND t.tem_goc_id IS NULL) AS th_tu_tem,
            (SELECT max(${MOC_TEM('t.gio_sx_kt')}) FROM tem t WHERE t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY' AND t.tem_goc_id IS NULL) AS th_den_tem,
            (SELECT nd.ho_ten FROM nguoi_dung nd WHERE nd.id = ps.ca_truong_id) AS ca_truong,
            (SELECT ti.ma_to FROM to_in ti WHERE ti.id = ps.to_in_id) AS to_in,
            (SELECT string_agg(DISTINCT pc.tho_in, ', ') FROM phan_cong_san_xuat pc
              WHERE pc.phieu_san_xuat_id = ps.id AND COALESCE(pc.tho_in,'') <> '') AS tho_in,
            (SELECT COALESCE(SUM(vh.so_luong),0)::int FROM vai_huy vh
              WHERE vh.phieu_san_xuat_id = ps.id AND COALESCE(vh.loai,'HUY') = 'HUY') AS sl_vai_huy,
            tm.phut_in, tm.ca, tm.ngay_ca, tm.tg_in_cuoi,
            (SELECT COALESCE(SUM(t.so_luong),0)::int FROM tem t WHERE t.phieu_san_xuat_id=ps.id AND t.trang_thai <> 'HUY') AS printed,
            (SELECT count(*) FROM tem t WHERE t.phieu_san_xuat_id=ps.id AND t.trang_thai <> 'HUY')::int AS so_tem,
            ${SL_RELEASE_BS_LENH} AS sl_release_bs,
            ${slInBsSql(coBs, 'tb.phieu_san_xuat_id = ps.id')} AS printed_bs,
            ${coBs ? `(SELECT count(*) FROM tem tb WHERE tb.phieu_san_xuat_id = ps.id AND tb.trang_thai <> 'HUY'
               AND tb.tem_goc_id IS NULL AND COALESCE(tb.sl_bo_sung_cty, 0) + COALESCE(tb.sl_bo_sung_khach, 0) > 0)::int` : '0'} AS so_tem_bs,
            ${PHAN_HOAN_TAT_SQL} AS phan_hoan_tat,
            EXISTS (SELECT 1 FROM ngung_chuyen n WHERE n.phieu_san_xuat_id=ps.id AND n.trang_thai='DANG_NGUNG') AS dang_ngung,
            (SELECT COALESCE(SUM(
               CASE WHEN n.trang_thai='DA_HOAT_DONG_LAI' THEN COALESCE(n.so_phut,0)
                    ELSE GREATEST(0, ROUND(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - n.tg_bd_ngung))/60.0))::int END
             ),0)::int FROM ngung_chuyen n WHERE n.phieu_san_xuat_id=ps.id AND n.trang_thai <> 'HUY') AS ngung_phut
     FROM phieu_san_xuat ps
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     JOIN chuyen_san_xuat cs ON cs.id = ps.chuyen_id
     LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
     ${PHAN_INFO_LATERAL}
     LEFT JOIN LATERAL (
       SELECT (SELECT COALESCE(SUM(kg.phut), 0)::int FROM (
                 SELECT DISTINCT ty.ngay_ca, ty.gio_sx_bd, ty.gio_sx_kt,
                        (EXTRACT(EPOCH FROM (ty.gio_sx_kt - ty.gio_sx_bd)) / 60)::int
                          + CASE WHEN ty.gio_sx_kt < ty.gio_sx_bd THEN 1440 ELSE 0 END AS phut
                   FROM tem ty WHERE ty.phieu_san_xuat_id = ps.id AND ty.trang_thai <> 'HUY' AND ty.tem_goc_id IS NULL
                    AND ty.gio_sx_bd IS NOT NULL AND ty.gio_sx_kt IS NOT NULL) kg) AS phut_in,
              string_agg(DISTINCT NULLIF(regexp_replace(COALESCE(tx.ma_ngay_ca, ''), '^[0-9]{6}', ''), ''), ', ') AS ca,
              max(tx.ngay_ca) AS ngay_ca, max(tx.created_date) AS tg_in_cuoi
         FROM tem tx WHERE tx.phieu_san_xuat_id = ps.id AND tx.trang_thai <> 'HUY' AND tx.tem_goc_id IS NULL) tm ON true
     WHERE ps.trang_thai='DANG_CHAY' AND ${dkPain}
     ORDER BY cs.ma_chuyen`
  );
  // Hạn Lead time V.1 (DC-36): chưa in tem ⇒ Xác nhận chạy + 2h; đã in ⇒ tem cuối + 4h (`slaTheoGio.hanSxDangChay`).
  //   `tg_vao`/`sla_phut` cho `evalSla` FE; `loai_han_sx` CAP_NHAT | DONG_DOT.
  rows.forEach((r) => {
    const h = hanSxDangChay(r.tg_bd, r.so_tem > 0 ? r.tg_in_cuoi : null);
    r.loai_han_sx = h ? h.loai : null;
    r.han_sx = h ? new Date(h.han).toISOString() : null;
    r.tg_vao = h ? h.moc : null;
    r.sla_phut = h ? h.phut : null;
    r.canh_bao_truoc_phut = h ? SX_CANH_BAO_PHUT : null;
  });
  return rows;
}

// Tổng SLA (phút) các TRẠM SAU sản xuất tới khi HÀNG SẴN SÀNG GIAO (Chờ khô/KCS/OQC/Hoàn tất) theo
// workflow hiện hành → dự phóng thời gian còn lại. Loại Sửa (nhánh rework) + Đã giao/Đóng tài chính (sau giao).
async function downstreamSlaAfterProduction() {
  const { rows } = await query(
    `SELECT COALESCE(SUM(t.thoi_gian_quy_dinh_phut),0)::int AS phut
     FROM tram t
     JOIN workflow_version wv ON wv.id = t.workflow_version_id AND wv.la_hien_hanh = true
     WHERE t.ma_tram NOT IN ('SUA','DONE_DELIVERY','CLOSED_FINANCE')
       AND t.thu_tu > COALESCE((SELECT t2.thu_tu FROM tram t2
         JOIN workflow_version wv2 ON wv2.id = t2.workflow_version_id AND wv2.la_hien_hanh = true
         WHERE t2.ma_tram = 'SAN_XUAT' LIMIT 1), 0)`.replace(/\s+/g, ' ')
  );
  return rows[0]?.phut || 0;
}

async function monitorQueue() {
  const dkPain = await dkTrang('SX_THEO_DOI', 'lenh', 'ls.id');
  const { rows } = await query(
    `SELECT ls.ma_lenh_san_xuat, ls.so_luong_release AS target, ls.ngay_ke_hoach, ls.tg_bd_kh, ls.tg_kt_kh,
            cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen, lc.ten_loai AS ten_loai_chuyen,
            info.ten_khach_hang, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai, info.kich_phim, info.han_giao_hang
     FROM lenh_san_xuat ls
     JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
     LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
     ${PHAN_INFO_LATERAL}
     WHERE ls.trang_thai='RELEASE_2' AND ${dkPain}
     ORDER BY cs.ma_chuyen, ls.ngay_ke_hoach NULLS LAST, ls.tg_bd_kh NULLS LAST, ls.created_date`
  );
  return rows;
}

// ----- XE PHƠI -----
async function listXePhoi() {
  const { rows } = await query(
    'SELECT id, ma_xe_phoi, ten_xe_phoi FROM xe_phoi WHERE dang_hoat_dong=true ORDER BY ma_xe_phoi'
  );
  return rows;
}

async function listCurrentPhoi() {
  const { rows } = await query(
    `SELECT txp.id AS tem_xe_id, txp.xe_phoi_id, txp.so_luong_phoi, txp.tg_bd_phoi, txp.tg_kt_phoi,
            t.id AS tem_id, t.ma_tem, t.so_luong, ls.ma_lenh_san_xuat, ${SLA_COLS}
            info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim
     FROM tem_xe_phoi txp
     JOIN tem t ON t.id = txp.tem_id
     LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     ${PHAN_INFO_LATERAL}
     ${SLA_LATERAL}
     WHERE txp.trang_thai='DANG_PHOI'
     ORDER BY txp.tg_kt_phoi`
  );
  return rows;
}

async function listTemChoPhoi({ search = '' }) {
  const { rows } = await query(
    `SELECT t.id AS tem_id, t.ma_tem, t.so_luong, ls.ma_lenh_san_xuat, cs.ma_chuyen, ${SLA_COLS}
            info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim
     FROM tem t
     JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN chuyen_san_xuat cs ON cs.id = ps.chuyen_id
     ${PHAN_INFO_LATERAL}
     ${SLA_LATERAL}
     WHERE t.trang_thai='IN' AND ($1='' OR t.ma_tem ~* $1 OR ls.ma_lenh_san_xuat ~* $1
            OR ${lenhPhanInMatch('ls.id', '$1')})
     ORDER BY t.created_date`,
    [mauTim(search)]
  );
  return rows;
}

// MỐC BẮT ĐẦU PHƠI lúc IN TEM (07/12/2026, người dùng chốt — "để thời gian phơi xong được sớm nhất"): chuyền loại MÁY (chuyền
//   của TEM, `loai_chuyen.ma_loai` = 'MAY') ⇒ mốc "Đến giờ" người in nhập (`MOC_TEM('t.gio_sx_kt')` — cùng công thức Báo cáo sản
//   xuất: ngày ca + giờ, ca đêm C3/D2 giờ < 06:00 ⇒ +1 ngày; tem không nhập giờ ⇒ lúc in); Bàn / Robot / khác ⇒ lúc in tem.
//   Khô xong = mốc + thời gian chờ khô. Mốc đã qua ⇒ job `drying.job` (và lúc mở Chờ khô / KCS) đẩy tem sang DA_KHO.
//   CHỈ dùng lúc in tem (`theoTem`); thêm tem vào xe bằng tay / phơi lại vẫn tính từ BÂY GIỜ.
async function mocPhoiTemSql() {
  const chuyen = await chuyenTemSql({ t: 't', ps: 'ps', ls: 'ls' });
  return `SELECT CASE WHEN lc.ma_loai = 'MAY' THEN ${MOC_TEM('t.gio_sx_kt')} ELSE t.created_date END AS moc
    FROM tem t
    LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${chuyen}
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
   WHERE t.id = $1`;
}

async function addTemToXe(client, { temId, xeId, soLuongPhoi, phut, theoTem = false }, actorId) {
  if (theoTem) {
    await client.query(
      `INSERT INTO tem_xe_phoi (tem_id, xe_phoi_id, so_luong_phoi, tg_bd_phoi, tg_kt_phoi, trang_thai, created_by)
       SELECT $1, $2, $3, COALESCE(m.moc, CURRENT_TIMESTAMP), COALESCE(m.moc, CURRENT_TIMESTAMP) + make_interval(mins => $4), 'DANG_PHOI', $5
         FROM (SELECT 1) z LEFT JOIN (${await mocPhoiTemSql()}) m ON true`.replace(/\s+/g, ' '),
      [temId, xeId, soLuongPhoi ?? null, phut || 0, actorId]
    );
  } else {
    await client.query(
      `INSERT INTO tem_xe_phoi (tem_id, xe_phoi_id, so_luong_phoi, tg_bd_phoi, tg_kt_phoi, trang_thai, created_by)
       VALUES ($1,$2,$3,CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + make_interval(mins => $4), 'DANG_PHOI', $5)`,
      [temId, xeId, soLuongPhoi ?? null, phut || 0, actorId]
    );
  }
  await client.query("UPDATE tem SET trang_thai='DANG_PHOI', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1", [temId, actorId]);
}

async function adjustPhoi(temXeId, phut, actorId) {
  const { rowCount } = await query(
    `UPDATE tem_xe_phoi SET tg_kt_phoi = CURRENT_TIMESTAMP + make_interval(mins => $2),
       updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1 AND trang_thai='DANG_PHOI'`,
    [temXeId, phut || 0, actorId]
  );
  return rowCount > 0;
}

// ----- CHỜ KHÔ -----
async function listDryingTems({ search = '' }) {
  const { rows } = await query(
    `SELECT t.id AS tem_id, t.ma_tem, t.so_luong, txp.id AS tem_xe_id, txp.tg_bd_phoi, txp.tg_kt_phoi,
            xp.ma_xe_phoi, ls.ma_lenh_san_xuat, ${SLA_COLS}
            info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim
     FROM tem t
     JOIN tem_xe_phoi txp ON txp.tem_id = t.id AND txp.trang_thai='DANG_PHOI'
     JOIN xe_phoi xp ON xp.id = txp.xe_phoi_id
     LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     ${PHAN_INFO_LATERAL}
     ${SLA_LATERAL}
     WHERE t.trang_thai='DANG_PHOI' AND ($1='' OR t.ma_tem ~* $1
            OR ls.ma_lenh_san_xuat ~* $1 OR ${lenhPhanInMatch('ls.id', '$1')})
     ORDER BY txp.tg_kt_phoi`,
    [mauTim(search)]
  );
  return rows;
}

// Cộng dồn thời gian phơi thực tế của phiên DANG_PHOI hiện tại vào tem. Best-effort (cần migration 038).
async function accumulateDryTime(client, temId) {
  try {
    await client.query(
      `UPDATE tem t SET thoi_gian_phoi_thuc_te_phut = COALESCE(t.thoi_gian_phoi_thuc_te_phut,0) + COALESCE((
         SELECT GREATEST(floor(EXTRACT(EPOCH FROM (now() - x.tg_bd_phoi))/60)::int, 0)
         FROM tem_xe_phoi x WHERE x.tem_id=t.id AND x.trang_thai='DANG_PHOI'
         ORDER BY x.tg_bd_phoi DESC LIMIT 1),0)
       WHERE t.id=$1`,
      [temId]
    );
  } catch (e) { /* migration 038 chưa chạy */ }
}

// XÁC NHẬN KHÔ TAY (nút ở Xe phơi, 19/10/2026 — trước chỉ có ở màn Chờ khô đã gỡ khỏi menu): tem khô sớm hơn giờ phơi
//   dự kiến ⇒ chuyển DA_KHO ngay. ⚠ `tg_kt_phoi` kẹp về BÂY GIỜ (bản cũ giữ giờ dự kiến ở TƯƠNG LAI ⇒ mốc "tem khô" —
//   mốc vào KCS của dải Theo dõi / SLA KCS (`siSoTram.MOC_VAO_TEM.KIEM`) — rơi vào tương lai). Ghi audit `XAC_NHAN_KHO`
//   (giờ phơi dự kiến cũ) để tra ai xác nhận sớm.
// Số phút CÒN LẠI tới giờ phơi xong dự kiến của phiên đang phơi (khóa phiên `FOR UPDATE`); ≤ 0 ⇒ đã tới giờ.
// Trạng thái tem khi KHÔ: tem đang ẩn khỏi KCS (`cong_doan_dau` = "tem không kiểm KCS" — phần in 2 công đoạn, đợt đã KCS ở
//   công đoạn kia, luật `quality/anKcsCongDoan.js`) ⇒ `CHO_CD_SAU`; tem thường ⇒ `DA_KHO` (vào hàng đợi KCS).
const TT_SAU_KHO = "CASE WHEN cong_doan_dau THEN 'CHO_CD_SAU' ELSE 'DA_KHO' END";

async function phutKhoSomTx(client, temId) {
  const { rows } = await client.query(
    `SELECT CEIL(EXTRACT(EPOCH FROM (tg_kt_phoi - now())) / 60)::int AS con FROM tem_xe_phoi
      WHERE tem_id=$1 AND trang_thai='DANG_PHOI' ORDER BY tg_bd_phoi DESC NULLS LAST LIMIT 1 FOR UPDATE`.replace(/\s+/g, ' '),
    [temId]
  );
  return rows[0] && rows[0].con != null ? Math.max(0, Number(rows[0].con)) : 0;
}

async function confirmDry(client, temId, actorId, kho = {}) {
  const { rows } = await client.query(
    "SELECT tg_kt_phoi FROM tem_xe_phoi WHERE tem_id=$1 AND trang_thai='DANG_PHOI' ORDER BY tg_bd_phoi DESC NULLS LAST LIMIT 1",
    [temId]
  );
  await accumulateDryTime(client, temId);
  await client.query(`UPDATE tem SET trang_thai=${TT_SAU_KHO}, updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1`, [temId, actorId]);
  await client.query(
    `UPDATE tem_xe_phoi SET trang_thai='XONG', tg_kt_phoi=LEAST(COALESCE(tg_kt_phoi, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP),
       updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE tem_id=$1 AND trang_thai='DANG_PHOI'`,
    [temId, actorId]
  );
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem', $1, 'XAC_NHAN_KHO', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(temId), JSON.stringify({ tg_kt_phoi_du_kien: rows[0] ? rows[0].tg_kt_phoi : null, ...kho }), actorId]
  );
}

// ─── BÁO CÁO TEM KIỂM TRƯỚC GIỜ PHƠI XONG (27/10/2026, nút ở màn KCS) ──────────────────────────────────────────────
// 1 dòng / lượt KCS (chưa hủy xác nhận) có giờ KCS TRƯỚC giờ phơi xong DỰ KIẾN của phiên phơi gần nhất bắt đầu trước
//   lượt đó. Giờ dự kiến = `XAC_NHAN_KHO.tg_kt_phoi_du_kien` (xác nhận khô sớm ở Xe phơi kẹp `tg_kt_phoi` về lúc bấm từ
//   19/10) — không có thì `tem_xe_phoi.tg_kt_phoi`. Kèm người + giờ + owner + lý do của lần xác nhận khô. Lọc theo
//   NGÀY KCS (giờ VN). Tem con (17) không tính.
async function listKiemTruocKho({ tuNgay, denNgay }) {
  const sql = `
    SELECT k.id AS kcs_id, k.created_date AS tg_kcs, k.so_luong_kiem, k.so_luong_dat, k.so_luong_loi,
           nk.ho_ten AS nguoi_kcs, t.id AS tem_id, t.ma_tem, t.so_luong,
           ph.tg_bd_phoi, COALESCE((xk.gia_tri_moi->>'tg_kt_phoi_du_kien')::timestamptz, ph.tg_kt_phoi) AS tg_kho_du_kien,
           CASE WHEN xk.id IS NOT NULL THEN ph.tg_kt_phoi END AS tg_xac_nhan_kho,
           nx.ho_ten AS nguoi_xac_nhan_kho, xk.gia_tri_moi->>'owner' AS owner_kho, xk.gia_tri_moi->>'ly_do' AS ly_do_kho,
           CEIL(EXTRACT(EPOCH FROM (COALESCE((xk.gia_tri_moi->>'tg_kt_phoi_du_kien')::timestamptz, ph.tg_kt_phoi) - k.created_date)) / 60)::int AS som_phut,
           ls.ma_lenh_san_xuat, cs.ma_chuyen, cs.ten_chuyen,
           info.ma_phan, info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim
      FROM kcs k
      JOIN tem t ON t.id = k.tem_id AND t.tem_goc_id IS NULL
      JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
      JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
      LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
      LEFT JOIN nguoi_dung nk ON nk.id = k.created_by
      JOIN LATERAL (SELECT x.tg_bd_phoi, x.tg_kt_phoi FROM tem_xe_phoi x
                     WHERE x.tem_id = t.id AND x.trang_thai <> 'HUY' AND x.tg_bd_phoi <= k.created_date
                     ORDER BY x.tg_bd_phoi DESC LIMIT 1) ph ON true
      LEFT JOIN LATERAL (SELECT a.id, a.gia_tri_moi, a.nguoi_thuc_hien_id FROM audit_log a
                     WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = t.id::text AND a.hanh_dong = 'XAC_NHAN_KHO'
                       AND a.thoi_gian >= ph.tg_bd_phoi AND a.thoi_gian <= k.created_date
                     ORDER BY a.thoi_gian DESC LIMIT 1) xk ON true
      LEFT JOIN nguoi_dung nx ON nx.id = xk.nguoi_thuc_hien_id
      LEFT JOIN LATERAL (SELECT pin.ma_phan, kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, pin.mau_vai, pin.kich_vai, pin.kich_phim
                     FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
                     JOIN phan_in pin ON pin.id = dv.phan_in_id JOIN ma_hang mh ON mh.id = pin.ma_hang_id
                     JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
                    WHERE lsd.lenh_san_xuat_id = ls.id ORDER BY pin.ma_phan LIMIT 1) info ON true
     WHERE (k.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date BETWEEN $1::date AND $2::date
       AND NOT EXISTS (SELECT 1 FROM audit_log a2 WHERE a2.ten_bang = 'kcs' AND a2.hanh_dong = 'HUY_XAC_NHAN' AND a2.id_ban_ghi = k.id::text)
       AND k.created_date < COALESCE((xk.gia_tri_moi->>'tg_kt_phoi_du_kien')::timestamptz, ph.tg_kt_phoi)
     ORDER BY k.created_date DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [tuNgay, denNgay]);
  return rows;
}

// TỰ ĐỘNG: tem hết giờ phơi (tg_kt_phoi <= now) → DA_KHO (chờ KCS) + đóng phiên phơi. Gọi lazy khi mở Chờ khô/KCS.
async function promoteFinishedDrying() {
  try {
    await query(
      `UPDATE tem t SET thoi_gian_phoi_thuc_te_phut = COALESCE(t.thoi_gian_phoi_thuc_te_phut,0) + COALESCE((
         SELECT GREATEST(floor(EXTRACT(EPOCH FROM (x.tg_kt_phoi - x.tg_bd_phoi))/60)::int, 0)
         FROM tem_xe_phoi x WHERE x.tem_id=t.id AND x.trang_thai='DANG_PHOI' AND x.tg_kt_phoi <= now()
         ORDER BY x.tg_bd_phoi DESC LIMIT 1),0)
       WHERE t.trang_thai='DANG_PHOI'
         AND EXISTS (SELECT 1 FROM tem_xe_phoi x WHERE x.tem_id=t.id AND x.trang_thai='DANG_PHOI' AND x.tg_kt_phoi <= now())`.replace(/\s+/g, ' ')
    );
  } catch (e) { /* migration 038 chưa chạy */ }
  const { rowCount } = await query(
    `UPDATE tem SET trang_thai=${TT_SAU_KHO}, updated_date=CURRENT_TIMESTAMP
     WHERE trang_thai='DANG_PHOI'
       AND EXISTS (SELECT 1 FROM tem_xe_phoi x WHERE x.tem_id=tem.id AND x.trang_thai='DANG_PHOI' AND x.tg_kt_phoi <= now())`.replace(/\s+/g, ' ')
  );
  if (rowCount > 0) {
    await query(
      `UPDATE tem_xe_phoi SET trang_thai='XONG', updated_date=CURRENT_TIMESTAMP
       WHERE trang_thai='DANG_PHOI' AND tg_kt_phoi <= now()`.replace(/\s+/g, ' ')
    );
  }
  return rowCount;
}

// Phơi lại 1 tem đã khô (ở KCS): tem DA_KHO → DANG_PHOI + phiên phơi mới (phut phút).
async function redryTem(client, { temId, xeId, phut }, actorId) {
  await client.query("UPDATE tem SET trang_thai='DANG_PHOI', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1", [temId, actorId]);
  await client.query(
    `INSERT INTO tem_xe_phoi (tem_id, xe_phoi_id, so_luong_phoi, tg_bd_phoi, tg_kt_phoi, trang_thai, ghi_chu, created_by)
     SELECT $1, $2, t.so_luong, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + make_interval(mins => $3), 'DANG_PHOI', 'Phơi lại', $4
     FROM tem t WHERE t.id = $1`,
    [temId, xeId, phut || 0, actorId]
  );
}

// Thời gian chờ khô mặc định (phút) của phần in thuộc phiếu — best-effort (cần migration 038).
async function getDryMinForPhieu(phieuId) {
  try {
    const { rows } = await query(
      `SELECT pin.thoi_gian_cho_kho_phut AS phut
       FROM phieu_san_xuat ps
       JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ps.lenh_san_xuat_id
       JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
       JOIN phan_in pin ON pin.id = dv.phan_in_id
       WHERE ps.id = $1 AND pin.thoi_gian_cho_kho_phut IS NOT NULL
       ORDER BY pin.thoi_gian_cho_kho_phut LIMIT 1`,
      [phieuId]
    );
    return rows[0]?.phut ?? null;
  } catch (e) { return null; }
}

async function getTemBasic(temId) {
  const { rows } = await query('SELECT id, ma_tem, trang_thai FROM tem WHERE id=$1', [temId]);
  return rows[0] || null;
}

// ----- NGỪNG CHUYỀN (downtime) -----
async function getActiveNgung(phieuId) {
  const { rows } = await query(
    `SELECT id, ly_do, tg_bd_ngung FROM ngung_chuyen
     WHERE phieu_san_xuat_id = $1 AND trang_thai = 'DANG_NGUNG' ORDER BY tg_bd_ngung DESC LIMIT 1`,
    [phieuId]
  );
  return rows[0] || null;
}

// ─── NGỪNG CHUYỀN — giờ bắt đầu / kết thúc NHẬP TAY (2026-08-06) ─────────────
// Người dùng nhập dạng 'HH:MM' (TimeSelect 24h). Luồng giữ nguyên 2 bước như cũ (Ngừng → Hoạt động
// lại); 2 ô giờ chỉ để sửa mốc cho khớp thực tế, bỏ trống → lấy giờ hệ thống.
// ⚠ Ghép NGÀY ngay trong SQL theo giờ VN (server có thể chạy múi giờ khác — đừng dựng Date ở JS).
const VN_TZ = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";

// Giờ BẮT ĐẦU: ghép với ngày HÔM NAY; nếu ra mốc TƯƠNG LAI thì lùi 1 ngày — ca đêm ngừng lúc 23:00
// mà tới 01:00 sáng hôm sau mới ghi nhận thì phải hiểu là 23:00 HÔM QUA.
const BD_TU_GIO = `(CASE
    WHEN $6::text IS NULL THEN CURRENT_TIMESTAMP
    WHEN (((now() ${VN_TZ})::date + $6::time) ${VN_TZ}) > CURRENT_TIMESTAMP
      THEN (((now() ${VN_TZ})::date - 1 + $6::time) ${VN_TZ})
    ELSE (((now() ${VN_TZ})::date + $6::time) ${VN_TZ}) END)`;

// ─── DANH MỤC LÝ DO NGỪNG CHUYỀN (mig 076) ───────────────────────────────────
// ⚠ Đường dự phòng khi CHƯA chạy mig 076: dò `information_schema` TRƯỚC rồi mới dựng câu INSERT
//   (cùng khuôn `temCoCot` của mig 066). Thiếu bảng/cột thì ngừng chuyền vẫn ghi được như cũ bằng
//   `ly_do` TEXT — chỉ mất phần gắn danh mục. Ngừng chuyền là thao tác xưởng đang cần, không được kẹt.
let _coCotLyDoId = null;
async function coCotLyDoNgung() {
  if (_coCotLyDoId) return true;                       // chỉ cache khi ĐÃ có ⇒ chạy migration là nhận ngay
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='ngung_chuyen' AND column_name='ly_do_id'`
  );
  if (rows.length) _coCotLyDoId = true;
  return rows.length > 0;
}

async function listLyDoNgung({ search = '', all = false } = {}) {
  const { rows } = await query(
    `SELECT id, ma_ly_do, ten_ly_do, mo_ta, dang_hoat_dong
       FROM ly_do_ngung_chuyen
      WHERE ($1 = '' OR ma_ly_do ~* $1 OR ten_ly_do ~* $1)
        ${all ? '' : 'AND dang_hoat_dong'}
      ORDER BY ten_ly_do`.replace(/\s+/g, ' '),
    [mauTim(search)]
  );
  return rows;
}

async function createLyDoNgung(d, actorId) {
  const { rows } = await query(
    `INSERT INTO ly_do_ngung_chuyen (ma_ly_do, ten_ly_do, mo_ta, created_by)
     VALUES ($1,$2,$3,$4) RETURNING id`,
    [d.maLyDo, d.tenLyDo, d.moTa || null, actorId || null]
  );
  return rows[0].id;
}

async function updateLyDoNgung(id, d, actorId) {
  await query(
    `UPDATE ly_do_ngung_chuyen SET ten_ly_do = COALESCE($2, ten_ly_do), mo_ta = $3,
       updated_by = $4, updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    [id, d.tenLyDo ?? null, d.moTa ?? null, actorId || null]
  );
}

async function setLyDoNgungActive(id, active, actorId) {
  await query(
    `UPDATE ly_do_ngung_chuyen SET dang_hoat_dong = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP
      WHERE id = $1`, [id, active, actorId || null]
  );
}

const existsMaLyDoNgung = async (ma) => (
  await query('SELECT 1 FROM ly_do_ngung_chuyen WHERE ma_ly_do = $1', [ma])
).rows.length > 0;

const getLyDoNgung = async (id) => (
  await query('SELECT id, ten_ly_do, dang_hoat_dong FROM ly_do_ngung_chuyen WHERE id = $1', [id])
).rows[0] || null;

// ─── DANH MỤC TỔ IN (mig 084) ────────────────────────────────────────────────
// Cùng khuôn với danh mục lý do ngừng chuyền. Tổ in gắn ở mức PHIẾU (`phieu_san_xuat.to_in_id`),
// nhập trong khối Phân công; `ma_to` được gửi thẳng lên ERP qua `@pToin`.
//
// ⚠ Đường dự phòng khi CHƯA chạy mig 084: DÒ CỘT TRƯỚC (khuôn `temCoCot`), KHÔNG try/catch quanh
//   câu ghi — `setPhieuTruong` chạy TRONG transaction nên lỗi 42703 sẽ abort cả transaction và
//   câu "thử lại" chết tiếp với 25P02. Chỉ cache khi ĐÃ có cột ⇒ chạy migration xong nhận ngay,
//   không cần restart BE.
let coCotToIn = false;
async function phieuCoCotToIn() {
  if (coCotToIn) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='phieu_san_xuat' AND column_name='to_in_id' LIMIT 1`
      .replace(/\s+/g, ' ')
  );
  coCotToIn = rows.length > 0;
  return coCotToIn;
}

async function listToIn({ search = '', all = false } = {}) {
  const { rows } = await query(
    `SELECT id, ma_to, ten_to, mo_ta, dang_hoat_dong
       FROM to_in
      WHERE ($1 = '' OR ma_to ~* $1 OR ten_to ~* $1)
        ${all ? '' : 'AND dang_hoat_dong'}
      ORDER BY ma_to`.replace(/\s+/g, ' '),
    [mauTim(search)]
  );
  return rows;
}

async function createToIn(d, actorId) {
  const { rows } = await query(
    `INSERT INTO to_in (ma_to, ten_to, mo_ta, created_by) VALUES ($1,$2,$3,$4) RETURNING id`,
    [d.maTo, d.tenTo, d.moTa || null, actorId || null]
  );
  return rows[0].id;
}

async function updateToIn(id, d, actorId) {
  await query(
    `UPDATE to_in SET ten_to = COALESCE($2, ten_to), mo_ta = $3,
       updated_by = $4, updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    [id, d.tenTo ?? null, d.moTa ?? null, actorId || null]
  );
}

async function setToInActive(id, active, actorId) {
  await query(
    `UPDATE to_in SET dang_hoat_dong = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP
      WHERE id = $1`, [id, active, actorId || null]
  );
}

// ĐỒNG BỘ danh mục tổ in từ tổ của phòng CSX (02/10/2026) — luật mã ở `utils/toIn.js`.
// Thêm tổ mới; tổ đã có thì chỉ cập nhật TÊN (theo tên tổ bên phòng ban). KHÔNG đụng `dang_hoat_dong`
// của dòng đã có (người dùng tắt ở Danh mục tổ in thì giữ tắt) và KHÔNG xóa tổ nhập tay trước đây.
// Chỉ ghi khi KHÁC ⇒ chạy lặp lại không sinh UPDATE thừa. Trả số dòng thêm/sửa.
async function dongBoToInTuCsx() {
  const { rows } = await query(
    `SELECT t.ma_to, t.ten_to, t.dang_hoat_dong FROM to_phong_ban t
       JOIN phong_ban pb ON pb.id = t.phong_ban_id WHERE pb.ma_phong_ban = 'CSX'`.replace(/\s+/g, ' ')
  );
  const ds = rows
    .map((r) => ({ ma: maToInTuToCsx(r.ma_to), ten: String(r.ten_to || r.ma_to).trim(), bat: r.dang_hoat_dong !== false }))
    .filter((x) => x.ma);
  if (!ds.length) return 0;
  const { rowCount } = await query(
    `INSERT INTO to_in (ma_to, ten_to, mo_ta, dang_hoat_dong)
     SELECT x.ma, x.ten, 'Tổ phòng CSX', x.bat FROM unnest($1::text[], $2::text[], $3::bool[]) AS x(ma, ten, bat)
     ON CONFLICT (ma_to) DO UPDATE SET ten_to = EXCLUDED.ten_to, mo_ta = EXCLUDED.mo_ta, updated_date = CURRENT_TIMESTAMP
      WHERE to_in.ten_to IS DISTINCT FROM EXCLUDED.ten_to OR to_in.mo_ta IS DISTINCT FROM EXCLUDED.mo_ta`.replace(/\s+/g, ' '),
    [ds.map((x) => x.ma), ds.map((x) => x.ten), ds.map((x) => x.bat)]
  );
  return rowCount;
}

const existsMaToIn = async (ma) => (
  await query('SELECT 1 FROM to_in WHERE ma_to = $1', [ma])
).rows.length > 0;

const getToIn = async (id) => (
  await query('SELECT id, ma_to, ten_to, dang_hoat_dong FROM to_in WHERE id = $1', [id])
).rows[0] || null;

// ─── DANH MỤC LÝ DO BỔ SUNG + ghi lý do cho ĐỢT VẢI (mig 077) ────────────────
// Cùng khuôn với danh mục lý do ngừng chuyền. Ghi ở mức ĐỢT VẢI (`dot_vai_ve`), không phải phiếu:
// lý do bổ sung đi theo đợt vải qua mọi lệnh sản xuất về sau.
async function listLyDoBoSung({ search = '', all = false } = {}) {
  const { rows } = await query(
    `SELECT id, ma_ly_do, ten_ly_do, mo_ta, dang_hoat_dong
       FROM ly_do_bo_sung
      WHERE ($1 = '' OR ma_ly_do ~* $1 OR ten_ly_do ~* $1)
        ${all ? '' : 'AND dang_hoat_dong'}
      ORDER BY ten_ly_do`.replace(/\s+/g, ' '),
    [mauTim(search)]
  );
  return rows;
}

async function createLyDoBoSung(d, actorId) {
  const { rows } = await query(
    `INSERT INTO ly_do_bo_sung (ma_ly_do, ten_ly_do, mo_ta, created_by)
     VALUES ($1,$2,$3,$4) RETURNING id`,
    [d.maLyDo, d.tenLyDo, d.moTa || null, actorId || null]
  );
  return rows[0].id;
}

async function updateLyDoBoSung(id, d, actorId) {
  await query(
    `UPDATE ly_do_bo_sung SET ten_ly_do = COALESCE($2, ten_ly_do), mo_ta = $3,
       updated_by = $4, updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    [id, d.tenLyDo ?? null, d.moTa ?? null, actorId || null]
  );
}

async function setLyDoBoSungActive(id, active, actorId) {
  await query(
    `UPDATE ly_do_bo_sung SET dang_hoat_dong = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP
      WHERE id = $1`, [id, active, actorId || null]
  );
}

const existsMaLyDoBoSung = async (ma) => (
  await query('SELECT 1 FROM ly_do_bo_sung WHERE ma_ly_do = $1', [ma])
).rows.length > 0;

const getLyDoBoSung = async (id) => (
  await query('SELECT id, ten_ly_do, dang_hoat_dong FROM ly_do_bo_sung WHERE id = $1', [id])
).rows[0] || null;

// ⚠ Đường dự phòng khi CHƯA chạy mig 077 — dò cột trước, giống `coCotLyDoNgung`.
let _coCotBoSung = null;
async function coCotLyDoBoSung() {
  if (_coCotBoSung) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='dot_vai_ve' AND column_name='ly_do_bo_sung_id'`
  );
  if (rows.length) _coCotBoSung = true;
  return rows.length > 0;
}

// ⚠ Đường dự phòng khi CHƯA chạy mig 079 (2 cột SL bổ sung theo trách nhiệm) — DÒ CỘT TRƯỚC, cùng
//   khuôn `coCotLyDoBoSung`. 2 migration ĐỘC LẬP nhau nên phải dò riêng, đừng gộp 1 cờ.
let _coCotSlBoSung = null;
async function coCotSlBoSung() {
  if (_coCotSlBoSung) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='dot_vai_ve' AND column_name='sl_bo_sung_cty'`
  );
  if (rows.length) _coCotSlBoSung = true;
  return rows.length > 0;
}

// Ghi thông tin bổ sung cho 1 đợt vải. `lyDoId` giữ lại cho dữ liệu cũ (giao diện đã bỏ ô chọn lý do).
// Trả về cột nào ghi được để service báo đúng cho người dùng khi thiếu migration.
async function setLyDoBoSungChoDotVai(dotVaiId, { lyDoId, ghiChu, slCty, slKhach }, actorId) {
  const coLyDo = await coCotLyDoBoSung();
  const coSl = await coCotSlBoSung();
  if (!coLyDo && !coSl) return { ghiLyDo: false, ghiSl: false };

  const set = [];
  const vals = [dotVaiId];
  if (coLyDo) {
    set.push(`ly_do_bo_sung_id = $${vals.push(lyDoId || null)}`);
    set.push(`ghi_chu_bo_sung = $${vals.push(ghiChu || null)}`);
  }
  // `slCty`/`slKhach` undefined (16/11/2026 — SL bổ sung nay theo tem, giao diện chỉ gửi ghi chú) ⇒ giữ nguyên 2 cột của đợt.
  if (coSl && (slCty !== undefined || slKhach !== undefined)) {
    set.push(`sl_bo_sung_cty = $${vals.push(slCty == null ? null : slCty)}`);
    set.push(`sl_bo_sung_khach = $${vals.push(slKhach == null ? null : slKhach)}`);
  }
  set.push(`updated_by = $${vals.push(actorId || null)}`);
  await query(
    `UPDATE dot_vai_ve SET ${set.join(', ')}, updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    vals
  );
  return { ghiLyDo: coLyDo, ghiSl: coSl };
}

// ĐỢT VẢI BỔ SUNG (loại BO_SUNG) của lệnh chứa tem + SL bổ sung do Công ty / Khách đã ghi (16/11/2026 — Sửa tem ở Danh sách
//   tem in). Chỉ đợt BO_SUNG vì phiếu in tem SF0 chỉ cộng các đợt này (`duLieuGhiInTem` `bs`). Chưa chạy mig 079 ⇒ [].
async function dotBoSungCuaTem(temId, client = null) {
  if (!(await coCotSlBoSung())) return [];
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `SELECT dv.id AS dot_vai_ve_id, dv.ma_dot_vai, pin.ma_phan, dv.so_luong_vai_ve, dv.sl_bo_sung_cty, dv.sl_bo_sung_khach,
            ls.id AS lenh_id
       FROM tem t
       JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
       JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
       JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id)
       JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
       JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id AND ldv.ma_loai = 'BO_SUNG'
       JOIN phan_in pin ON pin.id = dv.phan_in_id
      WHERE t.id = $1 ORDER BY dv.ma_dot_vai`.replace(/\s+/g, ' '), [temId]);
  return rows;
}
async function datSlBoSungTx(client, dotVaiId, { slCty, slKhach }, actorId) {
  await client.query(`UPDATE dot_vai_ve SET sl_bo_sung_cty = $2, sl_bo_sung_khach = $3, updated_by = $4,
      updated_date = CURRENT_TIMESTAMP WHERE id = $1`.replace(/\s+/g, ' '), [dotVaiId, slCty, slKhach, actorId || null]);
}
// Tem 15 SỐNG của lệnh (mọi phiếu) — tìm tem đầu mang số bổ sung sang ERP sau khi sửa.
async function temSongCuaLenh(lenhId) {
  const { rows } = await query(`SELECT t.id FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     WHERE ps.lenh_san_xuat_id = $1 AND t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY' AND t.ma_tem NOT LIKE 'HT-%'`
    .replace(/\s+/g, ' '), [lenhId]);
  return rows.map((r) => r.id);
}

// Thông tin bổ sung đã ghi của các đợt vải trong 1 lệnh — sidebar hiện lại giá trị đã lưu.
// `so_luong_vai_ve` trả kèm để giao diện đối chiếu Σ(cty + khách) với SL vải về của đợt bổ sung.
async function lyDoBoSungByLenh(lenhId) {
  const coLyDo = await coCotLyDoBoSung();
  const coSl = await coCotSlBoSung();
  if (!coLyDo && !coSl) return [];
  const cotLyDo = coLyDo ? 'dv.ly_do_bo_sung_id, dv.ghi_chu_bo_sung, lb.ten_ly_do' : 'NULL::uuid AS ly_do_bo_sung_id, NULL::text AS ghi_chu_bo_sung, NULL::text AS ten_ly_do';
  const cotSl = coSl ? 'dv.sl_bo_sung_cty, dv.sl_bo_sung_khach' : 'NULL::int AS sl_bo_sung_cty, NULL::int AS sl_bo_sung_khach';
  const joinLyDo = coLyDo ? 'LEFT JOIN ly_do_bo_sung lb ON lb.id = dv.ly_do_bo_sung_id' : '';
  const { rows } = await query(
    `SELECT dv.id AS dot_vai_ve_id, dv.so_luong_vai_ve, ${cotLyDo}, ${cotSl}
       FROM lenh_sx_dot_vai lsd
       JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
       ${joinLyDo}
      WHERE lsd.lenh_san_xuat_id = $1`.replace(/\s+/g, ' '),
    [lenhId]
  );
  return rows;
}

// ⚠⚠ GHI LUÔN GIỜ KẾT THÚC NGAY LÚC TẠO (chốt 04/09/2026, `gioKt`): sự cố đã xong rồi mới ngồi ghi lại
//   là chuyện thường ở xưởng — trước đây bắt buộc 2 bước (bấm Ngừng → sau đó bấm Hoạt động lại) nên
//   người dùng phải ghi vào lúc đã qua rồi bấm tiếp ngay, số phút ra sai.
//   Bỏ trống `gioKt` ⇒ hành vi CŨ y nguyên: bản ghi ở `DANG_NGUNG`, chờ bấm "Chuyền hoạt động lại".
// ⚠ Giờ kết thúc ghép NGÀY theo chính mốc bắt đầu vừa tính (`BD_TU_GIO`), sớm hơn thì +1 ngày (ca đêm)
//   — cùng luật với `KT_TU_GIO` của `resumeNgung`, chỉ khác là ở đây `tg_bd_ngung` chưa nằm trong bảng
//   nên phải nội suy lại biểu thức thay vì đọc cột.
// ⚠⚠ THỨ TỰ THAM SỐ CỐ ĐỊNH: `$6` = **giờ BẮT ĐẦU** vì hằng `BD_TU_GIO` (dùng chung) đã khóa vào `$6`;
//   giờ KẾT THÚC phải nhận `$7`. Đổi chỗ 2 cái là mốc bắt đầu tính theo giờ kết thúc — sai âm thầm.
const KT_LUC_TAO = (bd) => `(CASE
    WHEN $7::text IS NULL THEN NULL
    WHEN (((${bd} ${VN_TZ})::date + $7::time) ${VN_TZ}) < ${bd}
      THEN (((${bd} ${VN_TZ})::date + 1 + $7::time) ${VN_TZ})
    ELSE (((${bd} ${VN_TZ})::date + $7::time) ${VN_TZ}) END)`;

// ⚠ `tsBd` / `tsKt` (Date, service ghép từ NGÀY + GIỜ nhập tay) = mốc TUYỆT ĐỐI, thắng luật đoán ngày ở trên
//   (`$8` / `$9`). Service đã chặn kết thúc ≤ bắt đầu. Bản FE cũ không gửi ngày ⇒ 2 tham số NULL ⇒ y như cũ.
async function startNgung({ phieuId, lenhId, chuyenId, lyDo, lyDoId, gioBd, gioKt, tsBd = null, tsKt = null }, actorId) {
  const coCot = lyDoId ? await coCotLyDoNgung() : false;
  const cot = coCot ? ', ly_do_id' : '';
  const gt = coCot ? ', $10' : '';
  const bd = `COALESCE($8::timestamptz, ${BD_TU_GIO})`;
  const kt = `COALESCE($9::timestamptz, ${KT_LUC_TAO(bd)})`;
  const sql = `INSERT INTO ngung_chuyen (phieu_san_xuat_id, lenh_san_xuat_id, chuyen_id, ly_do, tg_bd_ngung, tg_kt_ngung, so_phut, trang_thai, created_by${cot})
     VALUES ($1,$2,$3,$4,${bd},${kt},
       CASE WHEN $7::text IS NULL AND $9::timestamptz IS NULL THEN NULL
            ELSE GREATEST(0, ROUND(EXTRACT(EPOCH FROM (${kt} - ${bd})) / 60.0))::int END,
       CASE WHEN $7::text IS NULL AND $9::timestamptz IS NULL THEN 'DANG_NGUNG' ELSE 'DA_HOAT_DONG_LAI' END,
       $5${gt}) RETURNING id`;
  const params = [phieuId, lenhId || null, chuyenId || null, lyDo || null, actorId, gioBd || null, gioKt || null, tsBd || null, tsKt || null];
  if (coCot) params.push(lyDoId);
  const { rows } = await query(sql.replace(/\s+/g, ' '), params);
  return rows[0].id;
}

// Giờ KẾT THÚC: ghép với ngày của MỐC BẮT ĐẦU; nếu ra sớm hơn mốc bắt đầu thì +1 ngày (ngừng qua đêm).
// `so_phut` luôn tính lại từ 2 mốc THẬT trong bản ghi ⇒ sửa giờ thì số phút ngừng cũng đúng theo.
const KT_TU_GIO = `(CASE
    WHEN $3::text IS NULL THEN CURRENT_TIMESTAMP
    WHEN (((tg_bd_ngung ${VN_TZ})::date + $3::time) ${VN_TZ}) < tg_bd_ngung
      THEN (((tg_bd_ngung ${VN_TZ})::date + 1 + $3::time) ${VN_TZ})
    ELSE (((tg_bd_ngung ${VN_TZ})::date + $3::time) ${VN_TZ}) END)`;

// `tsKt` (Date từ NGÀY + GIỜ nhập tay) = mốc tuyệt đối, thắng luật đoán ngày `KT_TU_GIO`.
async function resumeNgung(ngungId, actorId, gioKt = null, tsKt = null) {
  const kt = `COALESCE($4::timestamptz, ${KT_TU_GIO})`;
  const sql = `UPDATE ngung_chuyen
     SET tg_kt_ngung = ${kt},
         so_phut = GREATEST(0, ROUND(EXTRACT(EPOCH FROM (${kt} - tg_bd_ngung)) / 60.0))::int,
         trang_thai = 'DA_HOAT_DONG_LAI', updated_by = $2, updated_date = CURRENT_TIMESTAMP
     WHERE id = $1 AND trang_thai = 'DANG_NGUNG'`;
  const { rowCount } = await query(sql.replace(/\s+/g, ' '), [ngungId, actorId, gioKt || null, tsKt || null]);
  return rowCount > 0;
}

// HỦY 1 LẦN NGỪNG CHUYỀN (05/11/2026) — ghi nhầm / lý do sai. Không xóa dòng (role không có DELETE): `trang_thai = 'HUY'`
//   ⇒ các câu đọc lọc bỏ (sidebar · Theo dõi · Báo cáo dừng chuyền · metric). Lần đang ngừng bị hủy ⇒ chuyền hết trạng thái ngừng.
async function listNgungChoHuy({ search = '', offset = 0, limit = 50 }) {
  const tim = mauTim(search);
  const NOI = `LEFT JOIN phieu_san_xuat ps ON ps.id = n.phieu_san_xuat_id
    LEFT JOIN lenh_san_xuat ls ON ls.id = COALESCE(n.lenh_san_xuat_id, ps.lenh_san_xuat_id)
    LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(n.chuyen_id, ps.chuyen_id, ls.chuyen_id)`;
  const DIEU_KIEN = `WHERE n.trang_thai <> 'HUY'
      AND ($1 = '' OR COALESCE(n.ly_do, '') ~* $1 OR ls.ma_lenh_san_xuat ~* $1 OR cs.ma_chuyen ~* $1 OR cs.ten_chuyen ~* $1
           OR ${lenhPhanInMatch('ls.id', '$1')})`;
  // Lọc + phân trang trên bảng gốc rồi mới dựng thông tin phần in cho các dòng của trang.
  const dataSql = `WITH trang AS MATERIALIZED (
      SELECT n.id FROM ngung_chuyen n ${NOI} ${DIEU_KIEN} ORDER BY n.tg_bd_ngung DESC, n.id LIMIT $2 OFFSET $3)
    SELECT n.id, n.ly_do, n.tg_bd_ngung, n.tg_kt_ngung, n.so_phut, n.trang_thai, n.created_date,
           n.phieu_san_xuat_id AS phieu_id, COALESCE(n.lenh_san_xuat_id, ps.lenh_san_xuat_id) AS lenh_id,
           ps.ma_phieu_san_xuat, ps.trang_thai AS phieu_trang_thai, ls.ma_lenh_san_xuat,
           cs.ma_chuyen, cs.ten_chuyen, nd.ho_ten AS nguoi,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai, info.kich_phim
      FROM trang JOIN ngung_chuyen n ON n.id = trang.id
      ${NOI}
      LEFT JOIN nguoi_dung nd ON nd.id = n.created_by
      ${PHAN_INFO_LATERAL}
     ORDER BY n.tg_bd_ngung DESC, n.id`;
  const [data, count] = await Promise.all([
    query(dataSql.replace(/\s+/g, ' '), [tim, limit, offset]),
    query(`SELECT count(*)::int AS total FROM ngung_chuyen n ${NOI} ${DIEU_KIEN}`.replace(/\s+/g, ' '), [tim]),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

async function huyNgungTx(client, ngungId, lyDo, actorId) {
  const { rows } = await client.query(
    `SELECT n.id, n.ly_do, n.tg_bd_ngung, n.tg_kt_ngung, n.so_phut, n.trang_thai, n.phieu_san_xuat_id,
            COALESCE(n.lenh_san_xuat_id, ps.lenh_san_xuat_id) AS lenh_id
       FROM ngung_chuyen n LEFT JOIN phieu_san_xuat ps ON ps.id = n.phieu_san_xuat_id
      WHERE n.id = $1 FOR UPDATE OF n`.replace(/\s+/g, ' '),
    [ngungId]
  );
  const n = rows[0];
  if (!n) return null;
  if (n.trang_thai === 'HUY') return { ...n, da_huy: true };
  await client.query(
    "UPDATE ngung_chuyen SET trang_thai = 'HUY', updated_by = $2, updated_date = CURRENT_TIMESTAMP WHERE id = $1",
    [ngungId, actorId]
  );
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('ngung_chuyen', $1, 'HUY_NGUNG_CHUYEN', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`.replace(/\s+/g, ' '),
    [String(ngungId),
      JSON.stringify({ trang_thai: n.trang_thai, ly_do: n.ly_do, tg_bd_ngung: n.tg_bd_ngung, tg_kt_ngung: n.tg_kt_ngung, so_phut: n.so_phut }),
      JSON.stringify({ trang_thai: 'HUY', ly_do: lyDo, phieu_id: n.phieu_san_xuat_id, lenh_id: n.lenh_id }), actorId]
  );
  return n;
}

async function listNgungByPhieu(phieuId) {
  const { rows } = await query(
    `SELECT n.id, n.ly_do, n.tg_bd_ngung, n.tg_kt_ngung, n.so_phut, n.trang_thai, nd.ho_ten AS nguoi
     FROM ngung_chuyen n LEFT JOIN nguoi_dung nd ON nd.id = n.created_by
     WHERE n.phieu_san_xuat_id = $1 AND n.trang_thai <> 'HUY' ORDER BY n.tg_bd_ngung DESC`,
    [phieuId]
  );
  return rows;
}

// ===== VƯỢT SẢN XUẤT (migration 051) =====
// Bối cảnh vượt SX: phiếu → lệnh (so_luong_release) + các phần in của lệnh.
async function getVuotContext(phieuId) {
  const { rows } = await query(
    `SELECT ps.id AS phieu_id, ps.lenh_san_xuat_id AS lenh_id,
            ls.so_luong_release::int AS so_luong_release,
            (SELECT array_agg(DISTINCT dv.phan_in_id)
               FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
               WHERE lsd.lenh_san_xuat_id = ls.id) AS phan_in_ids
     FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     WHERE ps.id = $1`,
    [phieuId]
  );
  return rows[0] || null;
}

// Đợt vải CHƯA release (da_release=0) của các phần in — để trừ SL vượt. Bỏ đợt đã ẩn (DA_GOP).
async function listUnreleasedDotVaiForPhanIn(phanInIds) {
  const { rows } = await query(
    `SELECT dv.id::text AS id, dv.ma_dot_vai, COALESCE(dv.so_luong_vai_ve,0)::int AS so_luong_vai_ve
     FROM dot_vai_ve dv
     WHERE dv.phan_in_id = ANY($1::uuid[]) AND COALESCE(dv.trang_thai,'') <> 'DA_GOP'
       AND COALESCE(dv.so_luong_vai_ve,0) > 0
       AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
                       WHERE lsd.dot_vai_ve_id = dv.id AND ls.trang_thai <> 'HUY')
     ORDER BY dv.ngay_vai_ve NULLS LAST, dv.ma_dot_vai`,
    [phanInIds]
  );
  return rows;
}

async function incLenhRelease(client, lenhId, delta, actorId) {
  const { rows } = await client.query(
    `UPDATE lenh_san_xuat SET so_luong_release = COALESCE(so_luong_release,0) + $2,
       updated_by = $3, updated_date = CURRENT_TIMESTAMP
     WHERE id = $1 RETURNING so_luong_release::int AS so_luong_release`,
    [lenhId, delta, actorId]
  );
  return rows[0].so_luong_release;
}

async function insertVuotHistory(client, h, actorId) {
  await client.query(
    `INSERT INTO lich_su_vuot_san_xuat
       (phieu_san_xuat_id, lenh_san_xuat_id, phan_in_id, so_luong_vuot, release_truoc, release_sau,
        so_luong_da_tru, chi_tiet_tru, nguoi_thuc_hien_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$9)`,
    [h.phieuId || null, h.lenhId, h.phanInId || null, h.soLuongVuot, h.releaseTruoc, h.releaseSau,
     h.soLuongDaTru, JSON.stringify(h.chiTietTru || []), actorId]
  );
}

module.exports = {
  // Ngày chứng từ của tem (alias `t`) — Excel tồn KCS lọc theo ngày CT đọc CHUNG.
  NGAY_CT_TEM_SQL,
  // Phân công CỦA TEM (chốt lúc in / sửa riêng, lùi phiếu) — báo cáo theo tem đọc chung (alias `t`, `ps`).
  PCT_LATERAL, PCT_CHUYEN_TRUONG, PCT_THO_IN, PCT_TO_ID, PCT_CA_ID,
  // Phần in đại diện của lệnh (alias `ls` ⇒ `info`) — Báo cáo kiểm hàng (nhật ký theo tem) đọc chung.
  PHAN_INFO_LATERAL,
  lenhCongDoanKhac,
  // Luật "tem in đã hủy mở lại được" (alias t / ps / ls / h) — Quản trị phần in đọc CHUNG (19/10/2026).
  SU_KIEN_CUOI_LATERAL, MO_LAI_DUOC_SQL,
  // Vải hủy / thiếu theo tem (21/10/2026, mig 118) + số chờ gắn tem của phiếu.
  vaiHuyCoCotTem, vaiTemSql, docVaiChoTem, ghiVaiChoTem, vaiCuaTem, vaiErpCuaTem, logSuaVaiTem,
  temCoCot, temCoCotBoSung,
  getVuotContext, listUnreleasedDotVaiForPhanIn, incLenhRelease, insertVuotHistory,
  listProductionCandidates, getPrintedTotal, getPrintedTach, getDefaultXePhoi, nextMaPhieu, createPhieu, setLenhChuyen, setLenhTrangThai, getLenhBasic,
  setPhieuChuyen, getChuyenById, logDoiChuyen,
  getLenhDotVaiList, phanInRowsByLenh, insertVaiHuy, listVaiHuyByLenh,
  getActivePhieu, getPhieuById, getTemsByPhieu, getTemContext, cancelTem, getTemLabelData, logNgayCtTem, caPartsForTem, docDauCa, ghiDauCa,
  docPhanCongDauCa, ghiPhanCongDauCa, phieuDangChayCuaChuyen,
  listCancelableTem, listTemDaIn, getTemForCancel, getTemKhoaMany, ghiKhoaTem, logTemCancel, logCloseProduction,
  docTemSuaTx, capNhatTemSuaTx, logSuaTemTx, docLenhGopTx, gopLenhTx, logGopLenhTx, doiMaLoTheoNgayCaTx, ghiPhanCongTemTx,
  docDichTachGop, nguonDangGop, dongDotCacLenh, tachLenhGopTx,
  listReopenableTem, getTemForReopen, reopenTem, logTemReopen, dongGhiInTemCuoi, luotErpSauInCuaTem, ngayCtHienTaiCuaTem,
  listReopenCandidates, getPhieuFull, reopenPhieuTx, docPhieuHuyTx, moLaiPhieuHuyTx, logReopenProduction, logPauseLenhChay,
  listLichSuHoanTat, docMoLaiPhieuTx, logChayHoanTat, soPhanSlBs, ghiVetPhanTx,
  cancelPhieuStart, logUndoStart, logChayDacBiet,
  listTemLogByPhieu, nextReprint, logReprint,
  nextMaTem, nextMaTemNhieu, createTem, goiYTemMeta, logTemPrint, finishPhieu, docTraVeKeHoachTx, logTraVeKeHoachSx,
  capIdMes, duLieuGhiInTem, logGhiInTem,
  nextMaPhieuTx, nextMaTemTx, createPhieuDone, createTemGiaCongOqc, temCoCotDotVai,
  setPhieuTruong, upsertPhanCong, getPhanCongByPhieu,
  monitorRunning, monitorQueue, downstreamSlaAfterProduction, listXePhoi, listCurrentPhoi, listTemChoPhoi, addTemToXe, adjustPhoi,
  listDryingTems, confirmDry, phutKhoSomTx, listKiemTruocKho, getTemBasic,
  promoteFinishedDrying, redryTem, getDryMinForPhieu,
  getActiveNgung, startNgung, resumeNgung, listNgungByPhieu, listNgungChoHuy, huyNgungTx,
  listLyDoNgung, createLyDoNgung, updateLyDoNgung, setLyDoNgungActive, existsMaLyDoNgung, getLyDoNgung,
  docLenhTachTx, tachLenhNgcTx,
  listToIn, createToIn, updateToIn, setToInActive, existsMaToIn, getToIn, phieuCoCotToIn, dongBoToInTuCsx,
  listLyDoBoSung, createLyDoBoSung, updateLyDoBoSung, setLyDoBoSungActive, existsMaLyDoBoSung,
  getLyDoBoSung, setLyDoBoSungChoDotVai, lyDoBoSungByLenh, dotBoSungCuaTem, datSlBoSungTx, temSongCuaLenh,
};
