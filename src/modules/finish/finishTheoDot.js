'use strict';

// ─── FINISH THEO ĐỢT VẢI (17/12/2026) — đọc dữ liệu thô cho 1 hoặc nhiều phần in ─────────────────────────────────────
// Modal chi tiết finish của phần in (bấm dòng ở Danh sách đã finish) + Excel "theo đợt". Luật dựng dòng + định nghĩa số:
//   `utils/finishTheoDot.js` (hàm thuần). Ở đây 6 câu ngắn, mỗi câu 1 dòng (IPS), không `--` trong chuỗi SQL:
//   phần in · đợt · lệnh–đợt · tem (+ lượt KCS · lượt OQC gộp theo tem) · vải hủy / thiếu · DM + TEST (audit `ds_release_sx`).
// Tem quy về phần in bằng `PIN_CUA_TEM`, lệnh của tem `LENH_DOT` (đọc lại hàm nguồn của Danh sách finish).

const { query } = require('../../config/db');
const { chuyenTemSql } = require('../../utils/temChuyen');
const { ngaySxTemSql } = require('../../utils/ngaySxTem');
const { nhoDoc } = require('../../utils/cacheDoc');
const { dungDotFinish } = require('../../utils/finishTheoDot');
const { PIN_CUA_TEM, LENH_DOT, PIN_INFO, JOIN_PIN, SLNV } = require('../quality/danhSachFinish');
const { notCancelledQc } = require('../quality/quality.repository');
const { dotTinhSlnvSql, laHaiCongDoan, chuanLuong } = require('../../utils/luongSanXuat');
const { lenhXongSql } = require('../quality/finishPhanIn');
const { vaiNhanCuaDot, tinhVaiDu, COT_VAI_NHAN } = require('../kpiready/theoDoiPo');

const mot = (s) => s.replace(/\s+/g, ' ').trim();
const TOI_DA = 3000; // số phần in mỗi lượt (Excel theo đợt của cả danh sách)

const SQL_PIN = mot(`SELECT pin.id AS phan_in_id, ${PIN_INFO}, pin.luong_sx, ${SLNV('pin.id')} AS slnv
  FROM phan_in pin ${JOIN_PIN} WHERE pin.id = ANY($1::uuid[])`);
const SQL_DOT = mot(`SELECT dv.id, dv.phan_in_id, dv.ma_dot_vai, dv.barcode, dv.trang_thai, COALESCE(ld.ma_loai, '') AS ma_loai,
    COALESCE(dv.so_luong_vai_ve, 0)::int AS sl_vai, to_char(dv.ngay_vai_ve, 'YYYY-MM-DD') AS ngay_vai_ve,
    to_char(dv.han_giao_hang, 'YYYY-MM-DD') AS han_giao_hang, ${dotTinhSlnvSql('dv')} AS tinh_slnv,
    COALESCE((to_jsonb(dv)->>'sl_bo_sung_khach')::int, 0) AS sl_bo_sung_khach, COALESCE((to_jsonb(dv)->>'sl_bo_sung_cty')::int, 0) AS sl_bo_sung_cty
  FROM dot_vai_ve dv LEFT JOIN loai_dot_vai ld ON ld.id = dv.loai_dot_vai_id WHERE dv.phan_in_id = ANY($1::uuid[])`);
// `xong` = lệnh đã chạy hoàn tất (cùng luật điều kiện CHAY của finish — `finishPhanIn.lenhXongSql`).
const SQL_LINK = mot(`SELECT l.lenh_san_xuat_id AS lenh_id, l.dot_vai_ve_id AS dot_id, dv.phan_in_id, COALESCE(l.so_luong, 0)::int AS sl_release,
    ls.ma_lenh_san_xuat AS ma_lenh, ls.trang_thai, csk.ma_chuyen AS ma_chuyen_kh, lck.ma_loai AS ma_loai_chuyen_kh, px.xong
  FROM lenh_sx_dot_vai l JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id
  JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
  CROSS JOIN LATERAL (SELECT ${lenhXongSql('ls', 'p')} AS xong FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ls.id) px
  LEFT JOIN chuyen_san_xuat csk ON csk.id = ls.chuyen_id LEFT JOIN loai_chuyen lck ON lck.id = csk.loai_chuyen_id WHERE dv.phan_in_id = ANY($1::uuid[])`);

