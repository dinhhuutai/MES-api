'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// KẾ HOẠCH TỰ ĐỘNG — KHU MÁY (13/12/2026). Backend chỉ ĐỌC dữ liệu + đổi giờ lưu ↔ giờ thật + ghi khi người dùng xác nhận;
//   thuật toán xếp lịch là hàm thuần ở FE `features/planning/utils/xepLich.js` (kéo thả phải tính lại ngay, không chờ mạng).
// Sửa / hủy kế hoạch đã xác nhận cũng gọi LẠI hàm của màn Kế hoạch (`suaKeHoach`, `huyKeHoach`).
// Xác nhận = gọi LẠI `planning.service.createRelease1` ⇒ mọi luật Release 1 (phương án in khớp chuyền, 1 × SL vải, đợt chưa
//   Ready ⇒ Kế hoạch tạm, báo ERP…) giữ nguyên, không có đường tạo lệnh thứ hai.
// Mốc giờ trao đổi với FE là GIỜ THẬT 'YYYY-MM-DDTHH:mm' (giờ VN). Luật giờ lưu của ca đêm 'TRUOC' ở `utils/ca.js`.
// ─────────────────────────────────────────────────────────────────────────────

const AppError = require('../../utils/AppError');
const { nhoDoc } = require('../../utils/cacheDoc');
const { congNgayIso, cuaSoCa, gioLuuSangThat, gioThatSangLuu, phutTuGio, gioTuPhut } = require('../../utils/ca');
const { PHUT_VONG, NHOM_MAY, dinhMucTheoFile, nhomCuaMay, thongSoHopLe, dinhMucTheoMay, khoaPhim } = require('../../utils/dinhMucMay');
const { GD_IN, LUONG_3CD, chuanGd, inKiengDot, khoaLoaiIn, laLogo, laHaiCongDoan, nhanCongDoan } = require('../../utils/luongSanXuat');
const planningRepo = require('../planning/planning.repository');
const planningService = require('../planning/planning.service');
const sockets = require('../../sockets');
const repo = require('./kehoachtudong.repository');
const erp = require('./layDinhMucErp');

const LOAI_CHUYEN = 'MAY';
const PA_MAY = 2;
const SO_NGAY = 14;
const SO_CHUYEN = [5, 8]; // số chuyền chạy cùng lúc cho chọn
const MAC_DINH = {
  nghi_phan_in: 120, // phút dọn máy giữa 2 phần in không nối tiếp được (cùng kích vải + kích phim / cùng màu mực ⇒ 0, ở FE `xepLich.js`)
  nghi_phan_in_may: {}, // 21/12/2026: phút dọn máy RIÊNG từng máy { M1: 90 } — máy không ghi ⇒ `nghi_phan_in` (FE `xepLich caiDatMay`)
  so_chuyen: 5, // số chuyền chạy CÙNG LÚC (số tổ thợ) — chọn 5..8
  nghi_ca: 60, // phút nghỉ trong 1 ca (file định mức: kíp 12 giờ tính 11 giờ)
  toc_do: 'DINH_MUC', // 'DINH_MUC' | 'THUC_TE' (nhân tỉ lệ tốc độ thật 21 ngày của từng máy)
  nghi_chu_nhat: true,
  phut_vong: PHUT_VONG,
  ca_doi: {}, // ngoại lệ: 'YYYY-MM-DD|<mã ca>|<mã máy hoặc *>' → 'NGHI' | 'CHAY'
};

const gopCaiDat = (luu) => ({
  ...MAC_DINH, ...(luu || {}),
  phut_vong: { ...PHUT_VONG, ...((luu && luu.phut_vong) || {}) },
  nghi_phan_in_may: { ...((luu && luu.nghi_phan_in_may) || {}) },
  ca_doi: { ...((luu && luu.ca_doi) || {}) },
});

