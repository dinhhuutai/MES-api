'use strict';

const { query } = require('../../config/db');
const { chuyenTemSql } = require('../../utils/temChuyen');
// Hiển thị theo PHƯƠNG ÁN IN — cấu hình động từng trang (mig 067), mặc định BẬT HẾT = không lọc.
const { dkTrang } = require('../../utils/phuongAnIn');
const { lenhPhanInMatch } = require('../../utils/search');
const { timTem } = require('../../utils/temPrefix');
const { mauTim } = require('../../utils/timKiem');
const LS = require('../../utils/lichSuTim');
// Đồng hồ SLA màn Giao đo theo CHÍNH tem (mốc OQC cho qua giao) + SLA trạm FINISH — cùng nguồn dải Theo dõi /
// bảng theo dõi Dashboard (02/10/2026; bản cũ lấy `ton_tram` của cả lệnh — xem `quality.repository temCtx`).
const { MOC_VAO_TEM } = require('../../utils/siSoTram');
const { apSlaHc, leadTime, slaPhut } = require('../../utils/slaTheoGio');
const TICH_GIAO_CANH_BAO_PHUT = 30;
// Đơn giá phần in (mig 113) — dò cột, thiếu ⇒ NULL (Excel "BÁO CÁO GIAO HÀNG" để trống cột Giá trị).
const { coCotGia } = require('../../utils/giaPhanIn');
// Sổ cái tem là NGUỒN LUẬT DUY NHẤT ở `quality.repository` — không chép biểu thức sang đây.
const qaRepo = require('../quality/quality.repository');
// Tem 17 của KCS một phần (mig 122) không phải hàng sửa — nhãn "Sửa" ở phiếu giao / Chờ GN tích đọc cờ này.
const { laTemSuaSql } = require('../../utils/temCon');

const DON_SUB = (col, alias) => `(SELECT string_agg(DISTINCT ${col}, ', ')
    FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    WHERE lsd.lenh_san_xuat_id = ls.id) AS ${alias}`;