// Tem của các lệnh (sống) của các phần in — quy về phần in bằng `PIN_CUA_TEM`; kèm lượt KCS / OQC chưa hủy gộp theo tem.
async function sqlTem() {
  const chuyen = await chuyenTemSql();
  return mot(`WITH lenh AS MATERIALIZED (SELECT DISTINCT l.lenh_san_xuat_id AS id FROM lenh_sx_dot_vai l
        JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id WHERE dv.phan_in_id = ANY($1::uuid[])),
    ta AS MATERIALIZED (SELECT z.* FROM (SELECT t.id, COALESCE(t.tem_goc_id, t.id) AS goc, t.tem_goc_id, t.dot_vai_ve_id,
        ${LENH_DOT} AS lenh_id, COALESCE(t.so_luong, 0) AS so_luong, COALESCE(t.cong_doan_dau, false) AS cong_doan_dau,
        t.sl_kcs_sua, t.sl_kcs_huy, t.sl_kcs_dat, t.sl_sua_dat, t.sl_sua_huy, t.sl_oqc_dat, t.da_tich_giao, t.sl_da_giao,
        COALESCE(t.sl_bo_sung_cty, 0) + COALESCE(t.sl_bo_sung_khach, 0) AS bs, COALESCE(t.sl_bo_sung_khach, 0) AS bs_kh,
        COALESCE(t.sl_bo_sung_cty, 0) AS bs_cty, cs.ma_chuyen, lc.ma_loai AS ma_loai_chuyen, ps.id AS phieu_id,
        ps.tg_bd, ps.tg_kt, t.created_date AS tg_tao_tem, to_char(${ngaySxTemSql('t')}, 'YYYY-MM-DD') AS ngay_sx, ${PIN_CUA_TEM} AS phan_in_id
      FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
      LEFT JOIN chuyen_san_xuat cs ON cs.id = ${chuyen} LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
      WHERE t.trang_thai <> 'HUY' AND ${LENH_DOT} IN (SELECT id FROM lenh) OFFSET 0) z WHERE z.phan_in_id = ANY($1::uuid[])),
    kk AS (SELECT k.tem_id, sum(COALESCE(k.so_luong_dat, 0)) AS dat, sum(COALESCE(k.so_luong_loi, 0)) AS loi,
        sum(COALESCE(k.so_luong_huy, 0)) AS huy, sum(GREATEST(COALESCE(k.so_luong_chenh_lech, 0), 0)) AS du,
        sum(GREATEST(-COALESCE(k.so_luong_chenh_lech, 0), 0)) AS thieu, sum(COALESCE(k.so_luong_mau, 0)) AS mau
      FROM kcs k WHERE k.tem_id IN (SELECT id FROM ta) AND ${notCancelledQc('k', 'kcs')} GROUP BY k.tem_id),
    oo AS (SELECT o.tem_id, sum(COALESCE(o.so_luong_kiem, 0)) AS boc, sum(COALESCE(o.so_luong_dat, 0)) AS boc_dat
      FROM oqc o WHERE o.tem_id IN (SELECT id FROM ta) AND ${notCancelledQc('o', 'oqc')} GROUP BY o.tem_id),
    th AS (SELECT pc.phieu_san_xuat_id, string_agg(DISTINCT pc.tho_in, ', ') AS tho_in FROM phan_cong_san_xuat pc
      WHERE pc.phieu_san_xuat_id IN (SELECT phieu_id FROM ta) AND COALESCE(pc.tho_in, '') <> '' GROUP BY 1)
    SELECT ta.*, kk.dat AS kcs_dat, kk.loi AS kcs_loi, kk.huy AS kcs_huy, kk.du AS kcs_du, kk.thieu AS kcs_thieu,
      kk.mau AS kcs_mau, oo.boc, oo.boc_dat, th.tho_in
    FROM ta LEFT JOIN kk ON kk.tem_id = ta.id LEFT JOIN oo ON oo.tem_id = ta.id LEFT JOIN th ON th.phieu_san_xuat_id = ta.phieu_id`);
}

