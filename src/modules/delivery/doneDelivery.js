'use strict';

// ─── DONE DELIVERY THEO PHẦN IN (19/11/2026, người dùng chốt) ─────────────────────────────────────────────────────────
// "Ở giao hàng thêm modal DONE DELIVERY, nút DONE kế bên nút Nghẽn: phần in đã finish, tất cả SL đạt đã có phiếu giao;
//   SL giao < SLĐH thì phải hiện nút xác nhận … toggle chưa done giống bên finish."
// ⚠⚠ 10/12/2026 THEO QUY ĐỊNH CÔNG TY (bảng "DONE DELIVERY — Cơ chế · Luật", người dùng chốt): thêm KHÁCH KÝ NHẬN + TP Bán
//   hàng xác nhận khi giao thiếu (mig 141 quyền DONE_KY_NHAN / DONE_XAC_NHAN_THIEU / DONE_DIEU_PHOI).
// 1 phần in (code phần) DONE khi đủ:
//   · FINISH    — đã finish (7 điều kiện hoặc Chuyển finish — `modules/quality/finishPhanIn.docFinish`);
//   · HET_GIAO  — mọi SL đạt (qua OQC) đã nằm trên PHIẾU GIAO ĐÃ GIAO: Σ (sl_oqc_dat − sl_da_giao) của mọi tem = 0 và đã giao > 0
//                 (sổ cái `tem.sl_da_giao` chỉ cộng khi phiếu `DA_GIAO` — in phiếu = xác nhận giao);
//   · KY_NHAN   — KHÁCH ĐÃ KÝ NHẬN đủ phiếu giao: lần tích "ký nhận" còn hiệu lực PHỦ MỌI phiếu giao đã giao hiện có của phần in
//                 (ảnh chụp `phieu_ids` lúc tích) — giao thêm phiếu mới sau đó ⇒ phải tích ký nhận lại;
//   · SL_GIAO   — SL giao (Σ `sl_da_giao`) ≥ SLĐH, HOẶC TP Bán hàng đã "Xác nhận DONE" (giao thiếu, ghi chú bắt buộc).
//   Đủ 4 ⇒ DONE, ngày done = ngày của điều kiện ĐẠT SAU CÙNG (phiếu giao cuối / ngày ký nhận / ngày TP BH xác nhận).
//   "Chưa done" = đã FINISH + HET_GIAO mà thiếu KY_NHAN và/hoặc SL_GIAO ⇒ nút Ký nhận (tích nhiều, tra theo phiếu giao / đơn /
//   mã hàng / code phần) + nút TP BH "Xác nhận DONE" + điều phối Nguyên nhân · Owner · Hạn xử lý (`AUDIT_DIEU_PHOI_DONE`).
//   Xác nhận / ký nhận phiếu bị hủy sau đó (HET_GIAO hỏng) ⇒ hết done tới khi giao lại. Admin hủy được xác nhận TP BH; người có
//   quyền ký nhận hủy được ký nhận (lý do bắt buộc).
// Trạng thái tay ở `audit_log` `ten_bang='phan_in_done_delivery'`, `id_ban_ghi` = phần in — dòng MỚI NHẤT thắng theo từng cặp:
//   `XAC_NHAN_DONE` / `HUY_XAC_NHAN_DONE` · `KY_NHAN_KH` / `HUY_KY_NHAN_KH`. Không migration bảng.
// Tem quy về phần in như Danh sách finish (`PIN_CUA_TEM`). SQL gửi 1 dòng (IPS), không `--` trong chuỗi.

const { query, withTransaction } = require('../../config/db');
const AppError = require('../../utils/AppError');
const sockets = require('../../sockets');
const { nhoDoc } = require('../../utils/cacheDoc');
const { soNgay } = require('../../utils/danhSachFinish');
const { docFinish } = require('../quality/finishPhanIn');
const { PIN_CUA_TEM, LENH_DOT } = require('../quality/danhSachFinish');
const { lenhTinhGiaoSql } = require('../../utils/luongSanXuat');
const dieuPhoi = require('../finish/baoCaoTongFinish');
const { leadTime, hanMs, slaPhut } = require('../../utils/slaTheoGio');

