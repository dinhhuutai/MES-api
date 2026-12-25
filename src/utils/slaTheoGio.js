'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// SLA KHÔNG CỐ ĐỊNH — 2 LUẬT NGHIỆP VỤ (chốt 24/09/2026). NGUỒN LUẬT DUY NHẤT: sửa ở đây, mọi nơi
// tính nghẽn (bản đồ nghẽn dashboard · màn READY · bảng theo dõi · Thời gian trạm) đổi theo.
//
// Cả 2 luật đều quy về đúng cặp số mà hệ vốn dùng — `sla_phut` (tính từ lúc vào trạm) + `canh_bao_
// truoc_phut` — nên cách tô đỏ/vàng (`utils/sla.js slaStatus` · FE `evalSla`) KHÔNG phải đổi gì.
//
// (1) READY — KHUÔN / FILM / MỰC: SLA theo GIỜ ĐỢT VẢI LÊN MES (giờ VN):
//     · 07:30 ≤ giờ < 15:00  ⇒ 8 giờ  (480 phút)  — trong ngày phải xong
//     · 15:00 ≤ giờ < 20:30  ⇒ 21 giờ (1260 phút) — trước 12:00 trưa hôm sau
//     · ngoài 2 khung trên   ⇒ SLA cấu hình của trạm READY như cũ (người dùng chưa chốt khung đêm)
//     Khung sửa ở trang Checkpoint & Checklist (`READY_THEO_GIO`). Cảnh báo trước vẫn lấy của trạm.
//
// (2) TEST RUN — theo GIỜ SẢN XUẤT KẾ HOẠCH của PKH (`lenh_san_xuat.tg_bd_kh`):
//     · hạn Test Run = tg_bd_kh − 60 phút  ⇒ quá hạn = ĐỎ
//     · từ tg_bd_kh − 120 phút               ⇒ VÀNG (cảnh báo trước 60 phút so với hạn)
//     ⇒ sla_phut = phút từ lúc vào Test Run tới hạn; canh_bao = 60.
//     · lệnh chưa đặt GIỜ SX ⇒ ngày SX kế hoạch lúc 07:30; không có cả ngày ⇒ SLA trạm TEST_RUN như cũ.
//     · ⚠ TỐI THIỂU `toi_thieu_phut` (mặc định 120) kể từ lúc Release 1 đưa lệnh xuống (08/10/2026, người dùng
//       chốt): sla_phut = MAX(toi_thieu, phút tới hạn) ⇒ lệnh release sát/qua giờ SX vẫn có 2 giờ rồi mới nghẽn
//       (đo prod 08/10: 17/108 lệnh chờ test đỏ NGAY lúc vào trạm vì hạn đã qua trước khi lệnh được tạo).
//       Mốc vào = `lenh_san_xuat.created_date` (bản đồ nghẽn + `siSoTram.DV.TEST_RUN`). 0 = không gia hạn.
//     · Lệnh bị Test Run trả về Kế hoạch rồi xác nhận lại ⇒ tối thiểu tính LẠI từ lúc xác nhận lại — luật (6).
//
// (3) QC READY (checklist QC_XAC_NHAN) — theo GIỜ KỸ THUẬT XÁC NHẬN XONG (mốc vào hàng đợi QC, giờ VN):
//     · 16:30 ≤ giờ < 24:00 ⇒ 16 giờ (960 phút) — KT xong cuối ca thì QC làm sáng hôm sau
//     · còn lại           ⇒ SLA cấu hình của checklist QC_XAC_NHAN như cũ
//     (chốt 25/09/2026). Khung sửa ở trang Checkpoint & Checklist (`QC_READY_THEO_GIO`).
//     ⚠ Tính theo giờ ĐỒNG HỒ liên tục (không trừ giờ nghỉ): KT xong 10:00 ⇒ 11:00 nghẽn (SLA 60p).
//
// (4) ⚠⚠⚠ READY KỸ THUẬT — THEO HẠN GIAO CỦA ĐỢT VẢI (chốt 25/09/2026, THAY luật (1) khi có hạn giao):
//     · còn ≤ 1 ngày tới hạn giao (từ 00:00 ngày H−1, giờ VN) mà chưa xác nhận đủ ⇒ ĐỎ
//     · còn 2 ngày (từ 00:00 ngày H−2)                                              ⇒ VÀNG
//     Ví dụ hạn 26: ngày 25 đỏ, ngày 24 vàng. Quy về cặp số quen thuộc: sla_phut = phút từ lúc vào
//     READY tới 00:00 ngày H−1 (tối thiểu 1), canh_bao = 1440. Đợt KHÔNG có hạn giao ⇒ lùi về luật (1).
//     ⚠ Hạn giao phải là của ĐÚNG ĐỢT đang chờ (đợt bổ sung ≠ đợt số lượng đã release).
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// ⚠⚠ CẤU HÌNH ĐƯỢC (mig 109, 30/09/2026): các con số của 4 luật trên nay sửa ở *Hệ thống › Checkpoint &
// Checklist* (khối "SLA theo giờ"), lưu bảng `cai_dat_sla_gio`. `MAC_DINH` dưới đây = đúng giá trị đã chốt
// (và = seed mig 109) ⇒ thiếu bảng/dòng/giá trị hỏng thì dùng mặc định (fail-open đúng hướng: giữ luật cũ).
//   · Các hàm dựng SQL/JS ĐỌC `cfg` LÚC GỌI (không đóng băng lúc nạp module) ⇒ lưu xong có hiệu lực ngay.
//   · `napCauHinh()` chạy lúc khởi động + mỗi `NAP_LAI_MS` (tiến trình BE khác tự bắt kịp) + ngay sau khi lưu.
//   · Giá trị được CHÈN THẲNG vào SQL ⇒ `chuanHoa()` kiểm chặt (số nguyên, `HH:MM`) cả lúc LƯU lẫn lúc ĐỌC.
//   · `bat=false` ⇒ luật tắt, về SLA cấu hình của trạm/checklist (READY tắt luật hạn giao ⇒ về luật giờ lên MES).
// ─────────────────────────────────────────────────────────────────────────────
const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const NAP_LAI_MS = 60 * 1000;