// Vải hủy / thiếu ghi ở In tem: dòng gắn tem đã HỦY không tính (như `getRun.printed_huy`). Lệnh quy về `LENH_DOT`.
async function sqlVai() {
  const coTem = await require('../production/production.repository').vaiHuyCoCotTem();
  return mot(`SELECT v.so_luong, COALESCE(v.loai, 'HUY') AS loai, v.dot_vai_ve_id, v.phan_in_id AS pin_dong,
      COALESCE(ls.lenh_lien_ket_id, ls.id) AS lenh_id
    FROM vai_huy v LEFT JOIN phieu_san_xuat vps ON vps.id = v.phieu_san_xuat_id
    LEFT JOIN lenh_san_xuat ls ON ls.id = COALESCE(v.lenh_san_xuat_id, vps.lenh_san_xuat_id)
    ${coTem ? 'LEFT JOIN tem vt ON vt.id = v.tem_id' : ''}
    WHERE (${coTem ? "vt.trang_thai IS DISTINCT FROM 'HUY' AND " : ''}TRUE)
      AND (v.dot_vai_ve_id IN (SELECT id FROM dot_vai_ve WHERE phan_in_id = ANY($1::uuid[]))
        OR COALESCE(ls.lenh_lien_ket_id, ls.id) IN (SELECT l.lenh_san_xuat_id FROM lenh_sx_dot_vai l
          JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id WHERE dv.phan_in_id = ANY($1::uuid[])))`);
}

// DM + TEST nhập ở Danh sách release SX — dòng audit mới nhất của từng `lenh|phần in`.
const SQL_DM = mot(`SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi, (a.gia_tri_moi->>'dm_test')::numeric AS dm
  FROM audit_log a WHERE a.ten_bang = 'ds_release_sx' AND a.id_ban_ghi = ANY($1::text[])
  ORDER BY a.id_ban_ghi, a.thoi_gian DESC, a.id DESC`);

const nhom = (rows, khoa) => {
  const m = new Map();
  rows.forEach((r) => { const k = String(r[khoa]); if (!m.has(k)) m.set(k, []); m.get(k).push(r); });
  return m;
};

async function docLuot(ids) {
  const [pins, dots, links, tems, vai] = await Promise.all([
    query(SQL_PIN, [ids]), query(SQL_DOT, [ids]), query(SQL_LINK, [ids]),
    sqlTem().then((s) => query(s, [ids])), sqlVai().then((s) => query(s, [ids])),
  ]).then((kq) => kq.map((r) => r.rows));
  const khoaDm = [...new Set(links.map((l) => `${l.lenh_id}|${l.phan_in_id}`))];
  const dmRows = khoaDm.length ? (await query(SQL_DM, [khoaDm])).rows : [];

  const dotCua = nhom(dots, 'phan_in_id');
  const linkCua = nhom(links, 'phan_in_id');
  const temCua = nhom(tems, 'phan_in_id');
  // Vải: dòng có `phan_in_id` (lệnh gom set cũ) ⇒ chỉ phần in đó; dòng gắn đợt ⇒ phần in của đợt; còn lại ⇒ phần in của lệnh.
  const pinCuaDot = new Map(dots.map((d) => [String(d.id), String(d.phan_in_id)]));
  const pinCuaLenh = new Map();
  links.forEach((l) => {
    const k = String(l.lenh_id);
    if (!pinCuaLenh.has(k)) pinCuaLenh.set(k, new Set());
    pinCuaLenh.get(k).add(String(l.phan_in_id));
  });
  const vaiCua = new Map();
  vai.forEach((v) => {
    const ds = v.pin_dong ? [String(v.pin_dong)]
      : v.dot_vai_ve_id && pinCuaDot.has(String(v.dot_vai_ve_id)) ? [pinCuaDot.get(String(v.dot_vai_ve_id))]
        : [...(pinCuaLenh.get(String(v.lenh_id)) || [])].slice(0, 1);
    ds.forEach((p) => { if (!vaiCua.has(p)) vaiCua.set(p, []); vaiCua.get(p).push(v); });
  });
  const dmCua = new Map();
  dmRows.forEach((r) => {
    const [lenh, pin] = String(r.id_ban_ghi).split('|');
    if (!dmCua.has(pin)) dmCua.set(pin, new Map());
    dmCua.get(pin).set(lenh, Number(r.dm) || 0);
  });

  return pins.map((p) => {
    const id = String(p.phan_in_id);
    const kq = dungDotFinish({
      pin: p, dots: dotCua.get(id) || [], links: linkCua.get(id) || [], tems: temCua.get(id) || [],
      vai: vaiCua.get(id) || [], dm: dmCua.get(id) || new Map(),
    });
    return {
      ...p,
      so_luong_don_hang: Number(p.so_luong_don_hang) || 0,
      slnv: Number(p.slnv) || 0,
      ...kq,
      phan: soTheoPhan(dotCua.get(id) || [], linkCua.get(id) || [], temCua.get(id) || [], kq.tong, p.luong_sx),
    };
  });
}

