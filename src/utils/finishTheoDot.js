'use strict';

// ─── FINISH THEO ĐỢT VẢI (17/12/2026) — hàm THUẦN dựng dòng đợt của 1 phần in ─────────────────────────────────────────
// Dữ liệu thô đọc ở `modules/finish/finishTheoDot.js`. Người dùng chốt:
//   · Số tem (in · kiểm · sửa · giao) gắn theo LỆNH, đợt nối lệnh N–N ⇒ các đợt CÙNG LOẠI (Số lượng / Bổ sung) chung 1 lệnh
//     GỘP 1 DÒNG ("Đợt A + B", SLNV cộng) — số đúng tuyệt đối, không chia ước lượng.
//   · Lệnh lẫn cả đợt Số lượng + đợt Bổ sung: tách theo SL bổ sung GHI TRÊN TEM (`tem.sl_bo_sung_cty/khach`, mig 135) —
//     tem có phần bổ sung b / SL tem n ⇒ b/n mọi số của tem (cả tem con 17) vào dòng Bổ sung, phần còn lại vào dòng Số lượng
//     (cùng luật `production.repository.soPhanSlBs`). Tem gia công 13 có `dot_vai_ve_id` ⇒ đúng đợt đó.
//   · SLĐH lặp ở mọi dòng (số của phần in).
//   · Tổng SL hủy = hủy thẳng ở KCS / Phân loại lỗi + sửa hủy (vải hư / thiếu lúc in ở cột riêng).
// Định nghĩa từng số (cùng nguồn Danh sách finish `quality/finishPhanIn.sqlFinish` + Báo cáo kiểm hàng):
//   · SL IN = SL tem GỐC đi KCS (bỏ tem công đoạn không KCS `cong_doan_dau`) · SL thiếu / hư = `vai_huy` THIEU / HUY.
//   · SL kiểm / kiểm hư / kiểm dư / kiểm thiếu / mẫu = LƯỢT KCS chưa hủy xác nhận (đạt + hư + hủy · hư + hủy · chênh lệch + / − · mẫu).
//   · SL sửa = hư đã phân loại đi sửa (`sl_kcs_sua` tem gốc) · sửa đạt / sửa hủy = `sl_sua_dat` / `sl_sua_huy`.
//   · Bốc mẫu = lượt OQC chưa hủy (SL kiểm = mẫu bốc, SL đạt) · SL giao = SL qua OQC của tem đã GN tích giao.

const so = (v) => Number(v) || 0;
const BS = 'BO_SUNG';
const loaiDot = (d) => (d.ma_loai === BS ? 'BS' : 'SL');
const CHET = new Set(['DA_GOP', 'DA_HUY']);

// Cột số cộng được của 1 dòng đợt (thứ tự = thứ tự cột modal / Excel).
const COT_SO = [
  'sl_thieu', 'sl_hu', 'sl_in', 'sl_kiem', 'sl_kiem_hu', 'sl_kiem_thieu', 'sl_kiem_du', 'sl_mau',
  'sl_sua', 'sl_sua_dat', 'sl_sua_huy', 'sl_huy_kcs', 'tong_huy', 'sl_kcs_dat', 'boc_mau', 'boc_mau_dat', 'sl_giao', 'dm_test', 'sl_da_giao',
];

function timGoc(cha, x) {
  let r = x;
  while (cha.get(r) !== r) r = cha.get(r);
  let c = x;
  while (cha.get(c) !== r) { const n = cha.get(c); cha.set(c, r); c = n; }
  return r;
}

const soSanh = (a, b) => String(a || '').localeCompare(String(b || ''), 'vi', { numeric: true });
// Tem `t` in SAU tem `c` (chọn máy in lần cuối): tem gốc thắng tem con; cùng loại ⇒ giờ tạo tem muộn hơn.
const tgSo = (x) => (x ? new Date(x).getTime() || 0 : 0);
const laSauHon = (t, c) => {
  if (!c) return true;
  if (!t.tem_goc_id !== !c.tem_goc_id) return !t.tem_goc_id;
  return tgSo(t.tg_tao_tem) > tgSo(c.tg_tao_tem);
};