// ─── CHỐT CHẶN "BÁN HÀNG TÍCH TEM" (mig 092) ─────────────────────────────────────────────────
// ⚠⚠ DÒ CỘT TRƯỚC KHI DÙNG, KHÔNG try/catch quanh câu SELECT: thiếu mig 092 mà cứ nhét
//   `t.da_tich_giao` vào WHERE là `42703` ⇒ SẬP màn Giao hàng. Dò cột thì màn Giao lùi về hành vi
//   CŨ (OQC đạt hiện thẳng, không có chốt chặn) — đúng tinh thần fail-open, và chạy migration xong
//   là nhận ngay, không cần restart BE. Cache khi ĐÃ có cột (khuôn `temCoCot` mig 066).
let _coCotTich = false;
async function coCotTichGiao() {
  if (_coCotTich) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='tem' AND column_name='da_tich_giao' LIMIT 1`.replace(/\s+/g, ' ')
  );
  _coCotTich = rows.length > 0;
  return _coCotTich;
}

// Tem còn phần CHỜ GIAO (con_giao = sl_oqc_dat − sl_da_giao > 0) — cho giao TỪNG PHẦN nhiều lần.
// filters: { tem, khach, don, maHang, mauVai, kichVai, kichPhim, ngc }; ngayTu/ngayDen lọc KHOẢNG ngày in tem (VN).
//
// ⚠⚠ MỘT CÂU SELECT CHO CẢ 2 MÀN (`cheDo`): **`SAN_SANG`** = màn *Giao hàng* (đã được bán hàng tích)
//   · **`CHO_TICH`** = màn *Tích tem giao hàng* ở Hệ thống (OQC đạt nhưng bán hàng CHƯA tích).
//   Hai màn là 2 đầu của CÙNG một chốt chặn — tách thành 2 hàm là sớm muộn lệch cột/lệch bộ lọc
//   (đúng họ lỗi "2 con số trên cùng dòng chảy đá nhau" đã ghi ở §6).
// ⚠ Cùng áp `dkTrang('GH_TEM')` cho cả 2 chế độ — CỐ Ý: cấu hình *Hiển thị theo phương án in* ẩn
//   nhóm nào thì ẩn ở cả hai, nếu không bán hàng sẽ tích được thứ mà màn Giao không bao giờ hiện.
// `hanTu`/`hanDen` (14/10/2026) = lọc NGÀY GIAO = HẠN GIAO sớm nhất trong các đợt vải của lệnh (cùng nghĩa "ngày giao"
//   của dải Theo dõi — `siso` tách theo `han_giao_hang`). Kèm `han_giao_hang` + `don_gia` (mig 113) cho Excel
//   "BÁO CÁO GIAO HÀNG" (Giá trị = SL × đơn giá).
// `tichTu`/`tichDen` (16/12/2026) = lọc NGÀY GN TÍCH (giờ VN) — modal "Danh sách tem chưa giao".
async function listTemGiao({ cheDo = 'SAN_SANG', search = '', filters = {}, ngayTu = '', ngayDen = '', hanTu = '', hanDen = '',
  tichTu = '', tichDen = '' } = {}) {
  const f = filters || {};
  const params = [];
  // ⚠ LOẠI TEM ĐÃ HỦY (cùng lý do như `quality.repository.listCandByCon`): danh sách lọc theo sổ cái,
  // mà `softDeletePhanInTx` set tem HUY nhưng KHÔNG xóa sổ cái ⇒ tem của phần in đã hủy vẫn chờ giao.
  const dkPain = await dkTrang('GH_TEM', 'phieu', 't.phieu_san_xuat_id');
  const conds = ["t.trang_thai <> 'HUY'", dkPain, '(t.sl_oqc_dat - t.sl_da_giao) > 0'];
  if (await coCotTichGiao()) conds.push(cheDo === 'CHO_TICH' ? 'NOT t.da_tich_giao' : 't.da_tich_giao');
  else if (cheDo === 'CHO_TICH') conds.push('false'); // chưa chạy mig 092 ⇒ màn tích rỗng, không báo lỗi
  if (search) {
    params.push(mauTim(timTem(search))); const i = params.length;
    conds.push(`(t.ma_tem ~* $${i} OR ls.ma_lenh_san_xuat ~* $${i} OR ${lenhPhanInMatch('ls.id', `$${i}`)})`);
  }
  const add = (val, col) => { if (!val) return; params.push(mauTim(val)); conds.push(`${col} ~* $${params.length}`); };
  add(f.tem, 't.ma_tem');
  add(f.khach, 'info.ten_khach_hang');
  add(f.don, 'info.ma_don_hang');
  add(f.maHang, 'info.ma_hang');
  add(f.mauVai, 'info.mau_vai');
  add(f.kichVai, 'info.kich_vai');
  add(f.kichPhim, 'info.kich_phim');
  if (f.ngc) { params.push(mauTim(f.ngc)); conds.push(require('../../utils/nhaGiaCong').lenhCoNgcSql('ls.id', `$${params.length}`)); }
  if (ngayTu) { params.push(ngayTu); conds.push(`(t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= $${params.length}::date`); }
  if (ngayDen) { params.push(ngayDen); conds.push(`(t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= $${params.length}::date`); }
  if (hanTu) { params.push(hanTu); conds.push(`hg.han_giao_hang::date >= $${params.length}::date`); }
  if (hanDen) { params.push(hanDen); conds.push(`hg.han_giao_hang::date <= $${params.length}::date`); }
  if (cheDo === 'SAN_SANG' && (tichTu || tichDen) && (await coCotTichGiao())) {
    if (tichTu) { params.push(tichTu); conds.push(`(t.tg_tich_giao AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= $${params.length}::date`); }
    if (tichDen) { params.push(tichDen); conds.push(`(t.tg_tich_giao AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= $${params.length}::date`); }
  }
  const cotDonGia = (await coCotGia()) ? 'pin.don_gia' : 'NULL::numeric AS don_gia';
  // Cột "ai tích / lúc nào" chỉ SELECT khi đã có mig 092 — thiếu cột thì 2 khóa này vắng mặt,
  // FE hiện "—" như mọi giá trị rỗng khác.
  const cotTich = (await coCotTichGiao())
    ? 't.tg_tich_giao, ndt.ho_ten AS nguoi_tich_giao,'
    : '';
  const joinTich = (await coCotTichGiao())
    ? 'LEFT JOIN nguoi_dung ndt ON ndt.id = t.nguoi_tich_giao_id'
    : '';
  const sql =
    `SELECT t.id AS tem_id, t.ma_tem, t.so_luong, t.created_date AS ngay_in_tem, (t.sl_oqc_dat - t.sl_da_giao) AS con_giao,
            ${cotTich}
            ${laTemSuaSql('t')} AS la_tem_sua,
            GREATEST(0, COALESCE(t.sl_oqc_dat_sua,0) - COALESCE(t.sl_da_giao_sua,0)) AS con_giao_sua,
            GREATEST(0, (COALESCE(t.sl_oqc_dat,0)-COALESCE(t.sl_oqc_dat_sua,0)) - (COALESCE(t.sl_da_giao,0)-COALESCE(t.sl_da_giao_sua,0))) AS con_giao_kcs,
            t.sl_oqc_dat, t.sl_da_giao, ls.ma_lenh_san_xuat, ls.giai_doan, (SELECT pcd.luong_sx FROM lenh_sx_dot_vai lcd JOIN dot_vai_ve dcd ON dcd.id = lcd.dot_vai_ve_id JOIN phan_in pcd ON pcd.id = dcd.phan_in_id WHERE lcd.lenh_san_xuat_id = ls.id LIMIT 1) AS luong_sx,
            (SELECT string_agg(DISTINCT pin.ma_phan, ', ')
               FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
               JOIN phan_in pin ON pin.id = dv.phan_in_id WHERE lsd.lenh_san_xuat_id = ls.id) AS phan_list,
            (SELECT string_agg(DISTINCT dvg.nha_gia_cong, ', ')
               FROM lenh_sx_dot_vai lsg JOIN dot_vai_ve dvg ON dvg.id = lsg.dot_vai_ve_id
              WHERE lsg.lenh_san_xuat_id = ls.id AND dvg.nha_gia_cong IS NOT NULL) AS nha_gia_cong,
            ${DON_SUB('dh.ma_don_hang', 'don_list')},
            ${DON_SUB('kh.ten_khach_hang', 'khach_list')},
            ${MOC_VAO_TEM.GIAO('t')} AS tg_vao, sla.sla_phut, sla.canh_bao_truoc_phut, COALESCE(lcg.ma_loai = 'GIA_CONG', false) AS la_gia_cong,
            info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim, info.don_gia,
            info.ten_khach_hang, info.ma_don_hang, hg.han_giao_hang
     FROM tem t
     JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN LATERAL (
       SELECT mh.ma_hang, pin.mau_vai, pin.kich_vai, pin.kich_phim, kh.ten_khach_hang, dh.ma_don_hang, ${cotDonGia}
       FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
       JOIN phan_in pin ON pin.id = dv.phan_in_id JOIN ma_hang mh ON mh.id = pin.ma_hang_id
       JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
       WHERE lsd.lenh_san_xuat_id = ls.id ORDER BY pin.ma_phan, dv.ma_dot_vai LIMIT 1
     ) info ON true
     LEFT JOIN LATERAL (
       SELECT min(dvh.han_giao_hang) AS han_giao_hang
       FROM lenh_sx_dot_vai lsh JOIN dot_vai_ve dvh ON dvh.id = lsh.dot_vai_ve_id
       WHERE lsh.lenh_san_xuat_id = ls.id
     ) hg ON true
     LEFT JOIN LATERAL (
       SELECT tr.thoi_gian_quy_dinh_phut AS sla_phut, tr.canh_bao_truoc_phut
       FROM tram tr JOIN workflow_version wv ON wv.id = tr.workflow_version_id AND wv.la_hien_hanh
       WHERE tr.ma_tram = 'FINISH' LIMIT 1
     ) sla ON true
     LEFT JOIN chuyen_san_xuat csg ON csg.id = COALESCE(ps.chuyen_id, ls.chuyen_id)
     LEFT JOIN loai_chuyen lcg ON lcg.id = csg.loai_chuyen_id
     ${joinTich}
     WHERE ${conds.join(' AND ')}
     ORDER BY t.created_date`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), params);
  // SLA giờ HÀNH CHÁNH (Lead time V.1): đã tích ⇒ Giao hàng (trạm FINISH, từ lúc tích); chờ tích ⇒ "Hàng vào kho"
  //   (mốc TICH_GIAO, từ lần OQC cho qua giao đầu — cùng `MOC_VAO_TEM.GIAO` khi chưa tích).
  // ⚠ 23/12/2026: hàng GIA CÔNG không tính nghẽn (SLA 0, như OQC — gương `dashboard.flowRows`).
  const gc = rows.filter((r) => r.la_gia_cong);
  const mienSla = () => { gc.forEach((r) => { r.sla_phut = 0; }); return rows; };
  if (cheDo === 'CHO_TICH') {
    const n = leadTime('tich_giao_phut');
    rows.forEach((r) => {
      r.sla_phut = n ? slaPhut('TICH_GIAO', r.tg_vao, n) : null;
      r.canh_bao_truoc_phut = n ? TICH_GIAO_CANH_BAO_PHUT : null;
    });
    return mienSla();
  }
  apSlaHc(rows, 'FINISH');
  return mienSla();
}

// ─── TEM TỒN TỪ KCS (14/10/2026, người dùng yêu cầu) — modal ở màn Giao hàng ─────────────────────────────────────
// "Tem đã xác nhận KIỂM PHẨM nhưng CHƯA GIAO": tem gốc có ≥1 lượt KCS còn hiệu lực + tem 17 của nó, chưa HỦY, còn hàng
// ở 1 trong 4 chặng sau KCS (sổ cái — cùng biểu thức `quality.repository`, không chép công thức):
//   · chờ sửa  = CON_SUA (tem gốc; hư chờ sửa)        · chờ OQC = CON_OQC (đạt KCS + sửa đạt chưa qua OQC)
//   · chờ tích = CON_GIAO khi bán hàng CHƯA tích        · chờ giao = CON_GIAO khi đã tích (đang nằm ở danh sách tem giao)
// Hủy (KCS hủy / sửa hủy) không phải tồn. Tem gia công (13) không qua KCS ⇒ không có mặt.
// ⚠ CỐ Ý KHÔNG áp *Hiển thị theo phương án in* (`dkTrang`): đây là con số TỒN — ẩn bớt là báo sai tồn.
async function listTonKcs() {
  const coTich = await coCotTichGiao();
  const cotDonGia = (await coCotGia()) ? 'pin.don_gia' : 'NULL::numeric AS don_gia';
  const conGiao = `GREATEST(0, ${qaRepo.CON_GIAO})`;
  const sql = `
    SELECT x.* FROM (
      SELECT t.id AS tem_id, t.ma_tem, ${laTemSuaSql('t')} AS la_tem_sua, t.so_luong, t.trang_thai,
             CASE WHEN t.tem_goc_id IS NULL THEN GREATEST(0, ${qaRepo.CON_SUA}) ELSE 0 END AS cho_sua,
             GREATEST(0, ${qaRepo.CON_OQC}) AS cho_oqc,
             ${coTich ? `CASE WHEN NOT t.da_tich_giao THEN ${conGiao} ELSE 0 END` : '0'} AS cho_tich,
             ${coTich ? `CASE WHEN t.da_tich_giao THEN ${conGiao} ELSE 0 END` : conGiao} AS cho_giao,
             t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat, t.sl_sua_huy, t.sl_oqc_dat, t.sl_da_giao,
             k.tg_kcs, ndk.ho_ten AS nguoi_kcs, ls.ma_lenh_san_xuat, cs.ma_chuyen, cs.ten_chuyen,
             info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai,
             info.kich_phim, info.don_gia, hg.han_giao_hang
        FROM tem t
        JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
        JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
        LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
        JOIN LATERAL (
          SELECT k.created_date AS tg_kcs, k.created_by FROM kcs k
           WHERE k.tem_id = COALESCE(t.tem_goc_id, t.id) AND ${qaRepo.notCancelledQc('k', 'kcs')}
           ORDER BY k.created_date DESC LIMIT 1
        ) k ON true
        LEFT JOIN nguoi_dung ndk ON ndk.id = k.created_by
        LEFT JOIN LATERAL (
          SELECT kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, ${cotDonGia}
          FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
          JOIN phan_in pin ON pin.id = dv.phan_in_id JOIN ma_hang mh ON mh.id = pin.ma_hang_id
          JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
          WHERE lsd.lenh_san_xuat_id = ls.id ORDER BY pin.ma_phan, dv.ma_dot_vai LIMIT 1
        ) info ON true
        LEFT JOIN LATERAL (
          SELECT min(dvh.han_giao_hang) AS han_giao_hang
          FROM lenh_sx_dot_vai lsh JOIN dot_vai_ve dvh ON dvh.id = lsh.dot_vai_ve_id
          WHERE lsh.lenh_san_xuat_id = ls.id
        ) hg ON true
       WHERE t.trang_thai <> 'HUY'
    ) x
    WHERE (x.cho_sua + x.cho_oqc + x.cho_tich + x.cho_giao) > 0
    ORDER BY x.tg_kcs, x.ma_tem
    LIMIT 3000`;
  const { rows } = await query(sql.replace(/\s+/g, ' '));
  return rows;
}

// ─── BÁO CÁO DOANH THU (16/12/2026, người dùng yêu cầu — trang *Giao hàng › Báo cáo doanh thu*) ───────────────────────────
// 1 dòng / PHẦN IN (khuôn "BÁO CÁO DOANH THU" ERP). `cheDo`:
//   · `CHUA_GIAO` = tem GN ĐÃ TÍCH còn giao (đúng tập *Danh sách tem giao*, KHÔNG áp Hiển thị theo PA in — đây là số tiền),
//                   SL = Σ còn giao (`sl_oqc_dat − sl_da_giao`), lọc NGÀY TÍCH (giờ VN; trống ⇒ mọi ngày).
//   · `DA_GIAO`   = dòng phiếu giao `DA_GIAO` (phiếu hủy không tính), SL = Σ `so_luong_giao`, lọc NGÀY GIAO của phiếu.
// Phần in của tem = phần in của lệnh (như `listTemGiao` — lệnh chỉ gộp đợt cùng phần in). Doanh thu = SL × `phan_in.don_gia`
//   (ERP `Dongia`, mig 113), làm tròn 2 số lẻ từng dòng (khuôn `planning.tongDoanhThuRelease`); chưa có giá ⇒ NULL.
async function baoCaoDoanhThu({ cheDo = 'CHUA_GIAO', tuNgay = '', denNgay = '' } = {}) {
  const daGiao = cheDo === 'DA_GIAO';
  const params = [];
  const conds = [];
  const ngayCot = daGiao ? 'gh.ngay_giao' : "(t.tg_tich_giao AT TIME ZONE 'Asia/Ho_Chi_Minh')::date";
  if (tuNgay) { params.push(tuNgay); conds.push(`${ngayCot} >= $${params.length}::date`); }
  if (denNgay) { params.push(denNgay); conds.push(`${ngayCot} <= $${params.length}::date`); }
  const phanInLenh = `JOIN LATERAL (SELECT pin.id AS phan_in_id FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
      JOIN phan_in pin ON pin.id = dv.phan_in_id WHERE lsd.lenh_san_xuat_id = ps.lenh_san_xuat_id ORDER BY pin.ma_phan, dv.ma_dot_vai LIMIT 1) info ON true`;
  let nguon;
  if (daGiao) {
    nguon = `SELECT info.phan_in_id, gt.so_luong_giao AS sl, t.id AS tem_id, gh.id AS phieu_id
      FROM giao_hang_tem gt JOIN giao_hang gh ON gh.id = gt.giao_hang_id AND gh.trang_thai = 'DA_GIAO'
      JOIN tem t ON t.id = gt.tem_id JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id ${phanInLenh}
      ${conds.length ? `WHERE ${conds.join(' AND ')}` : ''}`;
  } else {
    if (!(await coCotTichGiao())) return [];
    nguon = `SELECT info.phan_in_id, (t.sl_oqc_dat - t.sl_da_giao) AS sl, t.id AS tem_id, NULL::uuid AS phieu_id
      FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id ${phanInLenh}
      WHERE ${["t.trang_thai <> 'HUY'", 't.da_tich_giao', '(t.sl_oqc_dat - t.sl_da_giao) > 0', ...conds].join(' AND ')}`;
  }
  const cotDonGia = (await coCotGia()) ? 'pin.don_gia' : 'NULL::numeric AS don_gia';
  const sql = `
    WITH x AS (${nguon}),
    g AS (SELECT phan_in_id, sum(sl)::int AS so_luong, count(DISTINCT tem_id)::int AS so_tem, count(DISTINCT phieu_id)::int AS so_phieu
            FROM x GROUP BY phan_in_id)
    SELECT g.phan_in_id, g.so_luong, g.so_tem, g.so_phieu,
           kh.ma_khach_hang, kh.ten_khach_hang, dh.ma_don_hang, dh.so_po, dh.ddh_id, mh.ma_hang,
           pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.mau_in, pin.tinh_chat_in, pin.do_in,
           pin.ddh_sub_id, pin.so_luong_don_hang, ${cotDonGia}
      FROM g JOIN phan_in pin ON pin.id = g.phan_in_id JOIN ma_hang mh ON mh.id = pin.ma_hang_id
      JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE g.so_luong > 0
     ORDER BY kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, pin.ma_phan`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), params);
  return rows;
}

// IDMES JQ0 (tích tem giao) đã gửi THÀNH CÔNG của các tem, chỉ lượt gửi SAU mốc tích hiện tại ⇒ { 'temId|Maquet': idMes }.
//   Cột "Soct" của modal *Danh sách tem chưa giao*.
async function idMesTichGiao(temIds) {
  const ids = [...new Set((temIds || []).map(String))];
  if (!ids.length) return {};
  const { rows } = await query(
    `SELECT DISTINCT ON (a.id_ban_ghi, a.gia_tri_moi->'gui'->>'Maquet') a.id_ban_ghi AS tem_id,
            a.gia_tri_moi->'gui'->>'Maquet' AS maquet, COALESCE(a.gia_tri_moi->'gui'->>'IDMes', a.gia_tri_moi->>'id_mes') AS id_mes
       FROM tem t JOIN audit_log a ON a.ten_bang = 'tem' AND a.id_ban_ghi = t.id::text
      WHERE t.id = ANY($1::uuid[]) AND a.hanh_dong = 'ERP_GUI_TICH_GIAO'
        AND t.tg_tich_giao IS NOT NULL AND a.thoi_gian >= t.tg_tich_giao
      ORDER BY a.id_ban_ghi, a.gia_tri_moi->'gui'->>'Maquet', a.thoi_gian DESC`.replace(/\s+/g, ' '), [ids]);
  const out = {};
  rows.forEach((r) => { if (r.maquet) out[`${r.tem_id}|${r.maquet}`] = r.id_mes; });
  return out;
}

// 2 lối vào của CÙNG câu trên — xem ghi chú `cheDo` ở `listTemGiao`.
const listTemSanSang = (q = {}) => listTemGiao({ ...q, cheDo: 'SAN_SANG' });
const listTemChoTich = (q = {}) => listTemGiao({ ...q, cheDo: 'CHO_TICH' });

// ─── TÍCH / BỎ TÍCH (mig 092) ────────────────────────────────────────────────────────────────
// Trả DANH SÁCH id THẬT SỰ đổi ⇒ service biết bấm 2 lần thì lần sau không ghi audit rỗng.
// ⚠ Guard nằm NGAY TRONG câu UPDATE (không đọc-rồi-ghi): 2 người cùng tích 1 tem thì người sau
//   `RETURNING` rỗng chứ không ghi đè mốc của người trước.
async function tichTem(client, temIds, actorId) {
  const { rows } = await client.query(
    `UPDATE tem SET da_tich_giao = true, tg_tich_giao = CURRENT_TIMESTAMP, nguoi_tich_giao_id = $2,
        updated_by = $2, updated_date = CURRENT_TIMESTAMP
      WHERE id = ANY($1::uuid[]) AND NOT da_tich_giao AND trang_thai <> 'HUY'
        AND (sl_oqc_dat - sl_da_giao) > 0
      RETURNING id, ma_tem`,
    [temIds, actorId]
  );
  return rows;
}

// MỞ LẠI TÍCH ĐÃ BỎ (24/12/2026 — `phaninadmin/moLaiLuong`): trả NGƯỜI TÍCH + GIỜ TÍCH của lượt tích trước lần bỏ gần nhất (đọc từ
//   vết TICH_GIAO / MO_LAI_TICH_GIAO), không tính là lượt tích mới ⇒ báo cáo theo ngày tích không đổi.
async function moLaiTichTx(client, temId, actorId) {
  const { rows: ev } = await client.query(
    `SELECT hanh_dong, thoi_gian, nguoi_thuc_hien_id, gia_tri_moi FROM audit_log WHERE ten_bang = 'tem' AND id_ban_ghi = $1
        AND hanh_dong IN ('TICH_GIAO', 'BO_TICH_GIAO', 'MO_LAI_TICH_GIAO') ORDER BY thoi_gian DESC LIMIT 2`.replace(/\s+/g, ' '), [String(temId)]);
  if (!ev[0] || ev[0].hanh_dong !== 'BO_TICH_GIAO') return null;
  const t = ev[1] || null;
  const cu = t && t.hanh_dong === 'MO_LAI_TICH_GIAO' ? (t.gia_tri_moi || {}) : null;
  const tg = cu ? cu.tg_tich : t && t.thoi_gian;
  const nguoi = cu ? cu.nguoi_tich_id : t && t.nguoi_thuc_hien_id;
  const { rows } = await client.query(
    `UPDATE tem SET da_tich_giao = true, tg_tich_giao = COALESCE($2::timestamptz, CURRENT_TIMESTAMP), nguoi_tich_giao_id = COALESCE($3::uuid, $4::uuid),
        updated_by = $4::uuid, updated_date = CURRENT_TIMESTAMP
      WHERE id = $1 AND NOT da_tich_giao AND trang_thai <> 'HUY' AND (sl_oqc_dat - sl_da_giao) > 0
      RETURNING id, ma_tem, tg_tich_giao, nguoi_tich_giao_id`.replace(/\s+/g, ' '), [temId, tg || null, nguoi || null, actorId]);
  return rows[0] || null;
}
async function ghiMoLaiTichTx(client, t, lyDo, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem', $1, 'MO_LAI_TICH_GIAO', $2::jsonb, $3, clock_timestamp(), $3)`.replace(/\s+/g, ' '),
    [String(t.id), JSON.stringify({ ma_tem: t.ma_tem, tg_tich: t.tg_tich_giao, nguoi_tich_id: t.nguoi_tich_giao_id, ly_do: lyDo }), actorId]);
}

// MỞ LẠI PHIẾU GIAO ĐÃ HỦY (24/12/2026): trạng thái trước lúc hủy (vết HUY_PHIEU_GIAO) + ghi vết.
async function trangThaiTruocHuyPhieu(giaoHangId) {
  const { rows } = await query(
    `SELECT gia_tri_moi->>'trang_thai_cu' AS tt FROM audit_log WHERE ten_bang = 'giao_hang' AND id_ban_ghi = $1 AND hanh_dong = 'HUY_PHIEU_GIAO'
      ORDER BY thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '), [String(giaoHangId)]);
  return rows[0] ? rows[0].tt : null;
}
async function moLaiPhieuGiaoTx(client, giaoHangId, trangThai, giaTri, actorId) {
  await client.query('UPDATE giao_hang SET trang_thai = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1', [giaoHangId, trangThai, actorId]);
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('giao_hang', $1, 'MO_LAI_PHIEU_GIAO', $2::jsonb, $3, clock_timestamp(), $3)`.replace(/\s+/g, ' '),
    [String(giaoHangId), JSON.stringify(giaTri), actorId]);
}
// Tem CHƯA tích / đã HỦY trong 1 phiếu (sau `khoaPhieuGiaoTx`) — phiếu mở lại phải đủ tem đang tích.
async function temChuaTichCuaPhieuTx(client, giaoHangId) {
  const { rows } = await client.query(
    `SELECT DISTINCT t.ma_tem FROM giao_hang_tem g JOIN tem t ON t.id = g.tem_id
      WHERE g.giao_hang_id = $1 AND (t.trang_thai = 'HUY' OR NOT COALESCE(t.da_tich_giao, false))`.replace(/\s+/g, ' '), [giaoHangId]);
  return rows.map((r) => r.ma_tem);
}

// ⚠⚠ CHẶN BỎ TÍCH KHI TEM ĐÃ VÀO PHIẾU GIAO: bỏ tích lúc đó chỉ làm tem biến mất khỏi màn Giao
//   trong khi phiếu vẫn còn dòng của nó ⇒ kho không hiểu vì sao. Muốn gỡ thì xử ở phiếu giao.
// ⚠ PHIẾU ĐÃ HỦY thì KHÔNG tính (`gh.trang_thai <> 'HUY'`): hủy phiếu là trả tem về màn Giao, giữ
//   nguyên chặn ở đây thì tem vĩnh viễn không bỏ tích được vì một tờ phiếu không còn hiệu lực.
// `tg_tich_cu` = mốc tích TRƯỚC khi bỏ (đọc trong cùng câu, khóa dòng) ⇒ báo ERP hủy đúng IDMES JQ0 của lượt tích đó.
async function boTichTem(client, temIds, actorId) {
  const { rows } = await client.query(
    `WITH cu AS (SELECT id, tg_tich_giao FROM tem WHERE id = ANY($1::uuid[]) FOR UPDATE)
     UPDATE tem SET da_tich_giao = false, tg_tich_giao = NULL, nguoi_tich_giao_id = NULL,
        updated_by = $2, updated_date = CURRENT_TIMESTAMP
       FROM cu
      WHERE tem.id = cu.id AND tem.da_tich_giao
        AND NOT EXISTS (SELECT 1 FROM giao_hang_tem gt JOIN giao_hang gh ON gh.id = gt.giao_hang_id
                         WHERE gt.tem_id = tem.id AND COALESCE(gh.trang_thai,'') <> 'HUY')
      RETURNING tem.id, tem.ma_tem, cu.tg_tich_giao AS tg_tich_cu`,
    [temIds, actorId]
  );
  return rows;
}

// Tem nào trong danh sách đang nằm trong phiếu giao CÒN HIỆU LỰC ⇒ service báo rõ lý do thay vì im
// lặng bỏ qua. (Phiếu đã hủy không tính — xem ghi chú ở `boTichTem`.)
async function temDaVaoPhieu(temIds) {
  const { rows } = await query(
    `SELECT DISTINCT t.id, t.ma_tem, string_agg(DISTINCT gh.ma_phieu_giao, ', ') AS phieu
       FROM tem t JOIN giao_hang_tem gt ON gt.tem_id = t.id
       JOIN giao_hang gh ON gh.id = gt.giao_hang_id
      WHERE t.id = ANY($1::uuid[]) AND COALESCE(gh.trang_thai,'') <> 'HUY'
      GROUP BY t.id, t.ma_tem`,
    [temIds]
  );
  return rows;
}

// Ghi vết tích/bỏ tích — 1 dòng `audit_log` cho MỖI tem (`id_ban_ghi = tem.id`) để tra ngược từ tem
// ra được ai tích. ⚠ Đây cũng là chỗ DUY NHẤT còn dấu vết sau khi rollback mig 092 (3 cột bị gỡ).
async function ghiAuditTich(hanhDong, tems, actorId) {
  if (!tems.length) return;
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     SELECT 'tem', x.id, $2, jsonb_build_object('ma_tem', x.ma_tem), $3, CURRENT_TIMESTAMP, $3
       FROM jsonb_to_recordset($1::jsonb) AS x(id text, ma_tem text)`,
    [JSON.stringify(tems.map((t) => ({ id: String(t.id), ma_tem: t.ma_tem }))), hanhDong, actorId]
  );
}

// TRA CỨU 1 MÃ QUÉT — nói rõ VÌ SAO không thấy thay vì để người quét đoán (khuôn `traCuuMaQuet`
// của READY, §6). Nhận mọi nhãn công đoạn: `timTem` bỏ 2 số đầu rồi khớp 10 số cuối.
async function traCuuTemTich(code) {
  const coCot = await coCotTichGiao();
  const { rows } = await query(
    `SELECT t.id, t.ma_tem, t.trang_thai, t.sl_oqc_dat, t.sl_da_giao,
            (t.sl_oqc_dat - t.sl_da_giao) AS con_giao,
            ${coCot ? 't.da_tich_giao, t.tg_tich_giao, ndt.ho_ten AS nguoi_tich_giao' : 'false AS da_tich_giao, NULL::timestamptz AS tg_tich_giao, NULL::text AS nguoi_tich_giao'}
       FROM tem t
       ${coCot ? 'LEFT JOIN nguoi_dung ndt ON ndt.id = t.nguoi_tich_giao_id' : ''}
      WHERE t.ma_tem ~* $1 ORDER BY t.created_date DESC LIMIT 1`.replace(/\s+/g, ' '),
    [mauTim(timTem(code))]
  );
  return rows[0] || null;
}

// Đơn hàng của các tem (qua MỌI đợt của lệnh — lệnh gộp có thể trải nhiều đơn). Trả kèm mã đơn · khách · số tem:
//   chặn phiếu ≥ 2 khách + lấy đơn hiển thị (`delivery.service chanNhieuKhach / donHienThi`). `client` (tùy chọn) = đọc trong transaction.
async function donHangCuaTems(temIds, client = null) {
  const { rows } = await (client ? client.query.bind(client) : query)(
    `SELECT dh.id, dh.ma_don_hang, dh.khach_hang_id, kh.ten_khach_hang, count(DISTINCT t.id)::int AS so_tem, array_agg(DISTINCT t.id) AS tem_ids
     FROM tem t
     JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
     JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
     JOIN phan_in pin ON pin.id = dv.phan_in_id
     JOIN ma_hang mh ON mh.id = pin.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE t.id = ANY($1::uuid[])
     GROUP BY dh.id, dh.ma_don_hang, dh.khach_hang_id, kh.ten_khach_hang
     ORDER BY so_tem DESC, dh.ma_don_hang`.replace(/\s+/g, ' '),
    [temIds]
  );
  return rows;
}

// ĐƠN HIỂN THỊ của 1 phiếu giao (alias `gh`): `don_hang_id` đã lưu; phiếu chưa gán đơn (phiếu cũ gom tem nhiều đơn,
//   lập trước khi có bước chọn) ⇒ TỰ LẤY ĐƠN ĐẦU TIÊN theo đúng thứ tự `donHangCuaTems` (nhiều tem nhất → mã đơn).
//   ⚠ COALESCE chỉ chạy câu con khi `don_hang_id` NULL ⇒ phiếu thường không tốn thêm gì.
//   Mọi câu đọc khách · đơn của phiếu đi qua đây (danh sách · lịch sử · đã hoàn thành · hủy · in phiếu · báo cáo).
const DON_PHIEU_SQL = (gh = 'gh') => `COALESCE(${gh}.don_hang_id, (SELECT mh_d.don_hang_id
    FROM giao_hang_tem gt_d JOIN tem t_d ON t_d.id = gt_d.tem_id
    JOIN phieu_san_xuat ps_d ON ps_d.id = t_d.phieu_san_xuat_id
    JOIN lenh_sx_dot_vai lsd_d ON lsd_d.lenh_san_xuat_id = ps_d.lenh_san_xuat_id
    JOIN dot_vai_ve dv_d ON dv_d.id = lsd_d.dot_vai_ve_id
    JOIN phan_in pin_d ON pin_d.id = dv_d.phan_in_id
    JOIN ma_hang mh_d ON mh_d.id = pin_d.ma_hang_id
    JOIN don_hang dh_d ON dh_d.id = mh_d.don_hang_id
   WHERE gt_d.giao_hang_id = ${gh}.id
   GROUP BY mh_d.don_hang_id, dh_d.ma_don_hang
   ORDER BY count(DISTINCT t_d.id) DESC, dh_d.ma_don_hang LIMIT 1))`;

// `client` (tùy chọn) = cấp số TRONG transaction lập phiếu, sau khi giữ khóa — 2 người lập phiếu cùng lúc không
//   lấy trùng số (21/10/2026: người sau từng bị 409 "trùng khóa").
async function nextMaPhieuGiao(client = null) {
  // Chỉ đếm mã dự phòng `PG<số>` — bản cũ gom chữ số cả mã ERP `SQ026LA-009650` (xem `utils/maKeTiep.js`).
  const sql = require('../../utils/maKeTiep').maKeTiepSql('giao_hang', 'ma_phieu_giao', 'PG', 4);
  if (client) await client.query("SELECT pg_advisory_xact_lock(hashtext('giao_hang.ma_phieu_giao'))");
  const { rows } = await (client || { query }).query(sql);
  return rows[0].ma;
}

// Mã ERP cấp có thể trùng phiếu đã có (ERP restart / đếm lại) — `ma_phieu_giao` là UNIQUE nên phải
// biết TRƯỚC transaction, không thì INSERT nổ giữa chừng.
// Đổi mã phiếu MES tự sinh (PG0001…) sang ID do ERP cấp khi bấm "Gửi lại ERP" (26/09/2026). Ghi audit
//   giữ mã CŨ — phiếu giấy đã in mang mã cũ vẫn tra ngược được.
async function doiMaPhieuGiao(id, maCu, maMoi, actorId) {
  await query('UPDATE giao_hang SET ma_phieu_giao = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1',
    [id, maMoi, actorId]);
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('giao_hang', $1, 'DOI_MA_PHIEU_GIAO_ERP', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`,
    [String(id), JSON.stringify({ ma_phieu_giao: maCu }), JSON.stringify({ ma_phieu_giao: maMoi }), actorId]);
}

async function maPhieuGiaoDaDung(ma) {
  const { rows } = await query('SELECT 1 FROM giao_hang WHERE ma_phieu_giao = $1 LIMIT 1', [ma]);
  return rows.length > 0;
}

// ⚠⚠ DÒ CỘT `giao_hang_tai` TRƯỚC rồi mới dựng câu INSERT (khuôn `temCoCot` mig 066) — cột thêm ở
//   mig 099, SAU khi bảng đã lên production. TUYỆT ĐỐI KHÔNG try/catch quanh INSERT: hàm này chạy
//   TRONG transaction, lỗi `42703` làm ABORT cả transaction ⇒ câu "thử lại" chết tiếp với `25P02`
//   và người dùng mất luôn phiếu giao đang lập.
async function createGiaoHang(client, { maPhieu, donHangId, ngayGiao, ghiChu, giaoHangTai }, actorId) {
  const co = await coCotGiaoHangTai();
  // Dựng cột + tham số SONG SONG để số thứ tự `$n` không lệch giữa 2 nhánh.
  const cot = ['ma_phieu_giao', 'don_hang_id', 'ngay_giao', 'ghi_chu', ...(co ? ['giao_hang_tai'] : []), 'created_by'];
  const val = [maPhieu, donHangId, ngayGiao || null, ghiChu || null, ...(co ? [giaoHangTai || null] : []), actorId];
  const holder = cot.map((_, i) => `$${i + 1}`).join(', ');
  const { rows } = await client.query(
    `INSERT INTO giao_hang (${cot.join(', ')}, trang_thai) VALUES (${holder}, 'TAO') RETURNING id`.replace(/\s+/g, ' '),
    val
  );
  return rows[0].id;
}

// Dò 1 lần, CHỈ cache khi ĐÃ CÓ cột ⇒ chạy migration xong nhận ngay, không phải restart BE.
let _coGiaoHangTai = null;
async function coCotGiaoHangTai() {
  if (_coGiaoHangTai) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_name = 'giao_hang' AND column_name = 'giao_hang_tai' LIMIT 1`.replace(/\s+/g, ' ')
  );
  _coGiaoHangTai = rows.length > 0;
  return _coGiaoHangTai;
}

// Sửa "Giao hàng tại" của phiếu ĐÃ LẬP (dùng khi IN LẠI — xem `delivery.service.datGiaoHangTai`).
// ⚠ Thiếu mig 099 ⇒ không có cột ⇒ trả `null`; service đổi thành 409 có thông điệp rõ thay vì ghi
//   lặng lẽ vào hư vô. Chuỗi rỗng ⇒ xóa trắng (NULL), đúng quy ước `khachhang.update`.
async function setGiaoHangTai(giaoHangId, giaoHangTai, actorId) {
  if (!(await coCotGiaoHangTai())) return null;
  const { rows } = await query(
    `UPDATE giao_hang SET giao_hang_tai = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP
      WHERE id = $1 RETURNING id, giao_hang_tai`.replace(/\s+/g, ' '),
    [giaoHangId, giaoHangTai === '' || giaoHangTai == null ? null : giaoHangTai, actorId || null]
  );
  return rows[0] || null;
}

// KLG hàng RCS (mig 102) — dò RIÊNG, chỉ cache khi ĐÃ có cột (chạy migration xong nhận ngay).
let _coKlg = false;
async function coCotKlg() {
  if (_coKlg) return true;
  const { rows } = await query(
    "SELECT 1 FROM information_schema.columns WHERE table_name='giao_hang_tem' AND column_name='klg' LIMIT 1");
  _coKlg = rows.length > 0;
  return _coKlg;
}

// Ghi KLG cho các dòng của phiếu. `dong` = [{ id (giao_hang_tem.id) | tem_id+nguon, klg }].
// ⚠ KLG rỗng / ≤ 0 / không phải số ⇒ NULL (xóa), không ghi số rác. Trả số dòng đã ghi (0 nếu thiếu cột).
// ⚠ Chỉ đụng dòng THUỘC ĐÚNG phiếu (`giao_hang_id = $1`) — id lạ gửi lên bị bỏ qua, không ghi nhầm phiếu khác.
async function setKlgDong(clientOrNull, giaoHangId, dong = [], actorId) {
  if (!(await coCotKlg())) return 0;
  const run = clientOrNull ? clientOrNull.query.bind(clientOrNull) : query;
  let n = 0;
  for (const d of dong) {
    const so = Number(String(d.klg ?? '').replace(',', '.'));
    const klg = Number.isFinite(so) && so > 0 ? so : null;
    const r = d.id
      ? await run(`UPDATE giao_hang_tem SET klg=$3, updated_by=$4, updated_date=CURRENT_TIMESTAMP
                    WHERE giao_hang_id=$1 AND id=$2`.replace(/\s+/g, ' '), [giaoHangId, d.id, klg, actorId || null])
      : await run(`UPDATE giao_hang_tem SET klg=$4, updated_by=$5, updated_date=CURRENT_TIMESTAMP
                    WHERE giao_hang_id=$1 AND tem_id=$2 AND nguon=$3`.replace(/\s+/g, ' '),
        [giaoHangId, d.tem_id, d.nguon === 'SUA' ? 'SUA' : 'KCS', klg, actorId || null]);
    n += r.rowCount || 0;
  }
  return n;
}

// Thêm tem vào phiếu giao TỪNG PHẦN, TÁCH THEO NGUỒN (KCS 15- / SỬA 17- — như OQC).
// so_luong bị chặn theo SL CÒN GIAO của ĐÚNG nguồn: KCS = (sl_oqc_dat−sl_oqc_dat_sua)−(sl_da_giao−sl_da_giao_sua);
// SỬA = sl_oqc_dat_sua−sl_da_giao_sua. 1 tem có thể vào phiếu 2 dòng (KCS + SỬA) — khớp unique
// constraint `uq_giao_hang_tem_nguon (giao_hang_id, tem_id, nguon)`.
async function addTem(client, giaoHangId, temId, soLuong, nguon, actorId) {
  const src = nguon === 'SUA' ? 'SUA' : 'KCS';
  await client.query(
    `INSERT INTO giao_hang_tem (giao_hang_id, tem_id, nguon, so_luong_giao, created_by)
     SELECT $1, $2, $5, LEAST(COALESCE($4, sc.src_con), sc.src_con), $3
     FROM (SELECT CASE WHEN $5='SUA'
                    THEN GREATEST(0, COALESCE(t.sl_oqc_dat_sua,0)-COALESCE(t.sl_da_giao_sua,0))
                    ELSE GREATEST(0, (COALESCE(t.sl_oqc_dat,0)-COALESCE(t.sl_oqc_dat_sua,0))-(COALESCE(t.sl_da_giao,0)-COALESCE(t.sl_da_giao_sua,0)))
                  END AS src_con
           FROM tem t WHERE t.id = $2) sc
     ON CONFLICT (giao_hang_id, tem_id, nguon) DO UPDATE SET so_luong_giao = EXCLUDED.so_luong_giao`,
    [giaoHangId, temId, actorId, soLuong ?? null, src]
  );
}

// Các cột "thêm về sau" mà ĐƯỜNG IN PHIẾU cần — mỗi cái thuộc một migration khác nhau nên phải dò
// ĐỘC LẬP (bài học mig 077 ↔ 079: gộp 1 cờ thì môi trường chạy lẻ 1 migration sẽ chết nhánh kia).
//   · `giao_hang.giao_hang_tai`   (mig 099)
//   · `khach_hang.dia_chi(_giao)` (mig 099)
//   · `don_hang.bo_phan_bh`       (mig 090)
//   · `khach_hang.ten_day_du`     (mig 101)
let _cotThem = null;
async function cotPhieuThem() {
  if (_cotThem && _cotThem.du) return _cotThem;      // chỉ cache khi ĐÃ đủ ⇒ chạy migration xong nhận ngay
  const { rows } = await query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE (table_name='giao_hang'  AND column_name='giao_hang_tai')
         OR (table_name='khach_hang' AND column_name IN ('dia_chi','dia_chi_giao','ten_day_du'))
         OR (table_name='don_hang'   AND column_name='bo_phan_bh')`.replace(/\s+/g, ' ')
  );
  const co = (t, c) => rows.some((r) => r.table_name === t && r.column_name === c);
  _cotThem = {
    giaoHangTai: co('giao_hang', 'giao_hang_tai'),
    diaChi: co('khach_hang', 'dia_chi') && co('khach_hang', 'dia_chi_giao'),
    boPhanBh: co('don_hang', 'bo_phan_bh'),
    tenDayDu: co('khach_hang', 'ten_day_du'),
  };
  _cotThem.du = _cotThem.giaoHangTai && _cotThem.diaChi && _cotThem.boPhanBh && _cotThem.tenDayDu;
  return _cotThem;
}

// Cột khách · đơn của ĐẦU phiếu (alias `dh` / `kh`) — chung cho phiếu đã lưu và bản xem trước lúc lập.
// ⚠ Cột thiếu ⇒ trả NULL có ĐÚNG TÊN thay vì bỏ hẳn: bộ render phiếu chỉ cần khóa tồn tại, ô in ra
//   để trống. Bỏ hẳn cột thì `renderMauPhieu` không tìm thấy khóa và người dùng tưởng mẫu hỏng.
async function cotDauPhieu() {
  const c = await cotPhieuThem();
  const colDc = c.diaChi ? 'kh.dia_chi, kh.dia_chi_giao'
    : "NULL::text AS dia_chi, NULL::text AS dia_chi_giao";
  const colBp = c.boPhanBh ? 'dh.bo_phan_bh' : "NULL::text AS bo_phan_bh";
  const colTen = c.tenDayDu ? 'kh.ten_day_du AS ten_day_du_khach' : "NULL::text AS ten_day_du_khach";
  return `${colDc}, ${colBp}, ${colTen}, dh.ma_don_hang, kh.ten_khach_hang`;
}

// Đầu phiếu theo 1 đơn — bản XEM TRƯỚC lúc lập phiếu (chưa có dòng `giao_hang`). Không có đơn ⇒ mọi ô rỗng.
async function dauPhieuTheoDon(donHangId) {
  const cot = await cotDauPhieu();
  const { rows } = await query(
    `SELECT ${cot} FROM (SELECT $1::uuid AS id) x LEFT JOIN don_hang dh ON dh.id = x.id LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id`,
    [donHangId || null]
  );
  return rows[0] || {};
}

async function getGiaoHang(giaoHangId) {
  const c = await cotPhieuThem();
  const colGht = c.giaoHangTai ? 'gh.giao_hang_tai' : "NULL::text AS giao_hang_tai";
  const { rows } = await query(
    `SELECT gh.id, gh.ma_phieu_giao, gh.ngay_giao, gh.trang_thai, gh.ghi_chu, gh.created_date,
            ${colGht}, ${await cotDauPhieu()},
            (SELECT count(*) FROM giao_hang_tem gt WHERE gt.giao_hang_id = gh.id)::int AS so_tem,
            (SELECT COALESCE(SUM(gt.so_luong_giao),0)::int FROM giao_hang_tem gt WHERE gt.giao_hang_id = gh.id) AS tong_sl,
            (SELECT nd.ho_ten FROM nguoi_dung nd WHERE nd.id = gh.created_by) AS nguoi_tao
     FROM giao_hang gh
     LEFT JOIN don_hang dh ON dh.id = ${DON_PHIEU_SQL()}
     LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE gh.id = $1`,
    [giaoHangId]
  );
  return rows[0] || null;
}

// Cột chung của MỌI danh sách phiếu giao (danh sách · lịch sử · đã hoàn thành · hủy phiếu) — khai 1
// chỗ để 4 màn không lệch nhau khi thêm cột.
const PHIEU_COT = `gh.id, gh.ma_phieu_giao, gh.ngay_giao, gh.trang_thai, gh.ghi_chu, gh.created_date,
    dh.ma_don_hang, kh.ten_khach_hang,
    (SELECT count(*) FROM giao_hang_tem gt WHERE gt.giao_hang_id = gh.id)::int AS so_tem,
    (SELECT COALESCE(SUM(gt.so_luong_giao),0)::int FROM giao_hang_tem gt WHERE gt.giao_hang_id = gh.id) AS tong_sl,
    ndt.ho_ten AS nguoi_tao, ndu.ho_ten AS nguoi_cap_nhat`;
const PHIEU_FROM = `FROM giao_hang gh
    LEFT JOIN don_hang dh ON dh.id = ${DON_PHIEU_SQL()}
    LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    LEFT JOIN nguoi_dung ndt ON ndt.id = gh.created_by
    LEFT JOIN nguoi_dung ndu ON ndu.id = gh.updated_by`;
// Ô tìm 1-ô: mã phiếu · khách · và code phần / mã hàng của bất kỳ tem nào trong phiếu.
const PHIEU_TIM = (n) => `(${n} = '' OR gh.ma_phieu_giao ~* ${n} OR kh.ten_khach_hang ~* ${n}
    OR dh.ma_don_hang ~* ${n}
    OR EXISTS (SELECT 1 FROM giao_hang_tem gt_s JOIN tem t_s ON t_s.id = gt_s.tem_id
               JOIN phieu_san_xuat ps_s ON ps_s.id = t_s.phieu_san_xuat_id
                WHERE gt_s.giao_hang_id = gh.id
                  AND (t_s.ma_tem ~* ${n} OR ${lenhPhanInMatch('ps_s.lenh_san_xuat_id', n)})))`;

// Danh sách phiếu giao. `trangThai`: '' = tất cả · 'TAO'/'DA_GIAO'/'HUY'.
// `ngayTu`/`ngayDen` lọc theo NGÀY LẬP phiếu (giờ VN). `nguoiTao` = id người lập (bộ lọc "Người lập", 15/12/2026).
async function listGiaoHang({ search = '', trangThai = '', ngayTu = '', ngayDen = '', nguoiTao = '' } = {}) {
  const p = [mauTim(search)];
  const dk = [PHIEU_TIM('$1')];
  if (trangThai) { p.push(trangThai); dk.push(`COALESCE(gh.trang_thai,'TAO') = $${p.length}`); }
  if (nguoiTao) { p.push(nguoiTao); dk.push(`gh.created_by = $${p.length}::uuid`); }
  const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
  if (ngayTu) { p.push(ngayTu); dk.push(`((gh.created_date ${VN})::date) >= $${p.length}::date`); }
  if (ngayDen) { p.push(ngayDen); dk.push(`((gh.created_date ${VN})::date) <= $${p.length}::date`); }
  const { rows } = await query(
    `SELECT ${PHIEU_COT} ${PHIEU_FROM} WHERE ${dk.join(' AND ')} ORDER BY gh.created_date DESC`
      .replace(/\s+/g, ' '),
    p
  );
  return rows;
}

// Những người ĐÃ TỪNG lập phiếu giao (ô chọn "Người lập" ở tab Phiếu giao) — kèm số phiếu, xếp theo tên.
async function nguoiLapPhieu() {
  const { rows } = await query(
    `SELECT nd.id::text AS id, nd.ho_ten, nd.ten_dang_nhap, count(*)::int AS so_phieu
       FROM giao_hang gh JOIN nguoi_dung nd ON nd.id = gh.created_by
      GROUP BY nd.id, nd.ho_ten, nd.ten_dang_nhap ORDER BY nd.ho_ten`.replace(/\s+/g, ' '));
  return rows;
}

// ─── SIDEBAR "LỊCH SỬ" + "ĐÃ HOÀN THÀNH" (khuôn chung của các màn xác nhận) ───────────────────
// Lịch sử = mọi lượt thao tác phiếu giao trong NGÀY, gộp 3 nguồn:
//   · TẠO phiếu     ← chính `giao_hang.created_date` (không có audit riêng cho bước tạo)
//   · XÁC NHẬN GIAO ← `audit_log` `XAC_NHAN_GIAO`
//   · HỦY PHIẾU     ← `audit_log` `HUY_PHIEU_GIAO`
// ⚠ `id_ban_ghi` của `audit_log` là VARCHAR ⇒ so `gh.id::text`.
// `lsIn` = ngày HOẶC { date, tim } (`utils/lichSuTim`): không ngày ⇒ tìm mọi ngày theo mã phiếu / mã tem / code phần
//   của tem trong phiếu. `ma_phan` (01/11/2026) = code phần các tem của phiếu ⇒ ô tìm sidebar khớp được code phần.
async function historyGiaoByDate(lsIn) {
  const ls = LS.chuan(lsIn);
  const khop = `gh.ma_phieu_giao ~* $1 OR gh.id IN (SELECT gk.giao_hang_id FROM giao_hang_tem gk JOIN tem t ON t.id = gk.tem_id WHERE ${LS.temKhop('t', '$1')})`;
  const maPhan = `(SELECT string_agg(DISTINCT mp.ma_phan, ', ') FROM giao_hang_tem gm JOIN tem t ON t.id = gm.tem_id CROSS JOIN LATERAL (SELECT ${LS.maPhanTemSql('t')} AS ma_phan) mp WHERE gm.giao_hang_id = gh.id)`;
  const sql =
    `SELECT * FROM (
       SELECT gh.id, gh.trang_thai AS trang_thai_phieu, gh.created_date AS tg, nd.ho_ten AS nguoi, 'Tạo phiếu giao' AS hanh_dong,
              gh.ma_phieu_giao AS doi_tuong,
              concat_ws(' · ', kh.ten_khach_hang, dh.ma_don_hang,
                (SELECT count(*)::text || ' tem' FROM giao_hang_tem gt WHERE gt.giao_hang_id = gh.id)) AS chi_tiet,
              ${maPhan} AS ma_phan
         FROM giao_hang gh
         LEFT JOIN don_hang dh ON dh.id = ${DON_PHIEU_SQL()}
         LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
         LEFT JOIN nguoi_dung nd ON nd.id = gh.created_by
        WHERE ${LS.ngayHoacTim(ls, 'gh.created_date', '$1', khop)}
       UNION ALL
       SELECT gh.id, gh.trang_thai, a.thoi_gian, nd.ho_ten,
              CASE a.hanh_dong WHEN 'XAC_NHAN_GIAO' THEN 'Xác nhận giao' ELSE 'Hủy phiếu giao' END,
              gh.ma_phieu_giao,
              COALESCE(a.gia_tri_moi->>'ly_do',
                       concat_ws(' · ', 'SL ' || COALESCE(a.gia_tri_moi->>'tong_sl',''),
                                 COALESCE(a.gia_tri_moi->>'so_tem','') || ' tem')),
              ${maPhan}
         FROM audit_log a
         JOIN giao_hang gh ON gh.id::text = a.id_ban_ghi
         LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
        WHERE a.ten_bang = 'giao_hang' AND a.hanh_dong IN ('XAC_NHAN_GIAO','HUY_PHIEU_GIAO')
          AND ${LS.ngayHoacTim(ls, 'a.thoi_gian', '$1', khop)}
     ) z ORDER BY z.tg DESC${LS.gioiHan(ls)}`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [LS.giaTri(ls)]);
  return rows;
}

