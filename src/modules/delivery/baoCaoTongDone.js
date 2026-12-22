'use strict';

// ─── BÁO CÁO TỔNG DONE DELIVERY (11/12/2026 — mẫu "BẢNG THEO DÕI DONE DELIVERY TỔNG" của người dùng, trang đầu module DONE) ──
// Cùng khuôn Báo cáo tổng finish: tổ theo đợt / lệnh, khu, chuyền, số trạm dựng bằng `finish/baoCaoTongFinish.dongTuFinish`.
//   DONE / chưa DONE = ĐÚNG luật `doneDelivery.danhGiaDone` (finish + mọi SL đạt đã lên phiếu giao + đủ SLĐH hoặc TP Bán hàng
//   duyệt ngoại lệ giao thiếu; 22/12/2026 bỏ khách ký nhận) — KHÔNG tính lại ở đây.
//   · Hạn DONE delivery = hạn finish = ngày khách yêu cầu giao (ERP `due_date`) SỚM NHẤT các đợt sống.
//   · Tập (FE chọn): CỘNG DỒN = chưa DONE có hạn ≤ ngày cuối (tồn chuyển tiếp) + đã DONE có ngày DONE trong khoảng ·
//     THEO NGÀY CHỌN = hạn trong khoảng. Ứng viên = ứng viên Báo cáo tổng finish (`docFinish BAO_CAO`) ∪ phần in có phiếu giao /
//     ký nhận / TP BH xác nhận trong khoảng (`doneDelivery.ungVien DONE` — ngày DONE luôn là ngày của 1 trong các mốc đó).
//   · SL tồn chưa finish = SLĐH − SL đạt (đã GN tích) khi chưa finish · SL tồn chưa giao khách = SL đạt qua OQC chưa nằm trên
//     phiếu giao đã giao (`con_giao`) · Chờ duyệt ngoại lệ = đã finish + giao hết mà SL giao < SLĐH, TP BH chưa duyệt.
//   · Điều phối = điều phối CHƯA DONE (`done_dieu_phoi` — cùng ô với Giao hàng › Chưa DONE) + ô Bằng chứng / ghi chú.

const { nhoDoc } = require('../../utils/cacheDoc');
const { docFinish, idsUngVien } = require('../quality/finishPhanIn');
const { boTruocOqc } = require('../../utils/oqc100'); // ẩn phần in có OQC trước mốc OQC 100% (01/12/2026)
const { dongTuFinish, theoLo, TTL_BAO_CAO } = require('../finish/baoCaoTongFinish');
const { docGiao, ungVien, danhGiaDone, ghiChuDone } = require('./doneDelivery');

const so = (v) => (v == null || v === '' ? 0 : Number(v) || 0);

function truongDone({ f, g, kq, c }) {
  const sldh = so(f.so_luong_don_hang);
  const slGiao = so(g && g.sl_giao);
  const conGiao = so(g && g.con_giao);
  const dp = (g && g.dieu_phoi) || null;
  return {
    ...c,
    done: !!kq.done, loai_done: kq.loai_done, ngay_done: kq.ngay_done || null, dk_done: kq.dk,
    sl_giao: slGiao, con_giao: conGiao, so_phieu: so(g && g.so_phieu), ma_phieu: (g && g.ma_phieu) || '',
    ngay_giao_cuoi: (g && g.ngay_giao_cuoi) || null,
    // Đã finish + giao hết, chỉ còn thiếu TP Bán hàng duyệt ngoại lệ giao thiếu (khóa `cho_ky_xn` giữ tên cũ cho FE).
    cho_ky_xn: !!kq.chua_done, ky_nhan: !!kq.da_ky_nhan,
    sl_ton_chua_finish: f.finish ? 0 : Math.max(0, sldh - so(f.sl_dat)),
    sl_ton_chua_giao: conGiao,
    ghi_chu_done: kq.done ? '' : ghiChuDone({
      dk: kq.dk, con_giao: conGiao, ky_nhan: (g && g.ky_nhan) || null, xac_nhan_done: (g && g.xac_nhan_done) || null,
      sl_giao: slGiao, so_luong_don_hang: f.so_luong_don_hang,
    }),
    // Đè điều phối finish của `dongTuFinish` bằng điều phối CHƯA DONE.
    dieu_phoi: dp ? {
      nguyen_nhan: dp.nguyen_nhan || '', owner: dp.owner || '', han_xu_ly: dp.han_xu_ly || null, ghi_chu: dp.ghi_chu || '',
      nguoi: dp.nguoi || null, tg: dp.tg || null,
    } : null,
  };
}

// Tập CỘNG DỒN (chưa DONE hạn ≤ ngày cuối + đã DONE có ngày DONE trong khoảng) / THEO NGÀY CHỌN (hạn trong khoảng) của 1
//   phần in (`kq` = `danhGiaDone`, `han` = hạn DONE). Dùng chung Báo cáo điều phối (mục DONE "mục tiêu hôm nay").
const tapDone = (kq, han, tu, den) => ({
  cong_don: kq.done ? (!!kq.ngay_done && kq.ngay_done >= tu && kq.ngay_done <= den) : (!!han && han <= den),
  trong_ky: !!han && han >= tu && han <= den,
});

function baoCaoTongDone(tu, den) {
  return nhoDoc('bao-cao-tong-done', { tu, den }, async () => {
    const [fs, idsDone] = await Promise.all([
      docFinish({ cheDo: 'BAO_CAO', tuNgay: tu, denNgay: den }),
      ungVien(tu, den, 'DONE', false),
    ]);
    const co = new Set(fs.map((f) => String(f.phan_in_id)));
    const them = [...new Set(idsDone.map(String))].filter((id) => !co.has(id));
    const tat = await boTruocOqc(them.length ? fs.concat(await docFinish({ cheDo: 'IDS', ids: them })) : fs);
    return { tu_ngay: tu, den_ngay: den, items: await dongDone(tat, tu, den) };
  }, TTL_BAO_CAO, { boQuaPhienBan: true });
}

// Dòng báo cáo DONE cho 1 tập dòng `docFinish` (dùng chung bản 1 lần và bản theo lượt).
async function dongDone(tat, tu, den) {
  if (!tat.length) return [];
  const giao = await docGiao(tat.map((f) => f.phan_in_id));
  const ds = [];
  tat.forEach((f) => {
    const g = giao.get(String(f.phan_in_id)) || null;
    const kq = danhGiaDone(f, g);
    const c = tapDone(kq, f.han_giao_hang || null, tu, den);
    if (c.cong_don || c.trong_ky) ds.push({ f, g, kq, c });
  });
  return dongTuFinish(ds.map((x) => x.f), (f, i) => truongDone(ds[i]));
}

// Theo lượt (17/12/2026 — tải dần như Theo dõi PO): tập = ứng viên finish ∪ ứng viên DONE, xếp khách → đơn → code phần.
function baoCaoTongDoneLo(tu, den, { lo, coLo, stamp } = {}) {
  return theoLo({
    nhom: 'bao-cao-tong-done', tu, den, lo, coLo, stamp,
    docIds: async () => boTruocOqc(await idsUngVien('BAO_CAO', tu, den, await ungVien(tu, den, 'DONE', false))),
    dung: async (ids) => (ids.length ? dongDone(await docFinish({ cheDo: 'IDS', ids }), tu, den) : []),
  });
}

module.exports = { baoCaoTongDone, baoCaoTongDoneLo, tapDone };