const MAC_DINH = {
  READY_THEO_HAN_GIAO: { bat: true, gia_tri: { do_ngay: 1, vang_ngay: 2 } },
  READY_THEO_GIO: { bat: true, gia_tri: { khung: [{ tu: '07:30', den: '15:00', phut: 480 }, { tu: '15:00', den: '20:30', phut: 1260 }] } },
  // ⚠ '24:00' là giá trị `time` HỢP LỆ trong Postgres (= cuối ngày) ⇒ `t < '24:00'` phủ tới 23:59:59.
  QC_READY_THEO_GIO: { bat: true, gia_tri: { khung: [{ tu: '16:30', den: '24:00', phut: 960 }] } },
  // ⚠⚠ GIỜ SX KẾ HOẠCH = `tg_bd_kh`; THIẾU (đo prod 24/09: 117/163 lệnh chờ test chỉ có NGÀY) ⇒ lấy
  //   `ngay_ke_hoach` lúc `gio_sx_mac_dinh` (giờ mặc định của form Release 1).
  TEST_RUN_THEO_GIO_SX: { bat: true, gia_tri: { truoc_sx_phut: 60, canh_bao_phut: 60, gio_sx_mac_dinh: '07:30', toi_thieu_phut: 120 } },
  // (7) GIỜ HÀNH CHÁNH (Lead time V.1, 21/12/2026): các mốc trong `tram` đếm SLA theo giờ HC — hạn = `han_hc(vào, SLA)`
  //   (mig 144, gương JS `gioHanhChinh.hanHc`). Mã: mã trạm thật (RELEASE_1 · SUA · OQC · FINISH = màn Giao) + 3 mốc
  //   không phải trạm: PLL (Phân loại lỗi) · TICH_GIAO (Hàng vào kho = chờ tích tem ở Giao hàng) · CHOT_FINISH.
  //   ⚠ Chỉ có hiệu lực khi hàm SQL `han_hc` đã có (`coHamHc`) — chưa chạy mig 144 ⇒ mọi nơi đếm giờ đồng hồ như cũ
  //   (màn tính JS cũng theo cờ này để 2 nơi không lệch nhau).
  GIO_HANH_CHANH: {
    bat: true,
    gia_tri: {
      bd: '07:30', kt: '16:30', nghi_tu: '11:20', nghi_den: '12:30', thu_nghi: [0], ngay_le: [],
      tram: ['RELEASE_1', 'PLL', 'SUA', 'OQC', 'TICH_GIAO', 'FINISH', 'CHOT_FINISH'],
    },
  },
  // (8) CÁC MỐC LEAD TIME V.1 KHÔNG CÓ SỐ Ở TRẠM/CHECKLIST (21/12/2026) — phút:
  //   READY KỸ THUẬT (25/12/2026, người dùng chốt "mỗi chỗ 4 tiếng, TỔNG 12 giờ, bỏ luật còn ≤ 1 ngày tới hạn thì đỏ"):
  //   `ready_tong_phut` > 0 ⇒ hạn KT = lúc đợt lên READY + số phút này cho CẢ Film + Khuôn + Mực (HSKT) — thay hẳn luật hạn giao (4),
  //   giờ lên MES (1) và hạn từng mục (8c). = 0 ⇒ về 3 luật đó như trước.
  //   Hạn từng mục (chỉ dùng khi ready_tong_phut = 0): Film mới (Film cũ = xác nhận trong 60′ ⇒ không thể quá 4h, xem `utils/phimCuMoi.js`) · Mực theo PA in
  //   (Bàn/RB ⇒ muc_ban, Máy ⇒ muc_may). Khuôn / HSKT / QC dùng SLA checklist (KHUON · HSKT · QC_XAC_NHAN).
  //   Sản xuất (đang chạy): in tem đầu ≤ cap_nhat_sx sau Xác nhận chạy · Chạy hoàn tất ≤ dong_dot_sx sau tem cuối.
  //   PLL · Hàng vào kho (tích tem) · Chốt Finish (finish → DONE) — 3 mốc giờ HC.
  //   `bat=false` ⇒ READY / Sản xuất về luật cũ, 3 mốc cuối không đo.
  SLA_LEAD_TIME: {
    bat: true,
    gia_tri: {
      ready_tong_phut: 720, film_moi_phut: 1440, muc_ban_phut: 240, muc_may_phut: 480,
      cap_nhat_sx_phut: 120, dong_dot_sx_phut: 240,
      pll_phut: 480, tich_giao_phut: 240, chot_finish_phut: 480,
    },
  },
};
const KHOA_LEAD_TIME = Object.keys(MAC_DINH.SLA_LEAD_TIME.gia_tri);
// Chỉ các mốc ĐÃ nối luật giờ HC ở mọi nơi đo (màn + bảng theo dõi + bản đồ nghẽn + Thời gian trạm). Thêm mốc ⇒ nối đủ trước.
const MA_HC_HOP_LE = ['RELEASE_1', 'PLL', 'SUA', 'OQC', 'TICH_GIAO', 'FINISH', 'CHOT_FINISH'];
const MA_SLA = Object.keys(MAC_DINH);

const hhmm = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
const RE_GIO = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const soNguyen = (v, min, max) => { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : null; };