// Đã hoàn thành = phiếu ĐÃ XÁC NHẬN GIAO trong ngày. 1 dòng = 1 PHIẾU (đơn vị điều hành của màn này).
// ⚠ Mốc `tg` ưu tiên audit `XAC_NHAN_GIAO`; phiếu cũ chưa có audit thì lùi về `updated_date`.
// ⚠ `ma` = mã phiếu (DonePanel dùng khóa `ma` làm cột mã + ô tìm kiếm).
// `dong` (14/10/2026, người dùng yêu cầu "thêm cột chi tiết màu vải, kích vải, kích phim…") = mỗi dòng của phiếu
//   (tem × nguồn): mã tem + nguồn (FE ghép nhãn 15/17) · SL giao · code phần · mã hàng · màu · kích vải/phim · tính chất
//   in · hạn giao — phần in quy về phần in ĐẦU của lệnh của tem (cùng khuôn `listTemGiao`). FE tách 1 dòng / tem.
async function doneGiaoByDate(date) {
  const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
  const sql =
    `SELECT gh.id, gh.ma_phieu_giao AS ma, gh.ma_phieu_giao, gh.ngay_giao, gh.ghi_chu,
            dh.ma_don_hang, kh.ten_khach_hang,
            (SELECT COALESCE(json_agg(json_build_object(
                      'ma_tem', t.ma_tem, 'la_tem_sua', ${laTemSuaSql('t')}, 'nguon', gt.nguon,
                      'so_luong_giao', gt.so_luong_giao, 'ma_phan', i.ma_phan, 'ma_hang', i.ma_hang,
                      'mau_vai', i.mau_vai, 'kich_vai', i.kich_vai, 'kich_phim', i.kich_phim,
                      'tinh_chat_in', i.tinh_chat_in, 'han_giao_hang', i.han_giao_hang, 'ma_lenh_san_xuat', i.ma_lenh_san_xuat,
                      'ma_chuyen', i.ma_chuyen, 'ten_chuyen', i.ten_chuyen,
                      'luong_sx', i.luong_sx, 'giai_doan', i.giai_doan)
                    ORDER BY i.ma_phan, t.ma_tem), '[]'::json)
               FROM giao_hang_tem gt
               JOIN tem t ON t.id = gt.tem_id
               LEFT JOIN LATERAL (
                 SELECT pin.ma_phan, mh.ma_hang, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in,
                        dv.han_giao_hang, ls.ma_lenh_san_xuat, cs.ma_chuyen, cs.ten_chuyen, pin.luong_sx, ls.giai_doan
                   FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
                   LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
                   JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
                   JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
                   JOIN phan_in pin ON pin.id = dv.phan_in_id
                   JOIN ma_hang mh ON mh.id = pin.ma_hang_id
                  WHERE ps.id = t.phieu_san_xuat_id ORDER BY pin.ma_phan, dv.ma_dot_vai LIMIT 1
               ) i ON true
              WHERE gt.giao_hang_id = gh.id) AS dong,
            (SELECT count(*) FROM giao_hang_tem gt WHERE gt.giao_hang_id = gh.id)::int AS so_tem,
            (SELECT COALESCE(SUM(gt.so_luong_giao),0)::int FROM giao_hang_tem gt WHERE gt.giao_hang_id = gh.id) AS so_luong,
            COALESCE(a.thoi_gian, gh.updated_date, gh.created_date) AS tg,
            COALESCE(nda.ho_ten, ndu.ho_ten) AS nguoi
       FROM giao_hang gh
       LEFT JOIN don_hang dh ON dh.id = ${DON_PHIEU_SQL()}
       LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
       LEFT JOIN nguoi_dung ndu ON ndu.id = gh.updated_by
       LEFT JOIN LATERAL (SELECT a2.thoi_gian, a2.nguoi_thuc_hien_id FROM audit_log a2
            WHERE a2.ten_bang = 'giao_hang' AND a2.id_ban_ghi = gh.id::text
              AND a2.hanh_dong = 'XAC_NHAN_GIAO' ORDER BY a2.thoi_gian DESC LIMIT 1) a ON true
       LEFT JOIN nguoi_dung nda ON nda.id = a.nguoi_thuc_hien_id
      WHERE gh.trang_thai = 'DA_GIAO'
        AND ((COALESCE(a.thoi_gian, gh.updated_date, gh.created_date) ${VN})::date) = $1::date
      ORDER BY tg DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [date]);
  return rows;
}

// ─── HỦY PHIẾU GIAO (tab ở *Hệ thống → Hủy lệnh xác nhận*) ────────────────────────────────────
// Phiếu hủy được = chưa bị hủy. Bao gồm cả phiếu ĐÃ GIAO — hủy nó là ĐẢO sổ cái, tem quay lại màn
// *Danh sách tem giao*.
async function listPhieuGiaoCancelable({ search = '' } = {}) {
  const { rows } = await query(
    `SELECT ${PHIEU_COT} ${PHIEU_FROM}
      WHERE COALESCE(gh.trang_thai,'TAO') <> 'HUY' AND ${PHIEU_TIM('$1')}
      ORDER BY gh.created_date DESC LIMIT 500`.replace(/\s+/g, ' '),
    [mauTim(search)]
  );
  return rows;
}

// Tem của phiếu mà sổ cái KHÔNG đủ để trừ ngược (đã bị đường khác trừ mất) — chặn TRƯỚC khi ghi,
// nếu không sổ cái sẽ âm/lệch mà không ai biết.
async function temThieuSoDeHuy(giaoHangId) {
  const { rows } = await query(
    `SELECT t.ma_tem, t.sl_da_giao, t.sl_da_giao_sua, gt.so_luong_giao, gt.nguon
       FROM giao_hang_tem gt JOIN tem t ON t.id = gt.tem_id
      WHERE gt.giao_hang_id = $1
        AND (COALESCE(t.sl_da_giao,0) < COALESCE(gt.so_luong_giao,0)
          OR (gt.nguon = 'SUA' AND COALESCE(t.sl_da_giao_sua,0) < COALESCE(gt.so_luong_giao,0)))`,
    [giaoHangId]
  );
  return rows;
}

// ĐẢO sổ cái đã giao của 1 phiếu + tính lại trạng thái dominant của từng tem.
// ⚠⚠ Gương ĐỐI XỨNG với `applyGiaoLedger` (cộng ↔ trừ) — sửa một bên thì soát lại bên kia, lệch là
//   sổ cái số lượng sai vĩnh viễn (DATABASE.md §11.4).
// ⚠ `GREATEST(0, …)` là lưới an toàn cuối, KHÔNG thay cho guard `temThieuSoDeHuy`: kẹp về 0 âm thầm
//   là giấu mất một sự cố dữ liệu.
async function revertGiaoLedger(client, giaoHangId, actorId) {
  const { rows } = await client.query(
    'SELECT tem_id, so_luong_giao, nguon FROM giao_hang_tem WHERE giao_hang_id=$1', [giaoHangId]
  );
  for (const r of rows) await truSoGiaoDong(client, r, actorId);
  return rows.map((r) => r.tem_id);
}

// Trừ ngược sổ cái của MỘT dòng phiếu `{tem_id, so_luong_giao, nguon}` + tính lại trạng thái tem.
// Dùng chung cho Hủy cả phiếu (`revertGiaoLedger`) và Bỏ 1 tem khỏi phiếu (`delivery.service boTemKhoiPhieu`).
async function truSoGiaoDong(client, r, actorId) {
  await client.query(
    `UPDATE tem SET sl_da_giao = GREATEST(0, COALESCE(sl_da_giao,0) - COALESCE($2,0)),
        sl_da_giao_sua = GREATEST(0, COALESCE(sl_da_giao_sua,0)
          - CASE WHEN $4='SUA' THEN COALESCE($2,0) ELSE 0 END),
        updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [r.tem_id, r.so_luong_giao, actorId, r.nguon]
  );
  await qaRepo.recomputeTemStageMany(client, [r.tem_id], actorId);
}

