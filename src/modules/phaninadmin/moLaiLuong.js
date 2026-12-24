'use strict';

// ─── MỞ LẠI LUỒNG ĐÃ HỦY (24/12/2026) — chiều ngược của "Lùi về trạm" (`phaninadmin.service luiVe`) ───────────────
// `docLuong` dựng SƠ ĐỒ từng lệnh của phần in (kể cả lệnh đã hủy): Lệnh → Phiếu chạy → Tem → KCS → Phân loại lỗi → Nhận sửa → Sửa →
//   OQC → Tích giao → Phiếu giao. Mỗi bước = 1 nút: đang hiệu lực (`SONG`) hoặc đã hủy (`HUY`, kèm giờ · người · lý do hủy).
//   · `can`  = các nút ĐÃ HỦY phải mở cùng: lệnh / phiếu / tem chứa nó + mọi bước trước của cùng tem bị hủy SAU nó (= lúc nó bị hủy
//     thì bước đó còn hiệu lực).
//   · `chan` = lý do không mở được. Luật chặn THẬT nằm ở từng service mở lại (kiểm lại trong transaction); đây chỉ báo trước.
//   · `mac_dinh` = các bước của lượt hủy GẦN NHẤT (các lần hủy liền nhau ≤ 5 phút) mở được.
// `moLai` chạy: hủy lệnh đang chiếm đợt vải (người dùng tích) → lệnh → phiếu → tem → các bước sau theo thứ tự NGƯỢC lúc hủy. Mỗi bước =
//   service mở lại riêng (1 transaction); dừng ở bước lỗi đầu, bấm lại là dựng sơ đồ mới từ hiện trạng. ERP gom lại gửi TUẦN TỰ sau cùng
//   (in tem trước rồi mới KCS / OQC / tích / phiếu), chạy ngầm — lỗi nằm ở Cài đặt API › Lịch sử như mọi kênh.

const { query } = require('../../config/db');
const AppError = require('../../utils/AppError');
const sockets = require('../../sockets');
const { gdSql } = require('../../utils/luongSanXuat');

const q1 = (sql, p) => query(sql.replace(/\s+/g, ' ').trim(), p).then((r) => r.rows);
const ms = (v) => (v ? new Date(v).getTime() : 0);
const N = (v) => Number(v) || 0;
const LIEN_NHAU_MS = 5 * 60 * 1000;
const HANG = { LENH: 0, PHIEU: 1, TEM: 2, KCS: 3, PLL: 4, NHAN_SUA: 5, SUA: 6, OQC: 7, TICH: 8, GIAO: 9 };
const LA_KHUNG = new Set(['LENH', 'PHIEU', 'TEM']);
const TEN_TRAM_HUY = { RELEASE_1: 'Release 1', RELEASE_2: 'Chờ chạy', GIA_CONG: 'Gia công', SAN_XUAT: 'Sản xuất' };

// Vết audit của nhiều bản ghi 1 bảng, cũ → mới, gom theo id.
async function vet(bang, ids, hanhDong) {
  const m = new Map();
  if (!ids.length) return m;
  const rows = await q1(`
    SELECT a.id, a.id_ban_ghi, a.hanh_dong, a.thoi_gian, a.gia_tri_cu, a.gia_tri_moi, a.nguoi_thuc_hien_id, nd.ho_ten AS nguoi
      FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
     WHERE a.ten_bang = $1 AND a.id_ban_ghi = ANY($2::text[]) AND a.hanh_dong = ANY($3::text[]) ORDER BY a.thoi_gian`,
  [bang, ids.map(String), hanhDong]);
  rows.forEach((r) => { if (!m.has(r.id_ban_ghi)) m.set(r.id_ban_ghi, []); m.get(r.id_ban_ghi).push(r); });
  return m;
}
const cuoi = (a) => (a && a.length ? a[a.length - 1] : null);
const lyDo = (g) => String((g && g.ly_do) || '').replace(/^\[[A-Z_0-9]+\]\s*(\(HỦY TÙY CHỌN[^)]*\)\s*)?/, '').trim() || null;
const huyTu = (e) => ({ tg: e.thoi_gian, nguoi: e.nguoi || null, ly_do: lyDo(e.gia_tri_moi) });

