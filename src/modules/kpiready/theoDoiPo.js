'use strict';

// ─── THEO DÕI PO — số liệu THÊM của bảng theo khuôn tờ xưởng (Thông tin PO · READY-RELEASE-TEST RUN · Sản xuất · KCS ·
//     Sửa · OQC · Giao · FINISH · DONE DELIVERY · CLOSE FINANCE · ORDER CLOSED · Ghi chú) ────────────────────────────
// Dòng gốc 1 / PHẦN IN do `utils/kpiReady.CAU_CHINH` trả; ở đây gắn thêm trường, KHÔNG đổi trường cũ (5 KPI + modal còn dùng).
//   · Vải nhận : Tổng = Σ đợt sống · BS = đợt loại `BO_SUNG` · SL = phần còn lại · NBS KH / CTY = `dot_vai_ve.sl_bo_sung_*`
//                (đợt bổ sung chưa khai do ai ⇒ chỉ nằm ở Tổng nhận BS).
//   · SL in    : BS.KH / BS.CTY = `tem.sl_bo_sung_khach/cty` · In BS = 2 phần đó cộng lại; tem CHƯA khai mà lệnh chỉ gồm đợt
//                bổ sung ⇒ cả tem là In BS (tem in trước khi có ô khai) · In SL = SL in − In BS.
//   · Vải hư / thiếu = sổ `vai_huy` (HUY / THIEU) · DM = "DM + TEST" nhập ở Danh sách release của Sản xuất.
//   · Vải dư   = vải nhận của đợt ĐÃ RELEASE − SL in − hư − thiếu − DM, kẹp ≥ 0 — chỉ khi phần in đã CHẠY HOÀN TẤT (đợt chưa
//                release / lệnh chưa chạy xong là vải CHƯA IN, không phải dư); phần in 2 công đoạn (1 lá vải in 2 lần) ⇒ null.
//   · KCS thiếu / dư = `tem.sl_chenh_lech` âm / dương.
//   · Vào kho  = SL qua OQC của tem đã tích giao (GN tích) = `docFinish.sl_dat`.
//   · FINISH   = luật 7 điều kiện (`docFinish`) · DONE = `danhGiaDone`. CLOSE FINANCE / ORDER CLOSED: MES chưa có nguồn.
// Câu SQL gửi 1 dòng, không `--` trong chuỗi.

const { query } = require('../../config/db');
const { PIN_SEL, LENH_PIN } = require('../../utils/kpiReady');
const { laHaiCongDoan, chuanLuong } = require('../../utils/luongSanXuat');
const { ghiChuThieu } = require('../../utils/dieuKienFinish');
const { docFinish } = require('../quality/finishPhanIn');
const { docGiao, danhGiaDone, ghiChuDone } = require('../delivery/doneDelivery');

const so = (v) => Number(v) || 0;