// Kiểm + chuẩn hóa `gia_tri` của 1 luật. Sai ⇒ ném Error (thông điệp tiếng Việt, dùng lại ở service khi LƯU).
function chuanHoa(ma, g) {
  const v = g || {};
  if (ma === 'READY_THEO_GIO' || ma === 'QC_READY_THEO_GIO') {
    const khung = Array.isArray(v.khung) ? v.khung : [];
    if (khung.length > 6) throw new Error('Tối đa 6 khung giờ');
    const ra = khung.map((k, i) => {
      const tu = String(k.tu || '').trim(); const den = String(k.den || '').trim();
      if (!RE_GIO.test(tu) || tu === '24:00' || !RE_GIO.test(den)) throw new Error(`Khung ${i + 1}: giờ phải dạng HH:MM (đến tối đa 24:00)`);
      if (hhmm(tu) >= hhmm(den)) throw new Error(`Khung ${i + 1}: "từ" phải trước "đến"`);
      const phut = soNguyen(k.phut, 1, 10080);
      if (phut == null) throw new Error(`Khung ${i + 1}: số phút phải là số nguyên 1–10080`);
      return { tu, den, phut };
    }).sort((a, b) => hhmm(a.tu) - hhmm(b.tu));
    for (let i = 1; i < ra.length; i += 1) {
      if (hhmm(ra[i].tu) < hhmm(ra[i - 1].den)) throw new Error(`Khung ${ra[i - 1].tu}–${ra[i - 1].den} và ${ra[i].tu}–${ra[i].den} chồng nhau`);
    }
    return { khung: ra };
  }
  if (ma === 'READY_THEO_HAN_GIAO') {
    const doNgay = soNguyen(v.do_ngay, 0, 30); const vangNgay = soNguyen(v.vang_ngay, 0, 30);
    if (doNgay == null || vangNgay == null) throw new Error('Số ngày phải là số nguyên 0–30');
    if (vangNgay < doNgay) throw new Error('Ngày vàng phải ≥ ngày đỏ');
    return { do_ngay: doNgay, vang_ngay: vangNgay };
  }
  if (ma === 'TEST_RUN_THEO_GIO_SX') {
    const truoc = soNguyen(v.truoc_sx_phut, 0, 1440); const cb = soNguyen(v.canh_bao_phut, 0, 1440);
    const gio = String(v.gio_sx_mac_dinh || '').trim();
    // Khóa thêm 08/10/2026 — dòng đã lưu trước đó (seed mig 109) chưa có ⇒ dùng mặc định, KHÔNG coi là hỏng.
    const thieuToiThieu = v.toi_thieu_phut == null || v.toi_thieu_phut === '';
    const toiThieu = thieuToiThieu ? MAC_DINH.TEST_RUN_THEO_GIO_SX.gia_tri.toi_thieu_phut : soNguyen(v.toi_thieu_phut, 0, 1440);
    if (truoc == null || cb == null || toiThieu == null) throw new Error('Số phút phải là số nguyên 0–1440');
    if (!RE_GIO.test(gio) || gio === '24:00') throw new Error('Giờ SX mặc định phải dạng HH:MM');
    return { truoc_sx_phut: truoc, canh_bao_phut: cb, gio_sx_mac_dinh: gio, toi_thieu_phut: toiThieu };
  }
  if (ma === 'GIO_HANH_CHANH') {
    const gio = (k, ten, batBuoc) => {
      const s = String(v[k] == null ? '' : v[k]).trim();
      if (!s && !batBuoc) return null;
      if (!RE_GIO.test(s) || s === '24:00') throw new Error(`${ten} phải dạng HH:MM`);
      return s;
    };
    const bd = gio('bd', 'Giờ vào', true); const kt = gio('kt', 'Giờ ra', true);
    if (hhmm(bd) >= hhmm(kt)) throw new Error('Giờ vào phải trước giờ ra');
    const nghiTu = gio('nghi_tu', 'Nghỉ trưa từ', false); const nghiDen = gio('nghi_den', 'Nghỉ trưa đến', false);
    if (!!nghiTu !== !!nghiDen) throw new Error('Nghỉ trưa phải nhập đủ "từ" và "đến" (hoặc bỏ trống cả hai)');
    if (nghiTu && !(hhmm(bd) < hhmm(nghiTu) && hhmm(nghiTu) < hhmm(nghiDen) && hhmm(nghiDen) < hhmm(kt))) {
      throw new Error('Nghỉ trưa phải nằm trong giờ làm và "từ" trước "đến"');
    }
    const thu = [...new Set((Array.isArray(v.thu_nghi) ? v.thu_nghi : []).map(Number))].sort();
    if (thu.some((x) => !Number.isInteger(x) || x < 0 || x > 6)) throw new Error('Thứ nghỉ không hợp lệ');
    if (thu.length >= 7) throw new Error('Phải còn ít nhất 1 ngày làm việc trong tuần');
    const le = [...new Set((Array.isArray(v.ngay_le) ? v.ngay_le : []).map((x) => String(x).trim()).filter(Boolean))].sort();
    if (le.length > 200) throw new Error('Tối đa 200 ngày lễ');
    le.forEach((x) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(x) || Number.isNaN(Date.parse(`${x}T00:00:00Z`))) throw new Error(`Ngày lễ "${x}" phải dạng YYYY-MM-DD`); });
    const tram = [...new Set((Array.isArray(v.tram) ? v.tram : []).map((x) => String(x).trim()))];
    tram.forEach((x) => { if (!MA_HC_HOP_LE.includes(x)) throw new Error(`Mốc "${x}" không hợp lệ`); });
    return { bd, kt, nghi_tu: nghiTu, nghi_den: nghiDen, thu_nghi: thu, ngay_le: le, tram };
  }
  if (ma === 'SLA_LEAD_TIME') {
    const ra = {};
    KHOA_LEAD_TIME.forEach((k) => {
      const thieu = v[k] == null || v[k] === '';
      const n = thieu ? MAC_DINH.SLA_LEAD_TIME.gia_tri[k] : soNguyen(v[k], k === 'ready_tong_phut' ? 0 : 1, 43200);
      if (n == null) throw new Error('Số phút phải là số nguyên 1–43200 (riêng tổng giờ READY được phép 0)');
      ra[k] = n;
    });
    return ra;
  }
  throw new Error(`Luật SLA lạ: ${ma}`);
}