const AUDIT_DONE = 'phan_in_done_delivery';
const AUDIT_DIEU_PHOI_DONE = 'done_dieu_phoi';
const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const NGAY_GIAO = `COALESCE(gh.ngay_giao, (gh.created_date ${VN})::date)`;
const NGAY = (x) => `to_char((${x} ${VN})::date, 'YYYY-MM-DD')`;

// Ứng viên theo khoảng ngày: phần in có phiếu giao ĐÃ GIAO mang ngày giao trong khoảng (+ chế độ DONE: phần in được xác nhận
//   DONE trong khoảng). Phiếu `HT-…` (script dọn tồn — hệ thống tự chạy đến giao) chỉ vào khi `gomHeThong` (như Danh sách finish).
async function ungVien(tuNgay, denNgay, cheDo, gomHeThong) {
  const theoPhieu = `SELECT DISTINCT ${PIN_CUA_TEM} AS phan_in_id FROM giao_hang gh
      JOIN giao_hang_tem gt ON gt.giao_hang_id = gh.id JOIN tem t ON t.id = gt.tem_id
      JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     WHERE gh.trang_thai = 'DA_GIAO' AND ${NGAY_GIAO} BETWEEN $1::date AND $2::date
       AND ($3::boolean OR gh.ma_phieu_giao NOT LIKE 'HT-%')`;
  // Ngày done có thể = ngày TP BH xác nhận hoặc ngày ký nhận ⇒ chế độ DONE gom cả 2 loại vết trong khoảng.
  const theoXacNhan = `SELECT a.id_ban_ghi::uuid FROM audit_log a WHERE a.ten_bang = '${AUDIT_DONE}' AND a.hanh_dong IN ('XAC_NHAN_DONE', 'KY_NHAN_KH')
       AND a.thoi_gian >= (($1::date)::timestamp ${VN}) AND a.thoi_gian < (($2::date + 1)::timestamp ${VN})`;
  const sql = cheDo === 'CHUA' ? theoPhieu : `${theoPhieu} UNION ${theoXacNhan}`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [tuNgay, denNgay, !!gomHeThong]);
  return rows.map((r) => r.phan_in_id).filter(Boolean);
}