/**
 * @param {object} p
 * @param {object} p.pin    thông tin phần in (so_luong_don_hang …)
 * @param {Array}  p.dots   đợt của phần in { id, ma_dot_vai, barcode, trang_thai, ma_loai, ten_loai, sl_vai, ngay_vai_ve, han_giao_hang, tinh_slnv }
 * @param {Array}  p.links  { lenh_id, dot_id, sl_release, ma_lenh, trang_thai, chuyen_kh }
 * @param {Array}  p.tems   tem của phần in { id, goc, tem_goc_id, dot_vai_ve_id, lenh_id, so_luong, cong_doan_dau, sl_kcs_sua,
 *                          sl_kcs_huy, sl_kcs_dat, sl_sua_dat, sl_sua_huy, sl_oqc_dat, da_tich_giao, bs, ma_chuyen, phieu_id,
 *                          tg_bd, tg_kt, ngay_sx, tho_in } + số lượt KCS (kcs_dat, kcs_loi, kcs_huy, kcs_du, kcs_thieu,
 *                          kcs_mau) và OQC (boc, boc_dat) đã gắn
 * @param {Array}  p.vai    { so_luong, loai, dot_vai_ve_id, lenh_id }
 * @param {Map}    p.dm     `${lenh_id}` → DM + TEST của lệnh × phần in này
 */
