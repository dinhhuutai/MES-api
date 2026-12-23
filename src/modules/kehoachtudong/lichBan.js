'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// LỊCH BẬN DỰ BÁO CỦA MÁY (23/12/2026) — bản GƯƠNG phần "lệnh đã lên máy" của FE `features/planning/utils/xepLich.js` (`lamTrongCa`,
//   `tinhBan`, `bacTho`, `dauViec`, `nghiGiua`, `caDangMo`, `heSoMay`). Dùng cho tự điền giờ Release 1 (`goiYGioRelease1.js`) để giờ gợi ý khớp
//   đúng lịch người dùng nhìn thấy ở Kế hoạch tự động: phần rớt ca sang ca sau, kế hoạch phía sau dời theo.
// ⚠ Sửa luật thì sửa CẢ HAI — `database/test-env/ui/thu_rot_ca_cung_luc_2312.mjs` so 2 bản trên bộ ngẫu nhiên.
// Mọi mốc là PHÚT (`utils/ca phutTuGio`).
// ─────────────────────────────────────────────────────────────────────────────

const { phutTuGio } = require('../../utils/ca');

const NGAY = 1440;
const LAM_TRON = 5;
const LAN_GIO = 30;
const lenTron = (p) => Math.ceil(p / LAM_TRON) * LAM_TRON;

// ----- CA -----
const laChuNhat = (ngay) => new Date(phutTuGio(ngay) * 60000).getUTCDay() === 0;
function caDangMo(c, may, caiDat) {
  const doi = caiDat.ca_doi || {};
  const v = doi[`${c.ngay}|${c.ma}|${may}`] || doi[`${c.ngay}|${c.ma}|*`];
  if (v) return v === 'CHAY';
  return !(caiDat.nghi_chu_nhat && laChuNhat(c.ngay));
}
// `ca` = `utils/ca cuaSoCa` → khung ca của 1 máy.
const caTheoMay = (ca, may, caiDat) => ca.map((c) => {
  const bd = phutTuGio(c.bd); const kt = phutTuGio(c.kt);
  return { ...c, bd, kt, ktSx: Math.max(bd, kt - (caiDat.nghi_ca || 0)), mo: caDangMo(c, may, caiDat) };
});
function heSoMay(may, caiDat) {
  const that = may.map((m) => m.toc_do_that).filter((x) => x > 0);
  const tb = that.length ? that.reduce((s, x) => s + x, 0) / that.length : 1;
  return Object.fromEntries(may.map((m) => [m.ma, caiDat.toc_do === 'THUC_TE' ? Math.min(1.2, Math.max(0.3, m.toc_do_that || tb)) : 1]));
}
// Phút dọn máy giữa 2 phần in của máy `ma` (số riêng thắng số chung).
function phutDon(caiDat, ma) {
  const rieng = caiDat.nghi_phan_in_may && caiDat.nghi_phan_in_may[ma];
  return Number(rieng == null || rieng === '' ? caiDat.nghi_phan_in : rieng) || 0;
}

// ----- NỐI TIẾP -----
const chuan = (s) => String(s ?? '').toUpperCase().replace(/\s+/g, '');
const tap = (ds) => new Set(ds.filter(Boolean));
const dauViec = (ds) => ({
  pin: tap(ds.map((r) => r.phan_in_id && String(r.phan_in_id))),
  kich: tap(ds.map((r) => (chuan(r.kich_vai) && chuan(r.kich_phim) ? `${chuan(r.kich_vai)}|${chuan(r.kich_phim)}` : null))),
  muc: tap(ds.map((r) => chuan(r.mau_in))),
});
const coChung = (a, b) => { for (const x of b) if (a.has(x)) return true; return false; };
const noiTiepDuoc = (a, b) => !!a && !!b && (coChung(a.pin, b.pin) || coChung(a.kich, b.kich) || coChung(a.muc, b.muc));

// Làm `can` phút kể từ `tu`, chỉ trong ca đang mở → { bd, kt }. `lan` = số phút đuôi được lấn giờ nghỉ cuối ca.
function lamTrongCa(tu, can, dsCa, lan = 0) {
  let con = can; let bd = null;
  for (const c of dsCa) {
    if (!c.mo || c.kt <= tu) continue;
    const s = Math.max(tu, c.bd);
    const vuaDuoi = lan > 0 && s + con <= c.kt && s + con - Math.max(s, c.ktSx) <= lan;
    if (c.ktSx <= tu && !vuaDuoi) continue;
    if (bd == null) bd = s;
    if (con <= c.ktSx - s || vuaDuoi) return { bd, kt: s + con };
    con -= c.ktSx - s;
  }
  const cuoi = Math.max(tu, dsCa.length ? dsCa[dsCa.length - 1].kt : tu);
  return { bd: bd == null ? cuoi : bd, kt: cuoi + con };
}