// Số giao theo phần in + xác nhận tay mới nhất. Phần in 2 công đoạn chỉ tính tem công đoạn đi giao (`lenhTinhGiaoSql`, 16/12/2026).
//   `db` = client trong transaction (kiểm lại trước khi ghi) hoặc pool.
async function docGiao(ids, db = { query }) {
  if (!ids.length) return new Map();
  const sql = `WITH ung AS MATERIALIZED (SELECT DISTINCT u FROM unnest($1::uuid[]) u),
    lenh AS MATERIALIZED (SELECT DISTINCT ls.id FROM ung JOIN dot_vai_ve dv ON dv.phan_in_id = ung.u
        JOIN lenh_sx_dot_vai l ON l.dot_vai_ve_id = dv.id JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'),
    ta AS MATERIALIZED (
      SELECT z.* FROM (SELECT t.id, t.sl_oqc_dat, t.sl_da_giao, ${PIN_CUA_TEM} AS phan_in_id, ${lenhTinhGiaoSql('ls', PIN_CUA_TEM)} AS tinh_giao
          FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
         WHERE t.trang_thai <> 'HUY' AND ${LENH_DOT} IN (SELECT id FROM lenh) OFFSET 0) z
       WHERE z.phan_in_id IN (SELECT u FROM ung) AND z.tinh_giao),
    ag AS (SELECT phan_in_id, sum(COALESCE(sl_oqc_dat, 0))::int AS sl_qua_oqc, sum(COALESCE(sl_da_giao, 0))::int AS sl_giao,
             sum(GREATEST(COALESCE(sl_oqc_dat, 0) - COALESCE(sl_da_giao, 0), 0))::int AS con_giao
        FROM ta GROUP BY phan_in_id),
    ph AS (SELECT ta.phan_in_id, count(DISTINCT gh.id)::int AS so_phieu,
             string_agg(DISTINCT gh.ma_phieu_giao, ', ') AS ma_phieu, to_char(max(${NGAY_GIAO}), 'YYYY-MM-DD') AS ngay_giao_cuoi,
             max(COALESCE(gh.updated_date, gh.created_date)) AS tg_giao_cuoi,
             array_agg(DISTINCT gh.id::text) AS phieu_ids
        FROM ta JOIN giao_hang_tem gt ON gt.tem_id = ta.id JOIN giao_hang gh ON gh.id = gt.giao_hang_id AND gh.trang_thai = 'DA_GIAO'
       GROUP BY ta.phan_in_id),
    xn AS (SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi, a.hanh_dong, a.thoi_gian, a.gia_tri_moi->>'ghi_chu' AS ghi_chu, nd.ho_ten
        FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
       WHERE a.ten_bang = '${AUDIT_DONE}' AND a.hanh_dong IN ('XAC_NHAN_DONE', 'HUY_XAC_NHAN_DONE')
         AND a.id_ban_ghi IN (SELECT u::text FROM ung)
       ORDER BY a.id_ban_ghi, a.thoi_gian DESC),
    kn AS (SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi, a.hanh_dong, a.thoi_gian, a.gia_tri_moi->>'ghi_chu' AS ghi_chu,
             a.gia_tri_moi->'phieu_ids' AS phieu_ids, nd.ho_ten
        FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
       WHERE a.ten_bang = '${AUDIT_DONE}' AND a.hanh_dong IN ('KY_NHAN_KH', 'HUY_KY_NHAN_KH')
         AND a.id_ban_ghi IN (SELECT u::text FROM ung)
       ORDER BY a.id_ban_ghi, a.thoi_gian DESC),
    dp AS (SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi, a.thoi_gian, a.gia_tri_moi, nd.ho_ten
        FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
       WHERE a.ten_bang = '${AUDIT_DIEU_PHOI_DONE}' AND a.id_ban_ghi IN (SELECT u::text FROM ung)
       ORDER BY a.id_ban_ghi, a.thoi_gian DESC, a.id DESC)
    SELECT ung.u AS phan_in_id, COALESCE(ag.sl_qua_oqc, 0) AS sl_qua_oqc, COALESCE(ag.sl_giao, 0) AS sl_giao,
      COALESCE(ag.con_giao, 0) AS con_giao, COALESCE(ph.so_phieu, 0) AS so_phieu, ph.ma_phieu, ph.ngay_giao_cuoi, ph.tg_giao_cuoi, ph.phieu_ids,
      CASE WHEN xn.hanh_dong = 'XAC_NHAN_DONE' THEN jsonb_build_object('tg', xn.thoi_gian, 'ngay', ${NGAY('xn.thoi_gian')},
        'ghi_chu', xn.ghi_chu, 'nguoi', xn.ho_ten) END AS xac_nhan_done,
      CASE WHEN kn.hanh_dong = 'KY_NHAN_KH' THEN jsonb_build_object('tg', kn.thoi_gian, 'ngay', ${NGAY('kn.thoi_gian')},
        'ghi_chu', kn.ghi_chu, 'nguoi', kn.ho_ten, 'phieu_ids', kn.phieu_ids) END AS ky_nhan,
      CASE WHEN dp.id_ban_ghi IS NOT NULL THEN jsonb_build_object('nguyen_nhan', dp.gia_tri_moi->>'nguyen_nhan',
        'owner', dp.gia_tri_moi->>'owner', 'han_xu_ly', dp.gia_tri_moi->>'han_xu_ly', 'ghi_chu', dp.gia_tri_moi->>'ghi_chu',
        'tg', dp.thoi_gian, 'nguoi', dp.ho_ten) END AS dieu_phoi
    FROM ung LEFT JOIN ag ON ag.phan_in_id = ung.u LEFT JOIN ph ON ph.phan_in_id = ung.u
    LEFT JOIN xn ON xn.id_ban_ghi = ung.u::text LEFT JOIN kn ON kn.id_ban_ghi = ung.u::text
    LEFT JOIN dp ON dp.id_ban_ghi = ung.u::text`;
  const { rows } = await db.query(sql.replace(/\s+/g, ' '), [ids]);
  return new Map(rows.map((r) => [String(r.phan_in_id), r]));
}

const so = (v) => (v == null || v === '' ? 0 : Number(v) || 0);