// Định mức của 1 phần in trên từng máy: thông số HSKT (nhập tay / ERP) ⇒ định mức kế hoạch gần nhất cùng phim.
function dinhMucCua(r, may, thongSo, lichSuTheoPhim) {
  const ts = thongSo[r.hskt_id];
  if (thongSoHopLe(ts, r.barcode_hskt)) {
    const dm = dinhMucTheoMay(ts.dong, may, ts.nguon);
    if (Object.keys(dm).length) return dm;
  }
  const out = {};
  for (const ls of lichSuTheoPhim.get(khoaPhim(r.ma_phan)) || []) {
    for (const ma of nhomCuaMay(ls.may)) {
      if (!may.some((m) => m.ma === ma) || (out[ma] && ma !== ls.may)) continue;
      out[ma] = { sp_gio: dinhMucTheoFile(ls.may, ls.dinh_muc), vong: null, vai: null, nguon: 'LICH_SU' };
    }
  }
  return out;
}

// Khóa "phần in × công đoạn" của SL mỗi ngày: '<phan_in_id>|IN' · '…|EP_UI'; kiếng ủi có In thường tách '…|IN|K' (In kiếng) / '…|IN|T' (In).
const khoaNgay = (r, kieng) => [r.phan_in_id, chuanGd(r.giai_doan), khoaLoaiIn(r.luong_sx, r.giai_doan, kieng)].filter(Boolean).join('|');

// Đợt vải chờ xếp: ĐÚNG danh sách của màn Release 1 (một luật), chỉ lấy phương án in Máy + phần IN.
async function dotChoXep() {
  const { items } = await planningService.listRelease1Candidates({ search: '', page: 1, offset: 0, limit: 10000 });
  return items.filter((r) => Number(r.phuong_an_in) === PA_MAY && r.giai_doan === GD_IN);
}

const COT_VIEC = ['tra_ve', 'ngay_vai_ve', 'dot_vai_id', 'ma_dot_vai', 'so_luong_vai_ve', 'han_giao_hang', 'phan_in_id', 'ma_phan', 'mau_in', 'mau_vai', 'kich_vai',
  'kich_phim', 'tinh_chat_in', 'nha_gia_cong', 'loai_dot_vai', 'ma_loai_dot_vai', 'ma_hang', 'ma_don_hang', 'ten_khach_hang', 'giai_doan', 'luong_sx',
  'cong_doan_dot', 'qc_done', 'da_release', 'con_release', 'btp_khac_kh', 'so_dau_btp', 'ma_set', 'phuong_an_in', 'barcode_hskt', 'hskt_inset', 'hskt_id'];

// Cột DATE đọc qua `pg` là Date nửa đêm giờ máy chủ ⇒ lấy lại đúng ngày bằng hàm giờ địa phương (không `toISOString`).
const ngayTron = (d) => (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : d);

