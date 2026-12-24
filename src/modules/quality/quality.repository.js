'use strict';

const { query, withTransaction } = require('../../config/db');
const { chuyenTemSql, coCotChuyenTem } = require('../../utils/temChuyen');
const { chuanMaChuyen, chuanMaChuyenSql } = require('../../utils/maChuyen');
// Hiển thị theo PHƯƠNG ÁN IN — cấu hình động từng trang (mig 067), mặc định BẬT HẾT = không lọc.
const { dkTrang } = require('../../utils/phuongAnIn');
const { lenhPhanInMatch } = require('../../utils/search');
const { timTem } = require('../../utils/temPrefix');
const { mauTim } = require('../../utils/timKiem');
const { MOC_VAO_TEM } = require('../../utils/siSoTram');
const { apSlaHc } = require('../../utils/slaTheoGio');
const LS = require('../../utils/lichSuTim');
const { kcsTachIdSql, laTemSuaSql, slKcsTachSql } = require('../../utils/temCon');
const { vaoSuaDuocSql, xuLySql, daNhanSql, dangSuaSql, choNhanSql, coNhanSua } = require('../../utils/choSua');

// SỔ CÁI SỐ LƯỢNG tem (migration 043): SL còn lại từng công đoạn (dùng cho lọc + hiển thị).
// con_kcs tính theo TỔNG CẦN KIỂM = so_luong + sl_chenh_lech (dư/thiếu — mig 044).
//
// ⚠⚠⚠ TEM CON (nhãn 17 — hàng sửa đạt, mig 091, `tem_goc_id IS NOT NULL`) CÓ `so_luong = 0` vì nó
//   KHÔNG in thêm mét vải nào (chốt với người dùng 05/09/2026) — số lượng nằm ở `sl_kcs_dat`. Nhờ vậy
//   22 câu `SUM(tem.so_luong)` ("SL đã in", rải khắp 9 module) tự động đúng, không phải sửa chỗ nào.
//   Đổi lại `con_kcs` của nó ra ÂM ⇒ **phải kẹp về 0** bằng `conKcsSql()`. An toàn: `con_kcs` không
//   bị cộng tổng ở bất kỳ đâu, chỉ dùng làm điều kiện `> 0` và hiển thị (đã rà 05/09/2026).
// ⚠ Tem con vốn đã không lọt màn KCS (`listKcsCand` còn đòi `trang_thai='DA_KHO'`), nhưng để số âm
//   hiện lên bảng/báo cáo là mời gọi hiểu nhầm — kẹp ở NGUỒN, đừng vá từng màn.
// ⚠ `tem.cong_doan_dau` (cột mig 126) = TEM KHÔNG KIỂM KCS ⇒ còn kiểm = 0 ⇒ không lên màn KCS / Excel tồn chưa kiểm. Cờ do
//   luật "kiếng ủi chỉ KCS tem ép — tem in kiếng ẩn" đặt lúc in tem (`anKcsCongDoan.js`), admin mở lại được.
const conKcsSql = (a = 't.') =>
  `(CASE WHEN ${a}tem_goc_id IS NOT NULL OR ${a}cong_doan_dau THEN 0 ELSE (${a}so_luong + ${a}sl_chenh_lech) - (${a}sl_kcs_dat + ${a}sl_kcs_sua + ${a}sl_kcs_huy) END)`;
const CON_KCS = conKcsSql();
const CON_SUA = '(t.sl_kcs_sua - (t.sl_sua_dat + t.sl_sua_huy))';
// ⚠⚠ TRỪ `sl_sua_tach` (mig 091) — BẮT BUỘC, giữ bất biến `con_oqc = con_oqc_kcs + con_oqc_sua`.
//   Thiếu là tem GỐC vẫn lọt `listOqcCand` (lọc `CON_OQC > 0`) trong khi CẢ HAI nguồn đã về 0 ⇒ hàng
//   ma trên màn OQC, bấm vào không có gì để xác nhận. Cùng lý do phải trừ ở nhánh `CHO_OQC` của
//   `recomputeTemStageMany` (bên dưới) — không thì tem gốc kẹt trạng thái `CHO_OQC` vĩnh viễn.
const CON_OQC = '((t.sl_kcs_dat + t.sl_sua_dat) - t.sl_oqc_dat - t.sl_sua_tach)';
const CON_GIAO = '(t.sl_oqc_dat - t.sl_da_giao)';
// Tách theo NGUỒN ở OQC (mig 047): phần chờ OQC từ KCS-đạt (tem 15-) vs Sửa-đạt (tem 17-).
// ⚠⚠ TỪ MIG 122 (03/11/2026): `sl_sua_tach` = TỔNG phần đã tách sang tem con, gồm cả KCS kiểm một phần (`sl_kcs_tach`).
//   `CON_OQC` ở trên đúng sẵn; 2 công thức theo NGUỒN phải chia lại phần tách về đúng nguồn của nó.
const CON_OQC_KCS = `(t.sl_kcs_dat - ${slKcsTachSql('t')} - (t.sl_oqc_dat - t.sl_oqc_dat_sua))`;
// ⚠⚠ TRỪ phần SỬA đã tách (mig 091): phần sửa-đạt đã TÁCH ra thành tem con thì tem GỐC không được hiện
//   lại ở OQC nữa, nếu không **số lượng bị đếm 2 lần** (một ở tem gốc, một ở tem con).
//   Dữ liệu trước mig 091 có `sl_sua_tach = 0` ⇒ công thức trả về ĐÚNG NHƯ CŨ, không nắn gì.
const CON_OQC_SUA = `(t.sl_sua_dat - t.sl_oqc_dat_sua - (t.sl_sua_tach - ${slKcsTachSql('t')}))`;

// Đánh dấu bản ghi KCS/Sửa/OQC đã bị HỦY XÁC NHẬN trong audit_log (không xóa cứng).
// `table` là literal nội bộ ('kcs'|'sua'|'oqc'), không nhận từ user → nội suy an toàn.
const cancelledQc = (alias, table) =>
  `EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang='${table}' AND a.hanh_dong='HUY_XAC_NHAN' AND a.id_ban_ghi = ${alias}.id::text)`;
const notCancelledQc = (alias, table) => `NOT ${cancelledQc(alias, table)}`;

// ⚠⚠ `nha_gia_cong` (mig 072) THÊM 20/09/2026 — trước đó 3 màn KCS · Sửa · OQC đều VẼ cột "Nhà gia
//   công" nhưng `TEM_CTX` không trả cột này ⇒ ô luôn hiện "—" (cột chết, không ai báo vì trông như
//   "đợt này không có nhà gia công"). Gộp `string_agg(DISTINCT …)` theo CẢ LỆNH, KHÔNG đọc thẳng
//   `dv.nha_gia_cong` của LATERAL `info`: LATERAL đó `LIMIT 1` nên lệnh gộp nhiều đợt khác nhà sẽ
//   giấu mất nhà thứ hai (cùng luật đã ghi ở `TEM_INFO_LATERAL`).
// ⚠ Chú thích để NGOÀI chuỗi: `TEM_CTX` được gộp 1 dòng (`replace(/\s+/g,' ')`) nên `--` bên trong
//   sẽ nuốt sạch phần SQL còn lại (bẫy §9 CLAUDE.md).
// ⚠⚠ ĐỒNG HỒ SLA (tô đỏ / nút Nghẽn) ĐO THEO CHÍNH TEM (02/10/2026): mốc vào = `siSoTram.MOC_VAO_TEM[trạm]`
//   (cùng nguồn với dải Theo dõi + bảng theo dõi Dashboard), SLA = SLA của ĐÚNG trạm của màn (workflow hiện
//   hành). Bản cũ lấy `ton_tram` của CẢ LỆNH (`ORDER BY tg_vao LIMIT 1`) ⇒ tem ở KCS bị đo bằng mốc + SLA của
//   trạm mà đợt vải đang ghi ở `ton_tram` (có khi là OQC), tem mới in của lệnh cũ bị tính từ nhiều ngày trước.
const TRAM_THEO_TRANG = { SX_KCS: 'KIEM', SX_SUA: 'SUA', CL_OQC: 'OQC' };
const temCtx = (maTrang, chuyenTem) => {
  const tram = TRAM_THEO_TRANG[maTrang] || 'KIEM';
  return TEM_CTX.replace('__TG_VAO__', MOC_VAO_TEM[tram]('t')).replace('__MA_TRAM__', tram).replace('__CHUYEN_TEM__', chuyenTem);
};
const TEM_CTX = `
  SELECT t.id AS tem_id, t.ma_tem, t.so_luong, t.trang_thai, t.da_qua_phoi, t.sl_chenh_lech, t.created_date AS ngay_in_tem,
         t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat, t.sl_sua_huy, t.sl_oqc_dat, t.sl_da_giao,
         ${laTemSuaSql('t')} AS la_tem_sua, ${slKcsTachSql('t')} AS sl_kcs_tach,
         (t.tem_goc_id IS NOT NULL AND ${kcsTachIdSql('t')} IS NOT NULL) AS la_tem_giao_truoc,
         ${CON_KCS} AS con_kcs, ${CON_SUA} AS con_sua, ${CON_OQC} AS con_oqc, ${CON_GIAO} AS con_giao,
         ${CON_OQC_KCS} AS con_oqc_kcs, ${CON_OQC_SUA} AS con_oqc_sua,
         ls.ma_lenh_san_xuat, cs.ma_chuyen, cs.ten_chuyen,
         ls.giai_doan, info.luong_sx,
         info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim,
         __TG_VAO__ AS tg_vao,
         CASE WHEN lc_gc.ma_loai = 'GIA_CONG' THEN 0 ELSE sla.sla_phut END AS sla_phut,
         sla.canh_bao_truoc_phut,
         (SELECT string_agg(DISTINCT pin.ma_phan, ', ')
            FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
            JOIN phan_in pin ON pin.id = dv.phan_in_id WHERE lsd.lenh_san_xuat_id = ls.id) AS phan_list,
         (SELECT string_agg(DISTINCT dvg.nha_gia_cong, ', ')
            FROM lenh_sx_dot_vai lsg JOIN dot_vai_ve dvg ON dvg.id = lsg.dot_vai_ve_id
           WHERE lsg.lenh_san_xuat_id = ls.id AND dvg.nha_gia_cong IS NOT NULL) AS nha_gia_cong
  FROM tem t
  JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
  JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
  LEFT JOIN chuyen_san_xuat cs ON cs.id = __CHUYEN_TEM__
  LEFT JOIN loai_chuyen lc_gc ON lc_gc.id = cs.loai_chuyen_id
  LEFT JOIN LATERAL (
    SELECT kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.luong_sx
    FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    WHERE lsd.lenh_san_xuat_id = ls.id ORDER BY pin.ma_phan, dv.ma_dot_vai LIMIT 1
  ) info ON true
  LEFT JOIN LATERAL (
    SELECT tr.thoi_gian_quy_dinh_phut AS sla_phut, tr.canh_bao_truoc_phut
    FROM tram tr JOIN workflow_version wv ON wv.id = tr.workflow_version_id AND wv.la_hien_hanh
    WHERE tr.ma_tram = '__MA_TRAM__' LIMIT 1
  ) sla ON true`;

// Danh sách tem cho 1 công đoạn — lọc theo SL CÒN LẠI (con_X > 0), cho phép 1 tem xuất hiện đồng thời
// ở nhiều công đoạn nếu còn phần chưa xử lý (kiểm/giao nhiều lần).
// `maTrang` = khóa trang cấu hình hiển thị theo phương án in (mig 067). ⚠ KCS/Sửa thuộc module
// **Sản xuất** (SX_KCS/SX_SUA), OQC thuộc **Chất lượng** (CL_OQC) — bám menu thật của app.
async function listCandByCon(condExpr, { search = '', filters = {} } = {}, maTrang = 'SX_KCS') {
  const f = filters || {};
  const dkPain = await dkTrang(maTrang, 'phieu', 't.phieu_san_xuat_id');
  const params = [];
  // ⚠⚠ LOẠI TEM ĐÃ HỦY — bắt buộc, không bỏ: các danh sách này lọc theo SỔ CÁI (`con_X > 0`), mà nhiều
  // đường đặt tem `HUY` KHÔNG xóa sổ cái (rõ nhất: `softDeletePhanInTx` — hủy phần in set tem HUY nhưng
  // giữ nguyên sl_kcs_dat/sl_sua_dat). Không có điều kiện này thì tem của phần in đã hủy vẫn nằm chình
  // ình ở màn Sửa/OQC/Giao. (KCS vô tình thoát nhờ đòi thêm `trang_thai='DA_KHO'`.)
  const conds = ["t.trang_thai <> 'HUY'", dkPain, condExpr];
  // Ô tìm kiếm chung (chỉ thêm ILIKE vào SQL khi CÓ nhập — giữ query gọn cho IPS khi không lọc).
  if (search) {
    params.push(mauTim(timTem(search)));
    const i = params.length;
    conds.push(`(t.ma_tem ~* $${i} OR ls.ma_lenh_san_xuat ~* $${i} OR ${lenhPhanInMatch('ls.id', `$${i}`)})`);
  }
  // Lọc từng trường — chỉ nối điều kiện cho trường thực sự được nhập.
  const addFilter = (val, col) => {
    if (!val) return;
    params.push(mauTim(val));
    conds.push(`${col} ~* $${params.length}`);
  };
  addFilter(f.khach, 'info.ten_khach_hang');
  addFilter(f.don, 'info.ma_don_hang');
  addFilter(f.maHang, 'info.ma_hang');
  addFilter(f.mauVai, 'info.mau_vai');
  addFilter(f.kichVai, 'info.kich_vai');
  addFilter(f.kichPhim, 'info.kich_phim');
  if (f.ngc) { params.push(mauTim(f.ngc)); conds.push(require('../../utils/nhaGiaCong').lenhCoNgcSql('ls.id', `$${params.length}`)); }
  // Lọc CHUYỀN THỰC TẾ của tem (02/12/2026, OQC — `cs` của TEM_CTX = `chuyenTemSql`: chuyền lúc in / sửa tem → phiếu → lệnh).
  //   `maChuyen` = 1 hoặc nhiều mã cách dấu phẩy, so MÃ CHUẨN (`utils/maChuyen`) như dải "Theo dõi" — khớp BẰNG, không "chứa"
  //   (M1 không ăn M10A).
  const dsMaChuyen = String(f.maChuyen || '').split(',').map((s) => chuanMaChuyen(s)).filter(Boolean);
  if (dsMaChuyen.length) {
    params.push(dsMaChuyen);
    conds.push(`${chuanMaChuyenSql('cs.ma_chuyen')} = ANY($${params.length}::text[])`);
  }
  // Lọc theo NGÀY IN TEM (created_date, giờ VN) — hỗ trợ 1 ngày (ngay) hoặc KHOẢNG (ngayTu/ngayDen).
  if (f.ngay) {
    params.push(f.ngay);
    conds.push(`(t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $${params.length}::date`);
  }
  if (f.ngayTu) {
    params.push(f.ngayTu);
    conds.push(`(t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= $${params.length}::date`);
  }
  if (f.ngayDen) {
    params.push(f.ngayDen);
    conds.push(`(t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= $${params.length}::date`);
  }
  // Gửi SQL 1 dòng (IPS-safe). TEM_CTX không có comment '--' nên gộp an toàn.
  const sql = `${temCtx(maTrang, await chuyenTemSql())} WHERE ${conds.join(' AND ')} ORDER BY t.created_date`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), params);
  // Sửa / OQC đếm giờ HÀNH CHÁNH (Lead time V.1 — `slaTheoGio.apSlaHc`, gương `hanSql` của bảng theo dõi Dashboard).
  return apSlaHc(rows, TRAM_THEO_TRANG[maTrang] || 'KIEM');
}
// KCS: tem đã khô, còn phần chưa kiểm. Sửa: còn phần chờ sửa. OQC: còn phần chờ kiểm cuối.
// (con_sua/con_oqc > 0 ⟹ đã qua KCS ⟹ đã khô — không cần lọc thêm da_qua_phoi.)
const listKcsCand = (opt) => listCandByCon(`t.trang_thai = 'DA_KHO' AND ${CON_KCS} > 0`, opt, 'SX_KCS');
// TỒN CHƯA KIỂM (Excel "Danh sách phiếu nhật ký kiểm phẩm chưa kiểm" của màn KCS, 10/11/2026): tem còn phần chưa kiểm,
//   đã khô (= hàng đợi KCS) + tùy chọn tem ĐANG PHƠI / mới in (chưa tới KCS). Cùng bộ lọc + cấu hình hiển thị của màn KCS.
// `phoi` (15/11/2026): 'TAT_CA' = đã phơi xong + chưa phơi xong · 'DA_KHO' = chỉ đã phơi xong (hàng đợi KCS) · 'CHUA_KHO' = chỉ
//   tem CHƯA phơi xong (đang phơi / mới in chưa lên xe phơi). Tham số cũ true/false = TAT_CA/DA_KHO.
const TT_TON_KCS = { TAT_CA: "'IN','DANG_PHOI','DA_KHO'", DA_KHO: "'DA_KHO'", CHUA_KHO: "'IN','DANG_PHOI'" };
const listKcsTon = (opt, phoi = 'TAT_CA') => {
  const k = phoi === true ? 'TAT_CA' : (phoi === false ? 'DA_KHO' : phoi);
  return listCandByCon(`t.trang_thai IN (${TT_TON_KCS[k] || TT_TON_KCS.TAT_CA}) AND ${CON_KCS} > 0`, opt, 'SX_KCS');
};

// Thông tin THÊM cho Excel tồn chưa kiểm (không có trong `TEM_CTX` — giữ danh sách màn KCS nhẹ): màu in · tính chất in ·
//   độ in (phần in đại diện của lệnh, cùng thứ tự `TEM_CTX info`) · ngày ca · phiên phơi MỚI NHẤT (giờ bắt đầu / tháo ·
//   phút phơi — cùng công thức trường tem `so_phut_phoi`) · IDMES phiếu in tem SF0 đã gửi ERP (khóa `soctcu` bên ERP).
async function thongTinTonKcs(temIds = []) {
  if (!temIds.length) return [];
  // Ngày chứng từ (luật DUY NHẤT `production.repository NGAY_CT_TEM_SQL`) — nạp lười để khỏi vòng require.
  const { NGAY_CT_TEM_SQL } = require('../production/production.repository');
  // `ma_loai_chuyen` (02/12/2026 — cột "Khu chuyền" của Excel tồn KCS) = loại chuyền của CHUYỀN THẬT của tem (`chuyenTemSql`, cùng
  //   chuyền cột Máy/Bàn của dòng).
  const chTem = await chuyenTemSql({ ls: null });
  const { rows } = await query(
    `SELECT t.id AS tem_id, to_char(t.ngay_ca, 'YYYY-MM-DD') AS ngay_ca, info.mau_in, info.tinh_chat_in, info.do_in,
            (SELECT lcx.ma_loai FROM chuyen_san_xuat csx JOIN loai_chuyen lcx ON lcx.id = csx.loai_chuyen_id
              WHERE csx.id = COALESCE(${chTem}, (SELECT lsx.chuyen_id FROM lenh_san_xuat lsx WHERE lsx.id = ps.lenh_san_xuat_id))) AS ma_loai_chuyen,
            left(${NGAY_CT_TEM_SQL}, 10) AS ngay_ct,
            to_char(t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS ngay_in_vn,
            to_char(t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh', 'HH24:MI') AS gio_in_vn,
            phoi.tg_bd_phoi, phoi.tg_kt_phoi, phoi.trang_thai AS phoi_trang_thai,
            CASE WHEN phoi.tg_kt_phoi IS NULL OR phoi.tg_bd_phoi IS NULL THEN NULL
                 ELSE GREATEST(0, ROUND(EXTRACT(EPOCH FROM (phoi.tg_kt_phoi - phoi.tg_bd_phoi)) / 60))::int END AS so_phut_phoi,
            (SELECT a.gia_tri_moi->>'id_mes' FROM audit_log a
              WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = t.id::text AND a.hanh_dong = 'ERP_GHI_IN_TEM'
              ORDER BY a.thoi_gian DESC LIMIT 1) AS id_mes
       FROM unnest($1::uuid[]) AS x(id)
       JOIN tem t ON t.id = x.id
       JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
       LEFT JOIN LATERAL (
         SELECT pin.mau_in, pin.tinh_chat_in, pin.do_in
           FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
           JOIN phan_in pin ON pin.id = dv.phan_in_id
          WHERE lsd.lenh_san_xuat_id = ps.lenh_san_xuat_id ORDER BY pin.ma_phan, dv.ma_dot_vai LIMIT 1
       ) info ON true
       LEFT JOIN LATERAL (
         SELECT txp.tg_bd_phoi, txp.tg_kt_phoi, txp.trang_thai FROM tem_xe_phoi txp
          WHERE txp.tem_id = t.id AND txp.trang_thai <> 'HUY'
          ORDER BY txp.tg_bd_phoi DESC NULLS LAST LIMIT 1
       ) phoi ON true`.replace(/\s+/g, ' '),
    [temIds]
  );
  return rows;
}
// Sửa: hủy tem sửa = xóa SL sửa khỏi sổ cái ⇒ con_sua về 0 ⇒ tem tự rời hàng đợi (không cần cờ ẩn).
// ⚠ 14/11/2026 (luật `utils/choSua.js`): màn Sửa chỉ có phần ĐANG SỬA = đã phân loại lỗi + đã NHẬN SỬA (mig 132) mà chưa
//   sửa xong. Phần chờ nhận nằm ở *Hệ thống › Chờ nhận sửa* (`listChoNhanSua`). Service đổi `con_sua` của dòng = đang sửa.
const listSuaCand = async (opt) => listCandByCon(
  `${dangSuaSql('t', await coNhanSua())} > 0 AND ${vaoSuaDuocSql('t')}`, opt, 'SX_SUA');