// ─── BỎ 1 TEM KHỎI PHIẾU GIAO (mig 143: GRANT DELETE giao_hang_tem) ───
// Đọc 1 dòng của phiếu kèm sổ cái tem — gọi SAU `khoaPhieuGiaoTx` (phiếu + tem đã khóa).
async function docDongPhieuTx(client, giaoHangId, dongId) {
  const { rows } = await client.query(
    `SELECT gt.id, gt.tem_id, gt.so_luong_giao, gt.nguon, t.ma_tem, t.sl_da_giao, t.sl_da_giao_sua
       FROM giao_hang_tem gt JOIN tem t ON t.id = gt.tem_id
      WHERE gt.id = $1 AND gt.giao_hang_id = $2`.replace(/\s+/g, ' '),
    [dongId, giaoHangId]
  );
  return rows[0] || null;
}

async function xoaDongPhieuTx(client, dongId) {
  await client.query('DELETE FROM giao_hang_tem WHERE id = $1', [dongId]);
}

const coQuyenXoaDongPhieu = async () => {
  const { rows } = await query("SELECT has_table_privilege(current_user, 'giao_hang_tem', 'DELETE') AS ok");
  return !!(rows[0] && rows[0].ok);
};

async function insertBoTemAudit(giaoHangId, gh, dong, lyDo, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('giao_hang', $1, 'BO_TEM_PHIEU_GIAO', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(giaoHangId), JSON.stringify({
      ma_phieu_giao: gh.ma_phieu_giao, trang_thai: gh.trang_thai, tem_id: dong.tem_id, ma_tem: dong.ma_tem,
      nguon: dong.nguon, so_luong_giao: Number(dong.so_luong_giao) || 0, ly_do: lyDo,
    }), actorId]
  );
}