// Bổ sung / chênh lệch theo tem + vải hư, thiếu + DM — quy lệnh về phần in ĐẠI DIỆN như `CAU_CHINH` (cùng tổng SL in).
async function docSanXuat(donIds) {
  const sql = `WITH ${PIN_SEL}, ${LENH_PIN},
    lbs AS (SELECT l.lenh_san_xuat_id AS lenh_id FROM lenh_lq ll JOIN lenh_sx_dot_vai l ON l.lenh_san_xuat_id = ll.id
      JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id LEFT JOIN loai_dot_vai ld ON ld.id = dv.loai_dot_vai_id
      GROUP BY 1 HAVING bool_and(COALESCE(ld.ma_loai, '') = 'BO_SUNG')),
    tem_bs AS (SELECT lp.phan_in_id, lbs.lenh_id IS NOT NULL AS lenh_bs, t.so_luong, t.sl_chenh_lech,
        COALESCE((to_jsonb(t)->>'sl_bo_sung_khach')::int, 0) AS kh, COALESCE((to_jsonb(t)->>'sl_bo_sung_cty')::int, 0) AS cty
      FROM lenh_pin lp JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = lp.lenh_id AND ps.trang_thai <> 'HUY'
      JOIN tem t ON t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY' AND t.tem_goc_id IS NULL
      LEFT JOIN lbs ON lbs.lenh_id = lp.lenh_id),
    tm AS (SELECT t.phan_in_id, sum(t.kh)::int AS sl_in_bs_kh, sum(t.cty)::int AS sl_in_bs_cty,
        sum(CASE WHEN t.kh + t.cty > 0 THEN t.kh + t.cty WHEN t.lenh_bs THEN COALESCE(t.so_luong, 0) ELSE 0 END)::int AS sl_in_bs,
        COALESCE(sum(GREATEST(-COALESCE(t.sl_chenh_lech, 0), 0)), 0)::int AS sl_thieu,
        COALESCE(sum(GREATEST(COALESCE(t.sl_chenh_lech, 0), 0)), 0)::int AS sl_du
      FROM tem_bs t GROUP BY t.phan_in_id),
    vh AS (SELECT COALESCE(v.phan_in_id, lp.phan_in_id) AS phan_in_id,
        COALESCE(sum(v.so_luong) FILTER (WHERE COALESCE(v.loai, 'HUY') = 'HUY'), 0)::int AS vai_hu,
        COALESCE(sum(v.so_luong) FILTER (WHERE v.loai = 'THIEU'), 0)::int AS vai_thieu
      FROM vai_huy v LEFT JOIN phieu_san_xuat ps ON ps.id = v.phieu_san_xuat_id
      JOIN lenh_pin lp ON lp.lenh_id = COALESCE(v.lenh_san_xuat_id, ps.lenh_san_xuat_id)
      GROUP BY 1),
    khoa AS (SELECT DISTINCT l.lenh_san_xuat_id, dv.phan_in_id FROM lenh_lq ll
      JOIN lenh_sx_dot_vai l ON l.lenh_san_xuat_id = ll.id JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id),
    dm AS (SELECT k.phan_in_id, COALESCE(sum((x.gia_tri_moi->>'dm_test')::numeric), 0)::int AS dm
      FROM khoa k CROSS JOIN LATERAL (SELECT a.gia_tri_moi FROM audit_log a WHERE a.ten_bang = 'ds_release_sx'
          AND a.id_ban_ghi = k.lenh_san_xuat_id::text || '|' || k.phan_in_id::text ORDER BY a.thoi_gian DESC, a.id DESC LIMIT 1) x
      GROUP BY 1)
    SELECT p.id AS phan_in_id, pin.luong_sx, COALESCE(tm.sl_in_bs_kh, 0) AS sl_in_bs_kh, COALESCE(tm.sl_in_bs_cty, 0) AS sl_in_bs_cty,
      COALESCE(tm.sl_in_bs, 0) AS sl_in_bs,
      COALESCE(tm.sl_thieu, 0) AS sl_thieu, COALESCE(tm.sl_du, 0) AS sl_du, COALESCE(vh.vai_hu, 0) AS vai_hu,
      COALESCE(vh.vai_thieu, 0) AS vai_thieu, COALESCE(dm.dm, 0) AS dm
    FROM pin_sel p JOIN phan_in pin ON pin.id = p.id LEFT JOIN tm ON tm.phan_in_id = p.id
    LEFT JOIN vh ON vh.phan_in_id = p.id LEFT JOIN dm ON dm.phan_in_id = p.id`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [donIds]);
  return new Map(rows.map((r) => [r.phan_in_id, r]));
}

// 5 cột SL VẢI NHẬN của 1 đợt vải. Kiếng ủi: đợt 4I chỉ In kiếng không tính vải nhận (`tinh_slnv` — `luongSanXuat.dotTinhSlnvSql`).
function vaiNhanCuaDot(d) {
  const sl = d.tinh_slnv === false ? 0 : so(d.so_luong_vai_ve);
  const bs = d.ma_loai_dot === 'BO_SUNG';
  return {
    sl_nhan: sl, sl_nhan_sl: bs ? 0 : sl, sl_nhan_bs: bs ? sl : 0,
    nbs_kh: bs ? so(d.sl_bo_sung_khach) : 0, nbs_cty: bs ? so(d.sl_bo_sung_cty) : 0,
  };
}
const COT_VAI_NHAN = ['sl_nhan', 'sl_nhan_sl', 'sl_nhan_bs', 'nbs_kh', 'nbs_cty'];