// Chấm 1 phần in: `f` = dòng finish (`docFinish`), `g` = dòng giao (`docGiao`).
// Lần ký nhận còn hiệu lực PHỦ mọi phiếu giao đã giao hiện có? (giao thêm phiếu sau khi ký ⇒ chưa phủ ⇒ ký lại).
function kyNhanPhu(g) {
  const kn = g && g.ky_nhan;
  const hienCo = (g && g.phieu_ids) || [];
  if (!kn || !hienCo.length) return false;
  const daKy = new Set((Array.isArray(kn.phieu_ids) ? kn.phieu_ids : []).map(String));
  return hienCo.every((id) => daKy.has(String(id)));
}
const ngayMuonNhat = (...ds) => ds.filter(Boolean).sort().pop() || null;

function danhGiaDone(f, g) {
  const sldh = so(f.so_luong_don_hang);
  const slGiao = so(g && g.sl_giao);
  const xn = (g && g.xac_nhan_done) || null;
  const kn = (g && g.ky_nhan) || null;
  const dk = {
    FINISH: !!f.finish,
    HET_GIAO: !!g && so(g.con_giao) === 0 && slGiao > 0,
    KY_NHAN: kyNhanPhu(g),
    SL_GIAO: sldh > 0 && slGiao >= sldh,
  };
  const nen = dk.FINISH && dk.HET_GIAO;
  // Giao thiếu SLĐH ⇒ cần TP Bán hàng xác nhận (xác nhận tay thắng kể cả khi sau đó giao thêm đủ — cùng luật Chuyển finish).
  const duSl = dk.SL_GIAO || !!xn;
  const done = nen && dk.KY_NHAN && duSl;
  return {
    dk,
    done,
    loai_done: !done ? null : (xn ? 'XAC_NHAN' : 'TU_DONG'),
    // Ngày done = ngày điều kiện đạt SAU CÙNG: phiếu giao cuối · ký nhận · TP BH xác nhận.
    ngay_done: !done ? null : ngayMuonNhat(g.ngay_giao_cuoi, kn && kn.ngay, xn && xn.ngay),
    chua_done: nen && !done,
    duoc_ky_nhan: nen && !dk.KY_NHAN,
    duoc_xac_nhan: nen && !dk.SL_GIAO && !xn, // TP Bán hàng — trước hay sau ký nhận đều được
  };
}

function ghiChuDone(r) {
  const f = (n) => so(n).toLocaleString('vi-VN');
  const p = [];
  if (!r.dk.FINISH) p.push('Chưa finish');
  if (!r.dk.HET_GIAO) p.push(so(r.con_giao) > 0 ? `Còn ${f(r.con_giao)} đạt chưa có phiếu giao` : 'Chưa có phiếu giao');
  if (r.ky_nhan) {
    const k = r.ky_nhan;
    p.push(`${r.dk.KY_NHAN ? 'Khách đã ký nhận' : 'Ký nhận CHƯA GỒM phiếu giao mới — ký lại'}${k.nguoi ? ` (${k.nguoi})` : ''}${k.ghi_chu ? `: ${k.ghi_chu}` : ''}`);
  } else p.push('Chưa ký nhận');
  if (r.xac_nhan_done) {
    const x = r.xac_nhan_done;
    p.push(`TP Bán hàng xác nhận giao thiếu${x.nguoi ? ` (${x.nguoi})` : ''}${x.ghi_chu ? `: ${x.ghi_chu}` : ''}`);
  } else if (!r.dk.SL_GIAO) {
    p.push(so(r.so_luong_don_hang) > 0 ? `SL giao ${f(r.sl_giao)} < SLĐH ${f(r.so_luong_don_hang)} — chờ TP Bán hàng xác nhận` : 'Chưa có SLĐH');
  }
  return p.join(' · ');
}