// Máy + phút / vòng + tốc độ in thật 21 ngày.
async function ganTocDo(may0, caiDat) {
  const tocDo = await nhoDoc('ke-hoach-tu-dong.toc-do', {}, repo.tocDoThat, 6 * 3600 * 1000, { boQuaPhienBan: true }).catch(() => []);
  return may0.map((m) => {
    const td = tocDo.find((x) => x.may === m.ma);
    return { ...m, phut_vong: Number(caiDat.phut_vong[m.ma]) || null, toc_do_that: td && td.so_tem >= 20 ? td.ty_le : null };
  });
}
// → hàm `dm(r)` = định mức của phần in `r` trên từng máy (`rows` = mọi dòng sẽ hỏi, đọc 1 lần).
async function taoDinhMuc(rows, may) {
  const [thongSo, lichSu] = await Promise.all([repo.thongSoHskt(rows.map((r) => r.hskt_id)), repo.dinhMucLichSu(rows.map((r) => r.ma_phan))]);
  const theoPhim = new Map();
  lichSu.forEach((r) => { if (!theoPhim.has(r.phim)) theoPhim.set(r.phim, []); theoPhim.get(r.phim).push(r); });
  return (r) => dinhMucCua(r, may, thongSo, theoPhim);
}
// Dòng `repo.listLenh` / `listKeHoachTam` (giờ LƯU) → 1 việc trên lịch máy (giờ THẬT). Dùng chung: lịch tự động + tự điền giờ Release 1.
function dongBan(r, { may, dmCac, modeMap }) {
  const bd = r.bd ? gioLuuSangThat(r.bd, modeMap, LOAI_CHUYEN) : null;
  // Số phút người lập đã gõ (giờ KT lưu đã cộng ngày khi qua đêm ⇒ lấy hiệu, đừng đổi giờ KT riêng).
  const dai = r.bd && r.kt ? Math.max(0, phutTuGio(r.kt) - phutTuGio(r.bd)) : 0;
  return {
    id: r.id, ma_lenh: r.ma_lenh || null, trang_thai: r.trang_thai, may, sl: r.sl || 0, da_in: r.da_in || 0, vai_mat: r.vai_mat || 0, in_ca: r.in_ca || null,
    dm: Object.fromEntries(Object.entries(dmCac).map(([ma, x]) => [ma, x.sp_gio])), // máy chạy được + định mức (dời sang máy khác)
    ngay: r.ngay, bd, kt: bd ? gioTuPhut(phutTuGio(bd) + dai) : null, tem_dau: r.tem_dau || null, tem_cuoi: r.tem_cuoi || null,
    sp_gio: dinhMucTheoFile(may, r.dinh_muc) || (dmCac[may] && dmCac[may].sp_gio) || null, tho_in: r.tho_in || null, han_giao_hang: r.han_giao || null,
    ma_don_hang: r.ma_don_hang, phan_in_id: r.phan_in_id, ma_phan: r.ma_phan, mau_vai: r.mau_vai, mau_in: r.mau_in, kich_vai: r.kich_vai, kich_phim: r.kich_phim,
    ma_hang: r.ma_hang, ten_khach_hang: r.ten_khach_hang, hskt_id: r.hskt_id, barcode_hskt: r.barcode_hskt, hskt_inset: r.hskt_inset,
  };
}

async function tinhDuLieu() {
  const gio = await repo.bayGio();
  const homNay = gio.slice(0, 10);
  const tuNgay = congNgayIso(homNay, -2);
  const [may0, luu, modeMap, viec0, lenh0, tam0, slNgay] = await Promise.all([
    repo.listMay(), repo.docCaiDat(), planningRepo.caModeMap(), dotChoXep(), repo.listLenh(tuNgay), repo.listKeHoachTam(tuNgay), repo.listSlNgay(),
  ]);
  const gan = (r, kieng) => { const k = khoaNgay(r, kieng); return { khoa_ngay: k, sl_ngay: slNgay[k] || null }; };
  const caiDat = gopCaiDat(luu);
  const may = await ganTocDo(may0, caiDat);

  const moi = [...viec0, ...lenh0, ...tam0];
  const dm = await taoDinhMuc(moi, may);

  const viec = viec0.map((r) => ({ ...Object.fromEntries(COT_VIEC.map((k) => [k, r[k] ?? null])), han_giao_hang: ngayTron(r.han_giao_hang) || null,
    ngay_vai_ve: ngayTron(r.ngay_vai_ve) || null, dm: dm(r), ...gan(r, inKiengDot(r.luong_sx, r.ma_loai_dot_vai)) }));

  const maCua = Object.fromEntries(may.map((m) => [m.id, m.ma]));
  // SL tối đa khi sửa 1 kế hoạch = SL đang giữ + phần các đợt của nó còn release được.
  const conCuaDot = new Map();
  viec0.forEach((v) => conCuaDot.set(`${v.dot_vai_id}|${v.giai_doan || 'IN'}`, Number(v.con_release) || 0));
  const conThem = (r) => (r.dot_ids || []).reduce((s, id) => s + (conCuaDot.get(`${id}|${r.giai_doan || 'IN'}`) || 0), 0);
  const ban = [...lenh0, ...tam0].filter((r) => maCua[r.chuyen_id]).map((r) => ({
    ...dongBan(r, { may: maCua[r.chuyen_id], dmCac: dm(r), modeMap }), ...gan(r, r.in_kieng),
    con_du: r.con_du || 0, // chỉ kế hoạch tạm: phần SL của đợt còn chờ xếp sau khi đợt Ready
    sl_max: (r.sl || 0) + (r.con_du || conThem(r)),
  }));

  return {
    bay_gio: gio,
    cai_dat: caiDat,
    nhom_may: NHOM_MAY,
    erp_bat: await erp.dangBat(),
    may,
    ca: cuaSoCa(modeMap, congNgayIso(homNay, -1), congNgayIso(homNay, SO_NGAY), LOAI_CHUYEN),
    ban,
    viec,
  };
}