// Chờ nhận sửa (đã phân loại, còn phần chưa nhận). Chỉ gọi khi đã chạy mig 132.
const listChoNhanSua = (opt) => listCandByCon(`${choNhanSql('t', true)} > 0 AND ${vaoSuaDuocSql('t')}`, opt, 'SX_SUA');
// Số phần sửa của từng tem (đã nhận / đang sửa / chờ nhận / mốc phân loại). `client` ⇒ đọc trong transaction đang mở.
async function soSuaCuaTem(temIds, client) {
  if (!temIds || !temIds.length) return [];
  const co = await coNhanSua();
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(`SELECT t.id AS tem_id, t.ma_tem, t.sl_kcs_sua, ${xuLySql('t')} AS da_xu_ly,
      ${daNhanSql('t', co)} AS da_nhan, ${dangSuaSql('t', co)} AS dang_sua, ${choNhanSql('t', co)} AS cho_nhan,
      (t.sl_kcs_sua - ${xuLySql('t')}) AS con_sua, ${co ? 't.sl_nhan_sua' : 'NULL::int'} AS sl_nhan_sua,
      ${vaoSuaDuocSql('t')} AS vao_sua_duoc,
      (SELECT min(p.created_date) FROM phan_loai_loi p WHERE p.tem_id = t.id) AS tg_phan_loai
    FROM tem t WHERE t.id = ANY($1::uuid[])`.replace(/\s+/g, ' '), [temIds]);
  return rows;
}
const listOqcCand = (opt) => listCandByCon(`${CON_OQC} > 0`, opt, 'CL_OQC');

async function getTemBasic(temId) {
  const { rows } = await query('SELECT id, ma_tem, so_luong, trang_thai FROM tem WHERE id = $1', [temId]);
  return rows[0] || null;
}

// Giờ/tuần VN (để suy ca) cho danh sách tem — query nhẹ theo PK, tách khỏi TEM_CTX (IPS-safe).
// `loai_chuyen` (mig 112) = loại chuyền của lệnh — tuần cài ca riêng Máy/Bàn/Robot (`utils/ca.js loaiCaCua`).
async function caPartsForTems(temIds) {
  if (!temIds || temIds.length === 0) return [];
  const { rows } = await query(
    `SELECT t.id AS tem_id,
            EXTRACT(HOUR    FROM t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS ca_gio,
            EXTRACT(MINUTE  FROM t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS ca_phut,
            EXTRACT(ISOYEAR FROM t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS ca_nam,
            EXTRACT(WEEK    FROM t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS ca_tuan,
            ${require('../../utils/ca').loaiChuyenTinhCaSql('lc.ma_loai', 'cs.ma_chuyen')} AS loai_chuyen
     FROM tem t
     LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
     LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
     WHERE t.id = ANY($1::uuid[])`.replace(/\s+/g, ' '),
    [temIds]
  );
  return rows;
}

// Người XÁC NHẬN TRẠM TRƯỚC của từng tem (query nhẹ theo PK — IPS-safe, tách khỏi list nặng).
// nguoi_in (in tem) · nguoi_kcs (KCS) · nguoi_sua (Sửa) · nguoi_oqc (OQC) · nguoi_kcs_sua (KCS/Sửa mới nhất).
async function prevConfirmerByTems(temIds) {
  if (!temIds || temIds.length === 0) return [];
  const sql = `
    SELECT t.id AS tem_id,
      (SELECT nd.ho_ten FROM log_tem lt JOIN nguoi_dung nd ON nd.id = lt.nguoi_in_id
         WHERE lt.tem_id = t.id ORDER BY lt.tg_in LIMIT 1) AS nguoi_in,
      (SELECT nd.ho_ten FROM kcs x JOIN nguoi_dung nd ON nd.id = x.created_by
         WHERE x.tem_id = t.id ORDER BY x.created_date DESC LIMIT 1) AS nguoi_kcs,
      (SELECT nd.ho_ten FROM sua x JOIN nguoi_dung nd ON nd.id = x.created_by
         WHERE x.tem_id = t.id ORDER BY x.created_date DESC LIMIT 1) AS nguoi_sua,
      (SELECT nd.ho_ten FROM oqc x JOIN nguoi_dung nd ON nd.id = x.created_by
         WHERE x.tem_id = t.id ORDER BY x.created_date DESC LIMIT 1) AS nguoi_oqc,
      (SELECT nd.ho_ten FROM (
         SELECT created_by AS uid, created_date AS tg FROM kcs WHERE tem_id = t.id
         UNION ALL SELECT created_by, created_date FROM sua WHERE tem_id = t.id
         UNION ALL SELECT created_by, created_date FROM kcs WHERE t.tem_goc_id IS NOT NULL AND id = ${kcsTachIdSql('t')}::uuid
       ) e JOIN nguoi_dung nd ON nd.id = e.uid ORDER BY e.tg DESC LIMIT 1) AS nguoi_kcs_sua,
      (SELECT nd.ho_ten FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
         JOIN nguoi_dung nd ON nd.id = ls.created_by WHERE ps.id = t.phieu_san_xuat_id) AS nguoi_release1,
      EXISTS (SELECT 1 FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
         JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, ls.chuyen_id) JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
         WHERE ps.id = t.phieu_san_xuat_id AND lc.ma_loai = 'GIA_CONG') AS la_gia_cong
    FROM tem t WHERE t.id = ANY($1::uuid[])`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [temIds]);
  return rows;
}

// "NGÀY KIỂM" của tem chờ OQC (18/10/2026 — ô lọc + cột ở màn OQC): lúc hàng của nguồn được kiểm xong ở trạm trước.
//   · `tg_kcs` = nguồn KCS: lượt KCS (chưa hủy) gần nhất của tem; TEM 17 (tem con) = lượt Sửa đã sinh ra nó
//     (`sua.tem_con_id`, dòng cũ chưa neo ⇒ lượt sửa gần nhất của tem gốc); tem gia công 13 (không qua KCS) =
//     lúc nhận hàng (tạo tem).
//   · `tg_sua` = nguồn SỬA (dữ liệu cũ chưa tách tem 17): lượt Sửa gần nhất của chính tem.
async function tgKiemByTems(temIds) {
  if (!temIds || temIds.length === 0) return [];
  const sql = `
    SELECT t.id AS tem_id,
      COALESCE(
        CASE WHEN t.tem_goc_id IS NOT NULL THEN COALESCE(
          (SELECT k.created_date FROM kcs k WHERE k.id = ${kcsTachIdSql('t')}::uuid),
          (SELECT max(s.created_date) FROM sua s WHERE s.tem_con_id = t.id AND ${notCancelledQc('s', 'sua')}),
          (SELECT max(s.created_date) FROM sua s WHERE s.tem_id = t.tem_goc_id AND ${notCancelledQc('s', 'sua')})) END,
        (SELECT max(k.created_date) FROM kcs k WHERE k.tem_id = t.id AND ${notCancelledQc('k', 'kcs')}),
        t.created_date) AS tg_kcs,
      (SELECT max(s.created_date) FROM sua s WHERE s.tem_id = t.id AND ${notCancelledQc('s', 'sua')}) AS tg_sua
    FROM tem t WHERE t.id = ANY($1::uuid[])`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [temIds]);
  return rows;
}

// ----- SỔ CÁI SỐ LƯỢNG (migration 043) -----
// Đọc ledger + SL còn lại từng công đoạn (để service validate số nhập ≤ còn lại).
// `{ client, khoa }`: đọc TRONG transaction + khóa dòng tem (`FOR UPDATE`) — 2 người lưu KCS/Sửa/OQC cùng 1 tem
// cùng lúc thì người sau CHỜ người trước commit rồi đọc lại số mới (21/10/2026: thiếu khóa ⇒ tem 500 pcs được
// KCS 2 lần thành 1.000 pcs đạt).
async function getTemLedger(temId, { client = null, khoa = false } = {}) {
  const { rows } = await (client || { query }).query(
    `SELECT id, ma_tem, so_luong, trang_thai, da_qua_phoi, phieu_san_xuat_id, sl_chenh_lech,
            sl_kcs_dat, sl_kcs_sua, sl_kcs_huy, sl_sua_dat, sl_sua_huy, sl_oqc_dat, sl_da_giao,
            sl_oqc_dat_sua, tem_goc_id, sl_sua_tach, ${kcsTachIdSql('t')} AS kcs_tach_id, ${slKcsTachSql('t')} AS sl_kcs_tach,
            ${conKcsSql('')} AS con_kcs,
            (sl_kcs_sua - (sl_sua_dat+sl_sua_huy)) AS con_sua,
            ((sl_kcs_dat+sl_sua_dat) - sl_oqc_dat - sl_sua_tach) AS con_oqc,
            ${CON_OQC_KCS} AS con_oqc_kcs,
            ${CON_OQC_SUA} AS con_oqc_sua,
            (sl_oqc_dat - sl_da_giao) AS con_giao
     FROM tem t WHERE id = $1${khoa ? ' FOR UPDATE' : ''}`,
    [temId]
  );
  return rows[0] || null;
}

// Cộng dồn ledger KCS (client trong transaction). `chenh` = dư−thiếu đợt này (cộng vào tổng cần kiểm).
async function addKcsLedger(client, temId, { dat = 0, sua = 0, huy = 0, chenh = 0 }, actorId) {
  await client.query(
    `UPDATE tem SET sl_kcs_dat = sl_kcs_dat+$2, sl_kcs_sua = sl_kcs_sua+$3, sl_kcs_huy = sl_kcs_huy+$4,
       sl_chenh_lech = sl_chenh_lech+$5, updated_by=$6, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temId, dat, sua, huy, chenh, actorId]
  );
}
async function addSuaLedger(client, temId, { dat = 0, huy = 0 }, actorId) {
  await client.query(
    `UPDATE tem SET sl_sua_dat = sl_sua_dat+$2, sl_sua_huy = sl_sua_huy+$3,
       updated_by=$4, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temId, dat, huy, actorId]
  );
}
// ─── TEM CON (nhãn 17 — hàng sửa đạt), mig 091 ────────────────────────────────────────────────
// Phần sửa ĐẠT được TÁCH ra thành một dòng tem riêng để OQC/Giao thao tác như tem thường, thay vì
// nằm ẩn trong `con_oqc_sua` của tem gốc.
//
// ⚠⚠⚠ TEM CON CÓ `so_luong = 0` — số lượng nằm ở `sl_kcs_dat`. Nó KHÔNG in thêm mét vải nào (chỉ là
//   phần hàng CŨ được dán nhãn lại) ⇒ **22 câu `SUM(tem.so_luong)`** ("SL đã in", rải khắp 9 module:
//   guard 110% SL release · `getRun` · `monitorRunning` · dashboard · báo cáo) **tự động đúng, không
//   phải sửa chỗ nào**. Đặt `so_luong = SL` là phải đi chặn `tem_goc_id IS NULL` ở cả 22 chỗ đó và
//   để lại bẫy vĩnh viễn cho mọi câu SUM viết sau này. (Người dùng chốt 05/09/2026.)
// ⚠ Tiền lệ: `createTemGiaCongOqc` cũng seed `sl_kcs_dat` để `con_oqc > 0` — cùng một khuôn.

// ⚠⚠⚠ TỪ MIG 100: 1 TEM GỐC CÓ **NHIỀU** TEM CON — mỗi lượt xác nhận sửa đạt tạo 1 tem 17 riêng
//   (mã ERP riêng, nhãn riêng). Hàm này trả về tem con **MỚI NHẤT** và CHỈ còn dùng làm ĐƯỜNG LÙI:
//     · dữ liệu CŨ (`sua.tem_con_id` NULL — lượt sửa trước mig 100);
//     · môi trường chưa chạy mig 100 (khi đó code giữ hành vi cũ: cộng dồn vào tem con này).
//   Đường CHÍNH để tìm tem con của một lượt sửa là `sua.tem_con_id` — đừng quay lại dùng hàm này.
// ⚠ `ORDER BY created_date DESC` là BẮT BUỘC: không có nó thì Postgres trả dòng bất kỳ, và việc
//   "cộng dồn vào tem con" ở nhánh lùi sẽ nhảy lung tung giữa các tem con.
// ⚠ Chỉ tem con của SỬA: tem 17 của KCS một phần (mig 122) không được nhận thêm hàng sửa đạt.
async function getTemConCuaGoc(temGocId, client) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `SELECT id, ma_tem, trang_thai, sl_kcs_dat, sl_oqc_dat, sl_da_giao FROM tem t
      WHERE tem_goc_id = $1 AND ${kcsTachIdSql('t')} IS NULL ORDER BY created_date DESC LIMIT 1`.replace(/\s+/g, ' '),
    [temGocId]
  );
  return rows[0] || null;
}

// ─── KCS KIỂM MỘT PHẦN ⇒ TEM 17 RIÊNG (mig 122, 03/11/2026) ───────────────────────────────────
// Cùng khuôn tem con của Sửa: `so_luong = 0`, SL ở `sl_kcs_dat`, vào thẳng `CHO_OQC`. Khác ở `kcs_tach_id` (lượt sinh ra nó).
// Dò cột trước khi ghi; thiếu cột ⇒ `recordKcs` giữ hành vi cũ (phần đạt đi bằng tem 15).
async function coKcsTach() {
  return (await coCotBang('tem', 'kcs_tach_id')) && (await coCotBang('tem', 'sl_kcs_tach'));
}

// Tem gốc đã sửa chuyền riêng (mig 124) ⇒ tem 17 sinh sau cũng mang chuyền đó.
async function theoChuyenTemGoc(client, temConId) {
  if (!(await coCotChuyenTem())) return;
  await client.query(
    'UPDATE tem c SET chuyen_id = g.chuyen_id FROM tem g WHERE c.id = $1 AND g.id = c.tem_goc_id AND g.chuyen_id IS NOT NULL',
    [temConId]
  );
}

async function taoTemConKcs(client, { temGocId, phieuId, maTem, soLuong, kcsId }, actorId) {
  const { rows } = await client.query(
    `INSERT INTO tem (phieu_san_xuat_id, ma_tem, so_luong, trang_thai, sl_kcs_dat, tem_goc_id, kcs_tach_id, created_by)
     VALUES ($1,$2,0,'CHO_OQC',$3,$4,$5,$6) RETURNING id`,
    [phieuId, maTem, soLuong, temGocId, kcsId, actorId]
  );
  await theoChuyenTemGoc(client, rows[0].id);
  return rows[0].id;
}