// Đọc + chấm cho 1 tập phần in.
async function docDone(ids, db = { query }) {
  if (!ids.length) return [];
  const [fin, giao] = await Promise.all([docFinish({ cheDo: 'IDS', ids }, db), docGiao(ids, db)]);
  return fin.map((f) => {
    const g = giao.get(String(f.phan_in_id)) || null;
    const kq = danhGiaDone(f, g);
    const r = {
      ...f,
      sl_qua_oqc: so(g && g.sl_qua_oqc), sl_giao: so(g && g.sl_giao), con_giao: so(g && g.con_giao),
      so_phieu: so(g && g.so_phieu), ma_phieu: (g && g.ma_phieu) || '', ngay_giao_cuoi: (g && g.ngay_giao_cuoi) || null,
      xac_nhan_done: (g && g.xac_nhan_done) || null,
      ky_nhan: (g && g.ky_nhan) || null, phieu_ids: (g && g.phieu_ids) || [], dieu_phoi: (g && g.dieu_phoi) || null,
      ...kq,
    };
    r.chenh_lech_giao = r.sl_giao - so(r.so_luong_don_hang);
    r.ghi_chu_done = ghiChuDone(r);
    return r;
  });
}

const sapXep = (a, b) => {
  const k = (r) => [r.ngay || '', r.ten_khach_hang || '', r.ma_don_hang || '', r.ma_hang || '', r.ma_phan || ''];
  const x = k(a); const y = k(b);
  for (let i = 0; i < x.length; i += 1) { const c = x[i].localeCompare(y[i], 'vi'); if (c) return c; }
  return 0;
};

// Danh sách cho modal: DONE (ngày done trong khoảng) | CHUA (giao trong khoảng, đã finish + giao hết mà còn thiếu ký nhận
//   và/hoặc TP Bán hàng xác nhận giao thiếu).
function danhSachDone(tuNgay, denNgay, cheDo, gomHeThong = false) {
  const cd = cheDo === 'CHUA' ? 'CHUA' : 'DONE';
  return nhoDoc('done-delivery', { tuNgay, denNgay, cd, he: gomHeThong ? 1 : 0 }, async () => {
    const rows = await docDone(await ungVien(tuNgay, denNgay, cd, gomHeThong));
    const giu = cd === 'CHUA'
      ? rows.filter((r) => r.chua_done)
      : rows.filter((r) => r.done && r.ngay_done && r.ngay_done >= tuNgay && r.ngay_done <= denNgay);
    return {
      meta: { tu_ngay: tuNgay, den_ngay: denNgay, che_do: cd, gom_he_thong: !!gomHeThong },
      items: giu.map((r) => {
        const ngay = cd === 'CHUA' ? r.ngay_giao_cuoi : r.ngay_done;
        return { ...r, ngay, so_ngay_ton_dong: soNgay(ngay, r.han_giao_hang) };
      }).sort(sapXep),
    };
  }, 15000);
}

// ─── CHỐT FINISH (Lead time V.1 DC-41, 21/12/2026): từ lúc FINISH tới lúc DONE ≤ `chot_finish_phut` giờ HÀNH CHÁNH ─────────
//   Mốc finish = giờ Chuyển finish tay, không thì giờ tích tem giao muộn nhất (như `nguonSiSoFinish`). Mốc DONE = giờ điều kiện
//   đạt SAU CÙNG (phiếu giao cuối · ký nhận · TP BH xác nhận — giờ của `ngay_done`). Gắn vào dòng Danh sách ĐÃ finish:
//   `tg_finish` · `han_chot_finish` · `tg_done` · `chot_finish_tre` + cặp `tg_vao`/`sla_phut` (dòng chưa DONE) cho `evalSla` FE.
const CHOT_FINISH_CANH_BAO_PHUT = 60;
const tgFinish = (f) => (f.finish ? ((f.chuyen_finish && f.chuyen_finish.tg) || f.tg_tich || null) : null);
const msTg = (v) => (v ? new Date(v).getTime() : NaN);
function tgDone(g) {
  const ds = [g && g.tg_giao_cuoi, g && g.ky_nhan && g.ky_nhan.tg, g && g.xac_nhan_done && g.xac_nhan_done.tg]
    .map(msTg).filter((x) => !Number.isNaN(x));
  return ds.length ? new Date(Math.max(...ds)).toISOString() : null;
}
async function ganChotFinish(rows) {
  const n = leadTime('chot_finish_phut');
  const ds = n ? rows.filter((r) => tgFinish(r)) : [];
  if (!ds.length) return rows;
  const giao = await docGiao(ds.map((r) => r.phan_in_id));
  const bayGio = Date.now();
  ds.forEach((r) => {
    const tf = tgFinish(r);
    const g = giao.get(String(r.phan_in_id)) || null;
    const daDone = danhGiaDone(r, g).done;
    const han = hanMs('CHOT_FINISH', tf, n);
    const td = daDone ? tgDone(g) : null;
    Object.assign(r, {
      tg_finish: tf, han_chot_finish: han != null ? new Date(han).toISOString() : null, da_done: daDone, tg_done: td,
      chot_finish_tre: han != null && (td ? msTg(td) : bayGio) > han,
      tg_vao: tf, sla_phut: daDone ? null : slaPhut('CHOT_FINISH', tf, n), canh_bao_truoc_phut: daDone ? null : CHOT_FINISH_CANH_BAO_PHUT,
    });
  });
  return rows;
}