// Cấu hình ĐANG CHẠY (RAM). Mọi hàm bên dưới đọc từ đây.
let cfg = JSON.parse(JSON.stringify(MAC_DINH));
// Hàm SQL `han_hc` (mig 144) đã có trên DB chưa — dò ở `napCauHinh`.
const CHU_KY_HAM_HC = 'han_hc(timestamptz,integer,time,time,time,time,integer[],date[])';
let coHamHcDb = false;

// Áp các dòng đọc từ DB; dòng hỏng ⇒ giữ mặc định của luật đó (log 1 dòng, không ném).
function apDung(rows) {
  const moi = JSON.parse(JSON.stringify(MAC_DINH));
  for (const r of rows || []) {
    if (!MAC_DINH[r.ma]) continue;
    try { moi[r.ma] = { bat: r.bat !== false, gia_tri: chuanHoa(r.ma, r.gia_tri) }; }
    catch (e) { console.warn(`[sla] cấu hình ${r.ma} hỏng, dùng mặc định: ${e.message}`); }
  }
  cfg = moi;
}

// Nạp từ DB. Thiếu bảng (chưa chạy mig 109) / lỗi mạng ⇒ giữ cấu hình đang có (fail-open).
async function napCauHinh() {
  try {
    const { query } = require('../config/db'); // require muộn: tránh vòng phụ thuộc lúc nạp module
    const { rows } = await query('SELECT ma, bat, gia_tri FROM cai_dat_sla_gio');
    apDung(rows);
  } catch (e) {
    if (!/cai_dat_sla_gio/.test(e.message || '')) console.warn('[sla] không nạp được cấu hình SLA theo giờ:', e.message);
  }
  // Dò hàm `han_hc` (mig 144). Lỗi mạng ⇒ giữ trạng thái đang có.
  try {
    const { query } = require('../config/db');
    const { rows } = await query(`SELECT to_regprocedure('${CHU_KY_HAM_HC}') IS NOT NULL AS co`);
    coHamHcDb = !!(rows[0] && rows[0].co);
  } catch (e) { /* giữ */ }
  return cfg;
}
let hen = null;
function batDauNapDinhKy() {
  if (hen) return;
  napCauHinh();
  hen = setInterval(napCauHinh, NAP_LAI_MS);
  if (hen.unref) hen.unref();
}
const layCauHinh = () => JSON.parse(JSON.stringify(cfg));

// ── Đọc cấu hình đang chạy ──
// Tổng giờ chuẩn bị READY KT (8) — null khi luật Lead time tắt hoặc đặt 0.
const readyTong = () => (cfg.SLA_LEAD_TIME.bat && Number(cfg.SLA_LEAD_TIME.gia_tri.ready_tong_phut)) || null;
const khungReady = () => (cfg.READY_THEO_GIO.bat ? cfg.READY_THEO_GIO.gia_tri.khung : []);
const khungQc = () => (cfg.QC_READY_THEO_GIO.bat ? cfg.QC_READY_THEO_GIO.gia_tri.khung : []);
const hanBat = () => !readyTong() && cfg.READY_THEO_HAN_GIAO.bat;
const hanDoNgay = () => cfg.READY_THEO_HAN_GIAO.gia_tri.do_ngay;
const hanCanhBao = () => (cfg.READY_THEO_HAN_GIAO.gia_tri.vang_ngay - cfg.READY_THEO_HAN_GIAO.gia_tri.do_ngay) * 1440;
const testBat = () => cfg.TEST_RUN_THEO_GIO_SX.bat;
// Phải xong Test Run trước giờ SX bao nhiêu phút. Luật tắt ⇒ null (người gọi dùng SLA trạm).
const testRunTruocSxPhut = () => (testBat() ? cfg.TEST_RUN_THEO_GIO_SX.gia_tri.truoc_sx_phut : null);
const gioSxMacDinh = () => cfg.TEST_RUN_THEO_GIO_SX.gia_tri.gio_sx_mac_dinh;
// SLA Test Run tối thiểu (phút từ lúc vào trạm). Không bao giờ < 1 (0 = "không tính SLA").
const testRunToiThieuPhut = () => Math.max(1, Number(cfg.TEST_RUN_THEO_GIO_SX.gia_tri.toi_thieu_phut) || 0);

const gioSxKhSql = (tgBdKhCol, ngayKhCol) =>
  `COALESCE(${tgBdKhCol}, ((${ngayKhCol})::date + time '${gioSxMacDinh()}') ${VN})`;

// ── SQL ──
// `tgCol` = mốc đợt vải lên MES; `macDinh` = biểu thức SLA trạm (fallback).
function slaKhungSql(khung, tgCol, macDinh) {
  if (!khung.length) return `(${macDinh})`;
  const t = `(${tgCol} ${VN})::time`;
  const nhanh = khung.map((k) => `WHEN ${t} >= '${k.tu}' AND ${t} < '${k.den}' THEN ${Number(k.phut)}`).join(' ');
  return `(CASE WHEN ${tgCol} IS NULL THEN ${macDinh} ${nhanh} ELSE ${macDinh} END)`;
}
// ⚠ Giữ `macDinh` trong câu: người gọi truyền tham số ($9::int) — bỏ hẳn ⇒ Postgres báo "could not determine data type of parameter".
const slaReadySql = (tgCol, macDinh) => (readyTong() ? `(CASE WHEN true THEN ${readyTong()} ELSE ${macDinh} END)`
  : slaKhungSql(khungReady(), tgCol, macDinh));
// `tgCol` = mốc Kỹ thuật xác nhận XONG (vào hàng đợi QC); `macDinh` = SLA checklist QC_XAC_NHAN.
const slaQcReadySql = (tgCol, macDinh) => slaKhungSql(khungQc(), tgCol, macDinh);