// Tem GỐC: phần KCS đạt đã tách sang tem con. `sl_sua_tach` là TỔNG phần đã tách nên cộng cả 2 cột.
async function congKcsTach(client, temId, delta, actorId) {
  await client.query(
    `UPDATE tem SET sl_sua_tach = sl_sua_tach + $2, sl_kcs_tach = sl_kcs_tach + $2,
       updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temId, delta, actorId]
  );
}

// Tem 17 còn hiệu lực của 1 lượt KCS (NULL nếu lượt không tách hoặc tem con đã hủy).
async function temConCuaLuotKcs(kcsId) {
  if (!(await coKcsTach())) return null;
  const { rows } = await query(
    `SELECT id, ma_tem, trang_thai, sl_kcs_dat, sl_oqc_dat, sl_da_giao FROM tem
      WHERE kcs_tach_id = $1 AND trang_thai <> 'HUY' LIMIT 1`.replace(/\s+/g, ' '),
    [kcsId]
  );
  return rows[0] || null;
}

async function taoTemCon(client, { temGocId, phieuId, maTem, soLuong }, actorId) {
  const { rows } = await client.query(
    `INSERT INTO tem (phieu_san_xuat_id, ma_tem, so_luong, trang_thai, sl_kcs_dat, tem_goc_id, created_by)
     VALUES ($1,$2,0,'CHO_OQC',$3,$4,$5) RETURNING id`,
    [phieuId, maTem, soLuong, temGocId, actorId]
  );
  await theoChuyenTemGoc(client, rows[0].id);
  return rows[0].id;
}

// Cộng/trừ số lượng của tem con. ⚠ Cộng vào tem đang `HUY` (bị hủy hết ở lần trước) thì phải BẬT LẠI
// `CHO_OQC` — nếu không, lần sửa mới sẽ ghi số vào một tem mà mọi danh sách đều lọc bỏ (`trang_thai
// <> 'HUY'`) ⇒ hàng biến mất khỏi OQC mà không báo gì.
async function congSlTemCon(client, temConId, delta, actorId) {
  await client.query(
    `UPDATE tem SET sl_kcs_dat = sl_kcs_dat + $2,
       trang_thai = CASE WHEN $2 > 0 AND trang_thai = 'HUY' THEN 'CHO_OQC' ELSE trang_thai END,
       updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temConId, delta, actorId]
  );
}

// Tem GỐC: phần `sl_sua_dat` đã tách sang tem con ⇒ `con_oqc_sua` về 0, không bị đếm 2 lần.
async function congSuaTach(client, temId, delta, actorId) {
  await client.query(
    `UPDATE tem SET sl_sua_tach = sl_sua_tach + $2, updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temId, delta, actorId]
  );
}

// Tem con hết số lượng ⇒ HỦY hẳn (không xóa cứng — `claude_agent_mes` không có DELETE trên `tem`,
// và giữ dòng thì còn tra được lịch sử). Chỉ hủy khi thật sự sạch sổ cái.
async function huyTemConNeuRong(client, temConId, actorId) {
  const { rows } = await client.query(
    `UPDATE tem SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP
      WHERE id=$1 AND sl_kcs_dat <= 0 AND sl_oqc_dat = 0 AND sl_da_giao = 0 AND trang_thai <> 'HUY'
      RETURNING id`,
    [temConId, actorId]
  );
  return rows.length > 0;
}

// Cộng dồn OQC-đạt (→ chờ giao). `nguonSua` true ⇒ phần nguồn SỬA (cộng cả sub-counter sl_oqc_dat_sua).
async function addOqcLedger(client, temId, dat, actorId, nguonSua = false) {
  await client.query(
    `UPDATE tem SET sl_oqc_dat = sl_oqc_dat+$2, sl_oqc_dat_sua = sl_oqc_dat_sua + $3,
       updated_by=$4, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temId, dat, nguonSua ? dat : 0, actorId]
  );
}
async function addGiaoLedger(client, temId, qty, actorId) {
  await client.query(
    `UPDATE tem SET sl_da_giao = sl_da_giao+$2, updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temId, qty, actorId]
  );
}
// OQC trả về KCS: đưa phần chờ OQC (đạt KCS — tem 15-) quay lại "chưa kiểm" (giảm sl_kcs_dat → tăng con_kcs).
// (03/12/2026: luồng OQC trả về KCS dùng LẠI hàm này — tem về màn KCS kiểm lại; `datKcsSangHu` chỉ còn cho dữ liệu 01–03/12.)
async function reduceKcsDat(client, temId, qty, actorId) {
  await client.query(
    `UPDATE tem SET sl_kcs_dat = GREATEST(sl_kcs_dat-$2,0), updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temId, qty, actorId]
  );
}
// ⚠ KHÔNG CÒN DÙNG trong luồng trả về từ 03/12/2026 (người dùng đổi lại: OQC trả về ⇒ về KCS kiểm lại) — giữ cho tra cứu / hoàn tác
//   dữ liệu 02–03/12. (Cũ) OQC TRẢ VỀ ⇒ PHÂN LOẠI LỖI (02/12/2026): phần đạt KCS đang chờ OQC thành HƯ — `sl_kcs_dat −= n`, `sl_kcs_sua += n` (như KCS nhập hư: dồn
//   vào sửa, Phân loại lỗi chia lại sửa / hủy). Tổng đã kiểm giữ nguyên ⇒ `con_kcs` KHÔNG tăng (tem không về KCS). Trả số đã chuyển.
async function datKcsSangHu(client, temId, qty, actorId) {
  const { rows } = await client.query(
    `UPDATE tem SET sl_kcs_sua = sl_kcs_sua + LEAST($2::int, sl_kcs_dat), sl_kcs_dat = sl_kcs_dat - LEAST($2::int, sl_kcs_dat),
       updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1 RETURNING sl_kcs_sua`.replace(/\s+/g, ' '),
    [temId, Math.max(0, Number(qty) || 0), actorId]
  );
  return rows[0] || null;
}
// ─── OQC TRẢ VỀ KCS ⇒ ĐIỀU CHỈNH CÁC LƯỢT KCS CŨ (11/10/2026) ────────────────────────────────
// Lỗi "tem bị đúp 2 lần" (ca thật 09/10/2026, tem `152608073848`: KCS 218 đạt → OQC trả về → KCS lại 218 đạt):
// trả về chỉ đảo SỔ CÁI tem (`sl_kcs_dat`), còn LƯỢT `kcs` cũ vẫn "còn hiệu lực" ⇒ tem có 2 lượt kiểm cho cùng
// một lô hàng: sidebar Đã hoàn thành KCS hiện 2 dòng, Báo cáo kiểm hàng đếm 436 cho tem 218, ERP nhận 2 phiếu
// kiểm phẩm (2 IDMES). Nay phần hàng quay lại "chưa kiểm" được TRỪ khỏi chính các lượt KCS đã ghi nó (mới nhất
// trước): `dat` trừ `so_luong_dat`, `hu` (tem sửa tự hủy, quay về KCS) trừ `so_luong_loi`; cả 2 trừ
// `so_luong_kiem`. Lượt về 0 pcs ⇒ đánh dấu HỦY XÁC NHẬN (`HUY_XAC_NHAN`, `nguon: 'OQC_TRA_VE_KCS'`) ⇒ mọi câu
// đọc lọc `notCancelledQc` (lịch sử, đã hoàn thành, báo cáo, hành trình) tự bỏ nó. Số cũ giữ ở audit
// `OQC_TRA_VE_KCS` (`gia_tri_cu`). Chạy TRONG transaction của lần trả về.
// ⚠ MIG 122: phần ĐẠT của lượt kiểm một phần nằm trên TEM 17 của nó, không nằm trong tem gốc ⇒ lần trả về tem gốc KHÔNG
//   được trừ vào đó. `chiLuotId` = trả về chính tem 17 ⇒ chỉ điều chỉnh đúng lượt đã sinh ra nó.
// Trả [{ id, da_huy, so_luong_dat, so_luong_loi, so_luong_chenh_lech, tra_dat, tra_hu }].
async function dieuChinhKcsSauTraVe(client, temId, { dat = 0, hu = 0, maTem = null, lyDo = null, chiLuotId = null } = {}, actorId) {
  let conDat = Math.max(0, Number(dat) || 0);
  let conHu = Math.max(0, Number(hu) || 0);
  if (conDat <= 0 && conHu <= 0) return [];
  const dkTach = !chiLuotId && await coKcsTach()
    ? "EXISTS (SELECT 1 FROM tem tc WHERE tc.kcs_tach_id = x.id AND tc.trang_thai <> 'HUY')"
    : 'false';
  const { rows } = await client.query(
    `SELECT x.id, x.so_luong_kiem, x.so_luong_dat, x.so_luong_loi, x.so_luong_huy, x.so_luong_chenh_lech,
            ${dkTach} AS dat_o_tem_con
       FROM kcs x WHERE x.tem_id = $1 AND ${notCancelledQc('x', 'kcs')} ${chiLuotId ? 'AND x.id = $2' : ''}
      ORDER BY x.created_date DESC, x.id DESC FOR UPDATE OF x`.replace(/\s+/g, ' '),
    chiLuotId ? [temId, chiLuotId] : [temId]);
  const out = [];
  for (const r of rows) {
    if (conDat <= 0 && conHu <= 0) break;
    const n = (v) => Number(v) || 0;
    // Phần HƯ của lượt đang nằm ở "chờ sửa" = kiểm − đạt − hủy tại KCS (cùng công thức `cancelKcs`).
    const suaLuot = Math.max(0, n(r.so_luong_kiem) - n(r.so_luong_dat) - n(r.so_luong_huy));
    const x = r.dat_o_tem_con ? 0 : Math.min(conDat, n(r.so_luong_dat));
    const y = Math.min(conHu, suaLuot, n(r.so_luong_loi));
    if (x + y <= 0) continue;
    conDat -= x; conHu -= y;
    const moi = {
      so_luong_kiem: n(r.so_luong_kiem) - x - y, so_luong_dat: n(r.so_luong_dat) - x, so_luong_loi: n(r.so_luong_loi) - y,
    };
    const daHuy = moi.so_luong_kiem <= 0;
    // eslint-disable-next-line no-await-in-loop
    await client.query(
      `UPDATE kcs SET so_luong_kiem = $2, so_luong_dat = $3, so_luong_loi = $4,
              ket_qua = CASE WHEN $4 > 0 OR so_luong_huy > 0 THEN 'CO_LOI' ELSE 'DAT' END,
              updated_by = $5, updated_date = CURRENT_TIMESTAMP WHERE id = $1`.replace(/\s+/g, ' '),
      [r.id, moi.so_luong_kiem, moi.so_luong_dat, moi.so_luong_loi, actorId]);
    // eslint-disable-next-line no-await-in-loop
    await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
       VALUES ('kcs', $1, 'OQC_TRA_VE_KCS', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`.replace(/\s+/g, ' '),
      [String(r.id),
        JSON.stringify({ so_luong_kiem: n(r.so_luong_kiem), so_luong_dat: n(r.so_luong_dat), so_luong_loi: n(r.so_luong_loi) }),
        JSON.stringify({ ...moi, tem_id: temId, ma_tem: maTem, tra_dat: x, tra_hu: y, ly_do: lyDo || null, huy_luot: daHuy }), actorId]);
    if (daHuy) {
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
         VALUES ('kcs', $1, 'HUY_XAC_NHAN', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`.replace(/\s+/g, ' '),
        [String(r.id), JSON.stringify({
          tem_id: temId, ma_tem: maTem, nguon: 'OQC_TRA_VE_KCS', tu_dong: true,
          ly_do: `OQC trả về KCS — kiểm lại${lyDo ? `: ${lyDo}` : ''}`,
        }), actorId]);
    }
    out.push({ id: r.id, da_huy: daHuy, ...moi, so_luong_chenh_lech: n(r.so_luong_chenh_lech), tra_dat: x, tra_hu: y });
  }
  return out;
}

// ─── (CŨ 02–03/12/2026, không còn gọi từ luồng trả về) OQC TRẢ VỀ ⇒ PHÂN LOẠI LỖI: LƯỢT KCS CŨ CHUYỂN ĐẠT → HƯ ───────────
// Gương sổ cái `datKcsSangHu` trên chính các lượt KCS đã ghi phần đạt đó (mới nhất trước): `so_luong_dat −= x`,
//   `so_luong_loi += x`, `so_luong_kiem` GIỮ NGUYÊN (lượt không bao giờ về 0 ⇒ không hủy lượt). Giữ bất biến "lượt KCS = sổ cái"
//   để Hủy xác nhận KCS / Mở lại / Báo cáo kiểm hàng / ERP Sh6 vẫn đúng. Số cũ ở audit `kcs` · `OQC_TRA_VE_PLL` (`gia_tri_cu`).
//   `chiLuotId` = trả về chính tem 17 giao trước ⇒ chỉ lượt đã sinh ra nó; không có ⇒ bỏ lượt có phần đạt nằm ở tem 17 còn sống
//   (cùng luật `dieuChinhKcsSauTraVe`). Chạy TRONG transaction của lần trả về.
// Trả [{ id, da_huy: false, so_luong_kiem, so_luong_dat, so_luong_loi, so_luong_chenh_lech, sang_hu }].
async function kcsDatSangHuSauTraVe(client, temId, { so = 0, maTem = null, lyDo = null, chiLuotId = null } = {}, actorId) {
  let con = Math.max(0, Number(so) || 0);
  if (con <= 0) return [];
  const dkTach = !chiLuotId && await coKcsTach()
    ? "EXISTS (SELECT 1 FROM tem tc WHERE tc.kcs_tach_id = x.id AND tc.trang_thai <> 'HUY')"
    : 'false';
  const { rows } = await client.query(
    `SELECT x.id, x.so_luong_kiem, x.so_luong_dat, x.so_luong_loi, x.so_luong_chenh_lech, ${dkTach} AS dat_o_tem_con
       FROM kcs x WHERE x.tem_id = $1 AND ${notCancelledQc('x', 'kcs')} ${chiLuotId ? 'AND x.id = $2' : ''}
      ORDER BY x.created_date DESC, x.id DESC FOR UPDATE OF x`.replace(/\s+/g, ' '),
    chiLuotId ? [temId, chiLuotId] : [temId]);
  const out = [];
  const n = (v) => Number(v) || 0;
  for (const r of rows) {
    if (con <= 0) break;
    const x = r.dat_o_tem_con ? 0 : Math.min(con, n(r.so_luong_dat));
    if (x <= 0) continue;
    con -= x;
    const moi = { so_luong_kiem: n(r.so_luong_kiem), so_luong_dat: n(r.so_luong_dat) - x, so_luong_loi: n(r.so_luong_loi) + x };
    // eslint-disable-next-line no-await-in-loop
    await client.query(
      `UPDATE kcs SET so_luong_dat = $2, so_luong_loi = $3, ket_qua = 'CO_LOI',
              updated_by = $4, updated_date = CURRENT_TIMESTAMP WHERE id = $1`.replace(/\s+/g, ' '),
      [r.id, moi.so_luong_dat, moi.so_luong_loi, actorId]);
    // eslint-disable-next-line no-await-in-loop
    await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
       VALUES ('kcs', $1, 'OQC_TRA_VE_PLL', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`.replace(/\s+/g, ' '),
      [String(r.id),
        JSON.stringify({ so_luong_kiem: n(r.so_luong_kiem), so_luong_dat: n(r.so_luong_dat), so_luong_loi: n(r.so_luong_loi) }),
        JSON.stringify({ ...moi, tem_id: temId, ma_tem: maTem, sang_hu: x, ly_do: lyDo || null }), actorId]);
    out.push({ id: r.id, da_huy: false, ...moi, so_luong_chenh_lech: n(r.so_luong_chenh_lech), sang_hu: x });
  }
  return out;
}

// IDMES đã gửi ERP (kiểm phẩm) của 1 LƯỢT KCS ĐÃ HỦY gần nhất thuộc tem, mà KHÔNG lượt CÒN HIỆU LỰC nào đang mang
// (tem bị trả về nhiều vòng thì các lượt đã hủy cùng chung 1 IDMES — vẫn dùng lại tiếp) —
// lượt KCS mới của tem gửi kèm IDMES này để proc `MES_spr_MES2Sh6` XÓA phiếu cũ cùng `Soctcu` rồi tạo lại
// (không đẻ phiếu thứ hai bên ERP). Không có ⇒ null (cấp IDMES mới như thường).
async function idMesKcsDaHuy(temId, kcsIdMoi) {
  const HD = "('ERP_GUI_KIEM_PHAM','ERP_GUI_KIEM_PHAM_LOI')";
  const { rows } = await query(
    `SELECT a.gia_tri_moi->>'id_mes' AS id_mes
       FROM kcs x JOIN audit_log a ON a.ten_bang = 'kcs' AND a.id_ban_ghi = x.id::text AND a.hanh_dong IN ${HD}
      WHERE x.tem_id = $1 AND x.id <> $2 AND ${cancelledQc('x', 'kcs')}
        AND (a.gia_tri_moi->>'id_mes') ~ '^[0-9]+$'
        AND NOT EXISTS (SELECT 1 FROM audit_log b JOIN kcs y ON y.id::text = b.id_ban_ghi
                         WHERE b.ten_bang = 'kcs' AND b.hanh_dong IN ${HD}
                           AND b.gia_tri_moi->>'id_mes' = a.gia_tri_moi->>'id_mes'
                           AND y.id <> $2 AND ${notCancelledQc('y', 'kcs')})
      ORDER BY a.thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '), [temId, kcsIdMoi]);
  const v = rows[0] && rows[0].id_mes;
  return v != null && /^[0-9]+$/.test(String(v)) ? Number(v) : null;
}

// Lần gửi kiểm phẩm THÀNH CÔNG gần nhất của CHÍNH lượt KCS (để gửi lại số đã điều chỉnh: giữ IDMES + Ngày CT + ngày ca).
async function lanGuiKcsGanNhat(kcsId) {
  const { rows } = await query(
    "SELECT a.gia_tri_moi->>'id_mes' AS id_mes, a.gia_tri_moi->'gui'->>'Ngayct' AS ngay_ct, a.gia_tri_moi->'gui'->>'Ngayca' AS ngay_ca FROM audit_log a WHERE a.ten_bang = 'kcs' AND a.id_ban_ghi = $1 AND a.hanh_dong = 'ERP_GUI_KIEM_PHAM' AND (a.gia_tri_moi->>'id_mes') ~ '^[0-9]+$' ORDER BY a.thoi_gian DESC LIMIT 1",
    [String(kcsId)]);
  return rows[0] ? { idMes: Number(rows[0].id_mes), ngayCt: rows[0].ngay_ct || null, ngayCa: rows[0].ngay_ca || null } : null;
}

// OQC trả về SỬA: đưa phần chờ OQC (đã sửa — tem 17-) quay lại "chờ sửa" (giảm sl_sua_dat → tăng con_sua).
async function reduceSuaDat(client, temId, qty, actorId) {
  await client.query(
    `UPDATE tem SET sl_sua_dat = GREATEST(sl_sua_dat-$2,0), updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temId, qty, actorId]
  );
}

// Cập nhật trang_thai = công đoạn KÉM tiến độ nhất còn hàng (dominant) — cho dashboard/đơn hàng.
// Không đụng tem đang phơi (IN/DANG_PHOI) hay đã hủy (HUY).
const recomputeTemStage = (client, temId, actorId) => recomputeTemStageMany(client, [temId], actorId);

// Bản nhiều tem — 1 câu lệnh cho cả lô.
// ⚠ 'DA_TACH' (18/11/2026): tem GỐC không còn phần nào ở chính nó vì hàng đã TÁCH HẾT sang tem 17 (lượt KCS giao trước +
//   lượt chốt sau giao trước, hoặc sửa đạt) ⇒ KHÔNG phải "Loại/hủy" — hàng đang đi tiếp trên các tem 17. Trước đây rơi 'LOAI'.
async function recomputeTemStageMany(client, temIds, actorId) {
  if (!temIds || temIds.length === 0) return;
  await client.query(
    // ⚠ Nhánh 'DA_KHO' dùng `conKcsSql('')` để TEM CON (mig 091, so_luong=0 ⇒ con_kcs âm) không rơi
    //   nhầm. Thực tế nhánh âm cũng cho ra false nên kết quả không đổi, nhưng để nguyên biểu thức thô
    //   thì mỗi nơi tính con_kcs một kiểu — sớm muộn có chỗ đọc ra số âm rồi xử lý sai.
    `UPDATE tem SET trang_thai = CASE
        WHEN trang_thai IN ('IN','DANG_PHOI','HUY') THEN trang_thai
        WHEN cong_doan_dau AND tem_goc_id IS NULL AND (sl_kcs_dat+sl_kcs_sua+sl_kcs_huy) = 0 THEN 'CHO_CD_SAU'
        WHEN ${conKcsSql('')} > 0 THEN 'DA_KHO'
        WHEN (sl_kcs_sua-(sl_sua_dat+sl_sua_huy)) > 0 THEN 'CHO_SUA'
        WHEN ((sl_kcs_dat+sl_sua_dat)-sl_oqc_dat-sl_sua_tach) > 0 THEN 'CHO_OQC'
        WHEN (sl_oqc_dat-sl_da_giao) > 0 THEN 'OQC_DAT'
        WHEN sl_da_giao > 0 THEN 'DA_GIAO'
        WHEN tem_goc_id IS NULL AND sl_sua_tach > 0 THEN 'DA_TACH'
        ELSE 'LOAI' END,
       updated_by=$2, updated_date=CURRENT_TIMESTAMP
     WHERE id = ANY($1::uuid[])`,
    [temIds, actorId]
  );
}

// ----- QC IN-LINE (kiểm tại chuyền — phiếu đang chạy) -----
const PHAN_INFO_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang,
           pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.ma_phan, pin.tinh_chat_in, dv.han_giao_hang
    FROM lenh_sx_dot_vai lsd
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    WHERE lsd.lenh_san_xuat_id = ls.id
    ORDER BY pin.ma_phan, dv.ma_dot_vai
    LIMIT 1
  ) info ON true`;

async function listInlineCandidates({ search = '' }) {
  const { rows } = await query(
    `SELECT ps.id AS phieu_id, ps.ma_phieu_san_xuat, ls.id AS lenh_id, ls.ma_lenh_san_xuat,
            ls.so_luong_release AS target, cs.ma_chuyen, cs.ten_chuyen,
            info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan,
            info.mau_vai, info.kich_vai, info.kich_phim,
            (SELECT COALESCE(SUM(t.so_luong),0)::int FROM tem t WHERE t.phieu_san_xuat_id = ps.id) AS printed,
            (SELECT count(*) FROM qc_in_line q WHERE q.phieu_san_xuat_id = ps.id)::int AS so_lan_kiem
     FROM phieu_san_xuat ps
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, ls.chuyen_id)
     ${PHAN_INFO_LATERAL}
     WHERE ps.trang_thai = 'DANG_CHAY'
       AND ($1 = '' OR ps.ma_phieu_san_xuat ~* $1 OR ls.ma_lenh_san_xuat ~* $1
              OR ${lenhPhanInMatch('ls.id', '$1')})
     ORDER BY cs.ma_chuyen, ps.created_date`,
    [mauTim(search)]
  );
  return rows;
}

async function getPhieuRun(phieuId) {
  const { rows } = await query(
    'SELECT id, lenh_san_xuat_id, trang_thai, ma_phieu_san_xuat FROM phieu_san_xuat WHERE id = $1',
    [phieuId]
  );
  return rows[0] || null;
}

async function nextInlineRound(phieuId) {
  const { rows } = await query(
    'SELECT COALESCE(MAX(lan_kiem),0)+1 AS lan FROM qc_in_line WHERE phieu_san_xuat_id = $1',
    [phieuId]
  );
  return rows[0].lan;
}

async function insertQcInline(client, { phieuId, lenhId, lanKiem, soLuongMau, soLuongLoi, ketQua, nguyenNhan, khacPhuc, ghiChu }, actorId) {
  const { rows } = await client.query(
    `INSERT INTO qc_in_line (phieu_san_xuat_id, lenh_san_xuat_id, lan_kiem, so_luong_mau, so_luong_loi,
                             ket_qua, nguyen_nhan, khac_phuc, ghi_chu, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [phieuId, lenhId, lanKiem, soLuongMau, soLuongLoi, ketQua, nguyenNhan || null, khacPhuc || null, ghiChu || null, actorId]
  );
  return rows[0].id;
}

async function insertQcInlineLoi(client, qcId, { loaiLoiId, soLuong, ghiChu }, actorId) {
  await client.query(
    `INSERT INTO qc_in_line_loi (qc_in_line_id, loai_loi_id, so_luong, ghi_chu, created_by)
     VALUES ($1,$2,$3,$4,$5)`,
    [qcId, loaiLoiId, soLuong ?? null, ghiChu || null, actorId]
  );
}

async function inlineHistoryByDate(lsIn) {
  const ls = LS.chuan(lsIn);
  const { rows } = await query(
    `SELECT q.created_date AS tg, nd.ho_ten AS nguoi, q.ket_qua, q.lan_kiem,
            q.so_luong_mau, q.so_luong_loi, q.nguyen_nhan, q.khac_phuc,
            ps.ma_phieu_san_xuat, ls.ma_lenh_san_xuat, info.ma_phan,
            (SELECT string_agg(ll.ten_loi, ', ')
               FROM qc_in_line_loi qll JOIN loai_loi ll ON ll.id = qll.loai_loi_id
               WHERE qll.qc_in_line_id = q.id) AS loi_list
     FROM qc_in_line q
     JOIN phieu_san_xuat ps ON ps.id = q.phieu_san_xuat_id
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN nguoi_dung nd ON nd.id = q.created_by
     ${PHAN_INFO_LATERAL}
     WHERE ${LS.ngayHoacTim(ls, 'q.created_date', '$1', `ps.ma_phieu_san_xuat ~* $1 OR ls.ma_lenh_san_xuat ~* $1 OR ${LS.lenhKhop('ls.id', '$1')}`)}
     ORDER BY q.created_date DESC${LS.gioiHan(ls)}`,
    [LS.giaTri(ls)]
  );
  return rows;
}

// ----- DANH MỤC LỖI (loai_loi) -----
async function listLoaiLoiActive() {
  const { rows } = await query(
    'SELECT id, ma_loi, ten_loi, nhom_loi FROM loai_loi WHERE dang_hoat_dong = true ORDER BY nhom_loi, ten_loi'
  );
  return rows;
}

async function listLoaiLoiAll(search = '') {
  const { rows } = await query(
    `SELECT id, ma_loi, ten_loi, nhom_loi, dang_hoat_dong
     FROM loai_loi
     WHERE ($1 = '' OR ma_loi ~* $1 OR ten_loi ~* $1 OR nhom_loi ~* $1)
     ORDER BY dang_hoat_dong DESC, nhom_loi, ten_loi`,
    [mauTim(search)]
  );
  return rows;
}