// ─── GHI ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
async function trongKhoa(phanInId, fn) {
  return withTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('done-delivery:' || $1::text))", [phanInId]);
    const [r] = await docDone([phanInId], client);
    if (!r) throw new AppError('Không tìm thấy phần in (hoặc đã bị hủy)', { status: 404, errorCode: 'NOT_FOUND' });
    return fn(client, r);
  });
}

// `clock_timestamp()`: trạng thái = dòng MỚI NHẤT theo `thoi_gian` (2 dòng cùng transaction không được trùng giờ).
async function ghiAudit(client, phanInId, hanhDong, giaTriMoi, actorId) {
  await client.query(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
    VALUES ($1, $2, $3, $4::jsonb, $5, clock_timestamp(), $5)`.replace(/\s+/g, ' '),
  [AUDIT_DONE, String(phanInId), hanhDong, JSON.stringify(giaTriMoi), actorId]);
}

const anhChup = (r) => ({
  ma_phan: r.ma_phan, sl_giao: r.sl_giao, sldh: so(r.so_luong_don_hang), sl_qua_oqc: r.sl_qua_oqc,
  con_giao: r.con_giao, ma_phieu: r.ma_phieu, finish: r.finish, loai_finish: r.loai_finish,
});

const chuanChu = (v, toiDa, ten) => {
  const s = String(v || '').trim();
  if (s.length > toiDa) throw new AppError(`${ten} tối đa ${toiDa} ký tự`, { status: 422, errorCode: 'QUA_DAI' });
  return s;
};

// "Xác nhận DONE" của TP BÁN HÀNG (quyền DONE_XAC_NHAN_THIEU, mig 141) — phần in đã finish + mọi SL đạt đã có phiếu giao mà
//   SL giao < SLĐH. GHI CHÚ BẮT BUỘC (đã thông qua khách hàng + CEO duyệt — quy định 10/12/2026). Vẫn cần khách ký nhận mới DONE.
async function xacNhanDone(phanInId, ghiChu, actorId) {
  const gc = chuanChu(ghiChu, 500, 'Ghi chú');
  if (!gc) throw new AppError('Nhập ghi chú (đã thông qua khách hàng, CEO duyệt…)', { status: 422, errorCode: 'NO_GHI_CHU' });
  const kq = await trongKhoa(phanInId, async (client, r) => {
    if (r.done) throw new AppError(`Phần in ${r.ma_phan} đã DONE`, { status: 409, errorCode: 'DA_DONE' });
    if (!r.duoc_xac_nhan) {
      throw new AppError(`Chưa xác nhận DONE được: ${ghiChuDone(r) || 'chưa đủ điều kiện'}`,
        { status: 409, errorCode: 'CHUA_DU_DIEU_KIEN' });
    }
    await ghiAudit(client, phanInId, 'XAC_NHAN_DONE', { ghi_chu: gc || null, ...anhChup(r) }, actorId);
    return { phan_in_id: phanInId, ma_phan: r.ma_phan };
  });
  sockets.emit('delivery:updated', { doneDelivery: true });
  return kq;
}

// Admin: hủy 1 lần xác nhận DONE (lý do bắt buộc) ⇒ phần in quay lại "Chưa done" nếu vẫn thiếu SL.
async function huyXacNhanDone(phanInId, lyDo, actorId) {
  const ly = chuanChu(lyDo, 500, 'Lý do');
  if (!ly) throw new AppError('Nhập lý do', { status: 422, errorCode: 'NO_LY_DO' });
  const kq = await trongKhoa(phanInId, async (client, r) => {
    if (!r.xac_nhan_done) throw new AppError('Phần in không được xác nhận DONE tay', { status: 409, errorCode: 'KHONG_XAC_NHAN' });
    await ghiAudit(client, phanInId, 'HUY_XAC_NHAN_DONE', { ly_do: ly, ma_phan: r.ma_phan, xac_nhan_luc: r.xac_nhan_done.tg }, actorId);
    return { phan_in_id: phanInId, ma_phan: r.ma_phan };
  });
  sockets.emit('delivery:updated', { doneDelivery: true });
  return kq;
}

// ─── KHÁCH KÝ NHẬN (quyền DONE_KY_NHAN, mig 141) ─────────────────────────────────────────────────────────────────────────
// Tích NHIỀU phần in 1 lần (≤ 300). Khóa advisory từng phần in (thứ tự id ⇒ không deadlock) rồi chấm LẠI trong transaction;
//   phần in không đủ điều kiện (chưa finish / còn SL đạt chưa có phiếu / đã ký đủ) ⇒ bỏ qua kèm lý do, không chặn cả lượt.
//   Ảnh chụp `phieu_ids` = các phiếu giao đã giao lúc tích ⇒ phiếu giao mới về sau làm ký nhận hết hiệu lực.
const TOI_DA_KY = 300;
async function kyNhanNhieu(phanInIds, ghiChu, actorId) {
  const gc = chuanChu(ghiChu, 500, 'Ghi chú');
  const ids = [...new Set((Array.isArray(phanInIds) ? phanInIds : []).map(String))].sort();
  if (!ids.length) throw new AppError('Chưa chọn phần in nào', { status: 422, errorCode: 'NO_ITEM' });
  if (ids.length > TOI_DA_KY) throw new AppError(`Tối đa ${TOI_DA_KY} phần in một lần`, { status: 422, errorCode: 'QUA_NHIEU' });
  const kq = await withTransaction(async (client) => {
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop
      await client.query("SELECT pg_advisory_xact_lock(hashtext('done-delivery:' || $1::text))", [id]);
    }
    const rows = await docDone(ids, client);
    const theoId = new Map(rows.map((r) => [String(r.phan_in_id), r]));
    const ok = []; const boQua = [];
    for (const id of ids) {
      const r = theoId.get(id);
      if (!r) { boQua.push({ phan_in_id: id, ly_do: 'Không tìm thấy phần in' }); continue; }
      if (!r.duoc_ky_nhan) {
        boQua.push({ phan_in_id: id, ma_phan: r.ma_phan,
          ly_do: r.dk.KY_NHAN ? 'Đã ký nhận đủ phiếu giao' : (ghiChuDone(r) || 'Chưa đủ điều kiện') });
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      await ghiAudit(client, id, 'KY_NHAN_KH', { ghi_chu: gc || null, phieu_ids: r.phieu_ids, ...anhChup(r) }, actorId);
      ok.push({ phan_in_id: id, ma_phan: r.ma_phan });
    }
    return { ok, bo_qua: boQua };
  });
  if (kq.ok.length) sockets.emit('delivery:updated', { doneDelivery: true });
  return kq;
}

// Hủy ký nhận (lỡ tích nhầm) — lý do bắt buộc; phần in DONE nhờ lần ký này quay lại Chưa done.
async function huyKyNhan(phanInId, lyDo, actorId) {
  const ly = chuanChu(lyDo, 500, 'Lý do');
  if (!ly) throw new AppError('Nhập lý do', { status: 422, errorCode: 'NO_LY_DO' });
  const kq = await trongKhoa(phanInId, async (client, r) => {
    if (!r.ky_nhan) throw new AppError('Phần in chưa được tích ký nhận', { status: 409, errorCode: 'CHUA_KY_NHAN' });
    await ghiAudit(client, phanInId, 'HUY_KY_NHAN_KH', { ly_do: ly, ma_phan: r.ma_phan, ky_luc: r.ky_nhan.tg }, actorId);
    return { phan_in_id: phanInId, ma_phan: r.ma_phan };
  });
  sockets.emit('delivery:updated', { doneDelivery: true });
  return kq;
}

// TRA MÃ để ký nhận: 1 mã = PHIẾU GIAO (mã phiếu) · ĐƠN HÀNG · MÃ HÀNG · CODE PHẦN (khớp đúng, không phân biệt hoa thường) ⇒
//   các phần in của mã đó + trạng thái DONE từng phần in (FE tích các dòng `duoc_ky_nhan`). Thứ tự dò: phiếu → đơn → mã hàng →
//   code phần (dừng ở loại đầu tiên có kết quả).
const LOAI_MA = [
  ['PHIEU_GIAO', 'Phiếu giao', `SELECT DISTINCT ${PIN_CUA_TEM} AS phan_in_id FROM giao_hang gh
      JOIN giao_hang_tem gt ON gt.giao_hang_id = gh.id JOIN tem t ON t.id = gt.tem_id
      JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     WHERE gh.ma_phieu_giao IN ($1, $2) AND gh.trang_thai = 'DA_GIAO'`],
  ['DON_HANG', 'Đơn hàng', `SELECT pi.id AS phan_in_id FROM don_hang dh JOIN ma_hang mh ON mh.don_hang_id = dh.id
      JOIN phan_in pi ON pi.ma_hang_id = mh.id WHERE dh.ma_don_hang IN ($1, $2)`],
  ['MA_HANG', 'Mã hàng', 'SELECT pi.id AS phan_in_id FROM ma_hang mh JOIN phan_in pi ON pi.ma_hang_id = mh.id WHERE mh.ma_hang IN ($1, $2)'],
  ['CODE_PHAN', 'Code phần', 'SELECT pi.id AS phan_in_id FROM phan_in pi WHERE pi.ma_phan IN ($1, $2)'],
];
async function traCuuKyNhan(ma) {
  const goc = String(ma || '').trim();
  const m = goc.toUpperCase();
  if (!m) throw new AppError('Nhập mã phiếu giao / đơn hàng / mã hàng / code phần', { status: 422, errorCode: 'NO_MA' });
  if (m.length > 100) throw new AppError('Mã quá dài', { status: 422, errorCode: 'QUA_DAI' });
  for (const [loai, ten, sql] of LOAI_MA) {
    // eslint-disable-next-line no-await-in-loop
    const { rows } = await query(sql.replace(/\s+/g, ' '), [m, goc]);
    const ids = [...new Set(rows.map((r) => r.phan_in_id).filter(Boolean).map(String))];
    if (!ids.length) continue;
    if (ids.length > TOI_DA_KY) {
      throw new AppError(`${ten} ${m} có ${ids.length} phần in — quá ${TOI_DA_KY}, tra theo mã nhỏ hơn`, { status: 422, errorCode: 'QUA_NHIEU' });
    }
    // eslint-disable-next-line no-await-in-loop
    const items = (await docDone(ids)).sort(sapXep);
    return { ma: m, loai, ten_loai: ten, items };
  }
  return { ma: m, loai: null, ten_loai: null, items: [] };
}

// ─── ĐIỀU PHỐI CHƯA DONE (quyền DONE_DIEU_PHOI) — dùng chung luật / 3 ô với điều phối chưa finish ─────────────────────────
const luuDieuPhoiDone = (phanInId, body, actorId) => dieuPhoi.luuDieuPhoi(phanInId, body, actorId,
  { audit: AUDIT_DIEU_PHOI_DONE, suKien: 'delivery:updated' });
const lichSuDieuPhoiDone = (phanInId) => dieuPhoi.lichSuDieuPhoi(phanInId, AUDIT_DIEU_PHOI_DONE);

module.exports = {
  AUDIT_DONE, AUDIT_DIEU_PHOI_DONE, danhSachDone, docDone, docGiao, ungVien, danhGiaDone, ghiChuDone, xacNhanDone, huyXacNhanDone,
  kyNhanNhieu, huyKyNhan, traCuuKyNhan, luuDieuPhoiDone, lichSuDieuPhoiDone, ganChotFinish,
};