// SỐ THEO PHẦN IN của Excel Danh sách finish (17/12/2026, mẫu "DANH SÁCH FINISH" theo phần) — phần KHÔNG có ở dòng đợt, cùng
//   luật Theo dõi PO (`kpiready/theoDoiPo`): SL vải nhận (Tổng · SL · BS · NBS KH / CTY của đợt sống) · SL in BS.KH / BS.CTY
//   (`tem.sl_bo_sung_*` tem gốc đi KCS) · Vải dư (chỉ khi mọi lệnh đã chạy hoàn tất; vải nhận của đợt đã release).
const CHET_DOT = new Set(['DA_GOP', 'DA_HUY']);
function soTheoPhan(dots, links, tems, tong, luongSx) {
  const song = dots.filter((d) => !CHET_DOT.has(d.trang_thai)).map((d) => ({
    id: String(d.id),
    ...vaiNhanCuaDot({ so_luong_vai_ve: d.sl_vai, ma_loai_dot: d.ma_loai, tinh_slnv: d.tinh_slnv,
      sl_bo_sung_khach: d.sl_bo_sung_khach, sl_bo_sung_cty: d.sl_bo_sung_cty }),
  }));
  const kq = Object.fromEntries(COT_VAI_NHAN.map((k) => [k, song.reduce((a, d) => a + d[k], 0)]));
  const temKcs = tems.filter((t) => !t.tem_goc_id && !t.cong_doan_dau);
  kq.sl_in_bs_kh = temKcs.reduce((a, t) => a + (Number(t.bs_kh) || 0), 0);
  kq.sl_in_bs_cty = temKcs.reduce((a, t) => a + (Number(t.bs_cty) || 0), 0);
  const daRelease = new Set(links.map((l) => String(l.dot_id)));
  kq.chay_xong = links.length > 0 && links.every((l) => l.xong);
  kq.vai_du = tinhVaiDu({
    haiCongDoan: laHaiCongDoan(chuanLuong(luongSx)), chayXong: kq.chay_xong,
    daRelease: song.filter((d) => daRelease.has(d.id)).reduce((a, d) => a + d.sl_nhan, 0),
    slIn: tong.sl_in, hu: tong.sl_hu, thieu: tong.sl_thieu, dm: tong.dm_test,
  });
  return kq;
}

// 1 phần in (modal) — cache ngắn theo phiên bản dữ liệu.
function finishTheoDotPhanIn(phanInId) {
  return nhoDoc('finish-theo-dot', { id: phanInId }, async () => (await docLuot([phanInId]))[0] || null, 15000);
}

// Nhiều phần in (Excel theo đợt) — giữ thứ tự `ids`.
async function finishTheoDotNhieu(ids) {
  const ds = [...new Set((ids || []).map(String))];
  const kq = [];
  for (let i = 0; i < ds.length; i += TOI_DA) {
    // eslint-disable-next-line no-await-in-loop
    kq.push(...await docLuot(ds.slice(i, i + TOI_DA)));
  }
  const theo = new Map(kq.map((r) => [String(r.phan_in_id), r]));
  return ds.map((id) => theo.get(id)).filter(Boolean);
}

module.exports = { finishTheoDotPhanIn, finishTheoDotNhieu };