// Vải dư của 1 phần in (luật ở đầu file) — dùng chung với Excel Danh sách finish (`finish/finishTheoDot.js`).
const tinhVaiDu = ({ haiCongDoan, chayXong, daRelease, slIn, hu, thieu, dm }) => (haiCongDoan ? null
  : (chayXong ? Math.max(0, so(daRelease) - so(slIn) - so(hu) - so(thieu) - so(dm)) : 0));

// Gắn mọi trường trên vào `rows` (đã có `dot_vai_list`). Sửa tại chỗ.
async function ganTheoDoiPo(rows) {
  if (!rows || !rows.length) return rows;
  const ids = rows.map((r) => r.phan_in_id);
  const [sx, fin, giao] = await Promise.all([
    docSanXuat([...new Set(rows.map((r) => r.don_hang_id))]),
    docFinish({ cheDo: 'IDS', ids }),
    docGiao(ids),
  ]);
  const finMap = new Map(fin.map((f) => [String(f.phan_in_id), f]));
  rows.forEach((r) => {
    r.dot_vai_list.forEach((d) => Object.assign(d, vaiNhanCuaDot(d)));
    COT_VAI_NHAN.forEach((k) => { r[k] = r.dot_vai_list.reduce((a, d) => a + d[k], 0); });

    const x = sx.get(r.phan_in_id) || {};
    ['sl_in_bs', 'sl_in_bs_kh', 'sl_in_bs_cty', 'sl_thieu', 'sl_du', 'vai_hu', 'vai_thieu', 'dm'].forEach((k) => { r[k] = so(x[k]); });
    r.sl_in_sl = Math.max(0, so(r.sl_in) - r.sl_in_bs);
    r.sl_kd = so(r.sl_sua) + so(r.sl_huy);

    const f = finMap.get(String(r.phan_in_id)) || null;
    const g = giao.get(String(r.phan_in_id)) || null;
    const d = f ? danhGiaDone(f, g) : null;
    r.chay_xong = !!(f && f.dk.CHAY);
    const daRelease = r.dot_vai_list.filter((z) => z.moc_release_1).reduce((a, z) => a + z.sl_nhan, 0);
    r.vai_du = tinhVaiDu({ haiCongDoan: laHaiCongDoan(chuanLuong(x.luong_sx)), chayXong: r.chay_xong, daRelease,
      slIn: r.sl_in, hu: r.vai_hu, thieu: r.vai_thieu, dm: r.dm });
    r.sl_vao_kho = f ? so(f.sl_dat) : 0;
    r.finish = !!(f && f.finish);
    r.ngay_finish = f ? f.ngay_finish : null;
    r.done = !!(d && d.done);
    r.ngay_done = d ? d.ngay_done : null;
    r.thieu_finish = f && !f.finish ? f.thieu : [];
    // Đã finish mà chưa DONE: còn thiếu gì (giao thiếu đã được TP Bán hàng xác nhận ⇒ không tính thiếu SL giao).
    r.thieu_done = f && f.finish && !d.done
      ? ['HET_GIAO', 'KY_NHAN', 'SL_GIAO'].filter((k) => !d.dk[k] && !(k === 'SL_GIAO' && g && g.xac_nhan_done)) : [];
    r.ghi_chu_po = !f ? '' : (!f.finish ? ghiChuThieu(f, f)
      : (d.done ? '' : ghiChuDone({ ...f, sl_giao: so(g && g.sl_giao), con_giao: so(g && g.con_giao),
        xac_nhan_done: (g && g.xac_nhan_done) || null, ky_nhan: (g && g.ky_nhan) || null, ...d })));
  });
  return rows;
}

module.exports = { ganTheoDoiPo, vaiNhanCuaDot, tinhVaiDu, COT_VAI_NHAN };