async function insertLoaiLoi({ maLoi, tenLoi, nhomLoi }, actorId) {
  const { rows } = await query(
    `INSERT INTO loai_loi (ma_loi, ten_loi, nhom_loi, created_by) VALUES ($1,$2,$3,$4) RETURNING id`,
    [maLoi, tenLoi, nhomLoi || null, actorId]
  );
  return rows[0].id;
}

async function updateLoaiLoi(id, { tenLoi, nhomLoi }, actorId) {
  await query(
    `UPDATE loai_loi SET ten_loi = $2, nhom_loi = $3, updated_by = $4, updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    [id, tenLoi, nhomLoi || null, actorId]
  );
}

async function setLoaiLoiActive(id, active, actorId) {
  await query(
    `UPDATE loai_loi SET dang_hoat_dong = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    [id, active, actorId]
  );
}

async function setTemTrangThai(client, temId, trangThai, actorId) {
  await client.query(
    'UPDATE tem SET trang_thai = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1',
    [temId, trangThai, actorId]
  );
}

// Đổi trạng thái + số lượng (dùng khi tách tem: phần đạt giữ lại trên tem gốc với SL đạt).
async function setTemStatusQty(client, temId, trangThai, soLuong, actorId) {
  await client.query(
    'UPDATE tem SET trang_thai = $2, so_luong = $3, updated_by = $4, updated_date = CURRENT_TIMESTAMP WHERE id = $1',
    [temId, trangThai, soLuong, actorId]
  );
}

// Sinh mã tem kế tiếp (dùng cho tem con khi tách ở KCS/Sửa). Gọi trước transaction.
async function nextMaTem() {
  // Bản cũ gom chữ số cả mã tem ERP 12 số ⇒ tràn `int` (xem `utils/maKeTiep.js`).
  const { rows } = await query(require('../../utils/maKeTiep').maKeTiepSql('tem', 'ma_tem', 'TEM', 5));
  return rows[0].ma;
}

// Tem con (tách từ tem cha) — cùng phiếu sản xuất, trạng thái tùy công đoạn.
async function createChildTem(client, { phieuId, maTem, soLuong, trangThai }, actorId) {
  const { rows } = await client.query(
    `INSERT INTO tem (phieu_san_xuat_id, ma_tem, so_luong, trang_thai, created_by)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [phieuId, maTem, soLuong, trangThai, actorId]
  );
  return rows[0].id;
}

async function insertTemSplit(client, { chaId, conId, soLuong, lyDo }, actorId) {
  await client.query(
    `INSERT INTO tem_split (tem_cha_id, tem_con_id, so_luong, ly_do, created_by) VALUES ($1,$2,$3,$4,$5)`,
    [chaId, conId, soLuong ?? null, lyDo || null, actorId]
  );
}

async function getTemForSplit(temId) {
  const { rows } = await query(
    'SELECT id, ma_tem, so_luong, trang_thai, phieu_san_xuat_id FROM tem WHERE id = $1', [temId]
  );
  return rows[0] || null;
}

async function insertKcs(client, temId, d, actorId) {
  const { rows } = await client.query(
    `INSERT INTO kcs (tem_id, so_luong_kiem, so_luong_mau, so_luong_dat, so_luong_loi, so_luong_huy,
                      so_luong_chenh_lech, ket_qua, ghi_chu, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [temId, d.soLuongKiem, d.soLuongMau, d.soLuongDat, d.soLuongLoi, d.soLuongHuy,
     d.soLuongChenhLech, d.ketQua, d.ghiChu || null, actorId]
  );
  // Trả id lượt kiểm — khóa chống gửi trùng của chiều đẩy kiểm phẩm sang ERP (`quality/kiemPhamErp.js`).
  return rows[0] ? rows[0].id : null;
}

// ⚠⚠ DÒ CỘT `sua.tem_con_id` (mig 100) TRƯỚC KHI DÙNG — khuôn `temCoCot` mig 066. KHÔNG try/catch
//   quanh INSERT: lỗi `42703` bên trong transaction làm ABORT cả transaction, câu "thử lại" chết
//   tiếp với `25P02`. Cache khi ĐÃ có cột ⇒ chạy migration xong nhận ngay, khỏi restart BE.
let _coCotSuaTemCon = false;
async function coCotSuaTemCon() {
  if (_coCotSuaTemCon) return true;
  try {
    const { rows } = await query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='sua' AND column_name='tem_con_id' LIMIT 1");
    _coCotSuaTemCon = rows.length > 0;
  } catch { _coCotSuaTemCon = false; }
  return _coCotSuaTemCon;
}

// `temConId` (mig 100) = tem 17 do CHÍNH lượt này sinh ra — neo để `cancelSua` trừ ngược đúng chỗ.
// `d.nguoiSua` / `d.nguoiSuaId` (tùy chọn, 09/11/2026 — modal "Tích tem" trang Sửa nhập NGƯỜI SỬA từng dòng rồi "Xác nhận
//   và in tem"): ghi luôn vào lượt (mig 080) — chưa có cột thì bỏ qua, như `setNguoiSua`.
async function insertSua(client, temId, d, actorId) {
  const co = await coCotSuaTemCon();
  const coNguoi = !!String(d.nguoiSua || '').trim() && await coCotNguoiSua();
  const cot = ['tem_id', 'so_luong_sua', 'so_luong_sua_dat', 'so_luong_sua_huy', 'ghi_chu',
    ...(co ? ['tem_con_id'] : []), ...(coNguoi ? ['nguoi_sua', 'nguoi_sua_id'] : []), 'created_by'];
  const val = [temId, d.soLuongSua, d.soLuongSuaDat, d.soLuongSuaHuy, d.ghiChu || null,
    ...(co ? [d.temConId || null] : []), ...(coNguoi ? [String(d.nguoiSua).trim(), d.nguoiSuaId || null] : []), actorId];
  const { rows } = await client.query(
    `INSERT INTO sua (${cot.join(', ')}) VALUES (${cot.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    val
  );
  return rows[0].id;
}

async function nextOqcRound(temId) {
  const { rows } = await query(
    'SELECT COALESCE(MAX(lan_kiem_cua_phan),0)+1 AS lan FROM oqc WHERE tem_id = $1',
    [temId]
  );
  return rows[0].lan;
}

// Trả `id` lượt OQC — khóa chống gửi trùng của chiều đẩy ERP (`oqcErp.js`, 02/10/2026).
async function insertOqc(client, temId, d, actorId) {
  const { rows } = await client.query(
    `INSERT INTO oqc (tem_id, lan_kiem_cua_phan, so_luong_kiem, so_luong_dat, so_luong_loi, ket_qua,
                      cho_giao, ly_do_cho_giao, owner_cho_giao_id, truong_hop_giao_id, ghi_chu,
                      nguon, sl_qua_giao, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [temId, d.lanKiem, d.soLuongKiem, d.soLuongDat, d.soLuongLoi, d.ketQua,
     d.choGiao === true, d.lyDoChoGiao || null, d.ownerChoGiaoId || null, d.truongHopGiaoId || null,
     d.ghiChu || null, d.nguon || 'KCS', d.slQuaGiao || 0, actorId]
  );
  return rows[0] ? rows[0].id : null;
}

// ----- DANH MỤC TRƯỜNG HỢP GIAO ĐẶC BIỆT (truong_hop_giao_dac_biet) -----
async function listGiaoDacBietActive() {
  const { rows } = await query(
    'SELECT id, ma, ten FROM truong_hop_giao_dac_biet WHERE dang_hoat_dong = true ORDER BY ten'
  );
  return rows;
}

async function listGiaoDacBietAll(search = '') {
  const { rows } = await query(
    `SELECT id, ma, ten, dang_hoat_dong FROM truong_hop_giao_dac_biet
     WHERE ($1 = '' OR ma ~* $1 OR ten ~* $1)
     ORDER BY dang_hoat_dong DESC, ten`,
    [mauTim(search)]
  );
  return rows;
}

async function insertGiaoDacBiet({ ma, ten }, actorId) {
  const { rows } = await query(
    `INSERT INTO truong_hop_giao_dac_biet (ma, ten, created_by) VALUES ($1,$2,$3) RETURNING id`,
    [ma, ten, actorId]
  );
  return rows[0].id;
}

async function updateGiaoDacBiet(id, { ten }, actorId) {
  await query(
    `UPDATE truong_hop_giao_dac_biet SET ten = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    [id, ten, actorId]
  );
}

async function setGiaoDacBietActive(id, active, actorId) {
  await query(
    `UPDATE truong_hop_giao_dac_biet SET dang_hoat_dong = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    [id, active, actorId]
  );
}

// ----- Lịch sử theo ngày (giờ VN) cho KCS / Sửa / OQC -----
// Hành trình 1 tem: gộp KCS / Sửa / OQC / Giao theo thời gian (n1..n5 số, txt phụ chú).
// HÀNH TRÌNH 1 TEM theo đúng thứ tự xưởng: IN → KCS → SỬA → OQC → GIAO (`buoc` = thứ tự khi trùng giờ).
//   · IN: tem GỐC (tem 17 = phần tách từ tem 15 ⇒ in/kiểm/sửa nằm ở tem 15) — SL in, người in, `txt` = mã tem gốc nếu khác tem đang xem.
//   · KCS / SỬA của TEM 17 chỉ lấy lượt SINH RA nó (1 tem 15 có nhiều tem 17 — đừng lẫn lượt của tem 17 khác):
//       tem 17 kiểm một phần ⇒ lượt KCS `tem.kcs_tach_id` (mig 122) · tem 17 sửa đạt ⇒ lượt Sửa `sua.tem_con_id` (mig 100)
//       + các lượt KCS có hư của tem gốc (phần hư đó mới đi sửa) · tem 17 cũ không neo được ⇒ mọi lượt của tem gốc.
//   · OQC / GIAO: chỉ của tem đang xem (lượt OQC của tem gốc là phần khác).
//   · GIAO: giờ = lúc XÁC NHẬN GIAO (audit `XAC_NHAN_GIAO`), chưa có thì lúc lập phiếu. ⚠ KHÔNG dùng `ngay_giao` (cột DATE ⇒ 00:00,
//     xếp lên trước cả KCS/OQC cùng ngày — lỗi cũ).
async function temTimeline(temId) {
  const GOC = '(SELECT COALESCE(t0.tem_goc_id, t0.id) FROM tem t0 WHERE t0.id = $1)';
  const coTach = await coKcsTach();
  const coSuaCon = await coCotSuaTemCon();
  const kcsTach = coTach ? '(SELECT t1.kcs_tach_id FROM tem t1 WHERE t1.id = $1)' : 'NULL::uuid';
  const suaSinh = coSuaCon ? 'EXISTS (SELECT 1 FROM sua s1 WHERE s1.tem_con_id = $1)' : 'false';
  const laTem17 = `${GOC} <> $1`;
  const kcsDk = `(x.tem_id = $1 OR x.id = ${kcsTach}
      OR (${laTem17} AND x.tem_id = ${GOC} AND ((${suaSinh} AND x.so_luong_loi > 0) OR (${kcsTach} IS NULL AND NOT ${suaSinh}))))`;
  const suaDk = `(x.tem_id = $1${coSuaCon ? ' OR x.tem_con_id = $1' : ''}
      OR (${laTem17} AND x.tem_id = ${GOC} AND ${kcsTach} IS NULL AND NOT ${suaSinh}))`;
  const sql = `SELECT loai, tg, nguoi, n1, n2, n3, n4, n5, txt FROM (
      SELECT 'IN' AS loai, 0 AS buoc, t.created_date AS tg, nd.ho_ten AS nguoi, t.so_luong AS n1, NULL::int AS n2, NULL::int AS n3, NULL::int AS n4, NULL::int AS n5, CASE WHEN t.id <> $1 THEN t.ma_tem END AS txt FROM tem t LEFT JOIN nguoi_dung nd ON nd.id = t.created_by WHERE t.id = ${GOC}
      UNION ALL
      SELECT 'KCS', 1, x.created_date, nd.ho_ten, x.so_luong_kiem, x.so_luong_dat, x.so_luong_loi, x.so_luong_huy, x.so_luong_chenh_lech, x.ket_qua::text FROM kcs x LEFT JOIN nguoi_dung nd ON nd.id = x.created_by WHERE ${kcsDk} AND ${notCancelledQc('x', 'kcs')}
      UNION ALL
      SELECT 'SUA', 2, x.created_date, nd.ho_ten, x.so_luong_sua, x.so_luong_sua_dat, x.so_luong_sua_huy, NULL, NULL, NULL FROM sua x LEFT JOIN nguoi_dung nd ON nd.id = x.created_by WHERE ${suaDk} AND ${notCancelledQc('x', 'sua')}
      UNION ALL
      SELECT 'OQC', 3, x.created_date, nd.ho_ten, x.so_luong_kiem, x.so_luong_dat, x.so_luong_loi, x.sl_qua_giao, CASE WHEN x.cho_giao THEN 1 ELSE 0 END, concat_ws('|', x.ket_qua, x.nguon) FROM oqc x LEFT JOIN nguoi_dung nd ON nd.id = x.created_by WHERE x.tem_id = $1 AND ${notCancelledQc('x', 'oqc')}
      UNION ALL
      SELECT 'GIAO', 4, COALESCE(a.thoi_gian, gh.created_date, gt.created_date), COALESCE(nda.ho_ten, nd.ho_ten), gt.so_luong_giao, NULL, NULL, NULL, NULL, concat_ws('|', gh.ma_phieu_giao, gh.trang_thai, gt.nguon) FROM giao_hang_tem gt JOIN giao_hang gh ON gh.id = gt.giao_hang_id LEFT JOIN nguoi_dung nd ON nd.id = gt.created_by LEFT JOIN LATERAL (SELECT a2.thoi_gian, a2.nguoi_thuc_hien_id FROM audit_log a2 WHERE a2.ten_bang = 'giao_hang' AND a2.id_ban_ghi = gh.id::text AND a2.hanh_dong = 'XAC_NHAN_GIAO' ORDER BY a2.thoi_gian DESC LIMIT 1) a ON true LEFT JOIN nguoi_dung nda ON nda.id = a.nguoi_thuc_hien_id WHERE gt.tem_id = $1
    ) e ORDER BY tg ASC NULLS LAST, buoc`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [temId]);
  return rows;
}

// `ls` = ngày (chuỗi) HOẶC { date, tim } (`utils/lichSuTim`): không ngày ⇒ tìm mọi ngày theo mã tem / code phần.
// `ma_phan` (01/11/2026) = code phần của tem ⇒ ô tìm của sidebar khớp được code phần (trước chỉ có mã tem).
const histTemWhere = (ls) => LS.ngayHoacTim(ls, 'x.created_date', '$1', LS.temKhop('t', '$1'));

async function kcsHistoryByDate(lsIn) {
  const ls = LS.chuan(lsIn);
  const { rows } = await query(
    `SELECT x.id AS luot_id, t.id AS tem_id, x.created_date AS tg, nd.ho_ten AS nguoi, x.ket_qua,
            x.so_luong_dat, x.so_luong_loi, x.so_luong_huy, x.so_luong_chenh_lech, t.ma_tem,
            ${await sqlMa17CuaLuotKcs('x')} AS ma_tem_17,
            ${LS.maPhanTemSql('t')} AS ma_phan
     FROM kcs x JOIN tem t ON t.id = x.tem_id
     LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
     WHERE ${histTemWhere(ls)} AND ${notCancelledQc('x', 'kcs')} ORDER BY x.created_date DESC${LS.gioiHan(ls)}`.replace(/\s+/g, ' '),
    [LS.giaTri(ls)]
  );
  return rows;
}

async function suaHistoryByDate(lsIn) {
  const ls = LS.chuan(lsIn);
  const { rows } = await query(
    `SELECT x.id AS luot_id, t.id AS tem_id, x.created_date AS tg, nd.ho_ten AS nguoi,
            x.so_luong_sua, x.so_luong_sua_dat, x.so_luong_sua_huy, t.ma_tem,
            ${await coCotSuaTemCon() ? '(SELECT tc.ma_tem FROM tem tc WHERE tc.id = x.tem_con_id)' : 'NULL::text'} AS ma_tem_17,
            ${LS.maPhanTemSql('t')} AS ma_phan
     FROM sua x JOIN tem t ON t.id = x.tem_id
     LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
     WHERE ${histTemWhere(ls)} AND ${notCancelledQc('x', 'sua')} ORDER BY x.created_date DESC${LS.gioiHan(ls)}`.replace(/\s+/g, ' '),
    [LS.giaTri(ls)]
  );
  return rows;
}

// DẤU "TEM CÓ TRẢ VỀ" TRÊN LƯỢT OQC (03/12/2026, người dùng: "ở OQC có đánh dấu tem này có trả về"): số lần OQC đã trả phần
//   cùng nguồn của TEM GỐC về trạm trước TRƯỚC lượt này + lý do lần gần nhất. Nguồn theo dòng: tem 17 sửa đạt / nguồn SỬA ⇒ cờ
//   'OQC_SUA' (về Sửa) · còn lại (tem 15 nguồn KCS · tem 17 giao trước) ⇒ 'OQC' (về KCS). 'OQC_PLL' KHÔNG đếm — từ 03/12 nó là
//   cờ "KCS kiểm lại ra hư ⇒ phân loại lại" sinh từ chính lần trả về 'OQC' (đếm là đúp).
//   + 'OQC_GHI_NHAN' (03/12/2026, "ở OQC cho ghi nhận lại những lần trả về"): lần trả về CHỈ GHI NHẬN (hàng đã kiểm lại ngoài xưởng,
//   không đẩy tem về) — mỗi lần 1 dòng, giờ = lượt OQC − 1 ms ⇒ đếm "trước lượt" của chính lượt đó; tính cho cả 2 nguồn.
const loaiTraVeDongOqc = (x, t) => `(CASE WHEN ${x}.nguon = 'SUA' OR ${laTemSuaSql(t)} THEN 'OQC_SUA' ELSE 'OQC' END)`;
const TRA_VE_TRUOC_OQC_SQL = (x = 'x', t = 't') => `
  (SELECT count(*)::int FROM qc_tra_ve qtv WHERE qtv.tem_id = COALESCE(${t}.tem_goc_id, ${t}.id)
      AND qtv.loai IN (${loaiTraVeDongOqc(x, t)}, 'OQC_GHI_NHAN') AND qtv.created_date < ${x}.created_date) AS so_lan_tra_ve,
  (SELECT concat_ws(' — ', NULLIF(qtv.checklist_list, ''), qtv.ly_do) FROM qc_tra_ve qtv
    WHERE qtv.tem_id = COALESCE(${t}.tem_goc_id, ${t}.id) AND qtv.loai IN (${loaiTraVeDongOqc(x, t)}, 'OQC_GHI_NHAN')
      AND qtv.created_date < ${x}.created_date ORDER BY qtv.created_date DESC LIMIT 1) AS ly_do_tra_ve,
  ${GUI_KH_KIEM_TRA_SQL(x)} AS gui_kh_kiem_tra,
  (SELECT jsonb_agg(jsonb_build_object('so_lan', gn.gia_tri_moi->'so_lan', 'loi', gn.gia_tri_moi->'loi', 'ly_do', gn.gia_tri_moi->'ly_do',
      'sl_loi', gn.gia_tri_moi->'sl_loi', 'sl_kiem', gn.gia_tri_moi->'sl_kiem', 'ds_loi', gn.gia_tri_moi->'ds_loi', 'luc', gn.thoi_gian) ORDER BY gn.thoi_gian)
     FROM audit_log gn WHERE gn.ten_bang = 'oqc' AND gn.id_ban_ghi = ${x}.id::text AND gn.hanh_dong = 'GHI_NHAN_TRA_VE') AS ghi_nhan_tra_ve`;

// SỐ LẦN OQC TRẢ VỀ của 1 TEM GỐC (báo cáo CLSP / Kiểm hàng, 03/12/2026): cờ thật 'OQC' / 'OQC_SUA' + 'OQC_GHI_NHAN', tạo trước
//   `den` (mốc cuối kỳ, NULL = mọi lúc) + lỗi/lý do lần gần nhất. `goc` = biểu thức id tem gốc. Bảng `qc_tra_ve` nhỏ.
const LOAI_TRA_VE_OQC = "('OQC', 'OQC_SUA', 'OQC_GHI_NHAN')";
const TRA_VE_OQC_TEM_SQL = (goc, den = null) => {
  const dk = `qtv.tem_id = ${goc} AND qtv.loai IN ${LOAI_TRA_VE_OQC}${den ? ` AND qtv.created_date < ${den}` : ''}`;
  return {
    so: `(SELECT count(*)::int FROM qc_tra_ve qtv WHERE ${dk})`,
    loi: `(SELECT concat_ws(' — ', NULLIF(qtv.checklist_list, ''), qtv.ly_do) FROM qc_tra_ve qtv WHERE ${dk}
           ORDER BY qtv.created_date DESC LIMIT 1)`,
  };
};

// GỬI KHÁCH HÀNG KIỂM TRA (03/12/2026, người dùng: "đang lỗi không đạt mà hủy cũng không được nên gửi cho khách xem"): lượt OQC
//   Không đạt có đánh dấu ⇒ `audit_log` `oqc` · `GUI_KH_KIEM_TRA` (không migration). Đọc: true / false.
const GUI_KH_KIEM_TRA_SQL = (x) => `EXISTS (SELECT 1 FROM audit_log gkh WHERE gkh.ten_bang = 'oqc'
  AND gkh.id_ban_ghi = ${x}.id::text AND gkh.hanh_dong = 'GUI_KH_KIEM_TRA')`;
async function luuGuiKhKiemTra(client, oqcId, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('oqc', $1, 'GUI_KH_KIEM_TRA', '{}'::jsonb, $2::uuid, CURRENT_TIMESTAMP, $2::uuid)`.replace(/\s+/g, ' '),
    [String(oqcId), actorId || null]);
}

// GHI NHẬN TRẢ VỀ của 1 lượt OQC (03/12/2026): `soLan` dòng `qc_tra_ve` loại 'OQC_GHI_NHAN' trên TEM GỐC, ĐÃ XỬ LÝ, giờ = `truocLuc`
//   (giờ lượt OQC; NULL = giờ transaction — dùng trong `recordOqc` cùng transaction với lượt) − 1 ms. Vết `oqc` · `GHI_NHAN_TRA_VE`
//   (id các dòng) ⇒ hủy xác nhận lượt OQC thì đổi các dòng sang 'OQC_GN_HUY' (`huyGhiNhanTraVeCuaLuot`).
// SL lỗi / SL kiểm của lần ghi nhận (06/12/2026, không bắt buộc) lưu ở vết + nối vào lý do của dòng `qc_tra_ve` (hiện ở Lịch sử QC trả về).
// 10/12/2026: `dsLoi` = [{ loai_loi_id, ma_loi, ten_loi, sl_loi? }] (SL TỪNG LỖI) ⇒ vết `ds_loi`; `loi` (chuỗi) đã mang " ×SL".
async function ghiNhanTraVeOqc(client, { oqcId, gocId, soLan, loi, lyDo, slLoi = null, slKiem = null, dsLoi = null, truocLuc = null }, actorId) {
  const soSl = [slLoi != null ? `SL lỗi ${slLoi}` : '', slKiem != null ? `SL kiểm ${slKiem}` : ''].filter(Boolean).join(' / ');
  const { rows } = await client.query(
    `INSERT INTO qc_tra_ve (loai, tem_id, checklist_list, ly_do, da_xu_ly, created_by, created_date, updated_by, updated_date)
     SELECT 'OQC_GHI_NHAN', $1::uuid, $2::text, $3::text, true, $4::uuid,
            COALESCE($5::timestamptz, CURRENT_TIMESTAMP) - interval '1 millisecond', $4::uuid, CURRENT_TIMESTAMP
       FROM generate_series(1, $6::int) RETURNING id`.replace(/\s+/g, ' '),
    [gocId, loi, [lyDo, soSl ? `(${soSl})` : ''].filter((x) => x && String(x).trim()).join(' ') || null, actorId || null, truocLuc, soLan]);
  const ids = rows.map((r) => r.id);
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('oqc', $1, 'GHI_NHAN_TRA_VE', $2::jsonb, $3::uuid, clock_timestamp(), $3::uuid)`.replace(/\s+/g, ' '),
    [String(oqcId), JSON.stringify({ tem_goc_id: gocId, so_lan: soLan, loi, ly_do: lyDo, sl_loi: slLoi, sl_kiem: slKiem, ...(dsLoi ? { ds_loi: dsLoi } : {}), qc_tra_ve_ids: ids }), actorId || null]);
  return ids;
}
async function huyGhiNhanTraVeCuaLuot(oqcId, actorId) {
  const { rowCount } = await query(
    `UPDATE qc_tra_ve SET loai = 'OQC_GN_HUY', updated_by = $2::uuid, updated_date = CURRENT_TIMESTAMP
      WHERE loai = 'OQC_GHI_NHAN' AND id::text IN (SELECT jsonb_array_elements_text(a.gia_tri_moi->'qc_tra_ve_ids') FROM audit_log a
        WHERE a.ten_bang = 'oqc' AND a.id_ban_ghi = $1 AND a.hanh_dong = 'GHI_NHAN_TRA_VE')`.replace(/\s+/g, ' '),
    [String(oqcId), actorId || null]);
  return rowCount;
}
// Gương của hàm trên — mở lại lượt OQC (24/12/2026).
async function moLaiGhiNhanTraVeTx(client, oqcId, actorId) {
  const { rowCount } = await client.query(
    `UPDATE qc_tra_ve SET loai = 'OQC_GHI_NHAN', updated_by = $2::uuid, updated_date = CURRENT_TIMESTAMP
      WHERE loai = 'OQC_GN_HUY' AND id::text IN (SELECT jsonb_array_elements_text(a.gia_tri_moi->'qc_tra_ve_ids') FROM audit_log a
        WHERE a.ten_bang = 'oqc' AND a.id_ban_ghi = $1 AND a.hanh_dong = 'GHI_NHAN_TRA_VE')`.replace(/\s+/g, ' '),
    [String(oqcId), actorId || null]);
  return rowCount;
}
// 1 lượt OQC (chưa hủy?) cho ghi nhận trả về sau khi đã xác nhận.
async function luotOqcGhiNhan(oqcId) {
  const { rows } = await query(
    `SELECT x.id, x.created_date, x.tem_id, COALESCE(t.tem_goc_id, t.id) AS goc_id, t.ma_tem, NOT ${notCancelledQc('x', 'oqc')} AS da_huy
       FROM oqc x JOIN tem t ON t.id = x.tem_id WHERE x.id = $1::uuid`.replace(/\s+/g, ' '), [oqcId]);
  return rows[0] || null;
}