async function layDuLieu() {
  const d = await nhoDoc('ke-hoach-tu-dong', {}, tinhDuLieu);
  // Hỏi ERP ngầm cho HSKT chưa có thông số (chỉ các đợt đang chờ xếp).
  erp.chayNgam(d.viec.filter((v) => !Object.values(v.dm).some((x) => x.nguon !== 'LICH_SU')).map((v) => ({ hskt_id: v.hskt_id, barcode: v.barcode_hskt })));
  return d;
}

// ----- CÀI ĐẶT -----
const loi422 = (msg, ma) => new AppError(msg, { status: 422, errorCode: ma });
function soTrong(v, tu, den, ten) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < tu || n > den) throw loi422(`${ten} phải là số từ ${tu} đến ${den}`, 'CAI_DAT_SAI');
  return n;
}
async function luuCaiDat(body = {}, actorId) {
  const may = (await repo.listMay()).map((m) => m.ma);
  const homNay = (await repo.bayGio()).slice(0, 10);
  const moi = await repo.luuCaiDat((cu0) => {
    const cu = gopCaiDat(cu0);
    const out = { ...cu };
    if (body.nghi_phan_in !== undefined) out.nghi_phan_in = soTrong(body.nghi_phan_in, 0, 720, 'Nghỉ giữa 2 phần in (phút)');
    if (body.so_chuyen !== undefined) out.so_chuyen = soTrong(body.so_chuyen, SO_CHUYEN[0], SO_CHUYEN[1], 'Số chuyền chạy cùng lúc');
    if (body.nghi_ca !== undefined) out.nghi_ca = soTrong(body.nghi_ca, 0, 240, 'Nghỉ trong ca (phút)');
    if (body.toc_do !== undefined) {
      if (!['DINH_MUC', 'THUC_TE'].includes(body.toc_do)) throw loi422('Tốc độ tính không hợp lệ', 'CAI_DAT_SAI');
      out.toc_do = body.toc_do;
    }
    if (body.nghi_chu_nhat !== undefined) out.nghi_chu_nhat = !!body.nghi_chu_nhat;
    // Ô trống / null ⇒ bỏ số riêng, máy đó về số chung.
    if (body.nghi_phan_in_may && typeof body.nghi_phan_in_may === 'object') {
      out.nghi_phan_in_may = { ...cu.nghi_phan_in_may };
      Object.entries(body.nghi_phan_in_may).forEach(([ma, v]) => {
        if (!may.includes(ma)) return;
        if (v === null || v === '') delete out.nghi_phan_in_may[ma];
        else out.nghi_phan_in_may[ma] = soTrong(v, 0, 720, `Dọn máy giữa 2 phần in của ${ma} (phút)`);
      });
    }
    if (body.phut_vong && typeof body.phut_vong === 'object') {
      out.phut_vong = { ...cu.phut_vong };
      Object.entries(body.phut_vong).forEach(([ma, v]) => { if (may.includes(ma)) out.phut_vong[ma] = soTrong(v, 1, 120, `Phút / vòng của ${ma}`); });
    }
    if (body.ca_doi && typeof body.ca_doi === 'object') {
      out.ca_doi = { ...cu.ca_doi };
      Object.entries(body.ca_doi).forEach(([khoa, v]) => {
        const m = /^(\d{4}-\d{2}-\d{2})\|(C1|C2|C3|D1|D2|HC)\|(\*|[A-Z0-9]{1,10})$/.exec(khoa);
        if (!m || (m[3] !== '*' && !may.includes(m[3]))) throw loi422('Ca không hợp lệ', 'CAI_DAT_SAI');
        if (v === 'NGHI' || v === 'CHAY') out.ca_doi[khoa] = v; else delete out.ca_doi[khoa];
      });
    }
    // Ngoại lệ của ngày đã qua không còn tác dụng ⇒ bỏ khỏi bản lưu.
    const moc = congNgayIso(homNay, -3);
    out.ca_doi = Object.fromEntries(Object.entries(out.ca_doi).filter(([k]) => k.slice(0, 10) >= moc));
    return out;
  }, actorId);
  sockets.emit('ke-hoach-tu-dong:dinh-muc', { cai_dat: true });
  return gopCaiDat(moi);
}