async function markGiaoHuy(client, giaoHangId, actorId) {
  await client.query(
    `UPDATE giao_hang SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [giaoHangId, actorId]
  );
}

async function insertHuyPhieuAudit(giaoHangId, gh, lyDo, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('giao_hang', $1, 'HUY_PHIEU_GIAO', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(giaoHangId), JSON.stringify({
      ma_phieu_giao: gh.ma_phieu_giao, trang_thai_cu: gh.trang_thai,
      so_tem: gh.so_tem, tong_sl: gh.tong_sl, ly_do: lyDo,
    }), actorId]
  );
}

// Audit khi sửa "Giao hàng tại" lúc in lại (lưu CẢ giá trị cũ để truy được ai đổi, từ đâu sang đâu).
async function insertGiaoHangTaiAudit(giaoHangId, gh, moi, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('giao_hang', $1, 'SUA_GIAO_HANG_TAI', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(giaoHangId), JSON.stringify({
      ma_phieu_giao: gh.ma_phieu_giao,
      giao_hang_tai_cu: gh.giao_hang_tai || null,
      giao_hang_tai_moi: moi || null,
    }), actorId]
  );
}

// Dòng tem của 1 phiếu giao. Trả ĐỦ thông tin để IN PHIẾU (code phần · mã hàng · màu · kích) — bản
// cũ chỉ có mã tem + mã lệnh nên phiếu in ra không đọc được là hàng gì.
// ⚠ `tem` KHÔNG lưu phần in (giới hạn đã biết, DATABASE.md §4) ⇒ phải đi vòng qua LỆNH:
//   `phan_list` gộp MỌI code phần của lệnh (lệnh gom set có nhiều), còn mã hàng/màu/kích lấy dòng
//   ĐẠI DIỆN như `listTemSanSang`. Kiểu in GỘP nhóm theo chính `phan_list` nên vẫn nhất quán.
// ⚠ KHÔNG đặt comment `--` trong chuỗi SQL: nó bị `.replace(/\s+/g,' ')` gộp 1 dòng (§9).
// Dòng phiếu: `nguonDong` = bảng/tập con có cột `id, tem_id, so_luong_giao, nguon, ghi_chu` (+ `klg` khi `coKlg`),
//   alias `gt`. Chung cho phiếu đã lưu (`giao_hang_tem`) và bản xem trước lúc lập (`unnest` các tem đang chọn).
async function sqlDongPhieu(nguonDong, coKlg, where) {
  // Tên đầy đủ công ty (mig 101) ở MỨC DÒNG — phiếu có thể gom nhiều đơn/khách.
  const c = await cotPhieuThem();
  const colTen = c.tenDayDu ? 'kh.ten_day_du' : 'NULL::text';
  const colKlg = coKlg ? 'gt.klg' : 'NULL::numeric AS klg';
  return (
    // ⚠ `gt.ghi_chu` + SL OQC đạt phục vụ 2 cột tùy chọn của mẫu phiếu (xem `TRUONG_DONG_PHIEU`).
    //   Trả CẢ `sl_oqc_dat_sua` để FE lấy đúng số theo NGUỒN của dòng: nguồn SỬA thì SL đạt là
    //   `sl_oqc_dat_sua`, nguồn KCS là phần còn lại — lấy nhầm là in ra số lớn hơn thực tế.
    `SELECT gt.id, gt.tem_id, gt.so_luong_giao, gt.nguon, gt.ghi_chu, ${colKlg}, t.ma_tem, t.trang_thai, t.gc_mau_vai,
            COALESCE(t.sl_oqc_dat,0) AS sl_oqc_dat, COALESCE(t.sl_oqc_dat_sua,0) AS sl_oqc_dat_sua,
            ${laTemSuaSql('t')} AS la_tem_sua,
            ls.ma_lenh_san_xuat,
            (SELECT string_agg(DISTINCT pin.ma_phan, ', ')
               FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
               JOIN phan_in pin ON pin.id = dv.phan_in_id WHERE lsd.lenh_san_xuat_id = ls.id) AS phan_list,
            info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim,
            info.ten_khach_hang, info.ma_don_hang, info.ten_day_du_khach
     FROM ${nguonDong} gt
     JOIN tem t ON t.id = gt.tem_id
     LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN LATERAL (
       SELECT mh.ma_hang, pin.mau_vai, pin.kich_vai, pin.kich_phim, kh.ten_khach_hang, dh.ma_don_hang,
              ${colTen} AS ten_day_du_khach
       FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
       JOIN phan_in pin ON pin.id = dv.phan_in_id JOIN ma_hang mh ON mh.id = pin.ma_hang_id
       JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
       WHERE lsd.lenh_san_xuat_id = ls.id ORDER BY pin.ma_phan, dv.ma_dot_vai LIMIT 1
     ) info ON true
     ${where}
     ORDER BY t.ma_tem`).replace(/\s+/g, ' ');
}

async function getGiaoHangTems(giaoHangId) {
  const sql = await sqlDongPhieu('giao_hang_tem', await coCotKlg(), 'WHERE gt.giao_hang_id = $1');
  const { rows } = await query(sql, [giaoHangId]);
  return rows;
}

// IDMES đang dùng của phiếu giao = số của lần gửi ERP THÀNH CÔNG mới nhất; chưa lần nào thành công ⇒ số của lần gửi mới nhất
//   (lần timeout có thể ERP đã ghi). Chưa từng gửi ⇒ null. Chỉ tin `gui.IDMES` (trước 30/09/2026 `id_mes` là mã phiếu).
// ⚠ Số ĐÃ BÁO ERP HỦY không còn là số của phiếu (nút Gửi lại ERP hủy phiếu cũ rồi gửi bằng số mới — `lapLaiPhieuErp`).
async function idMesCuaPhieu(giaoHangId) {
  const con = (await lichSuGuiPhieu(giaoHangId)).filter((r) => !r.da_huy);
  const c = con.find((r) => r.da_ok) || con[0];
  return c ? c.idm : null;
}

// Mọi IDMES từng gửi của phiếu, mới nhất trước (có lần thành công thì xếp theo lần thành công):
//   { idm, da_ok, da_huy (báo ERP hủy thành công SAU lần gửi cuối), nguoi (người gửi của lần đầu) }.
async function lichSuGuiPhieu(giaoHangId) {
  const { rows } = await query(
    `SELECT g.idm, g.da_ok, g.nguoi, COALESCE(h.tg >= g.tg_cuoi, false) AS da_huy
       FROM (SELECT gia_tri_moi->'gui'->>'IDMES' AS idm, bool_or(hanh_dong = 'ERP_GUI_PHIEU_GIAO') AS da_ok, max(thoi_gian) AS tg_cuoi,
                    max(thoi_gian) FILTER (WHERE hanh_dong = 'ERP_GUI_PHIEU_GIAO') AS tg_ok,
                    (array_agg(gia_tri_moi->'gui'->>'user' ORDER BY thoi_gian))[1] AS nguoi
               FROM audit_log WHERE ten_bang = 'giao_hang' AND id_ban_ghi = $1 AND hanh_dong IN ('ERP_GUI_PHIEU_GIAO', 'ERP_GUI_PHIEU_GIAO_LOI')
                AND gia_tri_moi->'gui'->>'IDMES' ~ '^[0-9]{6,10}$' GROUP BY 1) g
       LEFT JOIN (SELECT gia_tri_moi->'gui'->>'IDMES' AS idm, max(thoi_gian) AS tg FROM audit_log
                   WHERE ten_bang = 'erp_api' AND id_ban_ghi = $1 AND hanh_dong = 'ERP_GUI_HUY_IDMES' GROUP BY 1) h ON h.idm = g.idm
      ORDER BY COALESCE(g.tg_ok, g.tg_cuoi) DESC`.replace(/\s+/g, ' '), [String(giaoHangId)]);
  return rows.map((r) => ({ ...r, idm: Number(r.idm) }));
}

// NHÀ GIA CÔNG của hàng trong phiếu (gửi ERP `@pNGC`, 23/12/2026): NGC của đợt vải gắn tem; tem không gắn đợt ⇒ các đợt của lệnh.
//   Nhà có nhiều hàng trong phiếu đứng trước (chuỗi gửi ERP chỉ 20 ký tự — `nhaGiaCong.chuoiNgc`).
async function dsNgcCuaPhieu(giaoHangId) {
  const { rows } = await query(`SELECT d.nha_gia_cong AS ngc, sum(gt.so_luong_giao) AS sl
    FROM giao_hang_tem gt JOIN tem t ON t.id = gt.tem_id JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    CROSS JOIN LATERAL (SELECT t.dot_vai_ve_id AS dot_id WHERE t.dot_vai_ve_id IS NOT NULL
      UNION SELECT l.dot_vai_ve_id FROM lenh_sx_dot_vai l WHERE t.dot_vai_ve_id IS NULL AND l.lenh_san_xuat_id = ps.lenh_san_xuat_id) x
    JOIN dot_vai_ve d ON d.id = x.dot_id
    WHERE gt.giao_hang_id = $1 AND COALESCE(btrim(d.nha_gia_cong), '') <> '' GROUP BY 1 ORDER BY 2 DESC, 1`.replace(/\s+/g, ' '), [giaoHangId]);
  return rows.map((r) => r.ngc);
}

// Dòng phiếu XEM TRƯỚC từ các tem đang chọn — `items` = [{ temId, nguon, soLuong, klg }], chưa ghi gì.
//   `id` = `<tem_id>-<nguon>` (đúng khóa dòng chọn ở FE ⇒ FE ghép KLG đang gõ vào đúng dòng).
async function dongXemTruoc(items) {
  if (!items.length) return [];
  const nguonDong = `(SELECT u.tem_id::text || '-' || u.nguon AS id, u.tem_id, u.so_luong_giao, u.nguon, NULL::text AS ghi_chu, u.klg
    FROM unnest($1::uuid[], $2::text[], $3::int[], $4::numeric[]) AS u(tem_id, nguon, so_luong_giao, klg))`;
  const sql = await sqlDongPhieu(nguonDong, true, '');
  const { rows } = await query(sql, [
    items.map((x) => x.temId), items.map((x) => x.nguon), items.map((x) => x.soLuong), items.map((x) => x.klg ?? null),
  ]);
  return rows;
}

// Xác nhận giao: đóng phiếu. (Sổ cái sl_da_giao + recompute trạng thái tem xử lý ở service theo từng tem.)
async function markGiaoDone(client, giaoHangId, actorId) {
  await client.query(
    `UPDATE giao_hang SET trang_thai='DA_GIAO', ngay_giao=COALESCE(ngay_giao, CURRENT_DATE),
       updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [giaoHangId, actorId]
  );
}