async function oqcHistoryByDate(lsIn) {
  const ls = LS.chuan(lsIn);
  const { rows } = await query(
    `SELECT x.id AS luot_id, t.id AS tem_id, x.created_date AS tg, nd.ho_ten AS nguoi, x.ket_qua,
            x.so_luong_dat, x.so_luong_loi, x.so_luong_kiem, x.nguon, x.sl_qua_giao, t.ma_tem,
            ${NGUOI_KIEM_OQC_SQL('x')} AS nguoi_kiem, ${OWNER_CHO_GIAO_SQL('x')} AS owner_cho_giao, x.ly_do_cho_giao,
            ${LOI_CHO_GIAO_OQC_SQL('x', 'ma_loi')} AS ma_loi_cho_giao, ${LOI_CHO_GIAO_OQC_SQL('x', 'ten_loi')} AS ten_loi_cho_giao, ${LOI_CHO_GIAO_OQC_SQL('x', 'sl_loi')} AS sl_loi_cho_giao,
            ${DS_LOI_CHO_GIAO_OQC_SQL('x')} AS ds_loi_cho_giao, ${LOI_CHO_GIAO_OQC_SQL('x', 'ghi_chu')} AS ghi_chu_loi_cho_giao,
            ${TRA_VE_TRUOC_OQC_SQL('x', 't')},
            ${LS.maPhanTemSql('t')} AS ma_phan
     FROM oqc x JOIN tem t ON t.id = x.tem_id
     LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
     WHERE ${histTemWhere(ls)} AND ${notCancelledQc('x', 'oqc')} ORDER BY x.created_date DESC${LS.gioiHan(ls)}`.replace(/\s+/g, ' '),
    [LS.giaTri(ls)]
  );
  return rows;
}

// ----- Danh sách tem "đã hoàn thành" checkpoint (KCS/Sửa/OQC) theo ngày (giờ VN) -----
// Trả hình dạng đối tượng cho DonePanel: ma (mã tem) + ngữ cảnh phần in + SL + giờ + người.
// `nha_gia_cong` (mig 072) gộp DISTINCT theo CẢ LỆNH: 1 lệnh gộp nhiều đợt vải có thể khác nhà gia
// công, mà LATERAL này chỉ lấy 1 đợt ĐẠI DIỆN (LIMIT 1) nên đọc thẳng `dv.nha_gia_cong` sẽ giấu mất nhà kia.
// ⚠⚠ TUYỆT ĐỐI KHÔNG viết comment `--` BÊN TRONG chuỗi này: 6 query dùng nó đều
// `.replace(/\s+/g,' ')` (IPS-safe) ⇒ `--` sẽ nuốt sạch phần SQL còn lại (§9).
const TEM_INFO_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT pin.id AS phan_in_id, kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim,
           pin.tinh_chat_in, dv.han_giao_hang,
           (SELECT string_agg(DISTINCT dvg.nha_gia_cong, ', ')
              FROM lenh_sx_dot_vai lsg JOIN dot_vai_ve dvg ON dvg.id = lsg.dot_vai_ve_id
             WHERE lsg.lenh_san_xuat_id = ls.id AND dvg.nha_gia_cong IS NOT NULL) AS nha_gia_cong
    FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    WHERE ps.id = t.phieu_san_xuat_id ORDER BY pin.ma_phan, dv.ma_dot_vai LIMIT 1
  ) info ON true`;

// ⚠ Đường dự phòng khi CHƯA chạy mig 080 (`sua.nguoi_sua_id`/`nguoi_sua`) — DÒ CỘT TRƯỚC, cùng khuôn
//   `temCoCot` (mig 066). Chỉ cache khi ĐÃ có cột ⇒ chạy migration xong nhận ngay, không restart BE.
let _coCotNguoiSua = null;
async function coCotNguoiSua() {
  if (_coCotNguoiSua) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='sua' AND column_name='nguoi_sua'`
  );
  if (rows.length) _coCotNguoiSua = true;
  return rows.length > 0;
}

// Ghi NGƯỜI SỬA cho 1 lượt sửa (bản ghi `sua`) — nhập ở modal In tem của trang Sửa (mig 080).
// Trả false khi chưa chạy migration để service báo đúng thay vì im lặng bỏ qua.
async function setNguoiSua(suaId, { nguoiSuaId, nguoiSua }, actorId) {
  if (!await coCotNguoiSua()) return false;
  const { rowCount } = await query(
    `UPDATE sua SET nguoi_sua_id = $2, nguoi_sua = $3, updated_by = $4,
       updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    [suaId, nguoiSuaId || null, nguoiSua || null, actorId || null]
  );
  return rowCount > 0;
}

// NGƯỜI KIỂM của 1 lượt KCS (03/11/2026, nhập ở modal In tem của sidebar "Đã hoàn thành" màn KCS) — KHÔNG migration:
// nhớ ở `audit_log` `ten_bang='kcs'`, `id_ban_ghi` = lượt KCS, `hanh_dong='NGUOI_KIEM_KCS'`, DÒNG MỚI NHẤT là giá trị.
// Chỉ ghi dòng có tên KHÁC giá trị đang nhớ (in lại nhiều lần không đẻ thêm dòng). Trả số lượt tồn tại + số dòng đã ghi.
// ⚠ 09/11/2026 (người dùng: "modal tích tem thêm cột người kiểm, ở các chỗ xác nhận KCS nữa, gửi Sh6 phải là tên người
//   này"): người kiểm nay nhập LÚC XÁC NHẬN KCS ⇒ `recordKcs` gọi hàm này TRONG transaction (`client`). Trả thêm `doi` =
//   các lượt vừa ĐỔI tên (dòng mới ghi) — sửa tên ở modal In tem sau khi Sh6 đã gửi ⇒ bên gọi gửi lại Sh6 cùng IDMES.
async function luuNguoiKiemKcs(items, actorId, client = null) {
  const q = client ? (sql, p) => client.query(sql, p) : query;
  const ids = items.map((x) => x.kcsId);
  const { rows } = await q('SELECT count(*)::int AS n FROM kcs WHERE id = ANY($1::uuid[])', [ids]);
  const { rows: ghi } = await q(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     SELECT 'kcs', k.id::text, 'NGUOI_KIEM_KCS', jsonb_build_object('nguoi_kiem', u.ten, 'nguoi_kiem_id', u.uid), $4::uuid, CURRENT_TIMESTAMP, $4::uuid
       FROM unnest($1::uuid[], $2::text[], $3::uuid[]) AS u(kcs_id, ten, uid)
       JOIN kcs k ON k.id = u.kcs_id
       LEFT JOIN LATERAL (SELECT a.gia_tri_moi->>'nguoi_kiem' AS ten FROM audit_log a
                           WHERE a.ten_bang = 'kcs' AND a.id_ban_ghi = k.id::text AND a.hanh_dong = 'NGUOI_KIEM_KCS'
                           ORDER BY a.thoi_gian DESC LIMIT 1) c ON true
      WHERE c.ten IS DISTINCT FROM u.ten
      RETURNING id_ban_ghi`.replace(/\s+/g, ' '),
    [ids, items.map((x) => x.nguoiKiem), items.map((x) => x.nguoiKiemId), actorId || null]
  );
  return { ton_tai: rows[0].n, da_ghi: ghi.length, doi: ghi.map((r) => r.id_ban_ghi) };
}

// NGƯỜI KIỂM của 1 lượt OQC (01/12/2026) — cùng khuôn KCS, không migration: `audit_log` `ten_bang='oqc'`, `id_ban_ghi` = lượt
//   OQC, `hanh_dong='NGUOI_KIEM_OQC'`, dòng mới nhất là giá trị. Ghi trong transaction của `recordOqc`.
const NGUOI_KIEM_OQC_SQL = (x) => `(SELECT a.gia_tri_moi->>'nguoi_kiem' FROM audit_log a
  WHERE a.ten_bang = 'oqc' AND a.id_ban_ghi = ${x}.id::text AND a.hanh_dong = 'NGUOI_KIEM_OQC'
  ORDER BY a.thoi_gian DESC LIMIT 1)`;
const OWNER_CHO_GIAO_SQL = (x) => `(SELECT ndo.ho_ten FROM nguoi_dung ndo WHERE ndo.id = ${x}.owner_cho_giao_id)`;
// LỖI CHO GIAO của 1 lượt OQC không đạt (01/12/2026) — chọn từ Danh mục lỗi, không migration: `audit_log` `ten_bang='oqc'`,
//   `hanh_dong='LOI_CHO_GIAO_OQC'`, `gia_tri_moi` = { loai_loi_id, ma_loi, ten_loi } (ẢNH CHỤP lúc xác nhận — đổi tên lỗi ở
//   danh mục sau này không đổi lượt cũ). Dòng mới nhất là giá trị. `truong` = 'ma_loi' | 'ten_loi'.
const LOI_CHO_GIAO_OQC_SQL = (x, truong) => `(SELECT a.gia_tri_moi->>'${truong}' FROM audit_log a
  WHERE a.ten_bang = 'oqc' AND a.id_ban_ghi = ${x}.id::text AND a.hanh_dong = 'LOI_CHO_GIAO_OQC'
  ORDER BY a.thoi_gian DESC LIMIT 1)`;
// Danh sách lỗi cho giao (jsonb mảng `[{ loai_loi_id, ma_loi, ten_loi, sl_loi? }]`, lượt 1 lỗi trước 02/12 ⇒ NULL) — Excel QCO tách
//   mỗi lỗi 1 dòng Mục 2, sidebar / lịch sử hiện SL từng lỗi (10/12/2026).
const DS_LOI_CHO_GIAO_OQC_SQL = (x) => `(SELECT a.gia_tri_moi->'ds' FROM audit_log a
  WHERE a.ten_bang = 'oqc' AND a.id_ban_ghi = ${x}.id::text AND a.hanh_dong = 'LOI_CHO_GIAO_OQC'
  ORDER BY a.thoi_gian DESC LIMIT 1)`;
// 02/12/2026 (chọn NHIỀU lỗi / tem): `loi` = 1 lỗi hoặc MẢNG lỗi ⇒ `gia_tri_moi` = { ds: [{ loai_loi_id, ma_loi, ten_loi }],
//   loai_loi_id: lỗi đầu, ma_loi / ten_loi: NỐI ", " theo thứ tự chọn } — 2 trường nối giữ nguyên cách đọc của `LOI_CHO_GIAO_OQC_SQL`
//   (Lịch sử · Đã hoàn thành · Excel QCO hiện "L01, L05" / "Tróc, Lem"), `ds` để tách từng lỗi khi cần.
// 09/12/2026: `slLoi` (số nguyên | null) = SL lỗi cho giao ⇒ `gia_tri_moi.sl_loi` (đọc `LOI_CHO_GIAO_OQC_SQL(x, 'sl_loi')`).
// 10/12/2026: `slTheoId` (Map id lỗi → số nguyên) = SL TỪNG LỖI ⇒ `ds[i].sl_loi` (đọc `DS_LOI_CHO_GIAO_OQC_SQL`); `sl_loi` = tổng.
// 10/12/2026: `ghiChu` = GHI CHÚ LỖI CHO GIAO (người dùng nhập ở form OQC) ⇒ `gia_tri_moi.ghi_chu` ⇒ cột "Ghi chú" Excel QCO.
async function luuLoiChoGiaoOqc(client, oqcId, loi, actorId, slLoi = null, slTheoId = null, ghiChu = null) {
  const ds = (Array.isArray(loi) ? loi : [loi]).filter(Boolean);
  if (!oqcId || !ds.length) return;
  const slCua = (l) => (slTheoId && slTheoId.has(String(l.id)) ? { sl_loi: slTheoId.get(String(l.id)) } : {});
  const giaTri = {
    loai_loi_id: String(ds[0].id),
    ma_loi: ds.map((l) => l.ma_loi).join(', '),
    ten_loi: ds.map((l) => l.ten_loi).join(', '),
    ds: ds.map((l) => ({ loai_loi_id: String(l.id), ma_loi: l.ma_loi, ten_loi: l.ten_loi, ...slCua(l) })),
    ...(slLoi != null ? { sl_loi: slLoi } : {}),
    ...(ghiChu ? { ghi_chu: ghiChu } : {}),
  };
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('oqc', $1, 'LOI_CHO_GIAO_OQC', $2::jsonb, $3::uuid, CURRENT_TIMESTAMP, $3::uuid)`.replace(/\s+/g, ' '),
    [String(oqcId), JSON.stringify(giaTri), actorId || null]
  );
}
// Nhiều lỗi ĐANG DÙNG theo đúng thứ tự `ids` (id sai dạng / không có / đã tắt ⇒ bị bỏ ⇒ bên gọi so số lượng để chặn).
async function getLoaiLoiDangDungNhieu(ids) {
  const hop = (ids || []).map(String).filter((id) => /^[0-9a-fA-F-]{36}$/.test(id));
  if (!hop.length) return [];
  const { rows } = await query('SELECT id, ma_loi, ten_loi FROM loai_loi WHERE id = ANY($1::uuid[]) AND dang_hoat_dong = true', [hop]);
  const theoId = new Map(rows.map((r) => [String(r.id), r]));
  return hop.map((id) => theoId.get(id)).filter(Boolean);
}
// 1 lỗi ĐANG DÙNG của danh mục (null nếu không có / đã tắt) — kiểm ô "Lỗi cho giao" của OQC.
async function getLoaiLoiDangDung(id) {
  if (!/^[0-9a-fA-F-]{36}$/.test(String(id || ''))) return null;
  const { rows } = await query('SELECT id, ma_loi, ten_loi FROM loai_loi WHERE id = $1::uuid AND dang_hoat_dong = true', [id]);
  return rows[0] || null;
}
async function luuNguoiKiemOqc(client, oqcId, { nguoiKiem, nguoiKiemId }, actorId) {
  if (!oqcId) return;
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('oqc', $1, 'NGUOI_KIEM_OQC', jsonb_build_object('nguoi_kiem', $2::text, 'nguoi_kiem_id', $3::text), $4::uuid, CURRENT_TIMESTAMP, $4::uuid)`
      .replace(/\s+/g, ' '),
    [String(oqcId), nguoiKiem, nguoiKiemId || null, actorId || null]
  );
}