// ----- SL RELEASE MỖI NGÀY (14/12/2026) -----
// Gán sẵn "mỗi ngày release N" cho phần in × công đoạn In chạy MÁY; lịch tự xếp đúng N mỗi ngày tới khi hết SL (`xepLich.js` luật 7). Chỉ là dữ
//   liệu cho lịch — ra lệnh vẫn phải bấm Xác nhận. `soLuong` null = bỏ. Nhiều khóa 1 lần = cả set in chung.
const KHOA_RE = /^([0-9a-f-]{36})\|IN(\|[KT])?$/i;
async function datSlNgay({ khoa, soLuong } = {}, actorId) {
  const ds = [...new Set((Array.isArray(khoa) ? khoa : []).map(String))];
  if (!ds.length || ds.length > 50 || !ds.every((k) => KHOA_RE.test(k))) throw loi422('Phần in không hợp lệ', 'INVALID_ID');
  const sl = soLuong === null || soLuong === '' || soLuong === undefined ? null : soTrong(soLuong, 1, 1000000, 'Số lượng mỗi ngày');
  const pins = new Map((await repo.thongTinPhanIn([...new Set(ds.map((k) => k.slice(0, 36)))])).map((p) => [p.phan_in_id, p]));
  ds.forEach((k) => {
    const p = pins.get(k.slice(0, 36).toLowerCase());
    if (!p) throw new AppError('Không tìm thấy phần in', { status: 404, errorCode: 'NOT_FOUND' });
    if ((p.luong_sx === LUONG_3CD) !== /\|[KT]$/.test(k)) throw loi422(`${p.ma_phan}: công đoạn không hợp lệ`, 'SAI_CONG_DOAN');
    if (sl && p.phuong_an_in !== PA_MAY) throw loi422(`${p.ma_phan} không chạy máy — chỉ gán được cho khu Máy`, 'KHONG_PHAI_MAY');
  });
  const so = await repo.ghiSlNgay(ds, sl, actorId);
  if (so) sockets.emit('ke-hoach-tu-dong:dinh-muc', { sl_ngay: true });
  return { so, so_luong: sl };
}

// ----- TRA PHẦN IN THEO MÃ QUÉT (14/12/2026) -----
// → [{ phần in, cong_doan: [{ khoa, ten, khu_may, sl_vai, da_release, sl_tam, con, sl_ngay, ke_hoach: [...] }] }]. Đủ MỌI công đoạn của phần in, kể cả
//   công đoạn ngoài khu Máy (chỉ để xem). `con` = sức chứa − đã ra lệnh − kế hoạch tạm, gồm cả đợt chưa vào Release 1.
const tenCongDoan = (p, gd, pa, kieng) => nhanCongDoan(p.luong_sx, gd, pa, kieng)
  || (laLogo(p.luong_sx) ? (Number(pa) === 4 ? 'Ép' : 'Logo') : p.luong_sx === 'KIENG_KHONG_EP' ? 'In kiếng' : 'In');