// Mốc ĐỎ của READY theo hạn giao = 00:00 (giờ VN) ngày (hạn − do_ngay).
const mocDoReadySql = (hanCol) => `(((${hanCol})::date - ${Number(hanDoNgay())}) + time '00:00') ${VN}`;
// `hanCol` = hạn giao (DATE) của đợt; `macDinh` = SLA theo giờ lên MES (luật (1)) khi thiếu hạn.
// ⚠ Luật hạn giao TẮT ⇒ coi như mọi đợt thiếu hạn (về luật (1)). Người gọi dùng `mocDoReadySql` trực tiếp
//   (siso) phải tự gác bằng `hanBat()` — xem `siso.repository.batDauNghenSql`.
function slaReadyHanSql(tgVaoCol, hanCol, tgLenMesCol, macDinh) {
  if (!hanBat()) return slaReadySql(tgLenMesCol, macDinh);
  return `(CASE WHEN ${hanCol} IS NULL OR ${tgVaoCol} IS NULL THEN ${slaReadySql(tgLenMesCol, macDinh)}
    ELSE GREATEST(1, floor(EXTRACT(EPOCH FROM (${mocDoReadySql(hanCol)} - ${tgVaoCol})) / 60))::int END)`;
}
const canhBaoReadyHanSql = (hanCol, macDinh) => (hanBat()
  ? `(CASE WHEN ${hanCol} IS NULL THEN ${macDinh} ELSE ${Number(hanCanhBao())} END)`
  : `(${macDinh})`);

// `tgVaoCol` = lúc vào Test Run; `tgBdKhCol` = giờ SX kế hoạch; `macDinh` = SLA trạm TEST_RUN.
// sla = MAX(tối thiểu, phút tới hạn) — xem luật (2).
function slaTestRunSql(tgVaoCol, tgBdKhCol, macDinh) {
  if (!testBat()) return `(${macDinh})`;
  return `(CASE WHEN ${tgBdKhCol} IS NULL OR ${tgVaoCol} IS NULL THEN ${macDinh}
    ELSE GREATEST(${testRunToiThieuPhut()}, floor(EXTRACT(EPOCH FROM ((${tgBdKhCol} - interval '${Number(testRunTruocSxPhut())} minutes') - ${tgVaoCol})) / 60))::int END)`;
}
function canhBaoTestRunSql(tgBdKhCol, macDinh) {
  if (!testBat()) return `(${macDinh})`;
  return `(CASE WHEN ${tgBdKhCol} IS NULL THEN ${macDinh} ELSE ${Number(cfg.TEST_RUN_THEO_GIO_SX.gia_tri.canh_bao_phut)} END)`;
}

// ── JS (cùng luật, cho chỗ tính ở service) ──
// Giờ VN của 1 mốc, không phụ thuộc múi giờ máy chủ.
function phutTrongNgayVN(tg) {
  if (!tg) return null;
  const d = new Date(tg);
  if (Number.isNaN(d.getTime())) return null;
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(d);
  const g = Number(p.find((x) => x.type === 'hour').value);
  const m = Number(p.find((x) => x.type === 'minute').value);
  return g * 60 + m;
}
function slaKhung(khung, tg, macDinh) {
  const p = phutTrongNgayVN(tg);
  if (p == null) return macDinh;
  const k = khung.find((x) => p >= hhmm(x.tu) && p < hhmm(x.den));
  return k ? k.phut : macDinh;
}
const slaReady = (tg, macDinh) => readyTong() || slaKhung(khungReady(), tg, macDinh);