// NGƯỜI KIỂM đang nhớ của 1 lượt KCS (dòng `NGUOI_KIEM_KCS` mới nhất) + MÃ SỐ NHÂN VIÊN của tài khoản đã chọn (nếu có) —
//   nguồn `dsthoin` của phiếu kiểm phẩm Sh6 (`kiemPhamErp`, 09/11/2026). Chưa nhập ⇒ null.
async function nguoiKiemCuaLuot(kcsId) {
  const { rows } = await query(
    `SELECT a.gia_tri_moi->>'nguoi_kiem' AS nguoi_kiem, nd.ten_dang_nhap AS ma_nv
       FROM audit_log a
       LEFT JOIN nguoi_dung nd ON nd.id = (CASE WHEN (a.gia_tri_moi->>'nguoi_kiem_id') ~ '^[0-9a-fA-F-]{36}$'
                                                THEN (a.gia_tri_moi->>'nguoi_kiem_id')::uuid END)
      WHERE a.ten_bang = 'kcs' AND a.id_ban_ghi = $1 AND a.hanh_dong = 'NGUOI_KIEM_KCS'
      ORDER BY a.thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '),
    [String(kcsId)]
  );
  const r = rows[0];
  return r && String(r.nguoi_kiem || '').trim() ? { nguoi_kiem: String(r.nguoi_kiem).trim(), ma_nv: r.ma_nv || null } : null;
}

// ─── TEM 17 CỦA LƯỢT KCS MỘT PHẦN GỬI ERP (SK6) KHI IN LẦN ĐẦU (08/11/2026, người dùng chốt) ──────────────────────
// Lượt KCS kiểm một phần vẫn gửi Sh6 bằng tem 15 lúc xác nhận; tem 17 tách ra báo ERP bằng proc sửa đạt SK6 ở lần ĐẦU
//   in tem 17 ở sidebar "Đã hoàn thành" màn KCS (`suaDatErp.guiTem17Kcs`). In lại ⇒ chỉ in.
// Khóa "chỉ gửi 1 lần": ghi dòng `GUI_ERP_KHI_IN_TEM_17` (`ten_bang='kcs'`, `id_ban_ghi` = lượt) cho lượt có TEM 17 CÒN
//   SỐNG, CHƯA có dòng đó và CHƯA có dòng Lịch sử SK6 nào (`ten_bang='sua'`, `id_ban_ghi` = lượt KCS) — trong 1 transaction
//   có khóa advisory ⇒ 2 lần bấm in cùng lúc chỉ 1 lần lọt. Trả đúng các lượt vừa khóa (bên gọi gửi ERP cho chúng).
//   Lượt gửi lỗi ⇒ dòng `ERP_GUI_SUA_DAT_LOI` ⇒ hàng đợi tự gửi lại / nút "Gửi lại ERP" (không đi qua khóa này).
async function khoaGuiErpKhiInTem17(kcsIds, actorId) {
  const ids = [...new Set((kcsIds || []).filter(Boolean).map(String))];
  if (!ids.length || !(await coKcsTach())) return [];
  return withTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('kcs.gui_erp_khi_in_tem_17'))");
    const { rows } = await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
       SELECT 'kcs', k.id::text, 'GUI_ERP_KHI_IN_TEM_17',
              jsonb_build_object('tem_17_id', tc.id, 'ma_tem_17', tc.ma_tem, 'tem_goc_id', k.tem_id, 'api', 'ERP_GUI_SUA_DAT'),
              $2::uuid, CURRENT_TIMESTAMP, $2::uuid
         FROM kcs k
         JOIN LATERAL (SELECT t.id, t.ma_tem FROM tem t WHERE t.kcs_tach_id = k.id AND t.trang_thai <> 'HUY'
                        ORDER BY t.created_date DESC LIMIT 1) tc ON true
        WHERE k.id = ANY($1::uuid[])
          AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = 'kcs' AND a.id_ban_ghi = k.id::text
                AND a.hanh_dong = 'GUI_ERP_KHI_IN_TEM_17')
          AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = 'sua' AND a.id_ban_ghi = k.id::text
                AND a.hanh_dong IN ('ERP_GUI_SUA_DAT', 'ERP_GUI_SUA_DAT_LOI'))
       RETURNING id_ban_ghi AS kcs_id, gia_tri_moi`.replace(/\s+/g, ' '),
      [ids, actorId || null]
    );
    return rows.map((r) => ({ kcsId: r.kcs_id, ...r.gia_tri_moi }));
  });
}

// Tem 17 CÒN SỐNG của 1 lượt KCS (lượt kiểm một phần, mig 122) — `null` khi lượt không tách / tem 17 đã hủy / chưa có mig.
async function temConSongCuaLuotKcs(kcsId) {
  if (!kcsId || !(await coKcsTach())) return null;
  const { rows } = await query(
    `SELECT id, ma_tem, COALESCE(sl_kcs_dat, 0)::int AS sl_kcs_dat FROM tem
      WHERE kcs_tach_id = $1::uuid AND trang_thai <> 'HUY' ORDER BY created_date DESC LIMIT 1`.replace(/\s+/g, ' '),
    [String(kcsId)]
  );
  return rows[0] || null;
}

// Dò 1 cột (cache khi ĐÃ có) — cho các cột phụ của Excel "DANH SÁCH KIỂM TRA CHẤT LƯỢNG ĐẦU RA" (tem.ma_lo mig 114).
const _coCotBang = {};
async function coCotBang(bang, cot) {
  const k = `${bang}.${cot}`;
  if (_coCotBang[k]) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name=$2 LIMIT 1`,
    [bang, cot]
  );
  if (rows.length) _coCotBang[k] = true;
  return rows.length > 0;
}

// CỘT THÊM của sidebar "Đã hoàn thành" màn OQC (14/10/2026) — đủ để xuất Excel đúng khuôn tờ xưởng "DANH SÁCH KIỂM TRA
// CHẤT LƯỢNG ĐẦU RA QCO": IDMES đã gửi ERP (Số CT phía MES = `soctcu` bên ERP) · mẫu lỗi · kết quả · lần kiểm · ghi chú ·
// SL in / SL lô của tem · mã lô · ngày ca · tổ in · chuyền + loại chuyền · chuyền trưởng · người KCS của tem (tem 17 ⇒
// KCS của tem gốc) · SLĐH · màu in · độ in. Chỉ đọc — không đổi luật danh sách.
// `nguoi_kcs` (06/12/2026) = NGƯỜI KIỂM nhập ở lượt KCS chưa hủy mới nhất (`audit_log` `NGUOI_KIEM_KCS`), lượt cũ chưa có ⇒
//   người bấm xác nhận.
async function cotOqcThem() {
  const coLo = await coCotBang('tem', 'ma_lo');
  const coTo = await coCotBang('phieu_san_xuat', 'to_in_id');
  return {
    cot: `, x.id AS luot_id, x.so_luong_loi AS sl_mau_loi, x.ket_qua, x.cho_giao, x.ghi_chu AS ghi_chu_oqc,
           x.lan_kiem_cua_phan, x.so_luong_dat AS sl_mau_dat,
           ${NGUOI_KIEM_OQC_SQL('x')} AS nguoi_kiem, ${OWNER_CHO_GIAO_SQL('x')} AS owner_cho_giao, x.ly_do_cho_giao,
           ${LOI_CHO_GIAO_OQC_SQL('x', 'ma_loi')} AS ma_loi_cho_giao, ${LOI_CHO_GIAO_OQC_SQL('x', 'ten_loi')} AS ten_loi_cho_giao, ${LOI_CHO_GIAO_OQC_SQL('x', 'sl_loi')} AS sl_loi_cho_giao,
           ${DS_LOI_CHO_GIAO_OQC_SQL('x')} AS ds_loi_cho_giao, ${LOI_CHO_GIAO_OQC_SQL('x', 'ghi_chu')} AS ghi_chu_loi_cho_giao,
           ${TRA_VE_TRUOC_OQC_SQL('x', 't')},
           (SELECT COALESCE(a.gia_tri_moi->>'id_mes', a.gia_tri_moi->'gui'->>'IDMES') FROM audit_log a
             WHERE a.ten_bang = 'oqc' AND a.id_ban_ghi = x.id::text AND a.hanh_dong = 'ERP_GUI_OQC'
             ORDER BY a.thoi_gian DESC LIMIT 1) AS id_mes,
           t.so_luong AS sl_in_tem, t.sl_kcs_dat AS sl_kcs_dat_tem, t.ma_ngay_ca, t.ngay_ca, t.created_date AS ngay_in_tem,
           ${coLo ? 'COALESCE(t.ma_lo, (SELECT tg.ma_lo FROM tem tg WHERE tg.id = t.tem_goc_id))' : 'NULL::text'} AS ma_lo,
           ${coTo ? '(SELECT ti.ma_to FROM to_in ti WHERE ti.id = psq.to_in_id)' : 'NULL::text'} AS ma_to,
           psq.chuyen_truong, csq.ma_chuyen, csq.ten_chuyen, lcq.ma_loai AS ma_loai_chuyen,
           (SELECT COALESCE(NULLIF(TRIM((SELECT a.gia_tri_moi->>'nguoi_kiem' FROM audit_log a
                                          WHERE a.ten_bang = 'kcs' AND a.id_ban_ghi = k.id::text AND a.hanh_dong = 'NGUOI_KIEM_KCS'
                                          ORDER BY a.thoi_gian DESC LIMIT 1)), ''), ndk.ho_ten)
              FROM kcs k LEFT JOIN nguoi_dung ndk ON ndk.id = k.created_by
             WHERE k.tem_id = COALESCE(t.tem_goc_id, t.id) AND ${notCancelledQc('k', 'kcs')}
             ORDER BY k.created_date DESC LIMIT 1) AS nguoi_kcs,
           (SELECT pin2.so_luong_don_hang FROM phan_in pin2 WHERE pin2.id = info.phan_in_id) AS so_luong_don_hang,
           (SELECT pin2.mau_in FROM phan_in pin2 WHERE pin2.id = info.phan_in_id) AS mau_in,
           (SELECT pin2.do_in FROM phan_in pin2 WHERE pin2.id = info.phan_in_id) AS do_in`,
    join: `LEFT JOIN phieu_san_xuat psq ON psq.id = t.phieu_san_xuat_id
           LEFT JOIN lenh_san_xuat lsq ON lsq.id = psq.lenh_san_xuat_id
           LEFT JOIN chuyen_san_xuat csq ON csq.id = ${await chuyenTemSql({ ps: 'psq', ls: 'lsq' })}
           LEFT JOIN loai_chuyen lcq ON lcq.id = csq.loai_chuyen_id`,
  };
}

// Mảnh SQL: mã tem 17 còn hiệu lực của lượt KCS `a` (mig 122). Thiếu cột ⇒ NULL.
async function sqlMa17CuaLuotKcs(a) {
  return (await coKcsTach())
    ? `(SELECT tc.ma_tem FROM tem tc WHERE tc.kcs_tach_id = ${a}.id AND tc.trang_thai <> 'HUY' LIMIT 1)`
    : 'NULL::text';
}

// table ∈ 'kcs'|'sua'|'oqc' (nội bộ, không nhận từ user).
// `lsIn` = ngày (chuỗi) HOẶC { date, tim } (`utils/lichSuTim`, 20/11/2026): không ngày ⇒ tìm MỌI NGÀY theo mã tem (khớp cả
//   tem gốc ↔ tem 17 con) / code phần, tối đa `TOI_DA_TIM` lượt mới nhất.
async function temDoneByDate(table, lsIn) {
  const ls = LS.chuan(lsIn);
  const qtyCol = table === 'sua' ? 'so_luong_sua_dat' : 'so_luong_dat';
  const kiemCol = table === 'sua' ? 'so_luong_sua' : 'so_luong_kiem'; // SL đã kiểm (cho in tem KCS)
  // OQC: thêm nguồn (KCS/Sửa) + SL chuyền qua giao từ nguồn đó (sl_qua_giao). Sửa: thêm SL sửa hủy.
  // ⚠ `la_tem_sua` (mig 091): tem CON mang số lượng ở `sl_kcs_dat` nên `oqc.nguon` của nó là 'KCS';
  //   chỉ cột này mới phân biệt được để hiện đúng nhãn 17 (đừng suy từ chuỗi `ma_tem`).
  const oqcThem = table === 'oqc' ? await cotOqcThem() : { cot: '', join: '' };
  // Chuyền thực tế của tem cho sidebar KCS + Sửa (05/11/2026); OQC đã có trong `cotOqcThem`.
  const cotChuyen = table === 'oqc' ? '' : ', csq.ma_chuyen, csq.ten_chuyen';
  const joinChuyen = table === 'oqc' ? '' : `LEFT JOIN phieu_san_xuat psq ON psq.id = t.phieu_san_xuat_id
    LEFT JOIN lenh_san_xuat lsq ON lsq.id = psq.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat csq ON csq.id = ${await chuyenTemSql({ ps: 'psq', ls: 'lsq' })}`;
  const oqcCols = table === 'oqc' ? `, x.nguon, x.sl_qua_giao, ${laTemSuaSql('t')} AS la_tem_sua${oqcThem.cot}` : '';
  // Sửa: + SL sửa hủy, + `sua_id` (khóa để ghi người sửa) và NGƯỜI SỬA (mig 080 — thiếu cột thì trả NULL).
  // ⚠⚠ `ma_tem_17` = mã THẬT của tem con (nhãn sửa đạt). Từ 06/09/2026 mã này do ERP cấp riêng
  //   (`/barcode-tem-17`) nên **KHÔNG suy được** bằng `temCode(ma_goc, 17)` ở FE nữa — trang Sửa
  //   phải hiện/in đúng cột này. Dữ liệu CŨ chưa có tem con ⇒ NULL ⇒ FE lùi về cách suy như trước.
  // ⚠⚠ TỪ MIG 100 mỗi lượt sửa đạt có TEM CON RIÊNG ⇒ phải lấy mã theo `x.tem_con_id` của CHÍNH
  //   lượt đó. Lấy kiểu cũ (subquery `tem_goc_id = t.id LIMIT 1`) sẽ cho MỌI lượt cùng một mã 17 —
  //   in ra là mọi lô sửa mang chung một nhãn. Lùi về subquery cũ cho dòng CŨ (`tem_con_id` NULL).
  const ma17 = await coCotSuaTemCon()
    ? '(SELECT tc.ma_tem FROM tem tc WHERE tc.id = x.tem_con_id)'
    : 'NULL::text';
  const suaCols = table === 'sua'
    ? `, x.so_luong_sua_huy, x.id AS sua_id, ${await coCotNguoiSua() ? 'x.nguoi_sua, x.nguoi_sua_id' : 'NULL::text AS nguoi_sua, NULL::uuid AS nguoi_sua_id'}`
      + `, COALESCE(${ma17}, (SELECT tc2.ma_tem FROM tem tc2 WHERE tc2.tem_goc_id = t.id AND ${kcsTachIdSql('tc2')} IS NULL ORDER BY tc2.created_date LIMIT 1)) AS ma_tem_17`
    : '';
  // KCS: + `kcs_id` (khóa ghi người kiểm) + NGƯỜI KIỂM đã nhập lúc in (03/11/2026 — xem `luuNguoiKiemKcs`).
  // + `ma_tem_17` (mig 122) = tem 17 của lượt kiểm một phần — nhãn in ra phải mang mã này, không phải mã tem 15.
  const kcsCols = table === 'kcs'
    ? `, x.id AS kcs_id, nkk.nguoi_kiem, nkk.nguoi_kiem_id, ${await sqlMa17CuaLuotKcs('x')} AS ma_tem_17,
       (COALESCE(x.so_luong_loi, 0) + COALESCE(x.so_luong_huy, 0)) AS so_luong_loi`
    : '';
  const kcsJoin = table === 'kcs'
    ? `LEFT JOIN LATERAL (SELECT a.gia_tri_moi->>'nguoi_kiem' AS nguoi_kiem, a.gia_tri_moi->>'nguoi_kiem_id' AS nguoi_kiem_id
                            FROM audit_log a
                           WHERE a.ten_bang = 'kcs' AND a.id_ban_ghi = x.id::text AND a.hanh_dong = 'NGUOI_KIEM_KCS'
                           ORDER BY a.thoi_gian DESC LIMIT 1) nkk ON true`
    : '';
  const sql = `
    SELECT x.created_date AS tg, nd.ho_ten AS nguoi, t.ma_tem AS ma, t.id AS tem_id,
           x.${qtyCol} AS so_luong, x.${kiemCol} AS so_luong_kiem${oqcCols}${suaCols}${kcsCols}${cotChuyen},
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai, info.kich_phim,
           info.tinh_chat_in, info.han_giao_hang, info.nha_gia_cong
    FROM ${table} x JOIN tem t ON t.id = x.tem_id
    LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
    ${TEM_INFO_LATERAL}
    ${oqcThem.join}
    ${joinChuyen}
    ${kcsJoin}
    WHERE ${LS.ngayHoacTim(ls, 'x.created_date', '$1', LS.temKhop('t', '$1'))}
      AND ${notCancelledQc('x', table)}
    ORDER BY x.created_date DESC${LS.gioiHan(ls)}`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [LS.giaTri(ls)]);
  return rows;
}

async function inlineDoneByDate(date) {
  const sql = `
    SELECT q.created_date AS tg, nd.ho_ten AS nguoi, ps.ma_phieu_san_xuat AS ma,
           q.so_luong_mau AS so_luong, q.ket_qua, cs.ma_chuyen, cs.ten_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai, info.kich_phim,
           info.tinh_chat_in, info.han_giao_hang
    FROM qc_in_line q
    JOIN phieu_san_xuat ps ON ps.id = q.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, ls.chuyen_id)
    LEFT JOIN nguoi_dung nd ON nd.id = q.created_by
    ${PHAN_INFO_LATERAL}
    WHERE (q.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date
    ORDER BY q.created_date DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [date]);
  return rows;
}

// ============ QC TRẢ VỀ (qc_tra_ve) — dùng chung 3 luồng READY/TEST_RUN/OQC ============
// OQC trả về TÁCH THEO NGUỒN của phần chờ OQC: 'OQC' = trả về KCS (tem 15-), 'OQC_SUA' = trả về Sửa (tem 17-).
// Dùng chính cột `loai` (VARCHAR, không ràng buộc) nên KHÔNG cần migration; mỗi màn đọc đúng loại của mình.
// 'RELEASE1' = Kế hoạch (Release 1) trả đợt vải NGƯỢC về Kỹ thuật → hiện lý do ở màn READY (mức phần in).
// 'TEST_RUN_KT' = Test Run không đạt → QA trả về KỸ THUẬT (mức phần in, kèm checklist_list mục rớt)
// → hiện badge + lý do ở màn READY / QC READY. Cặp với 'TEST_RUN' (mức đợt vải) cho màn Test Run.
// `qc_tra_ve.loai` là VARCHAR tự do ⇒ thêm loại mới KHÔNG cần migration; chỉ cần khai cột đối tượng ở đây.
// OQC_GIA_CONG gắn ở mức LỆNH (không phải tem) vì tem gia công bị HỦY khi trả về — cờ phải sống tiếp
// trên lệnh để màn Kế hoạch > Gia công biết "đang chờ trả lại nhà gia công".
// 'OQC' = OQC trả hàng đạt KCS (tem 15 / tem 17 giao trước) về KCS KIỂM LẠI (03/12/2026 — luồng chính lại như trước 02/12) — cờ trên
//   TEM GỐC; `checklist_list` = LỖI OQC chọn lúc trả về (chuỗi "Tên lỗi (mã); …"); tắt khi KCS kiểm hết phần còn lại (`recordKcs`).
// 'OQC_PLL' = "PHÂN LOẠI LẠI SAU OQC TRẢ VỀ": từ 03/12/2026 do `recordKcs` CHÉP từ cờ 'OQC' (cùng lý do / lỗi / người trả về) khi lượt
//   KCS kiểm lại có HƯ ⇒ khối "OQC trả về" ở Phân loại lỗi, phần hư chưa nằm trong phiếu chưa vào Chờ nhận sửa; tắt khi lưu phân loại
//   (`phanloailoi.service luu`). Dữ liệu 02–03/12: cờ của lần OQC trả THẲNG vào Phân loại lỗi (script `traVePllVeKcs` đưa về KCS).
const RETURN_COL = {
  READY: 'phan_in_id', RELEASE1: 'phan_in_id', TEST_RUN_KT: 'phan_in_id',
  TEST_RUN: 'dot_vai_ve_id', OQC: 'tem_id', OQC_SUA: 'tem_id', OQC_PLL: 'tem_id',
  OQC_GIA_CONG: 'lenh_san_xuat_id',
  // Test Run trả về KẾ HOẠCH, GIỮ lệnh (07/10/2026, `utils/traVeKeHoach.js`) — cờ mức LỆNH.
  TEST_RUN_KH: 'lenh_san_xuat_id',
  // READY (Kỹ thuật / QC) trả phần in về GIAO NHẬN sửa thông tin (25/09/2026). Mức phần in; khi còn cờ
  // chưa xử lý thì phần in RỜI màn READY (xem technical.repository `CHO_GN_SQL`), GN xác nhận lại là quay về.
  TRA_VE_GN: 'phan_in_id',
};