async function traPhanIn(ma0) {
  const ma = String(ma0 || '').trim();
  if (ma.length < 3 || ma.length > 120) throw loi422('Mã quét không hợp lệ', 'MA_SAI');
  const ids = await repo.idTheoMa(ma);
  if (!ids.length) return [];
  const pins = await repo.thongTinPhanIn(ids);
  const [dot, kh, slNgay, modeMap] = await Promise.all([repo.dotTheoCongDoan(ids), repo.keHoachCuaPhanIn(ids), repo.listSlNgay(), planningRepo.caModeMap()]);
  const thuTu = new Map(ids.map((id, i) => [id, i]));
  return pins.sort((a, b) => thuTu.get(a.phan_in_id) - thuTu.get(b.phan_in_id)).map((p) => {
    const cd = new Map();
    const lay = (r) => {
      const k = khoaNgay({ ...r, luong_sx: p.luong_sx }, r.in_kieng);
      if (!cd.has(k)) {
        const gd = chuanGd(r.giai_doan); const pa = r.phuong_an_in ?? (gd === GD_IN ? p.phuong_an_in : null);
        cd.set(k, { khoa: k, giai_doan: gd, in_kieng: !!r.in_kieng, ten: tenCongDoan(p, gd, pa, r.in_kieng), phuong_an_in: pa, khu_may: gd === GD_IN && pa === PA_MAY,
          sl_vai: 0, suc_chua: 0, da_release: 0, sl_tam: 0, chua_vao: 0, chua_ready: 0, sl_ngay: slNgay[k] || null, ke_hoach: [] });
      }
      return cd.get(k);
    };
    dot.filter((d) => d.phan_in_id === p.phan_in_id).forEach((d) => {
      const c = lay(d); const con = Math.max(0, d.suc_chua - d.da_release);
      c.sl_vai += d.sl_vai; c.suc_chua += d.suc_chua; c.da_release += d.da_release;
      if (!d.da_vao) c.chua_vao += con; else if (!d.qc_done) c.chua_ready += con;
    });
    kh.filter((r) => r.phan_in_id === p.phan_in_id).forEach((r) => {
      const c = lay(r); const bd = r.bd ? gioLuuSangThat(r.bd, modeMap, r.ma_loai_chuyen) : null;
      const dai = r.bd && r.kt ? Math.max(0, phutTuGio(r.kt) - phutTuGio(r.bd)) : 0;
      if (r.loai === 'TAM') c.sl_tam += r.sl;
      c.ke_hoach.push({ id: r.id, loai: r.loai, ma_lenh: r.ma_lenh, trang_thai: r.trang_thai, chuyen: r.chuyen, ten_chuyen: r.ten_chuyen, sl: r.sl, da_in: r.da_in, tho_in: r.tho_in,
        ngay: r.ngay, bd, kt: bd ? gioTuPhut(phutTuGio(bd) + dai) : null });
    });
    const ds = [...cd.values()].map(({ suc_chua: suc, ...c }) => ({ ...c, con: Math.max(0, suc - c.da_release - c.sl_tam) }));
    const hang = (c) => (c.giai_doan === GD_IN ? (c.in_kieng ? 0 : 1) : 2) * (p.ep_truoc && laHaiCongDoan(p.luong_sx) ? -1 : 1);
    return { ...p, cong_doan: ds.sort((a, b) => hang(a) - hang(b)) };
  });
}