async function docLuong(phanInId) {
  const lenh = await q1(`
    SELECT ls.id::text AS id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.so_luong_release, ls.ngay_ke_hoach, ls.created_date, ls.updated_date,
           ${gdSql('ls')} AS giai_doan, cs.ma_chuyen, lc.ma_loai AS ma_loai_chuyen, nu.ho_ten AS nguoi_sua,
           EXISTS (SELECT 1 FROM ket_qua_checkpoint k JOIN checkpoint c ON c.id = k.checkpoint_id WHERE k.lenh_san_xuat_id = ls.id
                     AND c.ma_checkpoint = 'TEST_QA' AND (k.trang_thai = 'DAT' OR (k.trang_thai = 'HUY' AND k.updated_date = ls.updated_date))) AS test_dat,
           (SELECT count(DISTINCT d.phan_in_id) FROM lenh_sx_dot_vai l JOIN dot_vai_ve d ON d.id = l.dot_vai_ve_id WHERE l.lenh_san_xuat_id = ls.id)::int AS so_phan_in
      FROM lenh_san_xuat ls LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
      LEFT JOIN nguoi_dung nu ON nu.id = ls.updated_by
     WHERE ls.id IN (SELECT l.lenh_san_xuat_id FROM lenh_sx_dot_vai l JOIN dot_vai_ve d ON d.id = l.dot_vai_ve_id WHERE d.phan_in_id = $1)
     ORDER BY ls.created_date DESC`, [phanInId]);
  if (!lenh.length) return { lenh: [] };
  const lenhIds = lenh.map((l) => l.id);
  const phieu = await q1(`
    SELECT ps.id::text AS id, ps.lenh_san_xuat_id::text AS lenh_id, ps.ma_phieu_san_xuat, ps.trang_thai, ps.tg_bd, ps.tg_kt, ps.created_date, ps.updated_date, cs.ma_chuyen
      FROM phieu_san_xuat ps LEFT JOIN chuyen_san_xuat cs ON cs.id = ps.chuyen_id WHERE ps.lenh_san_xuat_id = ANY($1::uuid[]) ORDER BY ps.created_date`, [lenhIds]);
  const tem = phieu.length ? await q1(`
    SELECT t.*, t.id::text AS id, t.tem_goc_id::text AS tem_goc_id, t.phieu_san_xuat_id::text AS phieu_id, nd.ho_ten AS nguoi_in
      FROM tem t LEFT JOIN nguoi_dung nd ON nd.id = t.created_by WHERE t.phieu_san_xuat_id = ANY($1::uuid[]) ORDER BY t.created_date, t.ma_tem`, [phieu.map((p) => p.id)]) : [];
  const temIds = tem.map((t) => t.id);
  const coBang = new Set((await q1(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('phan_loai_loi', 'nhan_sua')")).map((r) => r.table_name));
  const theoTem = (sql) => (temIds.length ? q1(sql, [temIds]) : []);
  const [kcs, sua, oqc, pll, nhanSua, dongGiao, aLenh, aPhieu, aTem] = await Promise.all([
    theoTem(`SELECT x.*, x.id::text AS id, x.tem_id::text AS tem_id, nd.ho_ten AS nguoi FROM kcs x LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
              WHERE x.tem_id = ANY($1::uuid[]) ORDER BY x.created_date`),
    theoTem(`SELECT x.*, x.id::text AS id, x.tem_id::text AS tem_id, nd.ho_ten AS nguoi FROM sua x LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
              WHERE x.tem_id = ANY($1::uuid[]) ORDER BY x.created_date`),
    theoTem(`SELECT x.*, x.id::text AS id, x.tem_id::text AS tem_id, nd.ho_ten AS nguoi FROM oqc x LEFT JOIN nguoi_dung nd ON nd.id = x.created_by
              WHERE x.tem_id = ANY($1::uuid[]) ORDER BY x.created_date`),
    coBang.has('phan_loai_loi') ? theoTem(`SELECT p.id::text AS id, p.tem_id::text AS tem_id, COALESCE(p.updated_date, p.created_date) AS tg, p.sl_sua_luc_luu, p.sl_huy_luc_luu
              FROM phan_loai_loi p WHERE p.tem_id = ANY($1::uuid[])`) : [],
    coBang.has('nhan_sua') ? theoTem(`SELECT x.*, x.id::text AS id, x.tem_id::text AS tem_id, nd.ho_ten AS nguoi, nh.ho_ten AS nguoi_huy
              FROM nhan_sua x LEFT JOIN nguoi_dung nd ON nd.id = x.created_by LEFT JOIN nguoi_dung nh ON nh.id = x.nguoi_huy_id
             WHERE x.tem_id = ANY($1::uuid[]) ORDER BY x.created_date`) : [],
    // Mọi dòng của các phiếu giao có tem của phần in này (kể cả tem phần khác nằm chung phiếu) + SL còn giao hiện tại của từng tem.
    theoTem(`SELECT gh.id::text AS id, gh.ma_phieu_giao, gh.trang_thai, gh.created_date, gt.tem_id::text AS tem_id, gt.so_luong_giao, t.ma_tem, t.trang_thai AS tt_tem,
                    COALESCE((to_jsonb(t)->>'da_tich_giao')::boolean, true) AS da_tich,
                    CASE WHEN gt.nguon = 'SUA' THEN COALESCE(t.sl_oqc_dat_sua,0) - COALESCE(t.sl_da_giao_sua,0)
                         ELSE (COALESCE(t.sl_oqc_dat,0) - COALESCE(t.sl_oqc_dat_sua,0)) - (COALESCE(t.sl_da_giao,0) - COALESCE(t.sl_da_giao_sua,0)) END AS con,
                    (SELECT string_agg(DISTINCT g2.ma_phieu_giao, ', ') FROM giao_hang_tem y JOIN giao_hang g2 ON g2.id = y.giao_hang_id
                      WHERE y.tem_id = t.id AND g2.trang_thai <> 'HUY') AS phieu_khac
               FROM giao_hang gh JOIN giao_hang_tem gt ON gt.giao_hang_id = gh.id JOIN tem t ON t.id = gt.tem_id
              WHERE gh.id IN (SELECT g3.giao_hang_id FROM giao_hang_tem g3 WHERE g3.tem_id = ANY($1::uuid[])) ORDER BY gh.created_date`),
    vet('lenh_san_xuat', lenhIds, ['HUY_LENH', 'GOP_VAO_LENH', 'RELEASE_2', 'HUY_RELEASE_2', 'MO_LAI_LENH']),
    vet('phieu_san_xuat', phieu.map((p) => p.id), ['HUY_XAC_NHAN_CHAY', 'CHAY_HOAN_TAT', 'DONG_LENH_SX', 'MO_LAI_LENH_SX', 'MO_LAI_XAC_NHAN_CHAY']),
    vet('tem', temIds, ['HUY_IN_TEM', 'MO_LAI_TEM_IN', 'HUY_PHAN_LOAI_LOI', 'TICH_GIAO', 'BO_TICH_GIAO', 'MO_LAI_TICH_GIAO']),
  ]);
  const [hKcs, hSua, hOqc, hGiao] = await Promise.all([
    vet('kcs', kcs.map((x) => x.id), ['HUY_XAC_NHAN']), vet('sua', sua.map((x) => x.id), ['HUY_XAC_NHAN']), vet('oqc', oqc.map((x) => x.id), ['HUY_XAC_NHAN']),
    vet('giao_hang', [...new Set(dongGiao.map((g) => g.id))], ['HUY_PHIEU_GIAO']),
  ]);
  const temMap = new Map(tem.map((t) => [t.id, t]));
  const goc = (id) => (temMap.get(id) || {}).tem_goc_id || id;

  const ra = [];
  for (const l of lenh) {
    const nodes = [];
    const them = (loai, id, o) => { const x = { key: `${loai}:${id}`, loai, id, trang_thai: o.huy ? 'HUY' : 'SONG', huy: null, chan: null, can: [], ...o }; nodes.push(x); return x; };
    const vl = aLenh.get(l.id) || [];
    const lHuy = l.trang_thai === 'HUY';
    const eHuy = cuoi(vl.filter((a) => ['HUY_LENH', 'GOP_VAO_LENH', 'MO_LAI_LENH'].includes(a.hanh_dong)));
    // Lệnh nguồn đã GỘP vào lệnh khác: tem + SL đã dời sang lệnh đích ⇒ không phải luồng bị hủy.
    if (lHuy && eHuy && eHuy.hanh_dong === 'GOP_VAO_LENH') continue;
    const giaCong = l.ma_loai_chuyen === 'GIA_CONG';
    const nLenh = them('LENH', l.id, {
      ten: l.ma_lenh_san_xuat, mo_ta: `${l.ma_chuyen || 'chưa gán chuyền'} · ${N(l.so_luong_release)} pcs`, tg: l.created_date,
      huy: lHuy ? (eHuy && eHuy.hanh_dong === 'HUY_LENH' ? huyTu(eHuy) : { tg: l.updated_date, nguoi: l.nguoi_sua, ly_do: null }) : null,
      chan: lHuy && !(eHuy && eHuy.hanh_dong === 'HUY_LENH') ? 'Lệnh bị hủy theo đường khác (hủy phần in / trả về kế hoạch…) — không mở lại ở đây' : null,
    });
    if (lHuy) {
      const tu = (/HỦY TÙY CHỌN từ ([A-Z_0-9]+)/.exec(String((eHuy && eHuy.gia_tri_moi && eHuy.gia_tri_moi.ly_do) || '')) || [])[1];
      const r2 = cuoi(vl.filter((a) => ['RELEASE_2', 'HUY_RELEASE_2'].includes(a.hanh_dong)));
      nLenh.ve = giaCong ? 'GIA_CONG' : (tu ? tu !== 'RELEASE_1' : (r2 && r2.hanh_dong === 'RELEASE_2')) ? 'RELEASE_2' : 'RELEASE_1';
    }
    const cungLenh = (x) => lHuy && ms(x.updated_date) === ms(l.updated_date); // hủy kèm trong transaction hủy lệnh

    const dsPhieu = phieu.filter((p) => p.lenh_id === l.id);
    for (const p of dsPhieu) {
      const vp = aPhieu.get(p.id) || [];
      const e = cuoi(vp.filter((a) => a.hanh_dong === 'HUY_XAC_NHAN_CHAY'));
      const huy = p.trang_thai !== 'HUY' ? null : (e && !cungLenh(p) ? huyTu(e) : { ...(nLenh.huy || {}), tg: p.updated_date });
      const x = them('PHIEU', p.id, {
        ten: p.ma_phieu_san_xuat || 'Phiếu chạy', mo_ta: p.ma_chuyen || '', tg: p.tg_bd, huy,
        chan: huy && !e && !cungLenh(p) ? 'Phiếu bị hủy theo đường khác — không mở lại ở đây' : null,
      });
      if (huy) {
        // Trạng thái trước lúc hủy: "Lùi về trạm" mở lại phiếu đã hoàn tất RỒI mới hủy ngay sau đó ⇒ trước đó là HOÀN TẤT.
        const truoc = vp.filter((a) => a.hanh_dong !== 'HUY_XAC_NHAN_CHAY' && ms(a.thoi_gian) <= ms(huy.tg) + 1000);
        const xong = cuoi(truoc.filter((a) => ['CHAY_HOAN_TAT', 'DONG_LENH_SX'].includes(a.hanh_dong)));
        const c = cuoi(truoc);
        const moRoiHuy = c && c.hanh_dong === 'MO_LAI_LENH_SX' && e && c.nguoi_thuc_hien_id === e.nguoi_thuc_hien_id && ms(e.thoi_gian) - ms(c.thoi_gian) < 60000;
        const hoanTat = cungLenh(p) ? !!p.tg_kt : (moRoiHuy || (c && ['CHAY_HOAN_TAT', 'DONG_LENH_SX'].includes(c.hanh_dong)));
        x.ve = hoanTat ? 'HOAN_TAT' : 'DANG_CHAY';
        x.tg_kt = hoanTat ? ((xong && xong.thoi_gian) || p.tg_kt) : null;
      }
      x.ket_qua = p.trang_thai !== 'HUY' ? p.trang_thai : x.ve;
      const cv = cuoi(vp); // phiếu còn chạy do bị MỞ LẠI (lùi về trạm mở phiếu đã hoàn tất rồi dừng ở đó) ⇒ nhắc đóng lại
      if (p.trang_thai === 'DANG_CHAY' && cv && cv.hanh_dong === 'MO_LAI_LENH_SX') x.mo_tu = cv.thoi_gian;
    }

    const phieuIds = new Set(dsPhieu.map((p) => p.id));
    const temLenh = tem.filter((t) => phieuIds.has(t.phieu_id));
    const idLenh = new Set(temLenh.map((t) => t.id));
    for (const t of temLenh.filter((y) => !y.tem_goc_id)) {
      const e = cuoi((aTem.get(t.id) || []).filter((a) => ['HUY_IN_TEM', 'MO_LAI_TEM_IN'].includes(a.hanh_dong)));
      const huy = t.trang_thai !== 'HUY' ? null : (e && e.hanh_dong === 'HUY_IN_TEM' && !cungLenh(t) ? huyTu(e) : { ...(nLenh.huy || {}), tg: t.updated_date });
      const x = them('TEM', t.id, { ten: t.ma_tem, mo_ta: `In ${N(t.so_luong)}`, tg: t.created_date, nguoi: t.nguoi_in, huy, tem_goc: t.id, phieu_id: t.phieu_id });
      if (huy) {
        x.theo_lenh = cungLenh(t);
        if (giaCong) x.chan = 'Tem gia công — nhận lại hàng ở Kế hoạch › Gia công';
        else if (!x.theo_lenh && !(e && e.hanh_dong === 'HUY_IN_TEM')) x.chan = 'Tem bị hủy theo đường khác (gộp tem / hủy phần in) — không mở lại ở đây';
      }
    }
    const cua = (ds) => ds.filter((x) => idLenh.has(x.tem_id));
    const chua = (t) => N(t.so_luong) + N(t.sl_chenh_lech) - N(t.sl_kcs_dat) - N(t.sl_kcs_sua) - N(t.sl_kcs_huy);
    for (const k of cua(kcs)) {
      const e = cuoi(hKcs.get(k.id));
      const g = (e && e.gia_tri_moi) || {};
      const t = temMap.get(k.tem_id);
      const con17 = g.tem_con_id ? temMap.get(g.tem_con_id) : tem.find((y) => y.kcs_tach_id === k.id);
      const chan = !e ? null
        : g.nguon === 'OQC_TRA_VE_KCS' ? 'Lượt tự hủy do OQC trả về KCS — kiểm lại ở màn KCS'
          : g.tru_huy_pll ? 'Lượt hủy bằng cách trừ vào phân loại lỗi — kiểm lại ở màn KCS'
            : chua(t) < N(k.so_luong_kiem) - N(k.so_luong_chenh_lech) ? 'Phần hàng này đã được kiểm lại bằng lượt khác' : null;
      them('KCS', k.id, {
        ten: 'KCS', mo_ta: `Kiểm ${N(k.so_luong_kiem)} · đạt ${N(k.so_luong_dat)}${N(k.so_luong_kiem) - N(k.so_luong_dat) ? ` · hư ${N(k.so_luong_kiem) - N(k.so_luong_dat)}` : ''}`,
        phu: con17 ? `Tem 17: ${con17.ma_tem}` : null, tg: k.created_date, nguoi: k.nguoi, huy: e ? huyTu(e) : null, tem_goc: goc(k.tem_id), tem_id: k.tem_id, sinh: con17 ? con17.id : null, chan,
      });
    }
    for (const p of cua(pll)) them('PLL', p.id, { ten: 'Phân loại lỗi', mo_ta: `Sửa ${N(p.sl_sua_luc_luu)} · hủy ${N(p.sl_huy_luc_luu)}`, tg: p.tg, tem_goc: goc(p.tem_id), tem_id: p.tem_id });
    const daPll = new Set(pll.map((p) => p.tem_id));
    for (const t of temLenh) {
      const e = cuoi((aTem.get(t.id) || []).filter((a) => a.hanh_dong === 'HUY_PHAN_LOAI_LOI'));
      if (!e || daPll.has(t.id)) continue;
      const cu = e.gia_tri_cu || {};
      them('PLL', e.id, { ten: 'Phân loại lỗi', mo_ta: `Sửa ${N(cu.sl_kcs_sua)} · hủy ${N(cu.sl_kcs_huy)}`, tg: null, huy: huyTu(e), tem_goc: goc(t.id), tem_id: t.id,
        chan: (cu.dong || []).length ? null : 'Phiếu cũ không có dòng mã lỗi — phân loại lại' });
    }
    for (const n of cua(nhanSua)) {
      them('NHAN_SUA', n.id, { ten: 'Nhận sửa', mo_ta: `Nhận ${N(n.so_luong)}`, tg: n.created_date, nguoi: n.nguoi, huy: n.da_huy ? { tg: n.tg_huy, nguoi: n.nguoi_huy, ly_do: n.ly_do_huy } : null,
        tem_goc: goc(n.tem_id), tem_id: n.tem_id });
    }
    for (const s of cua(sua)) {
      const e = cuoi(hSua.get(s.id));
      const con17 = temMap.get(String(s.tem_con_id || ((e && e.gia_tri_moi) || {}).tem_con_id || ''));
      them('SUA', s.id, { ten: 'Sửa', mo_ta: `Đạt ${N(s.so_luong_sua_dat)} · hủy ${N(s.so_luong_sua_huy)}`, phu: con17 ? `Tem 17: ${con17.ma_tem}` : null, tg: s.created_date, nguoi: s.nguoi,
        huy: e ? huyTu(e) : null, tem_goc: goc(s.tem_id), tem_id: s.tem_id, sinh: con17 ? con17.id : null });
    }
    for (const o of cua(oqc)) {
      const e = cuoi(hOqc.get(o.id));
      them('OQC', o.id, { ten: 'OQC', mo_ta: `Mẫu ${N(o.so_luong_kiem)} · qua giao ${N(o.sl_qua_giao ?? o.so_luong_dat)}`, phu: temMap.get(o.tem_id).tem_goc_id ? `Tem ${temMap.get(o.tem_id).ma_tem}` : null,
        tg: o.created_date, nguoi: o.nguoi, huy: e ? huyTu(e) : null, tem_goc: goc(o.tem_id), tem_id: o.tem_id });
    }
    for (const t of temLenh) {
      const v = (aTem.get(t.id) || []).filter((a) => /TICH_GIAO$/.test(a.hanh_dong));
      const e = cuoi(v);
      if (!t.da_tich_giao && !(e && e.hanh_dong === 'BO_TICH_GIAO')) continue;
      const lan = cuoi(v.filter((a) => a.hanh_dong !== 'BO_TICH_GIAO'));
      them('TICH', t.id, { ten: 'GN tích tem', mo_ta: t.tem_goc_id ? `Tem ${t.ma_tem}` : '', tg: t.da_tich_giao ? t.tg_tich_giao : lan && lan.thoi_gian, nguoi: lan && lan.nguoi,
        huy: t.da_tich_giao ? null : huyTu(e), tem_goc: goc(t.id), tem_id: t.id });
    }
    for (const id of [...new Set(dongGiao.filter((g) => idLenh.has(g.tem_id)).map((g) => g.id))]) {
      const ds = dongGiao.filter((g) => g.id === id);
      const cuaMinh = ds.filter((g) => idLenh.has(g.tem_id));
      const khac = ds.filter((g) => !idLenh.has(g.tem_id));
      const e = cuoi(hGiao.get(id));
      const huy = ds[0].trang_thai === 'HUY' ? (e ? huyTu(e) : { tg: null, nguoi: null, ly_do: null }) : null;
      // Tem đã nằm ở phiếu khác còn hiệu lực ⇒ mở lại phiếu này là giao 2 lần.
      const vuong = ds.filter((g) => g.phieu_khac || (!idLenh.has(g.tem_id) && (g.tt_tem === 'HUY' || !g.da_tich || N(g.con) < N(g.so_luong_giao))));
      const phieuKhac = [...new Set(vuong.map((g) => g.phieu_khac).filter(Boolean))];
      them('GIAO', id, {
        ten: ds[0].ma_phieu_giao, mo_ta: `${cuaMinh.reduce((a, g) => a + N(g.so_luong_giao), 0)} pcs`, phu: khac.length ? `+ ${khac.length} tem phần khác` : null, tg: ds[0].created_date, huy,
        tem_gocs: [...new Set(cuaMinh.map((g) => goc(g.tem_id)))], tem_ids: cuaMinh.map((g) => g.tem_id),
        chan: huy && vuong.length ? (phieuKhac.length ? `${vuong.length}/${ds.length} tem của phiếu đã giao bằng phiếu ${phieuKhac.join(', ')} — lập phiếu giao mới cho tem còn lại`
          : `${vuong.length}/${ds.length} tem (phần khác) của phiếu chưa sẵn sàng giao lại — lập phiếu giao mới`) : null,
      });
    }

    // Bước phải mở cùng.
    const theoKey = new Map(nodes.map((x) => [x.key, x]));
    const khung = (temGoc) => { const t = theoKey.get(`TEM:${temGoc}`); return [t, t && theoKey.get(`PHIEU:${t.phieu_id}`), nLenh].filter((x) => x && x.huy); };
    // Tem mà 1 bước ăn hàng: OQC / tích / giao của tem 17 ⇒ bước đã SINH ra tem 17 đó; còn lại ⇒ mọi bước của chính tem.
    const truocCua = (x, temId) => {
      const t = temMap.get(temId);
      return nodes.filter((y) => y !== x && !LA_KHUNG.has(y.loai) && HANG[y.loai] < HANG[x.loai] && (y.tem_id === temId || (t && t.tem_goc_id && y.sinh === temId)));
    };
    for (const x of nodes) {
      if (!x.huy) continue;
      let c;
      if (x.loai === 'LENH') c = [];
      else if (x.loai === 'PHIEU') c = nLenh.huy ? [nLenh] : [];
      else if (x.loai === 'TEM') c = khung(x.id).filter((y) => y !== x);
      else {
        const ids = x.loai === 'GIAO' ? x.tem_ids : [x.tem_id];
        c = [...ids.flatMap((id) => khung(goc(id))), ...ids.flatMap((id) => truocCua(x, id)).filter((y) => y.huy && ms(y.huy.tg) >= ms(x.huy.tg))];
      }
      x.can = [...new Set(c.map((y) => y.key))];
    }
    // Bước phải mở cùng mà bị chặn ⇒ bước này cũng chặn (lặp tới khi hết đổi — chuỗi ≤ 10 tầng).
    for (let doi = true; doi;) {
      doi = false;
      for (const x of nodes) {
        const v = x.huy && !x.chan && x.can.map((k) => theoKey.get(k)).find((y) => y.chan);
        if (v) { x.chan = `Vướng bước trước (${v.ten}): ${v.chan}`; doi = true; }
      }
    }
    const daHuy = nodes.filter((x) => x.huy);
    if (!daHuy.length) continue;
    const xep = daHuy.filter((x) => x.huy.tg).sort((a, b) => ms(b.huy.tg) - ms(a.huy.tg));
    const luot = [];
    for (const x of xep) { if (luot.length && ms(luot[luot.length - 1].huy.tg) - ms(x.huy.tg) > LIEN_NHAU_MS) break; luot.push(x); }
    const phieuMo = luot.length ? nodes.filter((x) => x.mo_tu && ms(x.mo_tu) >= ms(luot[luot.length - 1].huy.tg) - LIEN_NHAU_MS && ms(x.mo_tu) <= ms(luot[0].huy.tg) + LIEN_NHAU_MS) : [];
    const trongLuot = new Set(luot.filter((x) => !x.chan).map((x) => x.key));
    // Bỏ khỏi mặc định bước còn thiếu bước trước ngoài lượt.
    for (let doi = true; doi;) { doi = false; for (const k of trongLuot) if (theoKey.get(k).can.some((c) => !trongLuot.has(c))) { trongLuot.delete(k); doi = true; } }
    const vuong = lHuy ? await xungDot(l) : { xung_dot: [], canh_bao: [] };
    if (phieuMo.length) vuong.canh_bao.push(`Phiếu ${phieuMo.map((x) => x.ten).join(', ')} đang chạy lại từ lúc lùi — mở lại xong nhớ bấm Chạy hoàn tất nếu đã in đủ`);
    ra.push({
      id: l.id, ma_lenh_san_xuat: l.ma_lenh_san_xuat, trang_thai: l.trang_thai, ma_chuyen: l.ma_chuyen, so_luong_release: l.so_luong_release, ngay_ke_hoach: l.ngay_ke_hoach,
      giai_doan: l.giai_doan, so_phan_in: l.so_phan_in, nodes, mac_dinh: [...trongLuot],
      luot_huy: luot.length ? { tg: luot[0].huy.tg, nguoi: luot[0].huy.nguoi, ly_do: luot[0].huy.ly_do, so: luot.length } : null, ...vuong,
    });
  }
  ra.sort((a, b) => ms(b.luot_huy && b.luot_huy.tg) - ms(a.luot_huy && a.luot_huy.tg));
  return { lenh: ra };
}

// Lệnh khác đang giữ đợt vải của lệnh đã hủy (cùng công đoạn) + có đủ chỗ mở lại không.
async function xungDot(l) {
  const planningRepo = require('../planning/planning.repository');
  const dot = await q1(`SELECT l.dot_vai_ve_id::text AS id, COALESCE(l.so_luong, 0)::int AS so_luong, d.ma_dot_vai, d.barcode, d.trang_thai FROM lenh_sx_dot_vai l
    JOIN dot_vai_ve d ON d.id = l.dot_vai_ve_id WHERE l.lenh_san_xuat_id = $1 AND COALESCE(l.so_luong, 0) > 0`, [l.id]);
  const canhBao = [];
  if (l.so_phan_in > 1) canhBao.push(`Lệnh gom ${l.so_phan_in} phần in — mở lại là mở cho cả các phần in đó`);
  if (dot.some((d) => d.trang_thai === 'DA_HUY')) canhBao.push('Có đợt vải của lệnh đã bị hủy — mở lại đợt vải trước');
  if (!dot.length) return { xung_dot: [], canh_bao: canhBao };
  const con = Object.fromEntries((await planningRepo.getDotVaiRemaining(dot.map((d) => d.id), l.giai_doan)).map((r) => [r.id, N(r.con_release)]));
  const thieu = dot.filter((d) => con[d.id] < d.so_luong);
  if (!thieu.length) return { xung_dot: [], canh_bao: canhBao };
  const rows = await q1(`
    SELECT ls.id::text AS id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.ngay_ke_hoach, cs.ma_chuyen, nd.ho_ten AS nguoi_lap, ls.created_date,
           SUM(COALESCE(x.so_luong, 0))::int AS so_luong, jsonb_object_agg(x.dot_vai_ve_id, COALESCE(x.so_luong, 0)) AS theo_dot,
           EXISTS (SELECT 1 FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ls.id AND p.trang_thai <> 'HUY') AS co_phieu
      FROM lenh_sx_dot_vai x JOIN lenh_san_xuat ls ON ls.id = x.lenh_san_xuat_id LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id LEFT JOIN nguoi_dung nd ON nd.id = ls.created_by
     WHERE x.dot_vai_ve_id = ANY($1::uuid[]) AND ls.trang_thai <> 'HUY' AND ls.id <> $2 AND ${gdSql('ls')} = $3 AND COALESCE(x.so_luong, 0) > 0
     GROUP BY ls.id, cs.ma_chuyen, nd.ho_ten ORDER BY ls.created_date DESC`, [thieu.map((d) => d.id), l.id, l.giai_doan]);
  return {
    canh_bao: canhBao, dot_thieu: thieu.map((d) => ({ id: d.id, ma: d.barcode || d.ma_dot_vai, can: d.so_luong, con: con[d.id] })),
    xung_dot: rows.map(({ co_phieu: cp, ...r }) => ({ ...r, huy_duoc: !cp && ['RELEASE_1', 'RELEASE_2', 'GIA_CONG'].includes(r.trang_thai), ten_tram: TEN_TRAM_HUY[r.trang_thai] || r.trang_thai })),
  };
}

// Thứ tự chạy: khung (lệnh → phiếu → tem) rồi các bước sau theo NGƯỢC lúc hủy (hủy sau cùng = làm trước nhất).
function xepThuTu(ds) {
  const kh = (x) => (LA_KHUNG.has(x.loai) ? HANG[x.loai] : 3);
  return [...ds].sort((a, b) => kh(a) - kh(b) || ms(b.huy.tg) - ms(a.huy.tg) || HANG[a.loai] - HANG[b.loai]);
}

async function chayNode(x, ly, actorId, gomErp) {
  const quality = require('../quality/quality.service');
  const production = require('../production/production.service');
  const delivery = require('../delivery/delivery.service');
  switch (x.loai) {
    case 'LENH': return require('../planning/planning.service').moLaiLenh(x.id, { trangThai: x.ve, lyDo: ly, gomErp }, actorId);
    case 'PHIEU': return production.moLaiXacNhanChay(x.id, { trangThai: x.ve, tgKt: x.tg_kt, lyDo: ly }, actorId);
    case 'TEM': return production.reopenPrintTem(x.id, ly, actorId, { boQuaKhoa: true, huyTheoLenh: x.theo_lenh, gomErp });
    case 'KCS': return quality.moLaiKcs(x.id, ly, actorId, { gomErp });
    case 'PLL': return require('../quality/phanloailoi.service').moLai(x.id, ly, actorId);
    case 'NHAN_SUA': return require('../quality/nhansua.service').moLaiNhanSua(x.id, ly, actorId);
    case 'SUA': return quality.moLaiSua(x.id, ly, actorId, { gomErp });
    case 'OQC': return quality.moLaiOqc(x.id, ly, actorId, { gomErp });
    case 'TICH': return delivery.moLaiTich(x.id, ly, actorId, { gomErp });
    case 'GIAO': return delivery.moLaiPhieuGiao(x.id, ly, actorId, { gomErp });
    default: throw new AppError(`Bước không hỗ trợ: ${x.loai}`, { status: 422, errorCode: 'BUOC_LA' });
  }
}

// Gửi ERP lần lượt từng việc, không ném lỗi (lỗi đã nằm ở Cài đặt API › Lịch sử + hàng đợi tự gửi lại).
async function guiErpTuanTu(ds, maLenh) {
  for (const v of ds) {
    try { await v.gui(); } catch (e) { console.error(`[mo-lai-luong] ERP ${maLenh} · ${v.ten}: ${e.message}`); } // eslint-disable-line no-await-in-loop
  }
}

async function moLai(phanInId, { lenhId, chon, huyLenh, lyDo: lyVao } = {}, actorId) {
  const ly0 = String(lyVao || '').trim();
  if (!ly0) throw new AppError('Phải nhập lý do mở lại', { status: 422, errorCode: 'NO_LY_DO' });
  const l = (await docLuong(phanInId)).lenh.find((x) => x.id === lenhId);
  if (!l) throw new AppError('Lệnh này không có bước nào đã hủy để mở lại — tải lại trang', { status: 404, errorCode: 'NOT_FOUND' });
  const theoKey = new Map(l.nodes.map((x) => [x.key, x]));
  const keys = new Set((Array.isArray(chon) ? chon : []).map(String));
  if (!keys.size) throw new AppError('Chọn ít nhất một bước để mở lại', { status: 422, errorCode: 'CHUA_CHON' });
  for (const k of keys) {
    const x = theoKey.get(k);
    if (!x || !x.huy) throw new AppError('Có bước không còn ở trạng thái đã hủy — tải lại sơ đồ', { status: 409, errorCode: 'DA_DOI' });
    if (x.chan) throw new AppError(`${x.ten}: ${x.chan}`, { status: 409, errorCode: 'KHONG_MO_DUOC' });
    const t = x.can.find((c) => !keys.has(c));
    if (t) throw new AppError(`${x.ten} cần mở cùng bước trước: ${theoKey.get(t).ten}`, { status: 422, errorCode: 'THIEU_BUOC_TRUOC' });
  }
  const ds = xepThuTu([...keys].map((k) => theoKey.get(k)));
  const canHuy = keys.has(`LENH:${l.id}`) ? (l.dot_thieu || []) : [];
  const dsHuy = canHuy.length ? l.xung_dot.filter((x) => (Array.isArray(huyLenh) ? huyLenh : []).includes(x.id)) : [];
  if (canHuy.length) {
    const khong = dsHuy.find((x) => !x.huy_duoc);
    if (khong) throw new AppError(`Lệnh ${khong.ma_lenh_san_xuat} đã chạy — không hủy ở đây, dùng "Lùi về trạm" của lệnh đó trước`, { status: 409, errorCode: 'LENH_DA_CHAY' });
    // Kiểm đủ chỗ TRƯỚC khi hủy lệnh nào.
    const d = canHuy.find((x) => x.con + dsHuy.reduce((a, h) => a + N((h.theo_dot || {})[x.id]), 0) < x.can);
    if (d) {
      throw new AppError(`Đợt ${d.ma} còn ${d.con} pcs, cần ${d.can} — đang nằm ở lệnh ${l.xung_dot.map((x) => x.ma_lenh_san_xuat).join(', ')}, phải hủy lệnh đó trước`,
        { status: 409, errorCode: 'VUOT_SL_VAI' });
    }
  }
  const ly = `[Mở lại luồng] ${ly0}`;
  const xong = []; const gomErp = []; let loi = null;
  for (const v of [...dsHuy.map((h) => ({ huy_lenh: h })), ...ds]) {
    try {
      if (v.huy_lenh) {
        await require('../planning/planning.service').rollbackLenh(v.huy_lenh.id, { target: 'RELEASE_1', lyDo: `${ly} (mở lại ${l.ma_lenh_san_xuat})` }, actorId); // eslint-disable-line no-await-in-loop
        xong.push(`Hủy lệnh ${v.huy_lenh.ma_lenh_san_xuat}`);
      } else {
        await chayNode(v, ly, actorId, gomErp); // eslint-disable-line no-await-in-loop
        xong.push(`${v.ten}${v.loai === 'TEM' ? '' : ` ${v.mo_ta || ''}`}`.trim());
      }
    } catch (e) {
      loi = { buoc: v.huy_lenh ? `Hủy lệnh ${v.huy_lenh.ma_lenh_san_xuat}` : v.ten, message: e.message, errorCode: e.errorCode || null };
      if (!e.errorCode) console.error('[mo-lai-luong]', e);
      break;
    }
  }
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, 'QUAN_TRI_MO_LAI_LUONG', $2::jsonb, $3::jsonb, $4, clock_timestamp(), $4)`.replace(/\s+/g, ' '),
    [l.id, JSON.stringify({ lenh: l.ma_lenh_san_xuat, trang_thai: l.trang_thai }),
      JSON.stringify({ phan_in_id: phanInId, ly_do: ly0, chon: ds.map((x) => x.key), huy_lenh: dsHuy.map((x) => x.ma_lenh_san_xuat), da_xong: xong, loi }), actorId]);
  const erp = guiErpTuanTu(gomErp, l.ma_lenh_san_xuat);
  if (module.exports._choErp) await erp; // chỉ kiểm thực
  sockets.emit('workflow:updated', { lenhId: l.id });
  sockets.emit('production:updated', { lenhId: l.id, action: 'mo-lai-luong' });
  sockets.emit('quality:updated', { lenhId: l.id });
  sockets.emit('dashboard:refresh', {});
  return { ma_lenh: l.ma_lenh_san_xuat, tong: ds.length + dsHuy.length, xong, loi, so_gui_erp: gomErp.length };
}

module.exports = { docLuong, moLai, _choErp: false };