// Ghi 1 lần QC trả về (không transaction — gọi sau khi commit nghiệp vụ chính).
// Best-effort: bảng chưa tạo (migration 042 chưa chạy) → chỉ log, không làm hỏng thao tác trả về.
async function insertQcTraVe({ loai, phanInId, dotVaiId, lenhId, temId, checklistList, lyDo }, actorId) {
  try {
    await query(
      `INSERT INTO qc_tra_ve (loai, phan_in_id, dot_vai_ve_id, lenh_san_xuat_id, tem_id, checklist_list, ly_do, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [loai, phanInId || null, dotVaiId || null, lenhId || null, temId || null, checklistList || null, lyDo, actorId]
    );
  } catch (e) {
    console.error(`[qc-tra-ve] ✗ ghi trả về lỗi (kiểm tra migration 042): ${e.message}`);
  }
}

// Map { objId: {ly_do, checklist_list, tg, nguoi, so_lan} } các bản ghi trả về CHƯA xử lý — gắn badge + modal lý do.
// Best-effort (bảng chưa có → {}).
async function activeReturnsMap(loai, ids) {
  const col = RETURN_COL[loai];
  if (!col || !Array.isArray(ids) || ids.length === 0) return {};
  try {
    const { rows } = await query(
      `SELECT DISTINCT ON (q.${col}) q.${col} AS obj_id, q.ly_do, q.checklist_list,
              q.created_date AS tg, nd.ho_ten AS nguoi,
              (SELECT count(*) FROM qc_tra_ve q2 WHERE q2.loai = $1 AND q2.${col} = q.${col} AND q2.da_xu_ly = false)::int AS so_lan
       FROM qc_tra_ve q LEFT JOIN nguoi_dung nd ON nd.id = q.created_by
       WHERE q.loai = $1 AND q.da_xu_ly = false AND q.${col} = ANY($2::uuid[])
       ORDER BY q.${col}, q.created_date DESC`,
      [loai, ids]
    );
    const m = {};
    rows.forEach((r) => { m[r.obj_id] = { ly_do: r.ly_do, checklist_list: r.checklist_list, tg: r.tg, nguoi: r.nguoi, so_lan: r.so_lan }; });
    return m;
  } catch (e) { return {}; }
}

// Tắt cờ trả về (da_xu_ly=true) khi đối tượng đã làm lại xong. Best-effort.
async function resolveReturns(loai, id) {
  const col = RETURN_COL[loai];
  if (!col || !id) return;
  try {
    await query(
      `UPDATE qc_tra_ve SET da_xu_ly = true, updated_date = CURRENT_TIMESTAMP WHERE loai = $1 AND ${col} = $2 AND da_xu_ly = false`,
      [loai, id]
    );
  } catch (e) { /* migration 042 chưa chạy */ }
}

async function resolveReturnsMany(loai, ids) {
  for (const id of (ids || [])) await resolveReturns(loai, id);
}

// CHÉP cờ trả về CHƯA xử lý mới nhất của TEM (`tuLoai`) sang loại khác (`sangLoai`) — giữ lý do · lỗi (`checklist_list`) · NGƯỜI
//   trả về (`created_by`), giờ = lúc chép. Bỏ qua khi tem đã có cờ `sangLoai` chưa xử lý. Dùng cho "KCS kiểm lại ra hư ⇒ phân loại
//   lại" (`recordKcs`: 'OQC' → 'OQC_PLL', 03/12/2026). Best-effort. Trả true khi đã chép.
async function chepCoTraVe(temId, tuLoai, sangLoai) {
  if (!temId || RETURN_COL[tuLoai] !== 'tem_id' || RETURN_COL[sangLoai] !== 'tem_id') return false;
  try {
    const { rowCount } = await query(
      `INSERT INTO qc_tra_ve (loai, tem_id, checklist_list, ly_do, created_by)
       SELECT $3::varchar, q.tem_id, q.checklist_list, q.ly_do, q.created_by FROM qc_tra_ve q
        WHERE q.loai = $2::varchar AND q.tem_id = $1::uuid AND q.da_xu_ly = false
          AND NOT EXISTS (SELECT 1 FROM qc_tra_ve z WHERE z.loai = $3::varchar AND z.tem_id = $1::uuid AND z.da_xu_ly = false)
        ORDER BY q.created_date DESC LIMIT 1`.replace(/\s+/g, ' '),
      [temId, tuLoai, sangLoai]);
    return rowCount > 0;
  } catch (e) {
    console.error(`[qc-tra-ve] ✗ chép cờ ${tuLoai} → ${sangLoai}: ${e.message}`);
    return false;
  }
}

// BADGE "ĐÃ XÁC NHẬN LẠI" Ở MÀN OQC (01/12/2026, người dùng: "đánh dấu badge ở ngay tem để biết tem nào đã được xác nhận
//   lại khi bị trả về"): dòng OQC (tem × nguồn) từng bị OQC trả về, KCS / Sửa ĐÃ xác nhận lại (cờ `qc_tra_ve` đã xử lý —
//   `resolveReturns` ở `recordKcs` / `recordSua`) và OQC CHƯA kiểm lại phần đó (không có lượt OQC chưa hủy cùng nguồn sau
//   lúc xác nhận lại). Cờ trả về luôn nằm trên TEM GỐC ⇒ quy dòng về gốc + loại trả về đúng nguồn của dòng:
//     · tem 15 nguồn KCS ⇒ 'OQC' · tem 15 nguồn SỬA (dữ liệu cũ) ⇒ 'OQC_SUA'
//     · tem 17 giao trước (KCS một phần, `kcs_tach_id`) ⇒ 'OQC' của gốc · tem 17 sửa đạt ⇒ 'OQC_SUA' của gốc
//       (tem 17 mang số ở `sl_kcs_dat` ⇒ dòng / lượt OQC của nó ghi nguồn 'KCS').
//     · cờ 'OQC_PLL' (phần hư của lần KCS kiểm lại sau trả về / dữ liệu 02–03/12 trả thẳng Phân loại lỗi — hàng đi tiếp Nhận
//       sửa → Sửa → tem 17 sửa đạt) tính như 'OQC_SUA'.
//   Người xác nhận lại = người ghi lượt KCS / Sửa gần nhất của gốc tới lúc cờ tắt. Best-effort (lỗi ⇒ không badge).
async function xacNhanLaiSauTraVe(temIds) {
  if (!Array.isArray(temIds) || !temIds.length) return [];
  const sql = `WITH r AS (
      SELECT t.id AS tem_id, COALESCE(t.tem_goc_id, t.id) AS goc_id, n.nguon,
             CASE WHEN t.tem_goc_id IS NULL THEN n.loai WHEN ${kcsTachIdSql('t')} IS NOT NULL THEN 'OQC' ELSE 'OQC_SUA' END AS loai
        FROM tem t CROSS JOIN (VALUES ('KCS', 'OQC'), ('SUA', 'OQC_SUA')) n(nguon, loai)
       WHERE t.id = ANY($1::uuid[]) AND (t.tem_goc_id IS NULL OR n.nguon = 'KCS')),
    q AS (
      SELECT r.tem_id, r.goc_id, r.nguon, r.loai, count(*)::int AS so_lan, max(q.created_date) AS tg_tra_ve,
             max(COALESCE(q.updated_date, q.created_date)) AS tg_xac_nhan_lai,
             (array_agg(q.ly_do ORDER BY q.created_date DESC))[1] AS ly_do,
             (array_agg(nd.ho_ten ORDER BY q.created_date DESC))[1] AS nguoi_tra_ve
        FROM r JOIN qc_tra_ve q ON q.tem_id = r.goc_id AND q.da_xu_ly
         AND (q.loai = r.loai OR (r.loai = 'OQC_SUA' AND q.loai = 'OQC_PLL'))
        LEFT JOIN nguoi_dung nd ON nd.id = q.created_by
       GROUP BY r.tem_id, r.goc_id, r.nguon, r.loai)
    SELECT q.tem_id, q.nguon, q.loai, q.so_lan, q.tg_tra_ve, q.tg_xac_nhan_lai, q.ly_do, q.nguoi_tra_ve,
           xn.ho_ten AS nguoi_xac_nhan_lai
      FROM q
      LEFT JOIN LATERAL (
        SELECT nd.ho_ten FROM (
            SELECT k.created_by, k.created_date FROM kcs k
             WHERE q.loai = 'OQC' AND k.tem_id = q.goc_id AND ${notCancelledQc('k', 'kcs')}
            UNION ALL
            SELECT s.created_by, s.created_date FROM sua s
             WHERE q.loai = 'OQC_SUA' AND s.tem_id = q.goc_id AND ${notCancelledQc('s', 'sua')}) l
          JOIN nguoi_dung nd ON nd.id = l.created_by
         WHERE l.created_date <= q.tg_xac_nhan_lai + interval '1 minute'
         ORDER BY l.created_date DESC LIMIT 1) xn ON true
     WHERE NOT EXISTS (SELECT 1 FROM oqc o WHERE o.tem_id = q.tem_id AND o.nguon = q.nguon
                         AND o.created_date > q.tg_xac_nhan_lai AND ${notCancelledQc('o', 'oqc')})`;
  try {
    const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [temIds]);
    return rows;
  } catch (e) {
    console.error(`[oqc] ✗ đọc "đã xác nhận lại sau trả về" lỗi: ${e.message}`);
    return [];
  }
}

// Lịch sử QC trả về theo loại + ngày (giờ VN) — cho trang "Lịch sử QC trả về".
// `loaiList` = 1 hoặc nhiều mã loại (tab OQC gộp cả 'OQC' → KCS và 'OQC_SUA' → Sửa).
async function listQcTraVe(loaiList, date) {
  const loais = Array.isArray(loaiList) ? loaiList : [loaiList];
  const sql = `
    SELECT qtv.created_date AS tg, nd.ho_ten AS nguoi, qtv.ly_do, qtv.checklist_list, qtv.da_xu_ly, qtv.loai,
           COALESCE(pin.ma_phan, pin2.ma_phan) AS ma_phan,
           COALESCE(mh.ma_hang, mh2.ma_hang) AS ma_hang,
           COALESCE(kh.ten_khach_hang, kh2.ten_khach_hang) AS ten_khach_hang,
           ls.ma_lenh_san_xuat, dv.ma_dot_vai, t.ma_tem
    FROM qc_tra_ve qtv
    LEFT JOIN nguoi_dung nd ON nd.id = qtv.created_by
    LEFT JOIN phan_in pin ON pin.id = qtv.phan_in_id
    LEFT JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    LEFT JOIN don_hang dh ON dh.id = mh.don_hang_id
    LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    LEFT JOIN lenh_san_xuat ls ON ls.id = qtv.lenh_san_xuat_id
    LEFT JOIN dot_vai_ve dv ON dv.id = qtv.dot_vai_ve_id
    LEFT JOIN phan_in pin2 ON pin2.id = dv.phan_in_id
    LEFT JOIN ma_hang mh2 ON mh2.id = pin2.ma_hang_id
    LEFT JOIN don_hang dh2 ON dh2.id = mh2.don_hang_id
    LEFT JOIN khach_hang kh2 ON kh2.id = dh2.khach_hang_id
    LEFT JOIN tem t ON t.id = qtv.tem_id
    WHERE qtv.loai = ANY($1) AND (qtv.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $2::date
    ORDER BY qtv.created_date DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [loais, date]);
  return rows;
}

// ============ DANH SÁCH TRẢ VỀ THEO TRẠM (modal "Danh sách trả về" ở mọi màn nhận hàng trả về) ============
// 1 dòng = 1 lượt trả về. Đối tượng có thể ở 4 mức (phần in / đợt vải / lệnh / tem — xem RETURN_COL) ⇒
// quy HẾT về 1 phần in để hiện đủ khách · đơn · mã hàng · code phần · màu · kích.
//   · tem  → ưu tiên `tem.dot_vai_ve_id` (mig 095), không có thì phần in ĐẠI DIỆN của lệnh (tem không lưu
//     phần in — giới hạn đã biết DATABASE.md §4).
//   · lệnh → phần in đại diện (ma_phan nhỏ nhất) của lệnh.
// Thời gian "ở đây bao lâu" = (đã xử lý ? updated_date : now) − created_date; FE tự tính cho ô đang chờ
// (đồng hồ chạy) nên backend chỉ trả 2 mốc.
// ⚠ Lọc ngày theo NGÀY TRẢ VỀ (created_date, giờ VN). Để trống 2 đầu = mọi ngày.
// ⚠ Chú thích để NGOÀI chuỗi SQL (bẫy §9: câu bị gộp 1 dòng thì `--` nuốt phần còn lại).
async function listTraVeChiTiet({ loais, tuNgay, denNgay }) {
  const sql = `
    SELECT q.id, q.loai, q.ly_do, q.checklist_list, q.da_xu_ly,
           q.created_date AS tg_tra_ve,
           CASE WHEN q.da_xu_ly THEN q.updated_date END AS tg_xu_ly,
           nd.ho_ten AS nguoi_tra_ve, nd2.ho_ten AS nguoi_xu_ly,
           x.pin_id AS phan_in_id, x.lenh_id,
           pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in, pin.so_luong_don_hang,
           mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
           dv.ma_dot_vai, t.ma_tem, ls.ma_lenh_san_xuat, cs.ten_chuyen,
           COALESCE(dv.han_giao_hang, (SELECT min(d4.han_giao_hang) FROM dot_vai_ve d4
              WHERE d4.phan_in_id = x.pin_id AND d4.trang_thai NOT IN ('DA_GOP','DA_HUY'))) AS han_giao_hang,
           (SELECT string_agg(DISTINCT ldv.ten_loai, ', ') FROM dot_vai_ve d5
              JOIN loai_dot_vai ldv ON ldv.id = d5.loai_dot_vai_id
             WHERE d5.phan_in_id = x.pin_id AND d5.trang_thai NOT IN ('DA_GOP','DA_HUY')) AS loai_dot_vai
    FROM qc_tra_ve q
    LEFT JOIN nguoi_dung nd ON nd.id = q.created_by
    LEFT JOIN nguoi_dung nd2 ON nd2.id = q.updated_by
    LEFT JOIN tem t ON t.id = q.tem_id
    LEFT JOIN phieu_san_xuat pst ON pst.id = t.phieu_san_xuat_id
    LEFT JOIN dot_vai_ve dv ON dv.id = COALESCE(q.dot_vai_ve_id, t.dot_vai_ve_id)
    LEFT JOIN LATERAL (
      SELECT COALESCE(q.lenh_san_xuat_id, pst.lenh_san_xuat_id) AS lenh_id
    ) l0 ON true
    LEFT JOIN LATERAL (
      SELECT COALESCE(q.phan_in_id, dv.phan_in_id,
               (SELECT d3.phan_in_id FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve d3 ON d3.id = lsd.dot_vai_ve_id
                  JOIN phan_in p3 ON p3.id = d3.phan_in_id
                 WHERE lsd.lenh_san_xuat_id = l0.lenh_id ORDER BY p3.ma_phan LIMIT 1)) AS pin_id,
             l0.lenh_id
    ) x ON true
    LEFT JOIN lenh_san_xuat ls ON ls.id = x.lenh_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(pst.chuyen_id, ls.chuyen_id)
    LEFT JOIN phan_in pin ON pin.id = x.pin_id
    LEFT JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    LEFT JOIN don_hang dh ON dh.id = mh.don_hang_id
    LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    WHERE q.loai = ANY($1::text[])
      AND ($2::date IS NULL OR (q.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= $2::date)
      AND ($3::date IS NULL OR (q.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= $3::date)
    ORDER BY q.da_xu_ly, q.created_date DESC
    LIMIT 3000`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [loais, tuNgay || null, denNgay || null]);
  return rows;
}

// ============ HỦY XÁC NHẬN KCS / SỬA / OQC (đảo sổ cái tem, đánh dấu audit_log) ============
// Danh sách bản ghi xác nhận theo ngày (giờ VN) — CHƯA bị hủy — để chọn hủy. Kèm ngữ cảnh phần in.
async function listCancelKcs(date) {
  const sql = `
    SELECT x.id, x.created_date AS tg, nd.ho_ten AS nguoi, t.id AS tem_id, t.ma_tem, x.ket_qua,
           x.so_luong_kiem, x.so_luong_dat, x.so_luong_loi, x.so_luong_huy, x.so_luong_chenh_lech,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim
    FROM kcs x JOIN tem t ON t.id = x.tem_id
    LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
    ${TEM_INFO_LATERAL}
    WHERE (x.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date AND ${notCancelledQc('x', 'kcs')}
    ORDER BY x.created_date DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [date]);
  return rows;
}
async function listCancelSua(date) {
  const sql = `
    SELECT x.id, x.created_date AS tg, nd.ho_ten AS nguoi, t.id AS tem_id, t.ma_tem,
           x.so_luong_sua, x.so_luong_sua_dat, x.so_luong_sua_huy,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim
    FROM sua x JOIN tem t ON t.id = x.tem_id
    LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
    ${TEM_INFO_LATERAL}
    WHERE (x.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date AND ${notCancelledQc('x', 'sua')}
    ORDER BY x.created_date DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [date]);
  return rows;
}
async function listCancelOqc(date) {
  const sql = `
    SELECT x.id, x.created_date AS tg, nd.ho_ten AS nguoi, t.id AS tem_id, t.ma_tem, x.ket_qua, x.cho_giao,
           x.so_luong_kiem, x.so_luong_dat, x.so_luong_loi,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim
    FROM oqc x JOIN tem t ON t.id = x.tem_id
    LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
    ${TEM_INFO_LATERAL}
    WHERE (x.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date AND ${notCancelledQc('x', 'oqc')}
    ORDER BY x.created_date DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [date]);
  return rows;
}

// Lấy 1 bản ghi xác nhận + SỔ CÁI hiện tại của tem (để service validate đảo ngược an toàn).
const CANCEL_TARGET_TEM_COLS =
  `t.ma_tem, t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat, t.sl_sua_huy, t.sl_oqc_dat, t.sl_oqc_dat_sua, t.sl_da_giao, t.sl_chenh_lech`;

async function getCancelKcsRow(id) {
  const { rows } = await query(
    `SELECT x.id, x.tem_id, x.so_luong_kiem, x.so_luong_dat, x.so_luong_loi, x.so_luong_huy, x.so_luong_chenh_lech,
            COALESCE(x.so_luong_mau, 0) AS so_luong_mau, x.created_date,
            COALESCE((to_jsonb(t)->>'sl_sua_tach')::int, 0) AS sl_sua_tach,
            ${CANCEL_TARGET_TEM_COLS}, ${cancelledQc('x', 'kcs')} AS da_huy
     FROM kcs x JOIN tem t ON t.id = x.tem_id WHERE x.id = $1`.replace(/\s+/g, ' '),
    [id]
  );
  return rows[0] || null;
}
// ⚠ `tem_con_id` (mig 100) = tem 17 của CHÍNH lượt này. Thiếu cột (chưa chạy migration) ⇒ trả NULL
//   và `cancelSua` lùi về `getTemConCuaGoc` như trước.
async function getCancelSuaRow(id) {
  const co = await coCotSuaTemCon();
  const { rows } = await query(
    `SELECT x.id, x.tem_id, x.so_luong_sua, x.so_luong_sua_dat, x.so_luong_sua_huy,
            ${co ? 'x.tem_con_id' : 'NULL::uuid AS tem_con_id'},
            COALESCE((to_jsonb(t)->>'sl_sua_tach')::int, 0) - ${slKcsTachSql('t')} AS sl_sua_tach,
            ${CANCEL_TARGET_TEM_COLS}, ${cancelledQc('x', 'sua')} AS da_huy
     FROM sua x JOIN tem t ON t.id = x.tem_id WHERE x.id = $1`.replace(/\s+/g, ' '),
    [id]
  );
  return rows[0] || null;
}

// Tem con theo id (cho `cancelSua` khi đã biết `sua.tem_con_id`).
async function getTemConById(temConId) {
  const { rows } = await query(
    'SELECT id, ma_tem, trang_thai, sl_kcs_dat, sl_oqc_dat, sl_da_giao FROM tem WHERE id = $1 AND tem_goc_id IS NOT NULL',
    [temConId]);
  return rows[0] || null;
}
async function getCancelOqcRow(id) {
  const { rows } = await query(
    `SELECT x.id, x.tem_id, x.so_luong_dat, x.so_luong_loi, x.cho_giao, x.nguon, x.sl_qua_giao,
            ${CANCEL_TARGET_TEM_COLS}, ${cancelledQc('x', 'oqc')} AS da_huy
     FROM oqc x JOIN tem t ON t.id = x.tem_id WHERE x.id = $1`.replace(/\s+/g, ' '),
    [id]
  );
  return rows[0] || null;
}

// Ghi audit_log HỦY XÁC NHẬN (đánh dấu bản ghi đã hủy — loại khỏi mọi danh sách/lịch sử/hành trình).
// `them` (25/11/2026) = dữ liệu thêm cho lần MỞ LẠI (vd `tem_con_id` = tem 17 bị đảo cùng lượt).
async function logCancelQc(table, id, temId, maTem, lyDo, actorId, them = {}) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ($1, $2, 'HUY_XAC_NHAN', $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`,
    [table, String(id), JSON.stringify({ tem_id: temId, ma_tem: maTem || null, ly_do: lyDo || null, ...them }), actorId]
  );
}

// ============ MỞ LẠI LƯỢT ĐÃ HỦY XÁC NHẬN KCS / SỬA (25/11/2026, người dùng: "khi hủy vẫn cho mở lại được") ============
// ⚠⚠ "BỎ HỦY" = đổi `hanh_dong` dòng dấu `HUY_XAC_NHAN` của ĐÚNG lượt thành `HUY_XAC_NHAN_DA_MO` (giữ nguyên nội dung = vết
//   lần hủy) + ghi 1 dòng `MO_LAI_XAC_NHAN`. ~90 chỗ đọc dấu `HUY_XAC_NHAN` (`notCancelledQc` + câu tự viết ở dashboard, báo
//   cáo, đơn hàng, finish…) tự coi lượt là CÒN HIỆU LỰC, không phải sửa từng câu. Hủy lại lần nữa = dòng `HUY_XAC_NHAN` mới.
const HD_HUY_DA_MO = 'HUY_XAC_NHAN_DA_MO';