// ----- ĐỊNH MỨC -----
async function timHskt(hsktId) {
  const h = await repo.getHskt(hsktId);
  if (!h) throw new AppError('Không tìm thấy hồ sơ kỹ thuật', { status: 404, errorCode: 'NOT_FOUND' });
  return h;
}
async function nhapDinhMuc({ hsktId, may, vong, vai }, actorId) {
  const h = await timHskt(hsktId);
  const co = (await repo.listMay()).map((m) => m.ma);
  const dsMay = [...new Set((Array.isArray(may) ? may : []).map((m) => String(m).toUpperCase()))].filter((m) => co.includes(m));
  if (!dsMay.length) throw loi422('Chọn ít nhất 1 máy chạy được phần in này', 'THIEU_MAY');
  const v = soTrong(vong, 1, 30, 'Số vòng tháo');
  const t = soTrong(vai, 1, 50, 'Số vải trên 1 mâm');
  await repo.ghiThongSo(h.id, { barcode: h.barcode_hskt, nguon: 'TAY', luc: new Date().toISOString(), dong: [{ may: dsMay, vong: v, vai: t }] });
  await repo.ghiLichSuHskt(h.id, h.phien_ban, `Định mức khu Máy: ${dsMay.join(', ')} · ${v} vòng tháo · ${t} vải/mâm`, actorId);
  sockets.emit('ke-hoach-tu-dong:dinh-muc', { so: 1 });
  return { hskt_id: h.id, may: dsMay, vong: v, vai: t };
}
async function layLaiTuErp(hsktId, actorId) {
  const h = await timHskt(hsktId);
  if (!(await erp.dangBat())) throw new AppError('API "Lấy thông số in của HSKT" đang tắt (Hệ thống › Cài đặt API)', { status: 409, errorCode: 'API_TAT' });
  const kq = await erp.hoiErp([{ hskt_id: h.id, barcode: h.barcode_hskt }], { deTay: true, actorId });
  if (kq.loi) throw new AppError(`ERP lỗi: ${kq.loi}`, { status: 502, errorCode: 'ERP_LOI' });
  if (!kq.co) throw new AppError(`ERP chưa có thông số in máy của HSKT ${h.barcode_hskt}`, { status: 404, errorCode: 'ERP_TRONG' });
  return kq;
}

// ----- MÁY + GIỜ + SL người dùng gửi lên (giờ thật) → dạng lưu của kế hoạch -----
const GIO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
async function timMay(ma) {
  const m = (await repo.listMay()).find((x) => x.ma === String(ma || '').toUpperCase());
  if (!m) throw loi422('Máy không hợp lệ', 'NO_CHUYEN');
  return m;
}
function slDuong(v) {
  const sl = Number(v);
  if (!Number.isInteger(sl) || sl <= 0) throw loi422('Số lượng release phải > 0', 'INVALID_QTY');
  return sl;
}
async function doiGio(bd, kt) {
  if (!GIO_RE.test(bd || '') || !GIO_RE.test(kt || '')) throw loi422('Thiếu giờ bắt đầu / kết thúc', 'THIEU_GIO');
  const phut = phutTuGio(kt) - phutTuGio(bd);
  if (phut <= 0 || phut >= 24 * 60) throw loi422('Giờ kết thúc phải sau giờ bắt đầu và dưới 24 giờ', 'GIO_SAI');
  if (phutTuGio(kt) <= phutTuGio(await repo.bayGio())) throw new AppError('Khung giờ này đã qua — tải lại lịch', { status: 409, errorCode: 'GIO_DA_QUA' });
  const luu = gioThatSangLuu(bd, await planningRepo.caModeMap(), LOAI_CHUYEN);
  const ngay = luu.slice(0, 10);
  // Giờ KT gửi cùng ngày với giờ BĐ — nơi ghi tự cộng 1 ngày khi KT < BĐ (`KT_QUA_DEM`), như màn Release 1.
  return { ngayKeHoach: ngay, tgBdKh: `${luu}:00`, tgKtKh: `${ngay}T${kt.slice(11)}:00` };
}

// ----- XÁC NHẬN 1 KHỐI = 1 phần in trên 1 máy trong 1 ca -----
async function xacNhan({ dotVaiIds, may, bd, kt, soLuong, thoIn, btp, dinhMuc }, actorId) {
  const m = await timMay(may);
  const sl = slDuong(soLuong);
  return planningService.createRelease1({
    dotVaiIds, chuyenId: m.id, soLuongRelease: sl, ...(await doiGio(bd, kt)),
    thoIn: thoIn || null, btpKhacKh: !!btp, dinhMuc: dinhMuc || null,
  }, actorId);
}