// Các khoảng BẬN của 1 máy → [{ bd, kt, viec }]. `rows` = dòng `kehoachtudong.service dongBan` của máy đó.
function tinhKhoang(rows, dsCa, heSo, bayGio, don) {
  const nghi = (a, b) => (!a || !b || noiTiepDuoc(a, b) ? 0 : don);
  const xong = []; const chay = []; const cho = [];
  rows.forEach((r) => {
    const con = Math.max(0, r.sl - r.da_in - (r.vai_mat || 0));
    const x = { ...r, con, bdKh: phutTuGio(r.bd), ktKh: phutTuGio(r.kt) };
    x.go = Math.max(0, (x.ktKh ?? 0) - (x.bdKh ?? 0));
    if (r.trang_thai === 'HOAN_TAT' || (con === 0 && r.da_in > 0)) xong.push(x);
    else if (r.trang_thai === 'SAN_XUAT' && (r.da_in > 0 || r.tem_dau)) chay.push(x);
    else cho.push(x);
  });
  const phutCan = (x) => (x.sp_gio > 0 ? Math.ceil((x.con / (x.sp_gio * heSo)) * 60) : 0);
  const phutConLai = (x) => phutCan(x) || (x.go > 0 && x.sl > 0 ? Math.ceil((Math.min(x.go, NGAY) * x.con) / x.sl) : 0);
  const out = [];
  xong.forEach((x) => {
    const bd = Math.min(phutTuGio(x.tem_dau) ?? x.bdKh ?? bayGio, bayGio);
    out.push({ bd, kt: Math.min(Math.max(phutTuGio(x.tem_cuoi) ?? x.ktKh ?? bd, bd), bayGio), viec: dauViec([x]) });
  });
  out.sort((a, b) => a.bd - b.bd || a.kt - b.kt);

  let conTro = bayGio; let truoc = out.length ? out[out.length - 1] : null;
  if (chay.length) {
    let kt = bayGio;
    chay.forEach((x) => { const can = phutConLai(x); if (can > 0) kt = Math.max(kt, lamTrongCa(bayGio, can, dsCa, LAN_GIO).kt); });
    truoc = { bd: Math.min(...chay.map((x) => phutTuGio(x.tem_dau) ?? bayGio)), kt, viec: dauViec(chay),
      keo: kt > Math.max(...chay.map((x) => x.ktKh ?? -Infinity)) + LAM_TRON };
    out.push(truoc);
    conTro = kt;
  }

  const ds = cho.map((x) => ({ ...x, bdKh: x.bdKh ?? phutTuGio(x.ngay) })).sort((a, b) => a.bdKh - b.bdKh || a.ktKh - b.ktKh);
  const cum = [];
  ds.forEach((x) => {
    const c = cum[cum.length - 1];
    if (c && (x.bdKh === c.bd || x.bdKh < c.ktMin)) { c.ds.push(x); c.ktMin = Math.min(c.ktMin, x.ktKh ?? x.bdKh); } else {
      cum.push({ bd: x.bdKh, ktMin: x.ktKh ?? x.bdKh, ds: [x] });
    }
  });
  cum.forEach((c) => {
    const viec = dauViec(c.ds);
    const tre = c.bd < conTro || (!!truoc && !!truoc.keo && c.bd < truoc.kt + nghi(truoc.viec, viec));
    const tu = tre ? Math.max(conTro, truoc ? truoc.kt + nghi(truoc.viec, viec) : 0) : c.bd;
    let bd = Infinity; let kt = -Infinity;
    c.ds.forEach((x) => {
      const can = phutCan(x);
      const r = !tre && x.go >= can ? { bd: x.bdKh, kt: x.ktKh } : lamTrongCa(tre ? tu : x.bdKh, Math.max(can, tre ? Math.min(x.go, NGAY) : 0, 15), dsCa);
      bd = Math.min(bd, r.bd); kt = Math.max(kt, r.kt);
    });
    truoc = { bd, kt, viec, keo: kt > Math.max(...c.ds.map((x) => x.ktKh ?? x.bdKh)) + LAM_TRON };
    out.push(truoc);
    conTro = Math.max(conTro, kt);
  });
  return out.sort((a, b) => a.bd - b.bd || a.kt - b.kt);
}

// ----- SỐ CHUYỀN CHẠY CÙNG LÚC -----
// Bậc thang số máy đang in: [{ t, n }] — từ `t` tới mốc sau có `n` máy (việc song song trên 1 máy tính 1). `dsKhoang` = khoảng bận từng máy.
function bacTho(dsKhoang, tu = -Infinity) {
  const ev = [];
  dsKhoang.forEach((ds) => {
    const gop = [];
    ds.filter((k) => k.kt > tu && k.kt > k.bd).map((k) => [k.bd, k.kt]).sort((a, b) => a[0] - b[0]).forEach(([a, b]) => {
      const c = gop[gop.length - 1];
      if (c && a <= c[1]) c[1] = Math.max(c[1], b); else gop.push([a, b]);
    });
    gop.forEach(([a, b]) => ev.push([a, 1], [b, -1]));
  });
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = []; let n = 0;
  ev.forEach(([t, d]) => {
    n += d;
    if (out.length && out[out.length - 1].t === t) out[out.length - 1].n = n; else out.push({ t, n });
  });
  return out;
}
// Mốc đầu tiên trong [bd, kt) mà đã có ≥ `n` máy đang in; không có ⇒ null.
function mocDay(bac, bd, kt, n) {
  let truoc = 0;
  for (const b of bac) {
    if (b.t > bd) break;
    truoc = b.n;
  }
  if (truoc >= n) return bd;
  const b = bac.find((x) => x.t > bd && x.t < kt && x.n >= n);
  return b ? b.t : null;
}

module.exports = { lenTron, caTheoMay, heSoMay, phutDon, dauViec, noiTiepDuoc, lamTrongCa, tinhKhoang, bacTho, mocDay };