// Lượt ĐANG bị hủy xác nhận để chọn mở lại: theo NGÀY HỦY (giờ VN) — hoặc ô tìm (mã tem / code phần, mọi ngày).
//   `table` là literal nội bộ ('kcs' | 'sua'). Kèm lần hủy mới nhất (giờ, người, lý do, nguồn tự động OQC trả về).
async function listDaHuyQc(table, { date = null, search = '' } = {}) {
  const cols = table === 'kcs'
    ? 'x.ket_qua, x.so_luong_kiem, x.so_luong_dat, x.so_luong_loi, x.so_luong_huy, x.so_luong_chenh_lech'
    : 'x.so_luong_sua, x.so_luong_sua_dat, x.so_luong_sua_huy';
  const s = String(search || '').trim();
  const p = [];
  let dkNgay = '';
  let dkTim = '';
  if (s) {
    p.push(mauTim(s));
    dkTim = 'WHERE (t.ma_tem ~* $1 OR info.ma_phan ~* $1)';
  } else {
    p.push(date);
    dkNgay = "AND (a.thoi_gian AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date";
  }
  // Đi TỪ dòng dấu hủy (ít — vài chục) rồi mới nối lượt + tem; đi từ bảng lượt là tra audit cho MỌI lượt KCS / Sửa.
  const sql = `
    SELECT x.id, x.created_date AS tg, nd.ho_ten AS nguoi, t.id AS tem_id, t.ma_tem, t.trang_thai AS tem_trang_thai, ${cols},
           h.thoi_gian AS tg_huy, nh.ho_ten AS nguoi_huy, h.gia_tri_moi->>'ly_do' AS ly_do_huy, h.gia_tri_moi->>'nguon' AS nguon_huy,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai, info.kich_phim
    FROM (SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi, a.thoi_gian, a.gia_tri_moi, a.nguoi_thuc_hien_id
            FROM audit_log a WHERE a.ten_bang = '${table}' AND a.hanh_dong = 'HUY_XAC_NHAN' ${dkNgay}
           ORDER BY a.id_ban_ghi, a.thoi_gian DESC) h
    JOIN ${table} x ON x.id = CASE WHEN h.id_ban_ghi ~ '^[0-9a-f-]{36}$' THEN (h.id_ban_ghi)::uuid END
    JOIN tem t ON t.id = x.tem_id
    LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
    LEFT JOIN nguoi_dung nh ON nh.id = h.nguoi_thuc_hien_id
    ${TEM_INFO_LATERAL}
    ${dkTim}
    ORDER BY h.thoi_gian DESC LIMIT 300`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), p);
  return rows;
}

// Dòng dấu HỦY mới nhất (còn hiệu lực) của 1 lượt — `gia_tri_moi` có `nguon` (tự động OQC trả về) + `tem_con_id` (bản ghi
//   từ 25/11/2026). Không có ⇒ null.
async function dauHuyQcMoiNhat(table, id) {
  const { rows } = await query(
    `SELECT id, thoi_gian, gia_tri_moi FROM audit_log WHERE ten_bang = $1 AND id_ban_ghi = $2 AND hanh_dong = 'HUY_XAC_NHAN'
      ORDER BY thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '), [table, String(id)]);
  return rows[0] || null;
}

// Tem 17 sinh ra bởi lượt KCS (mọi trạng thái — tem bị lần hủy đưa về 0 + HUY vẫn tìm được để bật lại).
async function temConTachCuaLuotKcs(kcsId) {
  if (!(await coKcsTach())) return null;
  const { rows } = await query(
    'SELECT id, ma_tem, trang_thai, sl_kcs_dat, sl_oqc_dat, sl_da_giao FROM tem WHERE kcs_tach_id = $1 ORDER BY created_date DESC LIMIT 1',
    [kcsId]);
  return rows[0] || null;
}

// Lượt KCS KHÁC còn hiệu lực đang mang IDMES Sh6 của lượt này (lượt kiểm lại dùng lại IDMES của lượt đã hủy —
//   `idMesKcsDaHuy`) ⇒ mở lại rồi gửi lại cùng IDMES là GHI ĐÈ phiếu ERP của lượt kia. Trả mã tem của lượt đó hoặc null.
async function luotKhacDungIdMesKcs(kcsId) {
  const HD = "('ERP_GUI_KIEM_PHAM','ERP_GUI_KIEM_PHAM_LOI')";
  const { rows } = await query(
    `SELECT t.ma_tem FROM audit_log a
       JOIN audit_log b ON b.ten_bang = 'kcs' AND b.hanh_dong IN ${HD} AND b.id_ban_ghi <> a.id_ban_ghi
                       AND b.gia_tri_moi->>'id_mes' = a.gia_tri_moi->>'id_mes'
       JOIN kcs y ON y.id = CASE WHEN b.id_ban_ghi ~ '^[0-9a-f-]{36}$' THEN (b.id_ban_ghi)::uuid END
       JOIN tem t ON t.id = y.tem_id
      WHERE a.ten_bang = 'kcs' AND a.id_ban_ghi = $1 AND a.hanh_dong IN ${HD} AND (a.gia_tri_moi->>'id_mes') ~ '^[0-9]+$'
        AND ${notCancelledQc('y', 'kcs')} LIMIT 1`.replace(/\s+/g, ' '), [String(kcsId)]);
  return rows[0] ? rows[0].ma_tem : null;
}

// Bỏ dấu hủy của 1 lượt TRONG transaction (khóa dòng audit). Trả dòng hủy mới nhất (trước khi đổi) hoặc null nếu lượt
//   không còn bị hủy (người khác vừa mở lại) — service báo 409.
async function boDauHuyQcTx(client, table, id) {
  const { rows } = await client.query(
    `UPDATE audit_log SET hanh_dong = '${HD_HUY_DA_MO}' WHERE ten_bang = $1 AND id_ban_ghi = $2 AND hanh_dong = 'HUY_XAC_NHAN'
     RETURNING id, thoi_gian, gia_tri_moi`.replace(/\s+/g, ' '), [table, String(id)]);
  if (!rows.length) return null;
  return rows.sort((a, b) => new Date(b.thoi_gian) - new Date(a.thoi_gian))[0];
}

async function logMoLaiQcTx(client, table, id, giaTri, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ($1, $2, 'MO_LAI_XAC_NHAN', $3::jsonb, $4, clock_timestamp(), $4)`.replace(/\s+/g, ' '),
    [table, String(id), JSON.stringify(giaTri), actorId]);
}

// IDMES của lần gửi ERP THÀNH CÔNG gần nhất của 1 lượt (kênh `maApi`) — mở lại thì gửi lại CÙNG số này.
async function idMesGuiGanNhat(table, id, maApi) {
  const { rows } = await query(
    `SELECT a.gia_tri_moi->>'id_mes' AS id_mes FROM audit_log a
      WHERE a.ten_bang = $1 AND a.id_ban_ghi = $2 AND a.hanh_dong = $3 AND (a.gia_tri_moi->>'id_mes') ~ '^[0-9]+$'
      ORDER BY a.thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '), [table, String(id), maApi]);
  return rows[0] ? Number(rows[0].id_mes) : null;
}

// Id dòng audit của lần gửi ERP gần nhất 1 bản ghi (ưu tiên lần THÀNH CÔNG) — cho `caidatapi/guiLai`.
async function dongGuiErpCuoi(table, id, maApi) {
  const { rows } = await query(
    `SELECT a.id FROM audit_log a WHERE a.ten_bang = $1 AND a.id_ban_ghi = $2 AND a.hanh_dong IN ($3::text, $3::text || '_LOI')
      ORDER BY (a.hanh_dong = $3::text) DESC, a.thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '), [table, String(id), maApi]);
  return rows[0] ? rows[0].id : null;
}

// ============ HỦY TEM SỬA — XÓA SL SỬA khỏi sổ cái (KHÔNG cần cột cờ / migration) ============
// "Tem sửa" (nhãn 16-) = phần chờ sửa `con_sua` của tem. Hủy = bỏ con_sua khỏi `sl_kcs_sua`:
//   · KCS đã có SL đạt (sl_kcs_dat > 0) → dồn con_sua sang `sl_kcs_huy` (loại hẳn, tem KHÔNG về KCS).
//   · Chưa có SL đạt (sl_kcs_dat = 0)   → chỉ trừ `sl_kcs_sua` ⇒ SL quay lại `con_kcs` (KCS kiểm lại).
// con_sua về 0 ⇒ tem tự rời màn Sửa. Mở lại = đảo đúng 2 delta trên (đọc snapshot từ audit_log).

// Tem sửa còn hiệu lực (con_sua > 0) — cho tab "Hủy tem sửa".
// `tg_xac_nhan` (02/10/2026) = lần KCS GẦN NHẤT ghi hư (chưa bị hủy xác nhận) — lúc tem sửa ra đời.
async function listTemSua({ search = '' } = {}) {
  const params = [];
  const conds = [`${CON_SUA} > 0`];
  if (search) {
    params.push(mauTim(timTem(search)));
    const i = params.length;
    conds.push(`(t.ma_tem ~* $${i} OR ls.ma_lenh_san_xuat ~* $${i} OR ${lenhPhanInMatch('ls.id', `$${i}`)})`);
  }
  const sql = `
    SELECT t.id AS tem_id, t.ma_tem, t.so_luong, t.trang_thai,
           t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat, t.sl_sua_huy,
           ${CON_SUA} AS con_sua, ${CON_KCS} AS con_kcs, ${CON_OQC} AS con_oqc,
           ls.ma_lenh_san_xuat, cs.ten_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim,
           (SELECT max(x.created_date) FROM kcs x WHERE x.tem_id = t.id AND x.so_luong_loi > 0
              AND ${notCancelledQc('x', 'kcs')}) AS tg_xac_nhan
    FROM tem t
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
    ${TEM_INFO_LATERAL}
    WHERE ${conds.join(' AND ')}
    ORDER BY t.created_date DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), params);
  return rows;
}

// Tem sửa ĐANG bị hủy — suy từ audit_log: sự kiện MỚI NHẤT của tem là HUY_TEM_SUA (chưa bị MO_TEM_SUA
// đảo lại). Chịu được chuỗi hủy → mở → hủy. Cho tab "Mở lại tem sửa".
async function listTemSuaDaHuy({ search = '' } = {}) {
  const params = [];
  const conds = ["last.hanh_dong = 'HUY_TEM_SUA'"];
  if (search) {
    params.push(mauTim(timTem(search)));
    const i = params.length;
    conds.push(`(t.ma_tem ~* $${i} OR ls.ma_lenh_san_xuat ~* $${i} OR ${lenhPhanInMatch('ls.id', `$${i}`)})`);
  }
  const sql = `
    SELECT t.id AS tem_id, t.ma_tem, t.so_luong, t.trang_thai,
           t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, ${CON_SUA} AS con_sua, ${CON_KCS} AS con_kcs,
           ls.ma_lenh_san_xuat, cs.ten_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim,
           last.tg AS tg_huy, last.gia_tri_moi, nd.ho_ten AS nguoi_huy
    FROM (
      SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi AS tem_id, a.hanh_dong, a.thoi_gian AS tg,
             a.gia_tri_moi, a.nguoi_thuc_hien_id
      FROM audit_log a
      WHERE a.ten_bang = 'tem' AND a.hanh_dong IN ('HUY_TEM_SUA','MO_TEM_SUA')
      ORDER BY a.id_ban_ghi, a.thoi_gian DESC
    ) last
    JOIN tem t ON t.id = last.tem_id::uuid
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
    LEFT JOIN nguoi_dung nd ON nd.id = last.nguoi_thuc_hien_id
    ${TEM_INFO_LATERAL}
    WHERE ${conds.join(' AND ')}
    ORDER BY last.tg DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), params);
  return rows.map((r) => {
    const v = typeof r.gia_tri_moi === 'string' ? JSON.parse(r.gia_tri_moi || '{}') : (r.gia_tri_moi || {});
    const { gia_tri_moi, ...rest } = r;
    return { ...rest, sl_huy: Number(v.sl) || 0, da_cong_huy: !!v.da_cong_huy, ly_do: v.ly_do || null, tu_dong: !!v.tu_dong,
      d_nhan: Number(v.d_nhan) || 0 };
  });
}

// Tem + sổ cái phần sửa (để service validate trước khi hủy/mở lại). 1 query cho nhiều tem — IPS-safe.
// Truyền `client` khi cần đọc TRONG transaction đang mở (thấy các thay đổi chưa commit).
async function getTemSuaRows(temIds, client) {
  if (!temIds || temIds.length === 0) return [];
  const run = client ? client.query.bind(client) : query;
  const co = await coNhanSua();
  const { rows } = await run(
    `SELECT t.id AS tem_id, t.ma_tem, t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat, t.sl_sua_huy,
            ${co ? 't.sl_nhan_sua' : 'NULL::int'} AS sl_nhan_sua,
            (t.sl_kcs_sua - (t.sl_sua_dat + t.sl_sua_huy)) AS con_sua,
            ${conKcsSql()} AS con_kcs
     FROM tem t WHERE t.id = ANY($1::uuid[])`.replace(/\s+/g, ' '),
    [temIds]
  );
  return rows;
}
const getTemSuaRow = async (temId) => (await getTemSuaRows([temId]))[0] || null;

// Cộng delta vào sổ cái sửa/hủy của NHIỀU tem trong 1 câu lệnh (unnest) — tránh N round-trip.
// items = [{ temId, dSua, dHuy }] (hủy: dSua=-x, dHuy=+x|0 · mở lại: dSua=+x, dHuy=-x|0).
// `dNhan` (mig 132, Nhận sửa): delta `sl_nhan_sua` — hủy tem sửa hạ phần đã nhận xuống phần đã sửa xong (hư mới sau này phải
//   nhận lại), mở lại cộng trả đúng số đó. Chưa chạy mig 132 ⇒ bỏ qua.
async function applyTemSuaLedgerMany(client, items, actorId) {
  if (!items || items.length === 0) return;
  const co = await coNhanSua();
  await client.query(
    `UPDATE tem t SET sl_kcs_sua = t.sl_kcs_sua + v.ds, sl_kcs_huy = t.sl_kcs_huy + v.dh,
       ${co ? 'sl_nhan_sua = GREATEST(t.sl_nhan_sua + v.dn, 0),' : ''}
       updated_by = $4, updated_date = CURRENT_TIMESTAMP
     FROM unnest($1::uuid[], $2::int[], $3::int[], $5::int[]) AS v(id, ds, dh, dn) WHERE t.id = v.id`.replace(/\s+/g, ' '),
    [items.map((i) => i.temId), items.map((i) => i.dSua), items.map((i) => i.dHuy), actorId,
      items.map((i) => Number(i.dNhan) || 0)]
  );
}

// Audit hủy/mở lại tem sửa (HUY_TEM_SUA / MO_TEM_SUA) — người/giờ/lý do + snapshot delta để đảo lại.
// Ghi NHIỀU dòng bằng 1 INSERT (unnest) — `items` = [{ temId, payload }].
async function logTemSuaMany(client, hanhDong, items, actorId) {
  if (!items || items.length === 0) return;
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     SELECT 'tem', x.id, $2, x.val::jsonb, $4, CURRENT_TIMESTAMP, $4
     FROM unnest($1::text[], $3::text[]) AS x(id, val)`.replace(/\s+/g, ' '),
    [items.map((i) => String(i.temId)), hanhDong, items.map((i) => JSON.stringify(i.payload || {})), actorId]
  );
}

// ============ GỘP TEM (KCS) — chuyển SL các tem về tem đầu tiên, hủy các tem nguồn ============
// Lấy tem + phần in + cờ "chưa kiểm" (sổ cái = 0) để kiểm tra điều kiện gộp.
async function getTemsForMerge(temIds) {
  const { rows } = await query(
    `SELECT t.id, t.ma_tem, t.so_luong, t.trang_thai, t.da_qua_phoi,
            (COALESCE(t.sl_kcs_dat,0)+COALESCE(t.sl_kcs_sua,0)+COALESCE(t.sl_kcs_huy,0)
             +COALESCE(t.sl_sua_dat,0)+COALESCE(t.sl_sua_huy,0)+COALESCE(t.sl_oqc_dat,0)+COALESCE(t.sl_da_giao,0)) AS da_xu_ly,
            pin.id AS phan_in_id, pin.ma_phan
     FROM tem t
     JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN LATERAL (
       SELECT dv.phan_in_id FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
       WHERE lsd.lenh_san_xuat_id = ls.id LIMIT 1
     ) dvp ON true
     LEFT JOIN phan_in pin ON pin.id = dvp.phan_in_id
     WHERE t.id = ANY($1::uuid[])`.replace(/\s+/g, ' '),
    [temIds]
  );
  return rows;
}

// Cộng SL gộp vào tem đích + cập nhật cờ đã-qua-phơi.
async function addTemSoLuong(client, temId, addQty, daQuaPhoi, actorId) {
  await client.query(
    `UPDATE tem SET so_luong = so_luong + $2, da_qua_phoi = da_qua_phoi OR $3,
       updated_by=$4, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temId, addQty, !!daQuaPhoi, actorId]
  );
}

// Ghi audit gộp tem.
async function logGopTem(client, targetTemId, maTem, nguon, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem', $1, 'GOP_TEM', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(targetTemId), JSON.stringify({ ma_tem: maTem, nguon }), actorId]
  );
}

module.exports = {
  // ⚠ Export để `phanloailoi.repository` dùng CHUNG một luật con_kcs (kẹp 0 cho tem con mig 091) —
  //   viết lại biểu thức ở file khác là sớm muộn 2 màn ra 2 con số.
  conKcsSql,
  // Hành trình gia công (`orders.repository.giaCongHanhTrinhData`) đọc sổ cái tem bằng CHÍNH 2 biểu thức
  // này (alias `t.`) + luật bỏ lượt OQC đã hủy xác nhận — không viết lại công thức ở module khác.
  CON_OQC, CON_GIAO, notCancelledQc, dieuChinhKcsSauTraVe, kcsDatSangHuSauTraVe, datKcsSangHu, idMesKcsDaHuy, lanGuiKcsGanNhat,
  // Tem 17 của lượt KCS một phần gửi SK6 khi in lần đầu (08/11/2026).
  khoaGuiErpKhiInTem17, temConSongCuaLuotKcs,
  // "Tem tồn từ KCS" ở màn Giao hàng (`delivery.repository.listTonKcs`, 14/10/2026) đọc chờ sửa bằng chính biểu thức này.
  CON_SUA,
  insertQcTraVe, activeReturnsMap, resolveReturns, resolveReturnsMany, chepCoTraVe, xacNhanLaiSauTraVe, listQcTraVe, listTraVeChiTiet,
  // Ghi nhận trả về + gửi khách hàng kiểm tra của lượt OQC (03/12/2026); số lần trả về theo tem cho báo cáo CLSP / Kiểm hàng.
  ghiNhanTraVeOqc, huyGhiNhanTraVeCuaLuot, moLaiGhiNhanTraVeTx, luotOqcGhiNhan, luuGuiKhKiemTra, TRA_VE_OQC_TEM_SQL, LOAI_TRA_VE_OQC,
  listTemSua, listTemSuaDaHuy, getTemSuaRow, getTemSuaRows, applyTemSuaLedgerMany, logTemSuaMany,
  getTemsForMerge, addTemSoLuong, logGopTem,
  listCancelKcs, listCancelSua, listCancelOqc, getCancelKcsRow, getCancelSuaRow, getCancelOqcRow, logCancelQc,
  listDaHuyQc, dauHuyQcMoiNhat, temConTachCuaLuotKcs, luotKhacDungIdMesKcs, boDauHuyQcTx, logMoLaiQcTx, idMesGuiGanNhat, dongGuiErpCuoi, HD_HUY_DA_MO,
  listKcsCand, listKcsTon, thongTinTonKcs, listSuaCand, listChoNhanSua, soSuaCuaTem, listOqcCand, caPartsForTems, prevConfirmerByTems, tgKiemByTems, getTemBasic, setTemTrangThai, setTemStatusQty,
  getTemLedger, addKcsLedger, addSuaLedger, addOqcLedger, addGiaoLedger, reduceKcsDat, reduceSuaDat,
  getTemConCuaGoc, getTemConById, coCotSuaTemCon, taoTemCon, congSlTemCon, congSuaTach, huyTemConNeuRong,
  coKcsTach, taoTemConKcs, congKcsTach, temConCuaLuotKcs,
  recomputeTemStage, recomputeTemStageMany,
  temTimeline,
  nextMaTem, createChildTem, insertTemSplit, getTemForSplit,
  insertKcs, insertSua, nextOqcRound, insertOqc,
  kcsHistoryByDate, suaHistoryByDate, oqcHistoryByDate,
  temDoneByDate, inlineDoneByDate, setNguoiSua, luuNguoiKiemKcs, nguoiKiemCuaLuot, luuNguoiKiemOqc, luuLoiChoGiaoOqc, getLoaiLoiDangDung, getLoaiLoiDangDungNhieu,
  listInlineCandidates, getPhieuRun, nextInlineRound, insertQcInline, insertQcInlineLoi, inlineHistoryByDate,
  listLoaiLoiActive, listLoaiLoiAll, insertLoaiLoi, updateLoaiLoi, setLoaiLoiActive,
  listGiaoDacBietActive, listGiaoDacBietAll, insertGiaoDacBiet, updateGiaoDacBiet, setGiaoDacBietActive,
};