// ----- SỬA / HỦY KẾ HOẠCH ĐÃ XÁC NHẬN (14/12/2026) -----
// Gọi LẠI hàm của màn Kế hoạch: lệnh ⇒ `replan` (Lập lại kế hoạch, ERP hủy lượt cũ + gửi lượt mới) · kế hoạch tạm ⇒ `updateKeHoachTam`.
//   Chỉ nhận lệnh chưa xác nhận chạy (các hàm đó tự chặn). `may` / `bd`+`kt` / `soLuong` / `thoIn` không gửi = giữ nguyên.
const NGUON = 'KE_HOACH_TU_DONG';
// Chia tổng SL mới cho các đợt của lệnh: bớt từ đợt sau cùng, thêm lần lượt tới trần từng đợt.
function chiaSl(dsDot, tong) {
  let lech = tong - dsDot.reduce((s, d) => s + d.so_luong, 0);
  const out = Object.fromEntries(dsDot.map((d) => [d.dot_vai_id, d.so_luong]));
  (lech < 0 ? [...dsDot].reverse() : dsDot).forEach((d) => {
    const x = lech < 0 ? Math.max(lech, -d.so_luong) : Math.min(lech, Math.max(0, d.toi_da - d.so_luong));
    out[d.dot_vai_id] += x; lech -= x;
  });
  if (lech > 0) throw loi422(`SL release tối đa ${tong - lech} (theo SL vải còn lại của các đợt)`, 'VUOT_SL_VAI');
  return out;
}
async function suaKeHoach({ loai, id }, { may, bd, kt, soLuong, thoIn, lyDo, dinhMuc } = {}, actorId) {
  const gio = bd || kt ? await doiGio(bd, kt) : {};
  const chuyenId = may ? (await timMay(may)).id : undefined;
  const sl = soLuong === undefined || soLuong === null ? null : slDuong(soLuong);
  const chung = { thoIn, dinhMuc: dinhMuc || undefined };
  if (loai === 'LENH') {
    const lenh = await planningRepo.getLenhForReplan(id);
    if (!lenh) throw new AppError('Lệnh sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
    const slRelease = sl == null ? undefined : chiaSl(await planningRepo.getReplanDotVai(id), sl);
    return planningService.replan(id, { ...chung, chuyenId, ngayKeHoach: ngayTron(lenh.ngay_ke_hoach), ...gio, slRelease, lyDo }, actorId, { nguon: NGUON });
  }
  const k = await planningRepo.getKeHoachTam(id);
  if (!k) throw new AppError('Kế hoạch tạm không còn (đã thành lệnh hoặc đã bị hủy)', { status: 404, errorCode: 'NOT_FOUND' });
  if (sl != null && sl > k.so_luong) {
    const [con] = await planningRepo.getDotVaiRemaining([k.dot_vai_ve_id], k.giai_doan || undefined);
    if (con && sl > con.con_release) throw loi422(`SL release tối đa ${con.con_release} (theo SL vải còn lại của đợt)`, 'VUOT_SL_VAI');
  }
  const kq = await planningService.updateKeHoachTam(id, { ...chung, chuyenId: chuyenId || k.chuyen_id, ngayKeHoach: ngayTron(k.ngay_ke_hoach), ...gio, soLuong: sl ?? k.so_luong }, actorId);
  sockets.emit('workflow:updated', { dotVaiId: k.dot_vai_ve_id, suaKeHoachTam: true });
  return kq;
}
// Hủy: lệnh ⇒ về Release 1 (báo ERP hủy) · kế hoạch tạm ⇒ bỏ giữ chỗ. Lý do bắt buộc + chỉ khi chưa qua ngày kế hoạch (luật sẵn có).
async function huyKeHoach({ loai, id }, { lyDo } = {}, actorId) {
  if (loai === 'LENH') return planningService.huyKeHoachDsRelease(id, { lyDo }, actorId, 'Kế hoạch tự động');
  return planningService.huyKeHoachTam(id, { lyDo }, actorId);
}

module.exports = { layDuLieu, luuCaiDat, datSlNgay, traPhanIn, khoaNgay, nhapDinhMuc, layLaiTuErp, xacNhan, suaKeHoach, huyKeHoach, dinhMucCua, ganTocDo, taoDinhMuc, dongBan, chiaSl, gopCaiDat, MAC_DINH };