// Ghi audit_log khi xác nhận giao: ai giao, lúc nào, SL bao nhiêu (chi tiết từng tem).
async function insertGiaoAudit(giaoHangId, maPhieu, tems, actorId) {
  const tongSl = tems.reduce((s, t) => s + (Number(t.so_luong_giao) || 0), 0);
  const chiTiet = {
    ma_phieu_giao: maPhieu, so_tem: tems.length, tong_sl: tongSl,
    tems: tems.map((t) => ({ ma_tem: t.ma_tem, so_luong_giao: Number(t.so_luong_giao) || 0 })),
  };
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('giao_hang', $1, 'XAC_NHAN_GIAO', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(giaoHangId), JSON.stringify(chiTiet), actorId]
  );
}

// Cộng dồn đã giao cho tem + cập nhật trạng thái dominant (chỉ DA_GIAO khi đã giao đủ).
// ─── KHÓA CHỐNG 2 NGƯỜI BẤM CÙNG LÚC (21/10/2026) ───
// Khóa các tem (thứ tự id cố định ⇒ không deadlock) TRƯỚC khi tính "còn giao bao nhiêu" lúc lập phiếu.
async function khoaTemTx(client, temIds) {
  await client.query('SELECT id FROM tem WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [temIds]);
}
// Khóa phiếu + tem của phiếu, trả trạng thái phiếu và SL CÒN GIAO hiện tại của từng dòng (cùng công thức `addTem`).
async function khoaPhieuGiaoTx(client, giaoHangId) {
  const p = await client.query('SELECT trang_thai FROM giao_hang WHERE id = $1 FOR UPDATE', [giaoHangId]);
  if (!p.rows[0]) return null;
  const { rows } = await client.query(
    `SELECT g.tem_id, g.nguon, g.so_luong_giao, t.ma_tem,
            CASE WHEN g.nguon='SUA'
                 THEN GREATEST(0, COALESCE(t.sl_oqc_dat_sua,0)-COALESCE(t.sl_da_giao_sua,0))
                 ELSE GREATEST(0, (COALESCE(t.sl_oqc_dat,0)-COALESCE(t.sl_oqc_dat_sua,0))-(COALESCE(t.sl_da_giao,0)-COALESCE(t.sl_da_giao_sua,0)))
            END AS con
       FROM giao_hang_tem g JOIN tem t ON t.id = g.tem_id
      WHERE g.giao_hang_id = $1 ORDER BY g.tem_id FOR UPDATE OF t`.replace(/\s+/g, ' '),
    [giaoHangId]
  );
  return { trang_thai: p.rows[0].trang_thai, dong: rows };
}

async function applyGiaoLedger(client, giaoHangId, actorId) {
  const { rows } = await client.query('SELECT tem_id, so_luong_giao, nguon FROM giao_hang_tem WHERE giao_hang_id=$1', [giaoHangId]);
  for (const r of rows) await congSoGiaoDong(client, r, actorId);
  return rows.map((r) => r.tem_id);
}

// Cộng sổ cái đã giao của MỘT dòng phiếu `{tem_id, so_luong_giao, nguon}` + tính lại trạng thái tem.
// Gương của `truSoGiaoDong`. Dùng chung: chốt giao cả phiếu (`applyGiaoLedger`) · thêm tem vào phiếu đã giao (`themTemVaoPhieu`).
async function congSoGiaoDong(client, r, actorId) {
  await client.query(
    `UPDATE tem SET sl_da_giao = COALESCE(sl_da_giao,0) + COALESCE($2,0),
        sl_da_giao_sua = COALESCE(sl_da_giao_sua,0) + CASE WHEN $4='SUA' THEN COALESCE($2,0) ELSE 0 END,
        updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [r.tem_id, r.so_luong_giao, actorId, r.nguon]
  );
  // ⚠⚠ DÙNG CHUNG `recomputeTemStageMany` của quality.repository, KHÔNG chép lại biểu thức.
  //   Bản chép tay ở đây từng là BẢN SAO THỨ HAI của cùng một luật ⇒ mig 091 thêm `sl_sua_tach`
  //   vào nhánh `CHO_OQC` mà quên chỗ này là tem gốc kẹt trạng thái `CHO_OQC` sau khi giao xong.
  await qaRepo.recomputeTemStageMany(client, [r.tem_id], actorId);
}

// ─── THÊM TEM VÀO PHIẾU GIAO ĐÃ LẬP (15/12/2026) ───
// Sổ cái các tem định thêm — gọi SAU `khoaTemTx` (đã khóa). SL còn giao theo nguồn = cùng công thức `addTem`.
async function soCaiTemThemTx(client, temIds, coTich) {
  const { rows } = await client.query(
    `SELECT t.id AS tem_id, t.ma_tem, t.trang_thai, ${coTich ? 'COALESCE(t.da_tich_giao,false)' : 'true'} AS da_tich_giao,
            GREATEST(0, (COALESCE(t.sl_oqc_dat,0)-COALESCE(t.sl_oqc_dat_sua,0))-(COALESCE(t.sl_da_giao,0)-COALESCE(t.sl_da_giao_sua,0))) AS con_kcs,
            GREATEST(0, COALESCE(t.sl_oqc_dat_sua,0)-COALESCE(t.sl_da_giao_sua,0)) AS con_sua
       FROM tem t WHERE t.id = ANY($1::uuid[])`.replace(/\s+/g, ' '),
    [temIds]
  );
  return new Map(rows.map((r) => [String(r.tem_id), r]));
}

async function insertThemTemAudit(giaoHangId, gh, them, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('giao_hang', $1, 'THEM_TEM_PHIEU_GIAO', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(giaoHangId), JSON.stringify({
      ma_phieu_giao: gh.ma_phieu_giao, trang_thai: gh.trang_thai, so_tem: them.length,
      tong_sl: them.reduce((s, x) => s + (Number(x.so_luong_giao) || 0), 0), tems: them,
    }), actorId]
  );
}

module.exports = {
  listTemSanSang, listTemChoTich, listTonKcs, donHangCuaTems, nguoiLapPhieu, nextMaPhieuGiao, maPhieuGiaoDaDung, doiMaPhieuGiao, createGiaoHang, addTem,
  getGiaoHang, listGiaoHang, getGiaoHangTems, dsNgcCuaPhieu, idMesCuaPhieu, lichSuGuiPhieu, dauPhieuTheoDon, dongXemTruoc, markGiaoDone, applyGiaoLedger, insertGiaoAudit, khoaTemTx, khoaPhieuGiaoTx,
  coCotTichGiao, coCotGiaoHangTai, cotPhieuThem, setGiaoHangTai,
  tichTem, boTichTem, moLaiTichTx, ghiMoLaiTichTx, trangThaiTruocHuyPhieu, moLaiPhieuGiaoTx, temChuaTichCuaPhieuTx, temDaVaoPhieu, traCuuTemTich, ghiAuditTich, baoCaoDoanhThu, idMesTichGiao,
  historyGiaoByDate, doneGiaoByDate, DON_PHIEU_SQL,
  listPhieuGiaoCancelable, temThieuSoDeHuy, revertGiaoLedger, markGiaoHuy, insertHuyPhieuAudit,
  truSoGiaoDong, docDongPhieuTx, xoaDongPhieuTx, coQuyenXoaDongPhieu, insertBoTemAudit,
  congSoGiaoDong, soCaiTemThemTx, insertThemTemAudit,
  insertGiaoHangTaiAudit, coCotKlg, setKlgDong,
};