// Ngày YYYY-MM-DD của hạn giao. node-pg trả cột DATE thành Date lúc 00:00 GIỜ MÁY CHỦ ⇒ đọc thành phần
// LOCAL (đừng toISOString — lùi 1 ngày ở UTC+7). Chuỗi thì cắt 10 ký tự đầu.
function ngayHan(han) {
  if (!han) return null;
  if (han instanceof Date) {
    if (Number.isNaN(han.getTime())) return null;
    return [han.getFullYear(), han.getMonth() + 1, han.getDate()];
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(han));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
// Mốc ĐỎ (ms) = 00:00 giờ VN (UTC+7, không DST) ngày hạn − do_ngay. Luật tắt ⇒ null.
function mocDoReady(han) {
  if (!hanBat()) return null;
  const n = ngayHan(han);
  return n ? Date.UTC(n[0], n[1] - 1, n[2] - hanDoNgay()) - 7 * 3600000 : null;
}
// Luật (4) cho service: trả { sla, canhBao }. Thiếu hạn / thiếu mốc vào / luật tắt ⇒ luật (1).
function slaReadyHan(tgVao, han, tgLenMes, macDinh, canhBaoMacDinh) {
  const moc = mocDoReady(han);
  const vao = tgVao ? new Date(tgVao).getTime() : NaN;
  if (moc == null || Number.isNaN(vao)) return { sla: slaReady(tgLenMes, macDinh), canhBao: canhBaoMacDinh };
  return { sla: Math.max(1, Math.floor((moc - vao) / 60000)), canhBao: hanCanhBao() };
}
const slaQcReady = (tg, macDinh) => slaKhung(khungQc(), tg, macDinh);
// Luật (2) cho service — gương `slaTestRunSql`. `tgBdKh` = giờ SX kế hoạch (đã lùi về ngày KH + giờ mặc định).
function slaTestRun(tgVao, tgBdKh, macDinh) {
  const vao = msOf(tgVao); const bd = msOf(tgBdKh);
  if (!testBat() || Number.isNaN(vao) || Number.isNaN(bd)) return macDinh;
  const han = bd - testRunTruocSxPhut() * 60000;
  return Math.max(testRunToiThieuPhut(), Math.floor((han - vao) / 60000));
}

// ─────────────────────────────────────────────────────────────────────────────
// (5) GIA HẠN KHI BỊ TRẢ VỀ KỸ THUẬT (07/10/2026, người dùng chốt): phần in bị trạm khác trả về KT (mốc
//     `tech.ktTraVeSql`) thì KT có ÍT NHẤT `TRA_VE_KT_GIA_HAN_PHUT` phút kể từ lúc bị trả về mới tính nghẽn —
//     hạn đỏ = MUỘN HƠN giữa (hạn theo luật (4)/(1), lúc trả về + 60′). Không có thì READY theo hạn giao đỏ
//     NGAY khi hàng sát hạn bị trả về ⇒ KT bị bắt nhập lý do nghẽn cho việc vừa nhận.
//   · Chỉ áp khi lần trả về NẰM SAU mốc vào READY của dòng (đợt mới về sau lần trả về cũ thì không hưởng).
//   · Hằng số trong code (chưa đưa lên trang Checkpoint & Checklist).
// ─────────────────────────────────────────────────────────────────────────────
const TRA_VE_KT_GIA_HAN_PHUT = 60;
const msOf = (v) => { if (!v) return NaN; const t = new Date(v).getTime(); return t; };
// JS: `sla` = số phút (tính từ `tgVao`) theo luật thường; trả số phút đã gia hạn.
function giaHanTraVeKt(sla, tgVao, traVe) {
  const vao = msOf(tgVao); const tv = msOf(traVe);
  if (sla == null || Number.isNaN(vao) || Number.isNaN(tv) || tv < vao) return sla;
  return Math.max(sla, Math.ceil((tv + TRA_VE_KT_GIA_HAN_PHUT * 60000 - vao) / 60000));
}
// SQL: cùng luật trên biểu thức `slaSql` (phút từ `tgVaoCol`), `traVeCol` = mốc trả về KT (có thể NULL).
const giaHanTraVeKtSql = (slaSql, tgVaoCol, traVeCol) => `(CASE WHEN ${traVeCol} IS NOT NULL AND ${tgVaoCol} IS NOT NULL
    AND ${traVeCol} >= ${tgVaoCol} THEN GREATEST(${slaSql}, ceil(EXTRACT(EPOCH FROM (${traVeCol} + interval '${TRA_VE_KT_GIA_HAN_PHUT} minutes' - ${tgVaoCol})) / 60)::int)
    ELSE ${slaSql} END)`;

// ─────────────────────────────────────────────────────────────────────────────
// (6) TEST RUN — XÁC NHẬN LẠI SAU KHI BỊ TRẢ VỀ KẾ HOẠCH (09/10/2026, người dùng chốt): lệnh bị Test Run trả về
//     Kế hoạch rồi Kế hoạch "Xác nhận Release 1" lại (mốc `traVeKeHoach.MOC_XAC_NHAN_LAI_KH_SQL`) thì tối thiểu
//     `toi_thieu_phut` của luật (2) tính LẠI từ lúc xác nhận lại — hạn đỏ = MUỘN HƠN giữa (hạn luật (2), lúc xác
//     nhận lại + tối thiểu). Không có thì lệnh quay về Test Run đỏ NGAY (2 giờ tính từ lúc tạo lệnh đã hết).
//   · Mốc VÀO trạm giữ `created_date` ⇒ dải Theo dõi / "nghẽn từ" / Thời gian trạm không đổi số đo thời gian ở.
//   · Luật (2) tắt hoặc tối thiểu = 0 ⇒ không gia hạn. Chỉ áp khi lần xác nhận lại nằm sau mốc vào.
// ─────────────────────────────────────────────────────────────────────────────
const toiThieuGoc = () => (testBat() ? Math.max(0, Number(cfg.TEST_RUN_THEO_GIO_SX.gia_tri.toi_thieu_phut) || 0) : 0);
// JS: `sla` = phút (tính từ `tgVao`) theo luật (2); trả số phút đã gia hạn.
function giaHanTestRunLai(sla, tgVao, xnLai) {
  const toiThieu = toiThieuGoc();
  const vao = msOf(tgVao); const xn = msOf(xnLai);
  if (!toiThieu || sla == null || Number.isNaN(vao) || Number.isNaN(xn) || xn < vao) return sla;
  return Math.max(sla, Math.ceil((xn + toiThieu * 60000 - vao) / 60000));
}
// SQL: cùng luật trên biểu thức `slaSql`; `xnLaiCol` = mốc xác nhận lại (có thể NULL) — nên là CỘT đã tính sẵn
// (được nhắc 3 lần), đừng truyền subquery thô.
function giaHanTestRunLaiSql(slaSql, tgVaoCol, xnLaiCol) {
  const toiThieu = toiThieuGoc();
  if (!toiThieu) return slaSql;
  return `(CASE WHEN ${xnLaiCol} IS NOT NULL AND ${tgVaoCol} IS NOT NULL AND ${xnLaiCol} >= ${tgVaoCol}
    THEN GREATEST(${slaSql}, ceil(EXTRACT(EPOCH FROM (${xnLaiCol} + interval '${Number(toiThieu)} minutes' - ${tgVaoCol})) / 60)::int)
    ELSE ${slaSql} END)`;
}

// ─────────────────────────────────────────────────────────────────────────────
// (7) GIỜ HÀNH CHÁNH — helper. Mọi nơi đo SLA của mốc trong `GIO_HANH_CHANH.tram` gọi qua đây:
//   · SQL `hanSql(ma, moc, phut)`       ⇒ thời điểm hết hạn (thay cho `moc + phut phút`).
//   · SQL `slaPhutSql(ma, moc, phut)`   ⇒ số phút ĐỒNG HỒ từ mốc tới hạn — thay thẳng cho `sla_phut` ⇒ cách tô
//     đỏ/vàng (`utils/sla.js` · FE `evalSla`) và "cảnh báo trước N phút" giữ nguyên.
//   · SQL `slaPhutTheoMaSql(cộtMã, …)` ⇒ như trên khi mã trạm là CỘT (bản đồ nghẽn, Thời gian trạm…).
//   · JS `hanMs` / `slaPhut` ⇒ cùng luật cho chỗ tính ở service (`gioHanhChinh.hanHc`).
//   Luật tắt / mốc không thuộc danh sách / chưa có hàm SQL ⇒ y như cũ (giờ đồng hồ liên tục).
// ─────────────────────────────────────────────────────────────────────────────
const { hanHc } = require('./gioHanhChinh');

const hcCfg = () => cfg.GIO_HANH_CHANH.gia_tri;
const hcBat = () => !!cfg.GIO_HANH_CHANH.bat && coHamHcDb;
const laMocHc = (ma) => hcBat() && hcCfg().tram.includes(ma);
const coHamHc = () => coHamHcDb;
// Giá trị đã qua `chuanHoa` (HH:MM, số, YYYY-MM-DD) ⇒ chèn thẳng an toàn.
function thamSoHcSql() {
  const g = hcCfg();
  const gio = (s) => (s ? `'${s}'::time` : 'NULL::time');
  return `${gio(g.bd)}, ${gio(g.kt)}, ${gio(g.nghi_tu)}, ${gio(g.nghi_den)}, '{${g.thu_nghi.join(',')}}'::int[], '{${g.ngay_le.join(',')}}'::date[]`;
}
const hanHcSql = (mocSql, phutSql) => `han_hc(${mocSql}, (${phutSql})::int, ${thamSoHcSql()})`;
const phutDongHoSql = (mocSql, phutSql) => `(CASE WHEN ${mocSql} IS NULL OR COALESCE(${phutSql}, 0) <= 0 THEN ${phutSql}
    ELSE ceil(EXTRACT(EPOCH FROM (${hanHcSql(mocSql, phutSql)} - ${mocSql})) / 60)::int END)`;

function hanSql(ma, mocSql, phutSql) {
  return laMocHc(ma) ? hanHcSql(mocSql, phutSql) : `(${mocSql} + (${phutSql}) * interval '1 minute')`;
}
const slaPhutSql = (ma, mocSql, phutSql) => (laMocHc(ma) ? phutDongHoSql(mocSql, phutSql) : `(${phutSql})`);
function slaPhutTheoMaSql(maCol, mocSql, phutSql) {
  if (!hcBat() || !hcCfg().tram.length) return `(${phutSql})`;
  const ds = hcCfg().tram.map((m) => `'${m}'`).join(',');
  return `(CASE WHEN ${maCol} IN (${ds}) THEN ${phutDongHoSql(mocSql, phutSql)} ELSE ${phutSql} END)`;
}
// JS — `moc` Date/ISO/ms. ⇒ ms hết hạn (null khi thiếu).
function hanMs(ma, moc, phut) {
  const t = msOf(moc); const n = Number(phut);
  if (Number.isNaN(t) || !Number.isFinite(n)) return null;
  if (laMocHc(ma)) return hanHc(t, n, hcCfg());
  return t + n * 60000;
}
// JS — số phút đồng hồ từ mốc tới hạn (thay cho `sla_phut` của dòng). Giữ nguyên null/0.
function slaPhut(ma, moc, phut) {
  const n = Number(phut);
  if (!laMocHc(ma) || moc == null || !(n > 0)) return phut;
  const t = msOf(moc); const h = hanMs(ma, moc, n);
  if (Number.isNaN(t) || h == null) return phut;
  return Math.ceil((h - t) / 60000);
}
// Gắn lại `sla_phut` cho các dòng màn hình (`tg_vao` + `sla_phut` từ SLA trạm) của 1 mốc giờ HC.
function apSlaHc(rows, ma, cotVao = 'tg_vao', cotSla = 'sla_phut') {
  if (!laMocHc(ma) || !Array.isArray(rows)) return rows;
  rows.forEach((r) => { if (r) r[cotSla] = slaPhut(ma, r[cotVao], r[cotSla]); });
  return rows;
}

// (8) Mốc Lead time V.1 — số phút (null khi luật tắt).
const leadTimeBat = () => !!cfg.SLA_LEAD_TIME.bat;
const leadTime = (k) => (leadTimeBat() ? Number(cfg.SLA_LEAD_TIME.gia_tri[k]) : null);

// (8b) SẢN XUẤT ĐANG CHẠY (DC-36, người dùng chốt 21/12/2026: "giờ bắt đầu in trên tem đầu" = lúc bấm Xác nhận chạy):
//   chưa in tem nào ⇒ hạn = Xác nhận chạy + cap_nhat_sx (cập nhật kết quả SX vào MES);
//   đã in tem ⇒ hạn = tem in MUỘN NHẤT + dong_dot_sx (đóng đợt = Chạy hoàn tất sau đợt in cuối).
//   Giờ đồng hồ (bảng không ghi giờ HC). Luật Lead time tắt ⇒ null (về SLA trạm SAN_XUAT như cũ).
function hanSxDangChay(tgBd, tgInCuoi) {
  if (!leadTimeBat()) return null;
  const coTem = !Number.isNaN(msOf(tgInCuoi));
  const moc = coTem ? tgInCuoi : tgBd;
  if (Number.isNaN(msOf(moc))) return null;
  const phut = coTem ? leadTime('dong_dot_sx_phut') : leadTime('cap_nhat_sx_phut');
  return { loai: coTem ? 'DONG_DOT' : 'CAP_NHAT', moc: new Date(msOf(moc)).toISOString(), phut, han: msOf(moc) + phut * 60000 };
}
// (8c) READY TÁCH MỤC (Lead time V.1 DC-27/28/29/30, 21/12/2026): mỗi mục KT CẦN có hạn riêng tính từ mốc vào READY (giờ đồng hồ):
//   Khuôn · HSKT = SLA checklist KHUON · HSKT · Film = film_moi_phut (Film cũ = xác nhận ≤ 60′ ⇒ không thể quá 4h) ·
//   Mực = muc_may_phut (PA 2 Máy / chưa có PA) hoặc muc_ban_phut (Bàn · Robot · Ép · Logo).
//   Mục TRỄ = chưa xác nhận hoặc xác nhận SAU hạn của nó ⇒ hạn đỏ của dòng = hạn SỚM NHẤT trong các mục trễ (không mục nào trễ
//   ⇒ null). Người dùng chốt GIỮ CẢ luật cũ (hạn giao / giờ lên MES): người gọi lấy hạn SỚM HƠN của 2 luật.
const laPaMay = (pa) => pa == null || [0, 2].includes(Number(pa));
const phutMucTheoPa = (pa) => (laPaMay(pa) ? leadTime('muc_may_phut') : leadTime('muc_ban_phut'));
// JS — `muc` = { khuon, film, muc, hskt }: mỗi mục { can, tg }; `sla` = { khuon, hskt } (SLA checklist, phút).
//   ⇒ số phút từ `vao` tới hạn sớm nhất của mục trễ (null khi không có / luật tắt).
function slaReadyMuc(vao, muc, sla, pa) {
  const v = msOf(vao);
  if (!leadTimeBat() || readyTong() || Number.isNaN(v) || !muc) return null;
  const phut = { khuon: Number(sla && sla.khuon) || null, hskt: Number(sla && sla.hskt) || null,
    film: leadTime('film_moi_phut'), muc: phutMucTheoPa(pa) };
  const han = Object.keys(phut).filter((k) => muc[k] && muc[k].can && phut[k] > 0).map((k) => {
    const h = v + phut[k] * 60000; const xn = msOf(muc[k].tg);
    return Number.isNaN(xn) || xn > h ? phut[k] : null;
  }).filter((x) => x != null);
  return han.length ? Math.min(...han) : null;
}
// SQL gương — timestamptz hạn sớm nhất của mục trễ (NULL khi không có / luật tắt). `o` = { khach, pin, ep, khuon, film, muc,
//   hskt (mốc xác nhận, NULL = chưa), pa }. SLA checklist đọc 1 lần (subquery không tương quan ⇒ InitPlan).
const slaCpSql = (ma) => `(SELECT zsc.thoi_gian_quy_dinh_phut FROM checkpoint zsc JOIN tram zst ON zst.id = zsc.tram_id
    JOIN workflow_version zsv ON zsv.id = zst.workflow_version_id AND zsv.la_hien_hanh WHERE zsc.ma_checkpoint = '${ma}' AND zsc.dang_hoat_dong LIMIT 1)`;
// Phút từ mốc vào tới 1 hạn có thể NULL (⇒ NULL). ⚠ Đừng viết GREATEST(1, …) trần: Postgres bỏ qua NULL ⇒ ra 1 phút = đỏ ngay.
const phutToiHanSql = (hanExpr, vaoSql) => `(SELECT CASE WHEN zh.h IS NOT NULL THEN GREATEST(1, ceil(EXTRACT(EPOCH FROM (zh.h - ${vaoSql})) / 60))::int END
    FROM (SELECT ${hanExpr} AS h) zh)`;
function hanReadyMucSql(vaoSql, o) {
  if (!leadTimeBat() || readyTong()) return 'NULL::timestamptz';
  const can = require('./tech').ktCanSql(o.khach, o.pin, o.ep === undefined ? false : o.ep);
  const muc = (canSql, tgSql, phutSql) => `(CASE WHEN ${canSql} AND COALESCE(${phutSql}, 0) > 0
      AND (${tgSql} IS NULL OR ${tgSql} > ${vaoSql} + (${phutSql}) * interval '1 minute') THEN ${vaoSql} + (${phutSql}) * interval '1 minute' END)`;
  const pa = `COALESCE(${o.pa}, 0)`;
  const phutMuc = `(CASE WHEN ${pa} IN (0, 2) THEN ${Number(leadTime('muc_may_phut'))} ELSE ${Number(leadTime('muc_ban_phut'))} END)`;
  return `LEAST(${muc(can.khuon, o.khuon, slaCpSql('KHUON'))}, ${muc(can.film, o.film, Number(leadTime('film_moi_phut')))},
    ${muc(can.muc, o.muc, phutMuc)}, ${muc(can.hskt, o.hskt, slaCpSql('HSKT'))})`;
}
// PA in (HSKT) của phần in — cùng nguồn `technical.repository` (cột phuong_an_in của màn READY).
const paPinSql = (pinIdExpr) => `(SELECT zph.phuong_an_in FROM hskt_phan_in zpp JOIN ho_so_ky_thuat zph ON zph.id = zpp.hskt_id
    WHERE zpp.phan_in_id = ${pinIdExpr} AND zpp.dang_hoat_dong AND zph.dang_hoat_dong LIMIT 1)`;

// SQL gương — biểu thức timestamptz (NULL khi luật tắt). `tgInCuoiSql` NULL ⇔ chưa in tem.
const hanSxDangChaySql = (tgBdSql, tgInCuoiSql) => (!leadTimeBat() ? 'NULL::timestamptz'
  : `(CASE WHEN ${tgInCuoiSql} IS NULL THEN ${tgBdSql} + interval '${Number(leadTime('cap_nhat_sx_phut'))} minutes'
      ELSE ${tgInCuoiSql} + interval '${Number(leadTime('dong_dot_sx_phut'))} minutes' END)`);

module.exports = {
  // giờ hành chánh + Lead time V.1 (21/12/2026)
  hcBat, laMocHc, coHamHc, hanSql, slaPhutSql, slaPhutTheoMaSql, hanMs, slaPhut, apSlaHc, leadTime, leadTimeBat,
  hanSxDangChay, hanSxDangChaySql, slaReadyMuc, hanReadyMucSql, phutToiHanSql, readyTong, paPinSql,
  TRA_VE_KT_GIA_HAN_PHUT, giaHanTraVeKt, giaHanTraVeKtSql, giaHanTestRunLai, giaHanTestRunLaiSql,
  // cấu hình (mig 109)
  MAC_DINH, MA_SLA, chuanHoa, apDung, napCauHinh, batDauNapDinhKy, layCauHinh,
  hanBat, testRunTruocSxPhut, gioSxKhSql,
  mocDoReadySql, slaReadyHanSql, canhBaoReadyHanSql,
  mocDoReady, slaReadyHan,
  slaReadySql, slaQcReadySql, slaTestRunSql, canhBaoTestRunSql, slaReady, slaQcReady, slaTestRun, phutTrongNgayVN,
};