function dungDotFinish({ pin, dots = [], links = [], tems = [], vai = [], dm = new Map() }) {
  const dotTheoId = new Map(dots.map((d) => [String(d.id), d]));
  // ── Gom đợt: cùng loại + chung lệnh ⇒ 1 nhóm (union-find) ──
  const cha = new Map(dots.map((d) => [String(d.id), String(d.id)]));
  const dotCuaLenh = new Map();
  links.forEach((l) => {
    const k = String(l.lenh_id);
    if (!dotTheoId.has(String(l.dot_id))) return;
    if (!dotCuaLenh.has(k)) dotCuaLenh.set(k, []);
    dotCuaLenh.get(k).push(l);
  });
  dotCuaLenh.forEach((ls) => {
    ['SL', 'BS'].forEach((loai) => {
      const ds = ls.map((l) => String(l.dot_id)).filter((id) => loaiDot(dotTheoId.get(id)) === loai);
      for (let i = 1; i < ds.length; i += 1) {
        const a = timGoc(cha, ds[0]); const b = timGoc(cha, ds[i]);
        if (a !== b) cha.set(b, a);
      }
    });
  });

  const nhom = new Map();
  const nhomCua = (dotId) => {
    const g = timGoc(cha, String(dotId));
    if (!nhom.has(g)) {
      nhom.set(g, {
        khoa: g, loai: loaiDot(dotTheoId.get(g)), dots: [], lenh: new Map(), cuoi: null, chuyenKh: new Map(), tho: new Set(),
        tg_bd: null, tg_kt: null, ngay_in_xong: null, sl_release: 0,
        ...Object.fromEntries(COT_SO.map((k) => [k, 0])),
      });
    }
    return nhom.get(g);
  };
  dots.forEach((d) => nhomCua(d.id).dots.push(d));
  links.forEach((l) => {
    if (!dotTheoId.has(String(l.dot_id))) return;
    const g = nhomCua(l.dot_id);
    g.lenh.set(String(l.lenh_id), l.ma_lenh);
    if (l.ma_chuyen_kh) g.chuyenKh.set(l.ma_chuyen_kh, { ma_chuyen: l.ma_chuyen_kh, ma_loai_chuyen: l.ma_loai_chuyen_kh || null });
    if (!CHET.has(dotTheoId.get(String(l.dot_id)).trang_thai)) g.sl_release += so(l.sl_release);
  });

  // Nhóm SL / BS của 1 lệnh (nhóm của đợt ĐẦU mỗi loại — các đợt cùng loại của lệnh đã chung 1 nhóm).
  const nhomLenh = (lenhId) => {
    const ls = dotCuaLenh.get(String(lenhId)) || [];
    const sl = ls.find((l) => loaiDot(dotTheoId.get(String(l.dot_id))) === 'SL');
    const bs = ls.find((l) => loaiDot(dotTheoId.get(String(l.dot_id))) === 'BS');
    return { sl: sl ? nhomCua(sl.dot_id) : null, bs: bs ? nhomCua(bs.dot_id) : null };
  };
  const khac = () => {
    if (!nhom.has('KHAC')) {
      nhom.set('KHAC', {
        khoa: 'KHAC', loai: 'SL', dots: [], lenh: new Map(), cuoi: null, chuyenKh: new Map(), tho: new Set(), tg_bd: null, tg_kt: null,
        ngay_in_xong: null, sl_release: 0, ...Object.fromEntries(COT_SO.map((k) => [k, 0])),
      });
    }
    return nhom.get('KHAC');
  };

  // Tỷ lệ bổ sung của tem GỐC (tem con 17 có SL 0 ⇒ theo tem gốc).
  const goc = new Map(tems.filter((t) => !t.tem_goc_id).map((t) => [String(t.id), t]));
  const tyLeBs = (t) => {
    const g = goc.get(String(t.goc)) || t;
    const n = so(g.so_luong);
    return n > 0 ? Math.min(so(g.bs), n) / n : 0;
  };
  // Phần (nhóm, hệ số) mà 1 tem đổ số vào.
  const phanCua = (t) => {
    const dTem = t.dot_vai_ve_id && dotTheoId.has(String(t.dot_vai_ve_id)) ? t.dot_vai_ve_id : null;
    if (dTem) return [[nhomCua(dTem), 1]];
    const { sl, bs } = nhomLenh(t.lenh_id);
    if (sl && bs) { const f = tyLeBs(t); return [[sl, 1 - f], [bs, f]].filter(([, h]) => h > 0); }
    if (sl || bs) return [[sl || bs, 1]];
    return [[khac(), 1]];
  };

  tems.forEach((t) => {
    const laGoc = !t.tem_goc_id;
    const v = {
      sl_in: laGoc && !t.cong_doan_dau ? so(t.so_luong) : 0,
      sl_kiem: so(t.kcs_dat) + so(t.kcs_loi) + so(t.kcs_huy),
      sl_kiem_hu: so(t.kcs_loi) + so(t.kcs_huy),
      sl_kiem_du: so(t.kcs_du), sl_kiem_thieu: so(t.kcs_thieu), sl_mau: so(t.kcs_mau),
      sl_kcs_dat: so(t.kcs_dat),
      sl_sua: laGoc ? so(t.sl_kcs_sua) : 0,
      sl_sua_dat: so(t.sl_sua_dat), sl_sua_huy: so(t.sl_sua_huy),
      sl_huy_kcs: laGoc ? so(t.sl_kcs_huy) : 0,
      boc_mau: so(t.boc), boc_mau_dat: so(t.boc_dat),
      sl_giao: t.da_tich_giao ? so(t.sl_oqc_dat) : 0,
      sl_da_giao: so(t.sl_da_giao), // SL trên phiếu giao ĐÃ GIAO (sổ cái) — mẫu DONE DELIVERY tách SL / BS
    };
    v.tong_huy = v.sl_huy_kcs + v.sl_sua_huy;
    phanCua(t).forEach(([g, h]) => {
      Object.entries(v).forEach(([k, x]) => { g[k] += x * h; });
      // IN NHIỀU MÁY ⇒ CHỈ LẤY MÁY IN LẦN CUỐI (17/12/2026, người dùng chốt): tem gốc in sau cùng (tem con chỉ dùng khi đợt không có tem gốc).
      if (t.ma_chuyen && laSauHon(t, g.cuoi)) g.cuoi = t;
      String(t.tho_in || '').split(',').map((s) => s.trim()).filter(Boolean).forEach((x) => g.tho.add(x));
      if (t.tg_bd && (!g.tg_bd || t.tg_bd < g.tg_bd)) g.tg_bd = t.tg_bd;
      if (t.tg_kt && (!g.tg_kt || t.tg_kt > g.tg_kt)) g.tg_kt = t.tg_kt;
      if (laGoc && t.ngay_sx && (!g.ngay_in_xong || t.ngay_sx > g.ngay_in_xong)) g.ngay_in_xong = t.ngay_sx;
    });
  });

  // Vải hư / thiếu: dòng gắn đợt ⇒ đúng đợt; không ⇒ theo lệnh (lệnh lẫn ⇒ phần Số lượng, như `soPhanSlBs`).
  vai.forEach((r) => {
    let g = null;
    if (r.dot_vai_ve_id && dotTheoId.has(String(r.dot_vai_ve_id))) g = nhomCua(r.dot_vai_ve_id);
    else if (r.lenh_id) { const x = nhomLenh(r.lenh_id); g = x.sl || x.bs; }
    if (!g) return;
    if (r.loai === 'THIEU') g.sl_thieu += so(r.so_luong); else g.sl_hu += so(r.so_luong);
  });
  // DM + TEST nhập ở Danh sách release SX (theo lệnh × phần in) ⇒ phần Số lượng của lệnh.
  dm.forEach((x, lenhId) => {
    const n = nhomLenh(lenhId); const g = n.sl || n.bs;
    if (g) g.dm_test += so(x);
  });

  const sldh = so(pin && pin.so_luong_don_hang);
  const dong = [...nhom.values()].map((g) => {
    const song = g.dots.filter((d) => !CHET.has(d.trang_thai));
    const ds = (song.length ? song : g.dots).slice().sort((a, b) => soSanh(a.ngay_vai_ve, b.ngay_vai_ve) || soSanh(a.barcode, b.barcode));
    const x = {
      khoa: g.khoa, loai: g.loai, ten_loai: g.loai === 'BS' ? 'Bổ sung' : 'Số lượng',
      dots: g.dots.map((d) => ({
        id: d.id, barcode: d.barcode || d.ma_dot_vai, ma_dot_vai: d.ma_dot_vai, trang_thai: d.trang_thai, sl_vai: so(d.sl_vai),
        ngay_vai_ve: d.ngay_vai_ve || null, han_giao_hang: d.han_giao_hang || null,
      })),
      // ERP có thể gửi 2 đợt cùng barcode ⇒ nhãn bỏ trùng.
      ma_dot: [...new Set(ds.map((d) => d.barcode || d.ma_dot_vai))].join(' + ') ||(g.khoa === 'KHAC' ? 'Không rõ đợt' : ''),
      chet: !song.length && g.khoa !== 'KHAC',
      ngay_vai_ve: ds.map((d) => d.ngay_vai_ve).filter(Boolean).sort()[0] || null,
      han_giao_hang: ds.map((d) => d.han_giao_hang).filter(Boolean).sort()[0] || null,
      sldh,
      // Kiếng ủi: đợt 4I chỉ In kiếng không tính SLNV (`tinh_slnv` = `luongSanXuat.dotTinhSlnvSql`).
      slnv: song.reduce((a, d) => a + (d.tinh_slnv === false ? 0 : so(d.sl_vai)), 0),
      sl_release: g.sl_release,
      lenh: [...g.lenh.values()].filter(Boolean).sort(soSanh),
      chuyen: g.cuoi ? g.cuoi.ma_chuyen : '',
      // Chuyền để lọc theo chip khu (Excel theo đợt): chuyền THẬT của tem in sau cùng (cùng nguồn chip Danh sách finish); chưa in ⇒
      //   chuyền KẾ HOẠCH của lệnh.
      chuyen_ds: g.cuoi ? [{ ma_chuyen: g.cuoi.ma_chuyen, ma_loai_chuyen: g.cuoi.ma_loai_chuyen || null }] : [...g.chuyenKh.values()],
      tho_in: [...g.tho].sort(soSanh).join(', '),
      tg_bd: g.tg_bd, tg_kt: g.tg_kt, ngay_in_xong: g.ngay_in_xong,
    };
    COT_SO.forEach((k) => { x[k] = Math.round(g[k]); });
    return x;
  }).filter((x) => !x.chet || COT_SO.some((k) => x[k]))
    .sort((a, b) => (a.loai === b.loai ? 0 : a.loai === 'SL' ? -1 : 1) || soSanh(a.ngay_vai_ve, b.ngay_vai_ve) || soSanh(a.ma_dot, b.ma_dot));

  const cong = (ds) => {
    const t = Object.fromEntries(COT_SO.map((k) => [k, 0]));
    ds.forEach((r) => COT_SO.forEach((k) => { t[k] += so(r[k]); }));
    return { ...t, sldh, slnv: ds.reduce((a, r) => a + so(r.slnv), 0), sl_release: ds.reduce((a, r) => a + so(r.sl_release), 0), so_dong: ds.length };
  };
  return {
    dot: dong,
    tong_sl: cong(dong.filter((r) => r.loai === 'SL')),
    tong_bs: cong(dong.filter((r) => r.loai === 'BS')),
    tong: cong(dong),
  };
}

module.exports = { dungDotFinish, COT_SO };
