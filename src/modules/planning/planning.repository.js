'use strict';

const { query, withTransaction } = require('../../config/db');
// ⚠⚠ BẮT BUỘC — `updateReleaseTx` ném `BELOW_PRINTED`/`DOT_VAI_LA` bằng AppError. Thiếu dòng này thì
//   guard biến thành `ReferenceError: AppError is not defined` (500 "Lỗi hệ thống") thay vì 409/422 có
//   thông điệp. Lỗi sống ẩn từ 20/08/2026: `printed` luôn = 0 vì màn Lập kế hoạch lại chỉ nhận lệnh
//   CHƯA có phiếu ⇒ nhánh đó chưa bao giờ chạy. Kiểm thực 10/09/2026 bắt được ngay khi mở màn này cho
//   lệnh gia công ĐÃ nhận hàng về (lúc đó `printed` = Σ tem > 0).
const AppError = require('../../utils/AppError');
const { lenhPhanInMatch } = require('../../utils/search');
// Hiển thị theo PHƯƠNG ÁN IN — cấu hình động từng trang (mig 067), mặc định BẬT HẾT = không lọc.
const { dkTrang } = require('../../utils/phuongAnIn');
const { mauTim } = require('../../utils/timKiem');
const LS = require('../../utils/lichSuTim');
// ⚠⚠ "Đã Ready" theo ĐỢT VẢI (16/09/2026) — badge Đã/Chờ Ready ở Release 1 & Kế hoạch tạm, và luật
//   "đợt đã QC → release ngay / chưa QC → kế hoạch tạm". Trước đây hỏi ở MỨC PHẦN IN nên mọi dòng đợt
//   vải của cùng phần in dùng CHUNG một badge: đợt mới về là đợt cũ đang chờ release cũng tụt xuống
//   "Chờ Ready" (và ngược lại, đợt mới thừa hưởng "Đã Ready" của đợt cũ). Nguồn luật: `utils/tech.js`.
const { qcDotSql } = require('../../utils/tech');
// READY theo công đoạn (14/11/2026): dòng / lệnh công đoạn Ép/Logo chỉ cần CHÍNH công đoạn đó Ready.
const { maQcGdSql } = require('../../utils/readyCongDoan');
// Trả về KT theo công đoạn (23/11/2026): "đợt Ready cho công đoạn g" = QC đợt HOẶC dấu giữ Ready của (đợt, g).
const { qcDotGdSql, giuReadyGdSql } = require('../../utils/giuReadyCongDoan');
// Phần in đang ở Giao nhận (trả về GN, chưa "Xác nhận lại") ⇒ tạm rời Release 1 / Test Run / Release 2.
const { CHO_GN_SQL, LENH_CHO_GN_SQL } = require('../../utils/traVeGn');
// Giai đoạn HIỆN TẠI của phần in — dùng CHUNG hàm với dashboard/Đơn hàng (`dominantStageScalar`)
// để "Danh sách release" và các màn khác không bao giờ ra 2 con số đá nhau.
const { dominantStageScalar, STAGE_LABEL, lenhStageCase } = require('../../utils/stage');
const { coCotThoInKh } = require('../../utils/thoInKeHoach');
const { coCotDinhMuc, cotDinhMucSql } = require('../../utils/dinhMucKeHoach'); // định mức kế hoạch SP / giờ (mig 129)
const { cotGiaSql } = require('../../utils/giaPhanIn');
const { LOAI_TRA_VE_KH, LENH_CHO_KH_SQL } = require('../../utils/traVeKeHoach');
const { khoaNgcLenhSql } = require('../../utils/nhaGiaCong');
const { temTrongKySql } = require('../../utils/ngaySxTem');
// BTP khác kế hoạch (mig 120): đợt có cờ release được 2 × SL vải (2 đầu tấm vải, 2 kế hoạch) — nguồn luật duy nhất.
const { coBtpSql, soDauSql, sucChuaSql, conReleaseSql, conRelease, coDauCho } = require('../../utils/btpKhacKh');
// Luồng sản xuất theo tính chất in (mig 126): phần in 2 công đoạn (in kiếng / in + ép) có phần ÉP ỦI release RIÊNG.
const { lenhInKiengSql, lenhTinhGiaoSql,
  daRelSql, gdSql, haiCongDoanSql, GD_IN, GD_EP, chuanGd, khtGdSql, khtLaGdSql, khtCoCotGd, paCongDoanSql, boQuaTestRunLenhSql,
  dotThuocGdSql, dotGdSql, gdChinhDotSql,
} = require('../../utils/luongSanXuat');

// SL vải đã ĐƯA VÀO đợt SX của 1 đợt vải = Σ lenh_sx_dot_vai.so_luong các lệnh non-HUY gắn đợt đó
// (mig 052: SL đưa vào theo TỪNG đợt nằm ở junction — đúng cả khi 1 lệnh gồm nhiều đợt).
// ⚠ Mig 126: chỉ tính lệnh của công đoạn CHÍNH của đợt (phần IN; đợt Ép của phần in kiếng ủi ⇒ lệnh ép — 16/11/2026,
//   `luongSanXuat.gdChinhDotSql`). Lệnh ép ủi của phần in 2 công đoạn có sức chứa riêng — `daRelSql`.
const DA_REL = daRelSql('dv', gdChinhDotSql('dv'));
// "Đã release" của đợt theo CÔNG ĐOẠN `gd` ('IN' | 'EP_UI') — tham số $ của câu gọi.
const daRelGd = (gd) => daRelSql('dv', `'${chuanGd(gd)}'`);

// SELECT-list các cột HSKT ĐANG HOẠT ĐỘNG của 1 phần in (phuong_an_in / barcode_hskt / hskt_id / hskt_inset).
// `pinCol` = biểu thức trỏ phan_in.id (vd 'pin.id'). Dùng cho cột "Phương án in" + gộp ô HSKT ở Kế hoạch.
// `hskt_inset` = ERP Inset (0 = không gom set; ≠0 = có gom set ⇒ phần in CÙNG HSKT là 1 nhóm gom set,
// quét 1 code phần/barcode HSKT là chọn cả nhóm — xem ScanCollectModal).
const HSKT_SUB = (pinCol, col) =>
  `(SELECT ${col} FROM hskt_phan_in hp JOIN ho_so_ky_thuat h ON h.id=hp.hskt_id WHERE hp.phan_in_id=${pinCol} AND hp.dang_hoat_dong AND h.dang_hoat_dong LIMIT 1)`;
// `gdExpr` (biểu thức công đoạn của dòng / lệnh): có ⇒ dòng công đoạn ÉP ỦI mang PA Ép (`luongSanXuat.paCongDoanSql`),
//   PA của HSKT để ở `phuong_an_in_hskt`.
const hsktCols = (pinCol, gdExpr = null) => `
  ${gdExpr ? paCongDoanSql(HSKT_SUB(pinCol, 'h.phuong_an_in'), gdExpr, pinCol) : HSKT_SUB(pinCol, 'h.phuong_an_in')} AS phuong_an_in,
  ${HSKT_SUB(pinCol, 'h.phuong_an_in')} AS phuong_an_in_hskt,
  ${HSKT_SUB(pinCol, 'h.barcode_hskt')} AS barcode_hskt,
  ${HSKT_SUB(pinCol, 'h.inset')} AS hskt_inset,
  ${HSKT_SUB(pinCol, 'h.id')} AS hskt_id`;

// ----- RELEASE 1: đợt vải của phần in đã READY, CÒN phần chưa release (SL vải về − đã release > 0) -----
// Release theo số lượng: 1 đợt có thể release nhiều lần → nhiều lệnh; đợt ở lại pool tới khi release đủ.
// ⚠⚠ ĐỢT VẢI THUỘC GOM SET NAY HIỆN THÀNH DÒNG LẺ, RELEASE RIÊNG ĐƯỢC (chốt 15/08/2026).
// Trước đây hàm này loại hẳn đợt thuộc `gom_set` đang 'MO' ⇒ chúng chỉ hiện dưới dạng 1 dòng SET và
// bắt buộc release CHUNG cả set (all-or-nothing). Hệ quả người dùng gặp: set có 3 phần in mà 1 phần
// chưa Ready thì 2 phần đã Ready **không đi được**, phải chờ. Nay bỏ điều kiện đó — phần in nào
// Ready thì release phần đó thành LỆNH RIÊNG.
// ⚠ Vẫn trả `gom_set_id`/`ma_set` để màn hình còn hiện được badge nhóm (người lập kế hoạch vẫn cần
//   BIẾT mấy phần in này vốn định in chung, dù nay không bị ép).
// ⚠ Hàm dùng chung 3 nơi (Release 1 · Tạo đợt SX · Kế hoạch tự động) ⇒ cả 3 cùng thấy đợt trong set.
// ⚠⚠ MIG 126 — PHẦN IN 2 CÔNG ĐOẠN (in kiếng / in + ép): mỗi đợt vải ra 2 DÒNG — `giai_doan` 'IN' (như cũ) và 'EP_UI'
//   (phần ép ủi, sức chứa riêng). Mỗi dòng chỉ bị ẩn bởi Kế hoạch tạm CÙNG công đoạn (mig 128 — lập phần nào trước cũng
//   được; đợt chưa Ready thì phần nào cũng lưu kế hoạch tạm). Xếp 2 dòng của cùng đợt liền nhau, công đoạn ĐẦU trước
//   (`ep_truoc` ⇒ ép trước).
async function listRelease1Candidates({ search = '', offset = 0, limit = 50 }) {
  const dkPain = await dkTrang('KH_RELEASE1', 'pin', 'pin.id', { gd: 'g.gd' });
  const SEARCH = `($1 = '' OR pin.ma_phan ~* $1 OR kh.ten_khach_hang ~* $1
                  OR mh.ma_hang ~* $1 OR pin.mau_vai ~* $1
                  OR pin.kich_vai ~* $1 OR pin.kich_phim ~* $1
                  OR dv.ma_dot_vai ~* $1 OR dv.id::text ~* $1)`;
  const DA_GD = daRelSql('dv', 'g.gd');
  const FROM = `
    FROM dot_vai_ve dv
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    CROSS JOIN (VALUES ('${GD_IN}'), ('${GD_EP}')) g(gd)
    LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
    LEFT JOIN LATERAL (SELECT gs.id AS gom_set_id, gs.ma_set FROM gom_set_dot_vai gsd
                        JOIN gom_set gs ON gs.id = gsd.gom_set_id
                       WHERE gsd.dot_vai_ve_id = dv.id AND gs.trang_thai = 'MO' LIMIT 1) gsx ON TRUE
    WHERE pin.dang_hoat_dong AND dv.trang_thai <> 'DA_HUY'
      AND ${dkPain}
      AND NOT ${CHO_GN_SQL('pin.id')}
      AND dv.tg_chuyen_ready IS NOT NULL
      AND (g.gd = '${GD_IN}' OR ${haiCongDoanSql('pin')})
      AND ${dotThuocGdSql('dv', 'g.gd', 'pin.luong_sx')}
      AND NOT EXISTS (SELECT 1 FROM ke_hoach_tam kht
                       WHERE kht.dot_vai_ve_id = dv.id AND kht.trang_thai = 'CHO' AND ${khtLaGdSql('kht', 'g.gd')})
      AND ${conReleaseSql('dv', DA_GD)} > 0
      AND ${SEARCH}`;

  const dataSql = `
    SELECT dv.id AS dot_vai_id, dv.ma_dot_vai, dv.so_luong_vai_ve, dv.ngay_vai_ve, dv.han_giao_hang,
           pin.id AS phan_in_id, pin.ma_phan, pin.mau_in, dv.barcode, pin.barcode AS barcode_phan_in, dv.nha_gia_cong,
           pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in,
           pin.so_luong_don_hang, ldv.ten_loai AS loai_dot_vai, ldv.ma_loai AS ma_loai_dot_vai,
           mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
           g.gd AS giai_doan, pin.luong_sx, pin.ep_truoc, ${dotGdSql('dv', 'pin.luong_sx')} AS cong_doan_dot,
           ${qcDotGdSql('dv', 'pin.id', 'g.gd', maQcGdSql('pin', 'g.gd'), true)} AS qc_done,
           ${DA_GD}::int AS da_release,
           ${conReleaseSql('dv', DA_GD)}::int AS con_release,
           ${coBtpSql('dv')} AS btp_khac_kh, ${soDauSql('dv')} AS so_dau_btp,
           gsx.gom_set_id, gsx.ma_set,
           ${hsktCols('pin.id', 'g.gd')}
    ${FROM}
    ORDER BY pin.mau_vai, pin.ma_phan, dv.ma_dot_vai,
             (g.gd = CASE WHEN pin.ep_truoc THEN '${GD_EP}' ELSE '${GD_IN}' END) DESC
    LIMIT $2 OFFSET $3`;
  const countSql = `SELECT count(*)::int AS total ${FROM}`;

  // ⚠ Cùng luật với `demNeuCan` bên dưới: lấy về ít hơn `limit` thì `total` đã biết, khỏi đếm.
  const data = await query(dataSql, [mauTim(search), limit, offset]);
  if (data.rows.length < limit) return { rows: data.rows, total: offset + data.rows.length };
  const count = await query(countSql, [mauTim(search)]);
  return { rows: data.rows, total: count.rows[0].total };
}

// Mã phần in (khử trùng) của các đợt vải mà phần in ĐANG Ở Giao nhận — chốt chặn Release 1 / KH tạm.
async function phanInDangOGnTheoDot(dotVaiIds) {
  if (!dotVaiIds || !dotVaiIds.length) return [];
  const { rows } = await query(
    `SELECT DISTINCT pin.ma_phan FROM dot_vai_ve dv JOIN phan_in pin ON pin.id = dv.phan_in_id
      WHERE dv.id = ANY($1::uuid[]) AND ${CHO_GN_SQL('pin.id')}`.replace(/\s+/g, ' '),
    [dotVaiIds]
  );
  return rows.map((r) => r.ma_phan);
}

// SL đã đưa vào / còn lại của từng đợt vải (cho createRelease1 validate + prefill).
// `gd` (mig 126) = công đoạn: 'IN' (mặc định — như cũ) | 'EP_UI' (phần ép ủi của phần in 2 công đoạn).
// ⚠ 16/11/2026: đợt KHÔNG thuộc công đoạn `gd` (đợt 4I / đợt Ép của phần in kiếng ủi — `luongSanXuat.dotGd`) ⇒ còn = 0,
//   `thuoc` = false (bên gọi báo lỗi rõ bằng `planning.service kiemDotDungCongDoan`).
const COT_THUOC_GD = (gd) => `${dotThuocGdSql('dv', `'${chuanGd(gd)}'`)} AS thuoc, ${dotGdSql('dv')} AS cong_doan_dot`;
const conTheoThuoc = (r) => (r.thuoc === false ? 0 : conRelease(r.so_luong, r.da_release, r.so_dau));
async function getDotVaiRemaining(dotVaiIds, gd = GD_IN) {
  const { rows } = await query(
    `SELECT dv.id::text AS id, COALESCE(dv.so_luong_vai_ve,0)::int AS so_luong, ${soDauSql('dv')} AS so_dau,
            ${daRelGd(gd)}::int AS da_release, ${COT_THUOC_GD(gd)}
     FROM dot_vai_ve dv WHERE dv.id = ANY($1::uuid[])`.replace(/\s+/g, ' '),
    [dotVaiIds]
  );
  return rows.map((r) => ({ id: r.id, so_luong: r.so_luong, da_release: r.da_release, so_dau: r.so_dau, thuoc: r.thuoc !== false,
    cong_doan_dot: r.cong_doan_dot, con_release: conTheoThuoc(r) }));
}

// KHÓA dòng đợt vải (FOR UPDATE, thứ tự id cố định ⇒ không deadlock) rồi đọc SL còn release TRONG transaction tạo lệnh.
// ⚠⚠ 21/10/2026: `getDotVaiRemaining` đọc NGOÀI transaction ⇒ 2 lượt release song song (bấm đúp / mạng gửi lại, cách
//   nhau ~0,1 s) cùng thấy "còn đủ" và cùng tạo lệnh — prod 30 ngày có 17 đợt bị release GẤP ĐÔI (vd BT-2609-001-A08-
//   F01-C01: LSX9748 + LSX9750 cùng 12:44:01). Khóa xong mới đọc ⇒ lượt sau đợi lượt trước commit rồi thấy đúng số.
async function khoaConReleaseTx(client, dotVaiIds, gd = GD_IN) {
  const ids = [...new Set(dotVaiIds.map(String))];
  if (!ids.length) return {};
  await client.query('SELECT id FROM dot_vai_ve WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
  const { rows } = await client.query(
    `SELECT dv.id::text AS id, COALESCE(dv.so_luong_vai_ve,0)::int AS so_luong, ${soDauSql('dv')} AS so_dau,
            ${daRelGd(gd)}::int AS da_release, ${COT_THUOC_GD(gd)}
     FROM dot_vai_ve dv WHERE dv.id = ANY($1::uuid[])`.replace(/\s+/g, ' '),
    [ids]
  );
  return Object.fromEntries(rows.map((r) => [r.id, conTheoThuoc(r)]));
}

// Thông tin đợt vải để SOẠN đợt sản xuất (mig 052): con_dua theo junction so_luong + màu + READY (QC).
// Dữ liệu để kiểm luật "phương án in phải khớp loại chuyền" (utils/phuongAnChuyen.js).
// 1 dòng / đợt vải: mã phần in + phương án in đang hiệu lực + loại chuyền được chọn.
// ⚠ `phuong_an_in` lấy từ HSKT ĐANG HOẠT ĐỘNG của phần in — cùng nguồn với cột "Phương án in"
//   trên màn Release 1, nên thông báo lỗi khớp đúng thứ người dùng đang nhìn thấy.
async function getPainVsChuyen(dotVaiIds, chuyenId) {
  const { rows } = await query(
    `SELECT dv.id::text AS dot_vai_id, pin.ma_phan, pin.id::text AS phan_in_id,
            COALESCE(hs.phuong_an_in, 0)::int AS phuong_an_in,
            cs.ma_chuyen, lc.ma_loai AS ma_loai_chuyen
       FROM dot_vai_ve dv
       JOIN phan_in pin ON pin.id = dv.phan_in_id
       LEFT JOIN LATERAL (SELECT h.phuong_an_in FROM hskt_phan_in hp
                            JOIN ho_so_ky_thuat h ON h.id = hp.hskt_id AND h.dang_hoat_dong
                           WHERE hp.phan_in_id = pin.id AND hp.dang_hoat_dong LIMIT 1) hs ON true
       LEFT JOIN chuyen_san_xuat cs ON cs.id = $2::uuid
       LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
      WHERE dv.id = ANY($1::uuid[])`.replace(/\s+/g, ' '),
    [dotVaiIds, chuyenId]
  );
  return rows;
}

// `gd` (mig 126) = công đoạn đang soạn ⇒ `da_dua`/`con_dua` theo sức chứa của công đoạn đó. Trả kèm luồng phần in.
async function getDotVaiForCompose(dotVaiIds, gd = GD_IN) {
  const { rows } = await query(
    `SELECT dv.id::text AS id, dv.phan_in_id::text AS phan_in_id, dv.ma_dot_vai, pin.ma_phan,
            pin.mau_vai, dv.can_lam_lai_ready, pin.la_in_kieng, pin.luong_sx, pin.ep_truoc,
            ldv.ma_loai AS ma_loai_dot_vai, dv.nha_gia_cong, ${coBtpSql('dv')} AS btp_khac_kh, ${soDauSql('dv')} AS so_dau_btp,
            COALESCE(dv.so_luong_vai_ve,0)::int AS so_luong,
            ${daRelGd(gd)}::int AS da_dua,
            ${dotThuocGdSql('dv', `'${chuanGd(gd)}'`, 'pin.luong_sx')} AS thuoc, ${dotGdSql('dv', 'pin.luong_sx')} AS cong_doan_dot,
            ${qcDotGdSql('dv', 'dv.phan_in_id', `'${chuanGd(gd)}'`, maQcGdSql('pin', `'${chuanGd(gd)}'`), true)} AS qc_done
     FROM dot_vai_ve dv JOIN phan_in pin ON pin.id = dv.phan_in_id
     LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
     WHERE dv.id = ANY($1::uuid[])`.replace(/\s+/g, ' '),
    [dotVaiIds]
  );
  return rows.map((r) => ({ ...r, con_dua: r.thuoc === false ? 0 : conRelease(r.so_luong, r.da_dua, r.so_dau_btp) }));
}

// Phần in ĐANG IN TEM (có phiếu DANG_CHAY) — dùng quyết định đi tắt Test Run (điểm 5/6). IPS-safe 1 dòng.
// ⚠ 27/10/2026 người dùng bảo TRẢ LẠI NHƯ CŨ: bản 26/10 (`phanInDangSanXuat` — tính cả lệnh ở Chờ chạy, thắng cờ làm
//   lại READY) + "Release 1 cộng thẳng vào lệnh đang chạy" ĐÃ GỠ. Việc cộng vào lệnh đang chạy nay chỉ làm khi QA bấm
//   "Không test run" ở màn Test Run (`skipTestRun`).
async function phanInDangChay(phanInIds) {
  if (!phanInIds || phanInIds.length === 0) return [];
  const sql = `SELECT DISTINCT dv.phan_in_id::text AS phan_in_id
    FROM phieu_san_xuat ps
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
   WHERE ps.trang_thai = 'DANG_CHAY' AND ls.trang_thai <> 'HUY' AND dv.phan_in_id = ANY($1::uuid[])`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [phanInIds]);
  return rows.map((r) => r.phan_in_id);
}

// LỆNH ĐANG CHẠY của phần in để "Không test run" CỘNG THẲNG lệnh vào (27/10/2026, người dùng: "bấm không test run thì
//   nhảy cộng số lượng vào phần in đang có đợt vải nếu đang sản xuất"). Mỗi phần in ⇒ 1 lệnh: đúng 1 phần in, đúng 1
//   phiếu (phiếu đó đang chạy), không dính in kiếng (lệnh liên kết ép ủi) — cùng điều kiện `production.gopLenhCungPhan`
//   (đích) để gộp không bị từ chối. Nhiều lệnh thỏa ⇒ ưu tiên lệnh trên chuyền `chuyenId` (chuyền kế hoạch của lệnh bỏ
//   test), rồi lệnh in nhiều nhất. Trả kèm `chuyen_id` của lệnh đang chạy.
// `cungNgcLenhId` (27/10/2026): chỉ lấy lệnh đang chạy có CÙNG nhà gia công với lệnh này (đợt khác NGC không cộng chung).
async function lenhDangChayCuaPhanIn(phanInIds, chuyenId, cungNgcLenhId = null) {
  if (!phanInIds || !phanInIds.length) return [];
  const sql = `SELECT DISTINCT ON (dv.phan_in_id) dv.phan_in_id::text AS phan_in_id, ls.id, ls.ma_lenh_san_xuat,
      COALESCE(ps.chuyen_id, ls.chuyen_id)::text AS chuyen_id
    FROM lenh_san_xuat ls
    JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = ls.id AND ps.trang_thai = 'DANG_CHAY'
    JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
   WHERE ls.trang_thai = 'SAN_XUAT' AND dv.phan_in_id = ANY($1::uuid[])
     AND ls.lenh_lien_ket_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM lenh_san_xuat le WHERE le.lenh_lien_ket_id = ls.id AND le.trang_thai <> 'HUY')
     AND (SELECT count(DISTINCT d2.phan_in_id) FROM lenh_sx_dot_vai l2 JOIN dot_vai_ve d2 ON d2.id = l2.dot_vai_ve_id
           WHERE l2.lenh_san_xuat_id = ls.id) = 1
     AND (SELECT count(*) FROM phieu_san_xuat p2 WHERE p2.lenh_san_xuat_id = ls.id AND p2.trang_thai <> 'HUY') = 1
     AND ($3::uuid IS NULL OR ${khoaNgcLenhSql('ls.id')} = ${khoaNgcLenhSql('$3::uuid')})
     AND ($3::uuid IS NULL OR ${gdSql('ls')} = (SELECT ${gdSql('l3')} FROM lenh_san_xuat l3 WHERE l3.id = $3::uuid))
     AND ($3::uuid IS NULL OR ${lenhInKiengSql('ls')} = (SELECT ${lenhInKiengSql('l4')} FROM lenh_san_xuat l4 WHERE l4.id = $3::uuid))
   ORDER BY dv.phan_in_id, (COALESCE(ps.chuyen_id, ls.chuyen_id) IS NOT DISTINCT FROM $2::uuid) DESC,
     (SELECT COALESCE(SUM(t.so_luong), 0) FROM tem t WHERE t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY') DESC,
     ls.ma_lenh_san_xuat`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [phanInIds, chuyenId || null, cungNgcLenhId || null]);
  return rows;
}

// ===== GỘP SỐ LƯỢNG ĐỢT VẢI (migration 050) =====
// Ứng viên gộp: đợt vải của phần in đã QC (READY xong), CHƯA release lần nào (da_release=0),
// còn SL (>0), không nằm trong set đang mở, chưa bị gộp ẩn (trang_thai<>'DA_GOP').
// Gộp chỉ trong CÙNG phần in nên trả kèm phan_in_id để FE nhóm.
async function listGopCandidates({ search = '' }) {
  const SEARCH = `($1 = '' OR pin.ma_phan ~* $1 OR kh.ten_khach_hang ~* $1
                  OR mh.ma_hang ~* $1 OR pin.mau_vai ~* $1
                  OR pin.kich_vai ~* $1 OR pin.kich_phim ~* $1
                  OR dv.ma_dot_vai ~* $1)`;
  const sql = `
    SELECT dv.id AS dot_vai_id, dv.ma_dot_vai, dv.so_luong_vai_ve::int AS so_luong_vai_ve,
           dv.ngay_vai_ve, dv.han_giao_hang,
           pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in,
           pin.so_luong_don_hang,
           ldv.ten_loai AS loai_dot_vai, mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang
    FROM dot_vai_ve dv
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
    WHERE COALESCE(dv.trang_thai,'') NOT IN ('DA_GOP','DA_HUY') AND pin.dang_hoat_dong
      AND COALESCE(dv.so_luong_vai_ve,0) > 0
      AND ${qcDotSql('dv', 'pin.id')}
      AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
                      WHERE lsd.dot_vai_ve_id = dv.id AND ls.trang_thai <> 'HUY')
      AND NOT EXISTS (SELECT 1 FROM gom_set_dot_vai gsd JOIN gom_set gs ON gs.id = gsd.gom_set_id
                      WHERE gsd.dot_vai_ve_id = dv.id AND gs.trang_thai = 'MO')
      AND ${SEARCH}
    ORDER BY pin.mau_vai, pin.ma_phan, dv.ngay_vai_ve NULLS LAST, dv.ma_dot_vai`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [mauTim(search)]);
  return rows;
}

// Chi tiết đợt vải để validate gộp (trong transaction dùng client). da_release>0 → không cho gộp.
async function getDotVaiForMerge(client, dotVaiIds) {
  const run = client || { query };
  const { rows } = await run.query(
    `SELECT dv.id::text AS id, dv.phan_in_id::text AS phan_in_id, dv.ma_dot_vai,
            COALESCE(dv.so_luong_vai_ve,0)::int AS so_luong_vai_ve, COALESCE(dv.trang_thai,'') AS trang_thai,
            COALESCE((SELECT SUM(ls.so_luong_release) FROM lenh_sx_dot_vai lsd
                      JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
                      WHERE lsd.dot_vai_ve_id = dv.id AND ls.trang_thai <> 'HUY'),0)::int AS da_release
     FROM dot_vai_ve dv WHERE dv.id = ANY($1::uuid[])`,
    [dotVaiIds]
  );
  return rows;
}

// Cộng/trừ SL đợt vải (delta có thể âm). Trả về SL sau.
async function adjustDotVaiQty(client, dotVaiId, delta, actorId) {
  const { rows } = await client.query(
    `UPDATE dot_vai_ve SET so_luong_vai_ve = COALESCE(so_luong_vai_ve,0) + $2,
       updated_by = $3, updated_date = CURRENT_TIMESTAMP
     WHERE id = $1 RETURNING COALESCE(so_luong_vai_ve,0)::int AS so_luong`,
    [dotVaiId, delta, actorId]
  );
  return rows[0].so_luong;
}

// Đợt vải về 0 sau khi gộp/trừ → ẩn khỏi hệ thống (trang_thai='DA_GOP').
async function markDotVaiGop(client, dotVaiId, actorId) {
  await client.query(
    "UPDATE dot_vai_ve SET trang_thai='DA_GOP', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1",
    [dotVaiId, actorId]
  );
}

async function insertGopHistory(client, h, actorId) {
  await client.query(
    `INSERT INTO lich_su_gop_dot_vai
       (dot_dich_id, dot_nguon_id, phan_in_id, so_luong_gop, so_luong_dich_truoc, so_luong_dich_sau,
        so_luong_nguon_truoc, so_luong_nguon_sau, nguon_het, nguoi_thuc_hien_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)`,
    [h.dotDichId, h.dotNguonId, h.phanInId || null, h.soLuongGop,
     h.soLuongDichTruoc, h.soLuongDichSau, h.soLuongNguonTruoc, h.soLuongNguonSau, !!h.nguonHet, actorId]
  );
}

// Lịch sử gộp theo ngày (giờ VN) — cho HistoryPanel.
async function gopHistoryByDate(date) {
  const sql = `
    SELECT h.thoi_gian AS tg, nd.ho_ten AS nguoi,
           dvd.ma_dot_vai AS dot_dich, dvn.ma_dot_vai AS dot_nguon,
           pin.ma_phan, pin.mau_vai, mh.ma_hang, kh.ten_khach_hang,
           h.so_luong_gop, h.so_luong_dich_truoc, h.so_luong_dich_sau, h.nguon_het
    FROM lich_su_gop_dot_vai h
    LEFT JOIN nguoi_dung nd ON nd.id = h.nguoi_thuc_hien_id
    LEFT JOIN dot_vai_ve dvd ON dvd.id = h.dot_dich_id
    LEFT JOIN dot_vai_ve dvn ON dvn.id = h.dot_nguon_id
    LEFT JOIN phan_in pin ON pin.id = h.phan_in_id
    LEFT JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    LEFT JOIN don_hang dh ON dh.id = mh.don_hang_id
    LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    WHERE (h.thoi_gian AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date
    ORDER BY h.thoi_gian DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [date]);
  return rows;
}

// ⚠⚠ 21/10/2026: bản cũ `LPAD(…, 4)` cắt LSX10000 thành LSX1000 (trùng) ⇒ mọi lần tạo lệnh lỗi "trùng khóa" — xem `utils/maKeTiep.js`.
const NEXT_MA_SQL = require('../../utils/maKeTiep').maKeTiepSql('lenh_san_xuat', 'ma_lenh_san_xuat', 'LSX', 4);

async function nextMaLenh() {
  const { rows } = await query(NEXT_MA_SQL);
  return rows[0].ma;
}

// Sinh mã trong transaction (thấy được các lệnh vừa INSERT ở cùng client) — cho phép tạo nhiều lệnh 1 lần.
// ⚠ 21/10/2026: MAX+1 không khóa ⇒ 2 lượt tạo lệnh song song (2 người release cùng lúc) đọc cùng số ⇒ lượt sau lỗi
//   trùng khóa `lenh_san_xuat_ma_lenh_san_xuat_key`. Khóa advisory theo TRANSACTION (tự nhả khi commit/rollback) ⇒ lượt
//   sau đợi lượt trước commit rồi mới đọc MAX. Không cần quyền gì thêm.
async function nextMaLenhTx(client) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('lenh_san_xuat.ma_lenh_san_xuat'))");
  const { rows } = await client.query(NEXT_MA_SQL);
  return rows[0].ma;
}

// GIỜ KT KẾ HOẠCH QUA NỬA ĐÊM (08/10/2026): FE ghép giờ BĐ + giờ KT với CÙNG ngày SX KH ⇒ ca 14:00 → 01:00 bị lưu
// KT < BĐ (prod 08/10: 364 lệnh — Báo cáo sản xuất mất "Số giờ KH", ERP Release 1 nhận `Dengio` lùi 1 ngày).
// MỌI câu GHI `tg_kt_kh` (lệnh + kế hoạch tạm) đi qua biểu thức này: KT < BĐ ⇒ cộng 1 ngày. Thiếu 1 trong 2 ⇒ giữ nguyên.
const KT_QUA_DEM = (bd, kt) => `(CASE WHEN ${kt}::timestamptz < ${bd}::timestamptz
  THEN ${kt}::timestamptz + interval '1 day' ELSE ${kt}::timestamptz END)`;

// `data.thoInKh` (mig 111) — thợ in KẾ HOẠCH chọn lúc Release 1; chỉ ghi khi bên gọi truyền khóa này VÀ đã
//   có cột (`coCotThoInKh` dò trước — hàm này chạy trong transaction, đừng để lỗi 42703).
// `data.laCongDoanDau` (mig 126) — lệnh công đoạn ĐẦU của phần in 2 công đoạn (tem không vào KCS). Chỉ ghi cột khi true
//   (mặc định của cột là false) ⇒ đường tạo lệnh thường không đụng cột mới.
// `data.dinhMuc` (mig 129) — định mức kế hoạch (SP / giờ); chỉ ghi khi có giá trị VÀ đã có cột.
async function createLenh(client, data, actorId) {
  const themTho = data.thoInKh !== undefined && (await coCotThoInKh());
  const themCd = !!data.laCongDoanDau;
  const themDm = data.dinhMuc != null && (await coCotDinhMuc());
  const cotThem = `${themTho ? ', tho_in_kh' : ''}${themCd ? ', la_cong_doan_dau' : ''}${themDm ? ', dinh_muc_gio' : ''}`;
  const thamThem = [...(themTho ? [data.thoInKh || null] : []), ...(themCd ? [true] : []), ...(themDm ? [data.dinhMuc] : [])];
  const { rows } = await client.query(
    `INSERT INTO lenh_san_xuat
       (workflow_version_id, ma_lenh_san_xuat, chuyen_id, so_luong_release, ngay_ke_hoach, trang_thai,
        giai_doan, lenh_lien_ket_id, tg_bd_kh, tg_kt_kh, created_by${cotThem})
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,${KT_QUA_DEM('$9', '$10')},$11${thamThem.map((_, i) => `,$${12 + i}`).join('')}) RETURNING id`.replace(/\s+/g, ' '),
    [data.versionId, data.maLenh, data.chuyenId, data.soLuongRelease, data.ngayKeHoach || null,
     data.trangThai || 'RELEASE_1', data.giaiDoan || 'IN', data.lenhLienKetId || null,
     data.tgBdKh || null, data.tgKtKh || null, actorId, ...thamThem]
  );
  return rows[0].id;
}

// Loại chuyền của 1 chuyền (nhận diện gia công qua ma_loai='GIA_CONG').
async function getChuyenLoai(chuyenId) {
  const { rows } = await query(
    `SELECT lc.ma_loai FROM chuyen_san_xuat cs LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id WHERE cs.id = $1`,
    [chuyenId]
  );
  return rows[0] ? rows[0].ma_loai : null;
}

// In kiếng: kích hoạt đợt EP_UI (holding CHO_IN_XONG) của 1 đợt IN vừa chạy hoàn tất → chờ chạy (RELEASE_2).
async function activateEpUi(inLenhId, actorId) {
  const { rows } = await query(
    `UPDATE lenh_san_xuat SET trang_thai='RELEASE_2', updated_by=$2, updated_date=CURRENT_TIMESTAMP
     WHERE lenh_lien_ket_id=$1 AND giai_doan='EP_UI' AND trang_thai='CHO_IN_XONG'
     RETURNING id, ma_lenh_san_xuat`,
    [inLenhId, actorId]
  );
  return rows[0] || null;
}

// Giai đoạn + liên kết của 1 lệnh (cho vòng ép ủi).
async function getLenhGiaiDoan(lenhId) {
  const { rows } = await query('SELECT id, giai_doan, lenh_lien_ket_id FROM lenh_san_xuat WHERE id=$1', [lenhId]);
  return rows[0] || null;
}

// Đợt vải có code phần (phan_in) ĐÃ test run xong (CNSP+QA DAT ở 1 lệnh trước đó) → không cần test lại.
async function testedDotVaiIds(dotVaiIds, cnspCheckpointId, qaCheckpointId) {
  const { rows } = await query(
    `SELECT dv.id::text AS id
     FROM dot_vai_ve dv
     WHERE dv.id = ANY($1::uuid[])
       AND EXISTS (
         SELECT 1
         FROM lenh_sx_dot_vai lsd
         JOIN dot_vai_ve dv2 ON dv2.id = lsd.dot_vai_ve_id AND dv2.phan_in_id = dv.phan_in_id
         WHERE EXISTS (SELECT 1 FROM ket_qua_checkpoint k WHERE k.lenh_san_xuat_id = lsd.lenh_san_xuat_id AND k.checkpoint_id = $2 AND k.trang_thai = 'DAT')
           AND EXISTS (SELECT 1 FROM ket_qua_checkpoint k WHERE k.lenh_san_xuat_id = lsd.lenh_san_xuat_id AND k.checkpoint_id = $3 AND k.trang_thai = 'DAT')
       )`,
    [dotVaiIds, cnspCheckpointId, qaCheckpointId]
  );
  return rows.map((r) => r.id);
}

async function getDotVaiQty(dotVaiIds) {
  const { rows } = await query(
    'SELECT id::text AS id, COALESCE(so_luong_vai_ve,0)::int AS so_luong FROM dot_vai_ve WHERE id = ANY($1::uuid[])',
    [dotVaiIds]
  );
  return rows;
}

async function addLenhDotVai(client, lenhId, dotVaiId, actorId, soLuong = null) {
  await client.query(
    `INSERT INTO lenh_sx_dot_vai (lenh_san_xuat_id, dot_vai_ve_id, so_luong, created_by)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (lenh_san_xuat_id, dot_vai_ve_id) DO UPDATE SET so_luong = EXCLUDED.so_luong`,
    [lenhId, dotVaiId, soLuong, actorId]
  );
}

async function dotVaiAlreadyReleased(dotVaiIds) {
  const { rows } = await query(
    `SELECT lsd.dot_vai_ve_id FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
     WHERE lsd.dot_vai_ve_id = ANY($1::uuid[]) AND ls.trang_thai <> 'HUY'`,
    [dotVaiIds]
  );
  return rows.map((r) => r.dot_vai_ve_id);
}

// ----- RELEASE SET (gom set → 1 lệnh chung) -----
// ⚠ ẨN SET ĐÃ CÓ KẾ HOẠCH TẠM — đối xứng với đợt vải LẺ (`listRelease1Candidates` cũng loại
// `ke_hoach_tam` 'CHO'). Thiếu điều kiện này thì lập kế hoạch sớm cho gom set xong, set VẪN nằm ở
// màn Release 1 (chỉ đợt lẻ mới biến mất) ⇒ hàng nằm 2 nơi, và release set từ đây còn để lại dòng
// kế hoạch tạm mồ côi (xem `releaseSet`). Xóa KH tạm / xác nhận Release 1 thì set quay lại.
async function listReleasableSets(search = '') {
  const dkPain = await dkTrang('KH_RELEASE1', 'pin', 'dvm.phan_in_id');
  const { rows } = await query(
    `SELECT gs.id, gs.ma_set, gs.ghi_chu, gs.created_date,
            (SELECT count(*) FROM gom_set_dot_vai d WHERE d.gom_set_id = gs.id)::int AS so_dot_vai,
            (SELECT string_agg(DISTINCT pin.mau_vai, ', ')
               FROM gom_set_dot_vai d JOIN dot_vai_ve dv ON dv.id = d.dot_vai_ve_id
               JOIN phan_in pin ON pin.id = dv.phan_in_id WHERE d.gom_set_id = gs.id) AS mau_list,
            (SELECT count(DISTINCT pin.mau_vai)
               FROM gom_set_dot_vai d JOIN dot_vai_ve dv ON dv.id = d.dot_vai_ve_id
               JOIN phan_in pin ON pin.id = dv.phan_in_id WHERE d.gom_set_id = gs.id)::int AS so_mau,
            (SELECT string_agg(DISTINCT pin.ma_phan, ', ')
               FROM gom_set_dot_vai d JOIN dot_vai_ve dv ON dv.id = d.dot_vai_ve_id
               JOIN phan_in pin ON pin.id = dv.phan_in_id WHERE d.gom_set_id = gs.id) AS phan_list,
            (SELECT COALESCE(SUM(dv.so_luong_vai_ve),0)::int
               FROM gom_set_dot_vai d JOIN dot_vai_ve dv ON dv.id = d.dot_vai_ve_id WHERE d.gom_set_id = gs.id) AS tong_vai,
            (SELECT count(*) FROM gom_set_dot_vai d JOIN dot_vai_ve dv ON dv.id = d.dot_vai_ve_id
               JOIN phan_in pin ON pin.id = dv.phan_in_id
               WHERE d.gom_set_id = gs.id AND NOT ${qcDotSql('dv', 'pin.id')})::int AS so_chua_ready
     FROM gom_set gs
     WHERE gs.trang_thai = 'MO'
       AND EXISTS (SELECT 1 FROM gom_set_dot_vai d JOIN dot_vai_ve dvm ON dvm.id = d.dot_vai_ve_id
                    WHERE d.gom_set_id = gs.id AND ${dkPain})
       AND NOT EXISTS (SELECT 1 FROM gom_set_dot_vai d JOIN ke_hoach_tam kht
                         ON kht.dot_vai_ve_id = d.dot_vai_ve_id AND kht.trang_thai = 'CHO' AND ${khtLaGdSql('kht')}
                        WHERE d.gom_set_id = gs.id)
       AND ($1 = '' OR gs.ma_set ~* $1 OR gs.ghi_chu ~* $1
            OR EXISTS (SELECT 1 FROM gom_set_dot_vai ds JOIN dot_vai_ve dvs ON dvs.id = ds.dot_vai_ve_id
                       JOIN phan_in pins ON pins.id = dvs.phan_in_id
                       JOIN ma_hang mhs ON mhs.id = pins.ma_hang_id
                       JOIN don_hang dhs ON dhs.id = mhs.don_hang_id
                       JOIN khach_hang khs ON khs.id = dhs.khach_hang_id
                        WHERE ds.gom_set_id = gs.id
                          AND (pins.ma_phan ~* $1 OR khs.ten_khach_hang ~* $1
                               OR dhs.ma_don_hang ~* $1 OR mhs.ma_hang ~* $1
                               OR pins.mau_vai ~* $1 OR pins.kich_vai ~* $1
                               OR pins.kich_phim ~* $1 OR dvs.ma_dot_vai ~* $1)))
     ORDER BY gs.created_date DESC`,
    [mauTim(search)]
  );
  return rows;
}

// Thành viên (đợt vải) của các set đang mở — đủ cột để render chung bảng Release 1.
async function getOpenSetMembers() {
  const dkPain = await dkTrang('KH_RELEASE1', 'pin', 'pin.id');
  const { rows } = await query(
    `SELECT gs.id AS set_id, dv.id AS dot_vai_id, dv.ma_dot_vai,
            dv.so_luong_vai_ve, dv.ngay_vai_ve, dv.han_giao_hang,
            pin.ma_phan, pin.barcode AS barcode_phan_in, pin.mau_vai, pin.kich_vai, pin.kich_phim,
            pin.so_luong_don_hang, pin.tinh_chat_in, dv.nha_gia_cong,
            ldv.ten_loai AS loai_dot_vai,
            ${hsktCols('pin.id')},
            mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
            ${qcDotSql('dv', 'pin.id')} AS qc_done
     FROM gom_set gs
     JOIN gom_set_dot_vai gsd ON gsd.gom_set_id = gs.id
     JOIN dot_vai_ve dv ON dv.id = gsd.dot_vai_ve_id
     JOIN phan_in pin ON pin.id = dv.phan_in_id
     LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
     JOIN ma_hang mh ON mh.id = pin.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE gs.trang_thai = 'MO' AND ${dkPain}
     ORDER BY gs.created_date DESC, pin.mau_vai, pin.ma_phan, dv.ma_dot_vai`
  );
  return rows;
}

async function getSetForRelease(setId) {
  const { rows } = await query('SELECT id, ma_set, trang_thai FROM gom_set WHERE id = $1', [setId]);
  return rows[0] || null;
}

async function getSetMembersForRelease(setId) {
  const { rows } = await query(
    // ⚠ PHẢI trả `phan_in_id`: `keHoachTamSet` (set chưa đủ Ready → lưu kế hoạch tạm) đổ thẳng vào
    // `ke_hoach_tam.phan_in_id` — cột NOT NULL. Thiếu cột này thì MỌI lần lập kế hoạch sớm cho gom set
    // đều 500 "Lỗi hệ thống" (đợt vải LẺ không dính vì đi qua `createRelease1`).
    `SELECT dv.id AS dot_vai_id, dv.phan_in_id, COALESCE(dv.so_luong_vai_ve,0)::int AS so_luong,
            ${qcDotSql('dv', 'pin.id')} AS qc_done,
            EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
                    WHERE lsd.dot_vai_ve_id = dv.id AND ls.trang_thai <> 'HUY') AS da_release
     FROM gom_set_dot_vai gsd
     JOIN dot_vai_ve dv ON dv.id = gsd.dot_vai_ve_id
     JOIN phan_in pin ON pin.id = dv.phan_in_id
     WHERE gsd.gom_set_id = $1`,
    [setId]
  );
  return rows;
}

async function markSetReleased(client, setId, lenhId, actorId) {
  await client.query(
    `UPDATE gom_set SET trang_thai='DA_RELEASE', lenh_san_xuat_id=$2, updated_by=$3, updated_date=CURRENT_TIMESTAMP
     WHERE id=$1`,
    [setId, lenhId, actorId]
  );
}

// Ghi lịch sử thao tác gom set (RELEASE_SET) vào audit_log để màn Gom set thấy.
async function logGomSetReleased(client, setId, chiTiet, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('gom_set', $1, 'RELEASE_SET', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(setId), JSON.stringify({ chi_tiet: chiTiet || null }), actorId]
  );
}

// Lịch sử Release 1 theo ngày (giờ VN) — lệnh sản xuất được tạo trong ngày (mỗi đợt vải 1 dòng).
async function release1HistoryByDate(lsIn) {
  const ls = LS.chuan(lsIn);
  const sql = `
    SELECT ls.created_date AS tg, nd.ho_ten AS nguoi,
           ls.ma_lenh_san_xuat AS ma_lenh, cs.ten_chuyen, cs.ma_chuyen,
           pin.ma_phan, pin.mau_vai, dv.ma_dot_vai,
           (ls.trang_thai = 'HUY') AS da_huy
    FROM lenh_san_xuat ls
    JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN nguoi_dung nd ON nd.id = ls.created_by
    WHERE ${LS.ngayHoacTim(ls, 'ls.created_date', '$1', 'pin.ma_phan ~* $1 OR pin.barcode ~* $1 OR ls.ma_lenh_san_xuat ~* $1 OR dv.ma_dot_vai ~* $1')}
    ORDER BY ls.created_date DESC, pin.ma_phan, dv.ma_dot_vai${LS.gioiHan(ls)}`;
  const { rows } = await query(sql, [LS.giaTri(ls)]);
  return rows;
}

// ----- TEST RUN / RELEASE 2 -----
// NHÀ GIA CÔNG (mig 072) ở mức LỆNH: 1 lệnh có thể gộp NHIỀU đợt vải, mỗi đợt một nhà gia công
// ⇒ gộp DISTINCT thay vì lấy đợt đại diện (`PHAN_INFO_LATERAL` dùng LIMIT 1, sẽ giấu mất nhà thứ 2).
const ngcLenh = (lenhCol) => `(SELECT string_agg(DISTINCT dvg.nha_gia_cong, ', ')
    FROM lenh_sx_dot_vai lsg JOIN dot_vai_ve dvg ON dvg.id = lsg.dot_vai_ve_id
   WHERE lsg.lenh_san_xuat_id = ${lenhCol} AND dvg.nha_gia_cong IS NOT NULL)`.replace(/\s+/g, ' ');

// Thông tin phần in đại diện của 1 lệnh (mỗi đợt vải = 1 LSX nên ánh xạ 1-1). Dùng chung cho Test Run / Release 2 / Lập kế hoạch lại.
const PHAN_INFO_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, dh.bo_phan_bh,
           pin.id AS phan_in_id,
           pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.ma_phan, dv.barcode, pin.barcode AS barcode_phan_in,
           pin.so_luong_don_hang, pin.tinh_chat_in, pin.luong_sx, pin.ep_truoc,
           dv.so_luong_vai_ve, dv.ngay_vai_ve, dv.han_giao_hang, ldv.ten_loai AS loai_dot_vai,
           ${ngcLenh('ls.id')} AS nha_gia_cong,
           ${hsktCols('pin.id', 'ls.giai_doan')}
    FROM lenh_sx_dot_vai lsd
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
    WHERE lsd.lenh_san_xuat_id = ls.id AND pin.dang_hoat_dong
    ORDER BY pin.ma_phan, dv.ma_dot_vai
    LIMIT 1
  ) info ON true`;

// DANH SÁCH PHẦN IN của NHIỀU lệnh trong 1 LƯỢT QUERY — cho các màn mức LỆNH hiện đủ phần in khi
// lệnh là GOM SET (Release 2 · Test Run · Gia công · Lập kế hoạch lại).
//
// ⚠⚠ VÌ SAO CẦN: `PHAN_INFO_LATERAL` có `LIMIT 1` nên hàng chỉ mang phần in ĐẠI DIỆN ⇒ (a) người
//   dùng tìm ra lệnh nhưng thấy code phần KHÁC cái mình gõ, (b) bộ lọc client so `r.ma_phan` sẽ
//   LÀM MẤT CẢ LỆNH khi lọc theo phần in thứ hai. Lỗi thật 14/08/2026 (`SL-2608-006-A07-F01-C05`
//   không ra vì LSX0605 hiện `…-C02`). Đo prod: 175/837 lệnh Replan là gom set.
// ⚠ Gộp 1 query cho cả danh sách (KHÔNG gọi từng lệnh) — N+1 làm IPS reset, cùng bài học
//   `production.repository.phanInRowsByLenh`.
// ⚠ DISTINCT theo phần in: 1 phần in có thể có NHIỀU đợt vải trong cùng lệnh (gộp đợt) — hiện lặp
//   tên là rác mắt và làm số đếm gom set sai.
async function phanInRowsByLenh(lenhIds = []) {
  if (!lenhIds.length) return [];
  const { rows } = await query(
    `SELECT DISTINCT ON (lsd.lenh_san_xuat_id, pin.id)
            lsd.lenh_san_xuat_id, pin.id AS phan_in_id, pin.ma_phan,
            pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in,
            kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang
     FROM lenh_sx_dot_vai lsd
     JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
     JOIN phan_in pin ON pin.id = dv.phan_in_id
     JOIN ma_hang mh ON mh.id = pin.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE lsd.lenh_san_xuat_id = ANY($1::uuid[]) AND pin.dang_hoat_dong
     ORDER BY lsd.lenh_san_xuat_id, pin.id, pin.ma_phan`.replace(/\s+/g, ' '),
    [lenhIds]
  );
  return rows;
}

// Lệnh ĐANG CHỜ KỸ THUẬT LÀM LẠI: Test Run không đạt → QA trả về READY nhưng lệnh được GIỮ NGUYÊN
// (không hủy, không phải Release 1 lại). Nhận diện = còn phần in trong lệnh CHƯA có QC_XAC_NHAN đạt.
// Bất biến: release luôn đòi QC xong ⇒ QC bị hủy = đang làm lại kỹ thuật.
const CHO_KY_THUAT_SQL = (lenhCol) => `EXISTS (
  SELECT 1 FROM lenh_sx_dot_vai lk JOIN dot_vai_ve dk ON dk.id = lk.dot_vai_ve_id
   WHERE lk.lenh_san_xuat_id = ${lenhCol}
     AND NOT EXISTS (SELECT 1 FROM ket_qua_checkpoint kq JOIN checkpoint cq ON cq.id = kq.checkpoint_id
                      WHERE kq.phan_in_id = dk.phan_in_id AND cq.ma_checkpoint = 'QC_XAC_NHAN' AND kq.trang_thai = 'DAT')
     AND NOT ${giuReadyGdSql('dk', `(SELECT zlg.giai_doan FROM lenh_san_xuat zlg WHERE zlg.id = ${lenhCol})`)})`;
// ⚠ Vế cuối (23/11/2026): đợt có dấu GIỮ READY cho công đoạn của lệnh (công đoạn kia của đợt bị trả về KT —
//   `utils/giuReadyCongDoan.js`) ⇒ lệnh KHÔNG bị khóa "chờ kỹ thuật".

// ⚠⚠ PHẦN IN ĐÃ HỦY (xóa mềm, `dang_hoat_dong = false`) KHÔNG được hiện ở các màn mức lệnh
//   (fix 19/08/2026 — người dùng bắt được qua chênh lệch số liệu). `PHAN_INFO_LATERAL`,
//   `phanInRowsByLenh` và cột `so_phan_in` trước đây KHÔNG lọc cờ này ⇒ phần in đã hủy vẫn nằm trên
//   bảng Test Run cho QA test, trong khi dải "Theo dõi" (lọc `pin.dang_hoat_dong`) đã bỏ chúng ⇒ 2 con
//   số trên cùng màn lệch nhau. Đo prod: 2 lệnh HỖN HỢP (có phần in sống + phần in đã hủy), **0 lệnh
//   toàn-hủy** ⇒ lọc ở mức DÒNG PHẦN IN là đủ, không lệnh nào biến mất khỏi bảng.
// ⚠ `PHAN_INFO_LATERAL` là LEFT JOIN nên nếu về sau có lệnh toàn-hủy thì hàng vẫn còn, chỉ trống cột
//   thông tin phần in — không mất dòng im lặng.

// FROM + WHERE dùng CHUNG cho câu lấy dữ liệu và câu ĐẾM.
// ⚠⚠ THỨ TỰ THAM SỐ: $1 = search · $2 = cnspId · $3 = qaId · $4 = limit · $5 = offset.
//   `search` CỐ Ý đứng ĐẦU: câu đếm của Test Run không cần cnsp/qa (extraWhere rỗng) nên chỉ truyền
//   ĐÚNG 1 tham số — Postgres ném `could not determine data type of parameter $1` nếu truyền thừa
//   (đã kiểm thật). Trước 19/08/2026 thứ tự là cnsp/qa/search nên không tách được câu đếm.
// ⚠ Câu đếm KHÔNG cần `PHAN_INFO_LATERAL`: nó là LEFT JOIN LATERAL ... LIMIT 1 nên không nhân cũng
//   không loại dòng nào; bỏ đi thì đếm nhẹ hơn hẳn.
const LENH_JOIN = `
    FROM lenh_san_xuat ls
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id`;

// ⚠ Lệnh có phần in đang ở Giao nhận (trả về GN) TẠM RỜI Test Run / Release 2 — xem `utils/traVeGn.js`.
// ⚠ Lệnh bị Test Run trả về Kế hoạch (cờ TEST_RUN_KH) cũng tạm rời — nằm ở màn Release 1 tới khi KH xác nhận lại.
const lenhWhere = (extraWhere, dkPain) => `
    WHERE ls.trang_thai = 'RELEASE_1'
      AND ${dkPain}
      AND NOT ${LENH_CHO_GN_SQL('ls.id')}
      AND NOT ${LENH_CHO_KH_SQL('ls.id')}
      AND ($1 = '' OR ls.ma_lenh_san_xuat ~* $1 OR ${lenhPhanInMatch('ls.id', '$1')})
      ${extraWhere}`;

const lenhCountSql = (extraWhere, dkPain) =>
  `SELECT count(*)::int AS total ${LENH_JOIN} ${lenhWhere(extraWhere, dkPain)}`;

function lenhListSql(extraWhere, dkPain = 'TRUE') {
  return `
    SELECT ls.id, ls.ma_lenh_san_xuat, ls.so_luong_release, ls.trang_thai, ls.ngay_ke_hoach,
           ls.giai_doan, info.luong_sx,
           cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen, lc.ten_loai AS ten_loai_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.phan_in_id,
           info.mau_vai, info.kich_vai, info.kich_phim, info.ma_phan, info.tinh_chat_in,
           info.phuong_an_in, info.barcode_hskt, info.hskt_id, info.hskt_inset,
           info.so_luong_don_hang, info.so_luong_vai_ve, info.ngay_vai_ve,
           (SELECT min(dvh.han_giao_hang) FROM lenh_sx_dot_vai lsh JOIN dot_vai_ve dvh ON dvh.id=lsh.dot_vai_ve_id WHERE lsh.lenh_san_xuat_id=ls.id) AS han_giao_hang,
           info.loai_dot_vai, info.nha_gia_cong,
           EXISTS (SELECT 1 FROM ket_qua_checkpoint k WHERE k.lenh_san_xuat_id = ls.id AND k.checkpoint_id = $2 AND k.trang_thai='DAT') AS cnsp_done,
           EXISTS (SELECT 1 FROM ket_qua_checkpoint k WHERE k.lenh_san_xuat_id = ls.id AND k.checkpoint_id = $3 AND k.trang_thai='DAT') AS qa_done,
           (SELECT count(*) FROM test_run tr WHERE tr.lenh_san_xuat_id = ls.id AND tr.ket_qua IS DISTINCT FROM 'HUY')::int AS so_lan_test,
           (SELECT count(*) FROM lenh_sx_dot_vai lsd WHERE lsd.lenh_san_xuat_id = ls.id)::int AS so_dot_vai,
           (SELECT count(DISTINCT dv.phan_in_id) FROM lenh_sx_dot_vai lsd2 JOIN dot_vai_ve dv ON dv.id = lsd2.dot_vai_ve_id JOIN phan_in pin2 ON pin2.id = dv.phan_in_id AND pin2.dang_hoat_dong WHERE lsd2.lenh_san_xuat_id = ls.id)::int AS so_phan_in,
           ${CHO_KY_THUAT_SQL('ls.id')} AS cho_ky_thuat
    ${LENH_JOIN}
    ${PHAN_INFO_LATERAL}
    ${lenhWhere(extraWhere, dkPain)}
    ORDER BY ls.created_date DESC
    LIMIT $4 OFFSET $5`;
}

// ⚠⚠ TRẢ `total` THẬT (số lệnh của CẢ tập), KHÔNG phải số dòng của trang. Trước 19/08/2026 service
//   đặt `meta.total = rows.length` ⇒ FE không thể biết còn trang nữa hay không: `taiHetTrang` thấy
//   `items.length >= total` là dừng ngay sau trang đầu, và màn Test Run - QA chỉ hiện 200/658 lệnh.
// ⚠ BỎ CÂU ĐẾM KHI ĐÃ LẤY HẾT (19/08/2026): lấy về ÍT hơn `limit` nghĩa là không còn trang sau nữa
//   ⇒ `total` suy thẳng từ `offset + rows.length`, khỏi tốn một lượt gọi DB cho con số đã biết.
//   Với màn tải-hết (trần 1000) thì hầu như luôn rơi vào nhánh này. Vẫn đếm thật khi `rows.length`
//   chạm đúng `limit` — lúc đó mới thực sự chưa biết còn bao nhiêu.
const demNeuCan = async (rows, { sql, params, offset, limit }) => {
  if (rows.length < limit) return offset + rows.length;
  const { rows: r } = await query(sql, params);
  return r[0].total;
};

// ⚠⚠ CHỈ TRẢ LỆNH **CHƯA QA XÁC NHẬN ĐẠT** (chốt 20/08/2026 — bỏ ô tích "Chỉ chờ QA" ở FE, gộp hẳn
//   màn CNSP vào màn QA): "QA chưa xác nhận, hoặc xác nhận TEST LỖI" đều là CHƯA XONG. Test lỗi thì
//   `returnTestRunToReady` hủy kết quả `TEST_QA` nên `qa_done` về false ⇒ lệnh tự hiện lại, không cần
//   điều kiện riêng.
// ⚠ Lọc Ở BACKEND chứ không lọc ở FE: có vậy `meta.total`, phân trang và dải "Theo dõi" mới cùng một
//   tập với bảng. Lọc ở FE thì `total` đếm cả lệnh đã QA xong ⇒ 2 con số trên cùng màn đá nhau.
// ⚠⚠ CÂU ĐẾM DÙNG SỐ THAM SỐ KHÁC câu lấy dữ liệu: Postgres đòi MỌI tham số truyền vào phải XUẤT HIỆN
//   trong câu SQL (thừa 1 cái là `42P18 could not determine data type of parameter`). Câu đếm không có
//   cột `cnsp_done` nên không dùng `$2` ⇒ `qaId` phải vào đúng `$2`, còn câu lấy dữ liệu là `$3`.
//   Dùng chung một hàm dựng để 2 chỗ không lệch luật.
const chuaQaDat = (p) => `AND NOT EXISTS (SELECT 1 FROM ket_qua_checkpoint k
      WHERE k.lenh_san_xuat_id = ls.id AND k.checkpoint_id = ${p} AND k.trang_thai = 'DAT')`;

async function listTestRunCandidates({ cnspId, qaId, search = '', offset = 0, limit = 20 }) {
  const dkPain = await dkTrang('CL_TEST_RUN', 'lenh', 'ls.id');
  const tim = mauTim(search);
  const data = await query(lenhListSql(chuaQaDat('$3'), dkPain), [tim, cnspId, qaId, limit, offset]);
  const total = await demNeuCan(data.rows, {
    sql: lenhCountSql(chuaQaDat('$2'), dkPain), params: [tim, qaId], offset, limit,
  });
  return { rows: data.rows, total };
}

async function listRelease2Candidates({ cnspId, qaId, search = '', offset = 0, limit = 20 }) {
  const extra = `
    AND EXISTS (SELECT 1 FROM ket_qua_checkpoint k WHERE k.lenh_san_xuat_id = ls.id AND k.checkpoint_id = $2 AND k.trang_thai='DAT')
    AND EXISTS (SELECT 1 FROM ket_qua_checkpoint k WHERE k.lenh_san_xuat_id = ls.id AND k.checkpoint_id = $3 AND k.trang_thai='DAT')`;
  const dkPain = await dkTrang('KH_RELEASE2', 'lenh', 'ls.id');
  const tim = mauTim(search);
  const data = await query(lenhListSql(extra, dkPain), [tim, cnspId, qaId, limit, offset]);
  const total = await demNeuCan(data.rows, {
    sql: lenhCountSql(extra, dkPain), params: [tim, cnspId, qaId], offset, limit,
  });
  return { rows: data.rows, total };
}

// Chuyền kế hoạch + phần in + đợt vải của 1 lệnh (cho "Không test run" cộng vào lệnh đang chạy, 27/10/2026).
async function phanInChuyenCuaLenh(lenhId) {
  const { rows } = await query(
    `SELECT ls.chuyen_id::text AS chuyen_id, array_agg(DISTINCT dv.phan_in_id::text) AS phan_in_ids, array_agg(DISTINCT dv.id::text) AS dot_vai_ids FROM lenh_san_xuat ls JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id WHERE ls.id = $1 GROUP BY ls.chuyen_id`,
    [lenhId]
  );
  return rows[0] || null;
}

// Đổi chuyền kế hoạch của lệnh (chỉ chuyen_id) — lệnh bỏ test sắp gộp vào lệnh đang chạy ở chuyền khác.
async function doiChuyenLenhTx(client, lenhId, chuyenId, actorId) {
  await client.query(
    'UPDATE lenh_san_xuat SET chuyen_id = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1',
    [lenhId, chuyenId, actorId]
  );
}

async function getLenhBasic(lenhId) {
  const { rows } = await query(
    `SELECT ls.id, ls.ma_lenh_san_xuat, ls.so_luong_release, ls.trang_thai, ls.ngay_ke_hoach, ls.giai_doan,
            cs.ma_chuyen, cs.ten_chuyen
     FROM lenh_san_xuat ls LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
     WHERE ls.id = $1`,
    [lenhId]
  );
  return rows[0] || null;
}

// ----- LẬP KẾ HOẠCH LẠI (lệnh chưa bắt đầu sản xuất: Test Run (RELEASE_1) · RELEASE_2 · GIA_CONG) -----
// ⚠⚠ **GIA_CONG PHẢI CÓ MẶT** (chốt 04/09/2026): hàng gửi đi gia công cũng cần dời ngày / đổi chuyền /
//   sửa SL như mọi lệnh khác, mà trước đây danh sách chỉ lọc `RELEASE_1`/`RELEASE_2` nên **không có
//   đường nào lập lại kế hoạch cho nó** — muốn sửa phải hủy lệnh rồi release lại từ đầu.
// ⚠⚠⚠ LỆNH GIA CÔNG **ĐÃ NHẬN HÀNG VỀ MỘT PHẦN VẪN PHẢI HIỆN** (chốt 10/09/2026 — người dùng báo
//   "có phần in ở màn Gia công mà không thấy ở Lập kế hoạch lại"). Mỗi lượt nhận hàng sinh 1 phiếu +
//   1 tem, mà điều kiện "chưa có phiếu" áp chung cho cả 3 trạng thái ⇒ lệnh gia công vừa nhận lượt
//   ĐẦU TIÊN là **biến mất khỏi màn này ngay**, trong khi phần chưa nhận vẫn còn ở nhà gia công và
//   vẫn cần dời ngày / đổi nhà gia công. Đo prod 10/09: 1 lệnh (`LSX0342`, 3 phần in gom set, nhận
//   11/12) đang bị ẩn — con số này sẽ TĂNG VỌT sau khi deploy mig 095 (nhận hàng theo từng code phần
//   ⇒ lượt nhận đầu tiên đã sinh phiếu).
// ⚠ Lệnh IN THƯỜNG (`RELEASE_1`/`RELEASE_2`) có phiếu = đang chạy máy ⇒ GIỮ NGUYÊN điều kiện chặn.
// ⚠ Trả thêm `co_phieu` để FE cảnh báo + service siết đúng chỗ: lệnh gia công đã có tem thì
//   `replan` CHỈ cho dời ngày/giờ và đổi sang chuyền gia công khác — xem guard ở `planning.service`.
// ⚠ `so_phan_in` LỌC `pin.dang_hoat_dong` để khớp `phanInRowsByLenh` (`phan_in_list`): lệch nhau thì
//   badge ghi "N phần in" mà bảng chỉ vẽ N−1 dòng con (đo prod: 2 lệnh đang lệch).
// ─── LẬP KẾ HOẠCH LẠI: LỌC + PHÂN TRANG Ở SERVER (30/09/2026) ───
// ⚠⚠ Vì sao: prod có ~6.000 lệnh ở màn này (xưởng chưa bấm Xác nhận chạy nên lệnh RELEASE_2 dồn lại) —
//   bản cũ tải HẾT về trình duyệt (3 lượt × 2.000 dòng, ~2 MB/lượt) và câu SQL tính `PHAN_INFO_LATERAL`
//   + `lenhStageCase` cho MỌI lệnh TRƯỚC khi sắp xếp/cắt trang (đo: 1,2 s kể cả khi chỉ lấy 20 dòng).
// ⇒ Tách 2 tầng: (1) `REPLAN_BASE` lọc + sắp + LIMIT/OFFSET trên bảng gốc (rẻ, ~20 ms cho 6.000 lệnh);
//   (2) chỉ tính phần in / giai đoạn / đếm cho đúng các lệnh của TRANG đó.
// ⚠ Bộ lọc từng trường GIỐNG `filterRows` FE cũ: trường mức phần in khớp khi BẤT KỲ phần in nào của
//   lệnh khớp (mỗi trường 1 EXISTS độc lập). Cột `col` ở đây phải khớp `FILTER_FIELDS` của ReplanPage.
const REPLAN_LOC_PHAN_IN = {
  codePhan: 'pin_f.ma_phan', mauVai: 'pin_f.mau_vai', kichVai: 'pin_f.kich_vai', kichPhim: 'pin_f.kich_phim',
  maHang: 'mh_f.ma_hang', don: 'dh_f.ma_don_hang', khach: 'kh_f.ten_khach_hang',
};
const RE_NGAY = /^\d{4}-\d{2}-\d{2}$/;

// WHERE chung cho danh sách + đếm + lấy-hết-id. `params` được đẩy thêm tham số; trả chuỗi điều kiện.
// ⚠ DÙNG CHUNG 2 màn mức lệnh lọc ở server (30/09–01/10/2026): Lập kế hoạch lại (`replanWhere`) và
//   Gia công (`giaCongWhere`) — chỉ khác ĐIỀU KIỆN NỀN + mã trang hiển thị PA in. Khóa bộ lọc `loc` giống
//   nhau (FILTER_FIELDS 2 trang trùng khóa) ⇒ sửa luật lọc 1 chỗ.
async function lenhLocWhere({ maTrang, dkNen }, { search = '', loc = {}, tuNgay = null, denNgay = null }, params) {
  const dkPain = await dkTrang(maTrang, 'lenh', 'ls.id');
  const p = (v) => { params.push(v); return `$${params.length}`; };
  const dk = [...dkNen, dkPain];
  const s = mauTim(search);
  if (s) { const k = p(s); dk.push(`(ls.ma_lenh_san_xuat ~* ${k} OR ${lenhPhanInMatch('ls.id', k)})`); }
  // Ngày SX kế hoạch — lệnh CHƯA có ngày luôn hiện (cần được lập kế hoạch, không để lọc ngày giấu mất).
  if (tuNgay && RE_NGAY.test(tuNgay)) dk.push(`(ls.ngay_ke_hoach IS NULL OR ls.ngay_ke_hoach >= ${p(tuNgay)}::date)`);
  if (denNgay && RE_NGAY.test(denNgay)) dk.push(`(ls.ngay_ke_hoach IS NULL OR ls.ngay_ke_hoach <= ${p(denNgay)}::date)`);
  const v = (k) => mauTim(loc[k]);
  if (v('maLenh')) dk.push(`ls.ma_lenh_san_xuat ~* ${p(v('maLenh'))}`);
  if (v('chuyen')) { const k = p(v('chuyen')); dk.push(`EXISTS (SELECT 1 FROM chuyen_san_xuat cs_f WHERE cs_f.id = ls.chuyen_id AND (cs_f.ten_chuyen ~* ${k} OR cs_f.ma_chuyen ~* ${k}))`); }
  if (v('nhaGiaCong')) dk.push(`EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd_g JOIN dot_vai_ve dv_g ON dv_g.id = lsd_g.dot_vai_ve_id WHERE lsd_g.lenh_san_xuat_id = ls.id AND dv_g.nha_gia_cong ~* ${p(v('nhaGiaCong'))})`);
  for (const [key, col] of Object.entries(REPLAN_LOC_PHAN_IN)) {
    if (!v(key)) continue;
    dk.push(`EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd_f JOIN dot_vai_ve dv_f ON dv_f.id = lsd_f.dot_vai_ve_id JOIN phan_in pin_f ON pin_f.id = dv_f.phan_in_id AND pin_f.dang_hoat_dong JOIN ma_hang mh_f ON mh_f.id = pin_f.ma_hang_id JOIN don_hang dh_f ON dh_f.id = mh_f.don_hang_id JOIN khach_hang kh_f ON kh_f.id = dh_f.khach_hang_id WHERE lsd_f.lenh_san_xuat_id = ls.id AND ${col} ~* ${p(v(key))})`);
  }
  return dk.join(' AND ');
}

const replanWhere = (opts, params) => lenhLocWhere({
  maTrang: 'KH_REPLAN',
  dkNen: [
    "ls.trang_thai IN ('RELEASE_1','RELEASE_2','GIA_CONG')",
    "(ls.trang_thai = 'GIA_CONG' OR NOT EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id = ls.id))",
  ],
}, opts, params);
const giaCongWhere = (opts, params) => lenhLocWhere({ maTrang: 'KH_GIA_CONG', dkNen: ["ls.trang_thai = 'GIA_CONG'"] }, opts, params);

// Mọi ID lệnh khớp bộ lọc (không phân trang) — cho nút "Chọn tất cả N lệnh" khi đã phân trang ở server.
async function listReplanIds(opts) {
  const params = [];
  const where = await replanWhere(opts, params);
  const { rows } = await query(`SELECT ls.id FROM lenh_san_xuat ls WHERE ${where} ORDER BY ls.ngay_ke_hoach NULLS LAST, ls.created_date, ls.id LIMIT 5000`, params);
  return rows.map((r) => r.id);
}

// Danh sách GỌN các lệnh trong KHOẢNG NGÀY đang lọc (bỏ qua ô tìm + bộ lọc trường) — chỉ đủ trường cho
// modal QUÉT QR khớp mã. ⚠ Quét phải tìm được cả lệnh ở TRANG khác, nên không dùng `rows` của bảng.
// ⚠ Theo khoảng ngày: không lọc ngày thì 6.000 lệnh = 1,9 MB / 1,9 s (đo prod 30/09) — bỏ lọc ngày ở
//   màn hình thì quét cũng tìm được mọi lệnh.
async function listReplanMaQuet({ tuNgay = null, denNgay = null } = {}) {
  const params = [];
  const where = await replanWhere({ tuNgay, denNgay }, params);
  // `ma_phan_ds` = MỌI code phần của lệnh (gom set) · `barcode_phan_in` = mọi mã TDTHĐH nối dấu phẩy
  // (FE `tachDsMa` tách) · `barcode_hskt`/`hskt_inset` của 1 phần in đại diện (y như bảng cũ).
  const sql = `SELECT ls.id, ls.ma_lenh_san_xuat, x.ma_phan_ds, x.ma_phan, x.ten_khach_hang, x.mau_vai, x.barcode_phan_in, x.barcode, x.so_phan_in, ${HSKT_SUB('x.pin_id', 'h.barcode_hskt')} AS barcode_hskt, ${HSKT_SUB('x.pin_id', 'h.inset')} AS hskt_inset FROM lenh_san_xuat ls LEFT JOIN LATERAL (SELECT array_agg(DISTINCT pin.ma_phan) AS ma_phan_ds, min(pin.ma_phan) AS ma_phan, min(kh.ten_khach_hang) AS ten_khach_hang, min(pin.mau_vai) AS mau_vai, string_agg(DISTINCT pin.barcode, ',') AS barcode_phan_in, min(dv.barcode) AS barcode, count(DISTINCT pin.id)::int AS so_phan_in, (array_agg(pin.id ORDER BY pin.ma_phan))[1] AS pin_id FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id JOIN phan_in pin ON pin.id = dv.phan_in_id AND pin.dang_hoat_dong JOIN ma_hang mh ON mh.id = pin.ma_hang_id JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id WHERE lsd.lenh_san_xuat_id = ls.id) x ON true WHERE ${where} ORDER BY ls.ngay_ke_hoach NULLS LAST, ls.created_date, ls.id`;
  const { rows } = await query(sql, params);
  return rows;
}

async function listReplanCandidates({ search = '', offset = 0, limit = 50, loc = {}, tuNgay = null, denNgay = null }) {
  const params = [];
  const where = await replanWhere({ search, loc, tuNgay, denNgay }, params);
  const nLimit = params.push(limit);
  const nOffset = params.push(offset);
  const FROM = `
    FROM (SELECT ls.id FROM lenh_san_xuat ls WHERE ${where}
          ORDER BY ls.ngay_ke_hoach NULLS LAST, ls.created_date, ls.id LIMIT $${nLimit} OFFSET $${nOffset}) trang
    JOIN lenh_san_xuat ls ON ls.id = trang.id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    ${PHAN_INFO_LATERAL}`;
  // Thợ in kế hoạch (mig 111) — cột "Thợ in" + đổ sẵn panel; thiếu cột ⇒ NULL.
  const colTho = (await coCotThoInKh()) ? 'ls.tho_in_kh' : 'NULL::text AS tho_in_kh';
  const colDm = await cotDinhMucSql('ls');
  const dataSql = `
    SELECT ls.id, ls.ma_lenh_san_xuat, ls.so_luong_release, ls.ngay_ke_hoach, ls.chuyen_id, ls.trang_thai,
           ls.giai_doan, info.luong_sx,
           ls.tg_bd_kh, ls.tg_kt_kh, ${colTho}, ${colDm},
           (${lenhStageCase('ls.id', 'ls.trang_thai')}) AS giai_doan_hien_tai,
           EXISTS (SELECT 1 FROM phieu_san_xuat ps2 WHERE ps2.lenh_san_xuat_id = ls.id) AS co_phieu,
           cs.ma_chuyen, cs.ten_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang,
           info.mau_vai, info.kich_vai, info.kich_phim, info.ma_phan, info.tinh_chat_in,
           info.phuong_an_in, info.barcode_hskt, info.hskt_id, info.hskt_inset,
           info.so_luong_don_hang, info.so_luong_vai_ve, info.ngay_vai_ve, info.han_giao_hang,
           info.loai_dot_vai, info.nha_gia_cong,
           (SELECT count(*) FROM lenh_sx_dot_vai lsd WHERE lsd.lenh_san_xuat_id = ls.id)::int AS so_dot_vai,
           (SELECT count(DISTINCT dv2.phan_in_id) FROM lenh_sx_dot_vai lsd2 JOIN dot_vai_ve dv2 ON dv2.id = lsd2.dot_vai_ve_id JOIN phan_in pin2 ON pin2.id = dv2.phan_in_id AND pin2.dang_hoat_dong WHERE lsd2.lenh_san_xuat_id = ls.id)::int AS so_phan_in
    ${FROM}
    ORDER BY ls.ngay_ke_hoach NULLS LAST, ls.created_date, ls.id`;
  // Đếm trên bảng GỐC (không LATERAL) — cùng `where`, bỏ 2 tham số LIMIT/OFFSET ở cuối.
  const countSql = `SELECT count(*)::int AS total FROM lenh_san_xuat ls WHERE ${where}`;
  // ⚠⚠ GỬI SQL GỘP 1 DÒNG (§9 CLAUDE.md): query này vốn đã dài, thêm subquery `so_phan_in` là bị
  //   thiết bị mạng RESET (`Connection terminated unexpectedly`) — đã gặp THẬT 14/08/2026.
  //   ⚠ Kèm theo: TUYỆT ĐỐI không đặt comment `--` bên trong 2 chuỗi SQL trên.
  const [data, count] = await Promise.all([
    query(dataSql.replace(/\s+/g, ' '), params),
    query(countSql.replace(/\s+/g, ' '), params.slice(0, nLimit - 1)),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

// ----- GIA CÔNG: lệnh đang đậu chờ Kế hoạch chuyển OQC (trang_thai='GIA_CONG') -----
// ⚠⚠ LỌC + PHÂN TRANG Ở SERVER (01/10/2026 — cùng cách màn Lập kế hoạch lại): prod ~1.300 lệnh gia công,
//   bản tải-hết ~1,9 MB / 2–4 s. Lọc + sắp + LIMIT trên bảng gốc (`giaCongWhere`) rồi mới tính
//   `PHAN_INFO_LATERAL` + SL đã chuyển cho lệnh của TRANG đó.
async function listGiaCongLenh({ search = '', offset = 0, limit = 50, loc = {}, tuNgay = null, denNgay = null }) {
  const params = [];
  const where = await giaCongWhere({ search, loc, tuNgay, denNgay }, params);
  const nLimit = params.push(limit);
  const nOffset = params.push(offset);
  const FROM = `
    FROM (SELECT ls.id FROM lenh_san_xuat ls WHERE ${where}
          ORDER BY ls.ngay_ke_hoach NULLS LAST, ls.created_date, ls.id LIMIT $${nLimit} OFFSET $${nOffset}) trang
    JOIN lenh_san_xuat ls ON ls.id = trang.id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN nguoi_dung nr ON nr.id = ls.created_by
    ${PHAN_INFO_LATERAL}`;
  const dataSql = `
    SELECT ls.id, ls.ma_lenh_san_xuat, ls.so_luong_release, ls.ngay_ke_hoach, ls.created_date,
           ls.giai_doan, info.luong_sx,
           cs.ma_chuyen, cs.ten_chuyen, nr.ho_ten AS nguoi_release,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang,
           info.mau_vai, info.kich_vai, info.kich_phim, info.ma_phan, info.tinh_chat_in,
           info.phuong_an_in, info.barcode_hskt, info.hskt_id, info.hskt_inset,
           info.so_luong_don_hang, info.so_luong_vai_ve, info.ngay_vai_ve, info.han_giao_hang, info.loai_dot_vai,
           info.nha_gia_cong, info.bo_phan_bh,
           ${GIA_CONG_DA_CHUYEN} AS da_chuyen,
           (ls.so_luong_release - ${GIA_CONG_DA_CHUYEN})::int AS con_lai,
           (SELECT count(*) FROM lenh_sx_dot_vai lsd WHERE lsd.lenh_san_xuat_id = ls.id)::int AS so_dot_vai,
           (SELECT count(DISTINCT dv2.phan_in_id) FROM lenh_sx_dot_vai lsd2 JOIN dot_vai_ve dv2 ON dv2.id = lsd2.dot_vai_ve_id JOIN phan_in pin2 ON pin2.id = dv2.phan_in_id AND pin2.dang_hoat_dong WHERE lsd2.lenh_san_xuat_id = ls.id)::int AS so_phan_in
    ${FROM}
    ORDER BY ls.ngay_ke_hoach NULLS LAST, ls.created_date, ls.id`;
  const countSql = `SELECT count(*)::int AS total FROM lenh_san_xuat ls WHERE ${where}`;
  // ⚠⚠ GỘP 1 DÒNG — cùng lý do với `listReplanCandidates` (§9 CLAUDE.md): query dài + thêm subquery
  //   `so_phan_in` là bị IPS reset. Không đặt comment `--` bên trong 2 chuỗi SQL trên.
  const [data, count] = await Promise.all([
    query(dataSql.replace(/\s+/g, ' '), params),
    query(countSql.replace(/\s+/g, ' '), params.slice(0, nLimit - 1)),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}
// Lịch sử "hàng về" gia công đã chuyển OQC trong ngày (từ audit_log GIA_CONG_CHUYEN_OQC).
// Trả đủ trường để in tem "TH VỀ".
// `so_luong_lan_nay`/`con_lai` = SL của ĐÚNG lần nhận đó (hàng gia công về nhiều lần) — tem "TH VỀ" phải
// in số này chứ không phải `so_luong_release` của cả lệnh. Lần chuyển CŨ không có 2 khóa này trong
// payload → NULL, FE lùi về SL release như trước.
// ⚠ KHÔNG đặt comment `--` trong chuỗi SQL bên dưới: nó bị `.replace(/\s+/g,' ')` gộp 1 dòng (IPS-safe)
// nên mọi thứ sau `--` sẽ thành comment → syntax error.
async function listGiaCongHistory(lsIn) {
  const ls = LS.chuan(lsIn);
  const sql = `
    SELECT a.thoi_gian AS tg, nd.ho_ten AS nguoi,
           ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.so_luong_release, ls.created_date,
           a.hanh_dong AS loai,
           COALESCE(a.gia_tri_moi->>'ly_do', a.gia_tri_moi->>'ghi_chu') AS ly_do,
           a.gia_tri_moi->>'ma_tem' AS ma_tem,
           tg13.id AS tem_id, tg13.trang_thai AS tem_trang_thai,
           (COALESCE(tg13.sl_oqc_dat, 0) > 0 OR COALESCE(tg13.sl_da_giao, 0) > 0) AS tem_da_xu_ly,
           (a.gia_tri_moi->>'so_luong')::int AS so_luong_lan_nay,
           (a.gia_tri_moi->>'so_luong_huy')::int AS so_luong_huy,
           (a.gia_tri_moi->>'sl_loi_vai')::int AS sl_loi_vai,
           (a.gia_tri_moi->>'sl_thieu')::int AS sl_thieu,
           (a.gia_tri_moi->>'sl_mot_bo')::int AS sl_mot_bo,
           (a.gia_tri_moi->>'so_bo')::int AS so_bo,
           (a.gia_tri_moi->>'con_lai')::int AS con_lai,
           (a.gia_tri_moi->>'sl_release_phan')::int AS sl_release_phan,
           (a.gia_tri_moi->>'da_chuyen_phan')::int AS da_chuyen_phan,
           (a.gia_tri_moi->>'con_lai_phan')::int AS con_lai_phan,
           cs.ma_chuyen, cs.ten_chuyen,
           COALESCE(pn.ten_khach_hang, info.ten_khach_hang) AS ten_khach_hang,
           COALESCE(pn.ma_don_hang, info.ma_don_hang) AS ma_don_hang,
           COALESCE(pn.ma_hang, info.ma_hang) AS ma_hang,
           COALESCE(pn.mau_vai, info.mau_vai) AS mau_vai,
           COALESCE(pn.kich_vai, info.kich_vai) AS kich_vai,
           COALESCE(pn.kich_phim, info.kich_phim) AS kich_phim,
           COALESCE(pn.ma_phan, info.ma_phan) AS ma_phan,
           COALESCE(pn.tinh_chat_in, info.tinh_chat_in) AS tinh_chat_in,
           COALESCE(pn.so_luong_don_hang, info.so_luong_don_hang) AS so_luong_don_hang,
           COALESCE(pn.so_luong_vai_ve, info.so_luong_vai_ve) AS so_luong_vai_ve,
           info.han_giao_hang, info.loai_dot_vai,
           COALESCE(pn.nha_gia_cong, info.nha_gia_cong) AS nha_gia_cong,
           COALESCE(pn.bo_phan_bh, info.bo_phan_bh) AS bo_phan_bh
    FROM audit_log a
    JOIN lenh_san_xuat ls ON ls.id = a.id_ban_ghi::uuid
    LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    ${PHAN_INFO_LATERAL}
    LEFT JOIN LATERAL (
      SELECT pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in,
             pin.so_luong_don_hang, dv.so_luong_vai_ve, dv.nha_gia_cong,
             mh.ma_hang, dh.ma_don_hang, dh.bo_phan_bh, kh.ten_khach_hang
        FROM dot_vai_ve dv
        JOIN phan_in pin ON pin.id = dv.phan_in_id
        LEFT JOIN ma_hang mh ON mh.id = pin.ma_hang_id
        LEFT JOIN don_hang dh ON dh.id = mh.don_hang_id
        LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
       WHERE dv.id = NULLIF(a.gia_tri_moi->>'dot_vai_ve_id','')::uuid
    ) pn ON true
    LEFT JOIN tem tg13 ON a.hanh_dong = 'GIA_CONG_CHUYEN_OQC' AND tg13.ma_tem = a.gia_tri_moi->>'ma_tem'
    WHERE a.ten_bang = 'lenh_san_xuat'
      AND a.hanh_dong IN ('GIA_CONG_CHUYEN_OQC','OQC_TRA_VE_GIA_CONG','GIA_CONG_TRA_LAI')
      AND ${LS.ngayHoacTim(ls, 'a.thoi_gian', '$1', `ls.ma_lenh_san_xuat ~* $1 OR (a.gia_tri_moi->>'ma_tem') ~* $1 OR ${LS.lenhKhop('ls.id', '$1')}`)}
    ORDER BY a.thoi_gian DESC${LS.gioiHan(ls)}`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [LS.giaTri(ls)]);
  return rows;
}

// SL gia công ĐÃ chuyển xuống OQC của 1 lệnh = Σ SL tem non-HUY (hàng gia công có thể về NHIỀU LẦN,
// mỗi lần 1 tem riêng). Hủy tem ⇒ tem thành HUY ⇒ SL đó tự quay lại phần "còn lại" của lệnh.
const GIA_CONG_DA_CHUYEN = `(SELECT COALESCE(SUM(t.so_luong),0)::int FROM phieu_san_xuat ps
  JOIN tem t ON t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY'
  WHERE ps.lenh_san_xuat_id = ls.id)`;

// ─── GIA CÔNG THEO TỪNG CODE PHẦN (09/09/2026, mig 095) ───────────────────────────────────────────
// Trả 1 dòng cho mỗi (LỆNH × PHẦN IN) kèm SL release / đã nhận / còn lại của RIÊNG phần in đó.
//
// ⚠⚠ NỀN CỦA CẢ TÍNH NĂNG: `tem.dot_vai_ve_id` (mig 095). Không có cột đó thì không có cách nào biết
//   tem vừa nhận thuộc code phần nào — đó chính là giới hạn "tem không lưu phần in" của DATABASE.md §4.
// ⚠⚠ TEM MỒ CÔI (`dot_vai_ve_id` NULL — tem gia công tạo TRƯỚC mig 095, hoặc lệnh nhiều đợt vải nên
//   backfill cố ý không đoán) được QUY VỀ PHẦN IN ĐẠI DIỆN (`ma_phan` nhỏ nhất). Nhờ vậy
//   **Σ đã-nhận của các phần in LUÔN bằng đã-nhận của cả lệnh** — không thủng số, không có SL biến mất
//   khỏi màn mà chẳng ai thấy. Đừng bỏ nhánh này đi. Cột `la_dai_dien` = phần in đang gánh tem mồ côi
//   (hành trình gia công `utils/hanhTrinhGiaCong.js` đọc cột này, không tự suy lại luật đại diện).
// ⚠ SL release của phần in = Σ `lenh_sx_dot_vai.so_luong` các đợt vải của nó ⇒ Σ theo phần in = đúng
//   `lenh_san_xuat.so_luong_release`.
// ⚠ KHÔNG đặt comment `--` trong chuỗi SQL (bị gộp 1 dòng cho IPS — §9).
// ⚠⚠ DÒ CỘT `tem.dot_vai_ve_id` (mig 095) TRƯỚC KHI DỰNG SQL — KHÔNG try/catch quanh SELECT.
//   Chưa chạy migration ⇒ câu dưới sẽ ném 42703 và làm HỎNG CẢ MÀN *Gia công*. Thiếu cột thì coi
//   MỌI tem là mồ côi ⇒ dồn hết về phần in đại diện ⇒ màn chạy y như trước (nhận ở mức lệnh).
let coCotTemDotVai = null;
async function temCoCotDotVai() {
  if (coCotTemDotVai) return true; // cache khi ĐÃ có ⇒ chạy migration xong nhận ngay, khỏi restart BE
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema='public' AND table_name='tem' AND column_name='dot_vai_ve_id'`.replace(/\s+/g, ' ')
  );
  coCotTemDotVai = rows[0].n === 1;
  return coCotTemDotVai;
}

async function giaCongPhanInRows(lenhIds) {
  if (!lenhIds || !lenhIds.length) return [];
  const coCot = await temCoCotDotVai();
  // Thiếu cột ⇒ KHÔNG có tem nào quy được về phần in ⇒ `da_pin` rỗng, tất cả rơi vào `mo_coi`.
  const DA_PIN = coCot
    ? `SELECT ps.lenh_san_xuat_id AS lenh_id, dv.phan_in_id, COALESCE(SUM(t.so_luong),0)::int AS sl,
              COALESCE(SUM(t.sl_kcs_huy),0)::int AS sl_huy
         FROM phieu_san_xuat ps
         JOIN tem t ON t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY' AND t.dot_vai_ve_id IS NOT NULL
         JOIN dot_vai_ve dv ON dv.id = t.dot_vai_ve_id
        WHERE ps.lenh_san_xuat_id = ANY($1::uuid[])
        GROUP BY ps.lenh_san_xuat_id, dv.phan_in_id`
    : 'SELECT NULL::uuid AS lenh_id, NULL::uuid AS phan_in_id, 0::int AS sl, 0::int AS sl_huy WHERE false';
  const DK_MO_COI = coCot ? 'AND t.dot_vai_ve_id IS NULL' : '';
  const sql = `
    WITH pin AS (
      SELECT lsd.lenh_san_xuat_id AS lenh_id, dv.phan_in_id, pin.ma_phan,
             (array_agg(dv.id ORDER BY dv.created_date, dv.id))[1] AS dot_vai_ve_id,
             COALESCE(SUM(lsd.so_luong), 0)::int AS sl_release_phan,
             kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, dh.bo_phan_bh,
             pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in, pin.so_luong_don_hang,
             COALESCE(SUM(dv.so_luong_vai_ve), 0)::int AS so_luong_vai_ve,
             min(dv.han_giao_hang) AS han_giao_hang,
             (array_agg(ldv.ten_loai))[1] AS loai_dot_vai,
             (array_agg(dv.nha_gia_cong) FILTER (WHERE dv.nha_gia_cong IS NOT NULL))[1] AS nha_gia_cong
        FROM lenh_sx_dot_vai lsd
        JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
        JOIN phan_in pin ON pin.id = dv.phan_in_id
        LEFT JOIN ma_hang mh ON mh.id = pin.ma_hang_id
        LEFT JOIN don_hang dh ON dh.id = mh.don_hang_id
        LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
        LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
       WHERE lsd.lenh_san_xuat_id = ANY($1::uuid[])
       GROUP BY lsd.lenh_san_xuat_id, dv.phan_in_id, pin.ma_phan, kh.ten_khach_hang, dh.ma_don_hang,
                mh.ma_hang, dh.bo_phan_bh, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in, pin.so_luong_don_hang
    ), dai_dien AS (
      SELECT lenh_id, (array_agg(phan_in_id ORDER BY ma_phan))[1] AS phan_in_id FROM pin GROUP BY lenh_id
    ), da_pin AS (
      ${DA_PIN}
    ), mo_coi AS (
      SELECT ps.lenh_san_xuat_id AS lenh_id, COALESCE(SUM(t.so_luong),0)::int AS sl,
             COALESCE(SUM(t.sl_kcs_huy),0)::int AS sl_huy
        FROM phieu_san_xuat ps
        JOIN tem t ON t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY' ${DK_MO_COI}
       WHERE ps.lenh_san_xuat_id = ANY($1::uuid[])
       GROUP BY ps.lenh_san_xuat_id
    )
    SELECT p.*, (p.phan_in_id = dd.phan_in_id) AS la_dai_dien,
           (COALESCE(dp.sl, 0)
          + CASE WHEN p.phan_in_id = dd.phan_in_id THEN COALESCE(mc.sl, 0) ELSE 0 END)::int AS da_chuyen_phan,
           (COALESCE(dp.sl_huy, 0)
          + CASE WHEN p.phan_in_id = dd.phan_in_id THEN COALESCE(mc.sl_huy, 0) ELSE 0 END)::int AS da_huy_phan
      FROM pin p
      JOIN dai_dien dd ON dd.lenh_id = p.lenh_id
      LEFT JOIN da_pin dp ON dp.lenh_id = p.lenh_id AND dp.phan_in_id = p.phan_in_id
      LEFT JOIN mo_coi mc ON mc.lenh_id = p.lenh_id
     ORDER BY p.lenh_id, p.ma_phan`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [lenhIds]);
  return rows.map((r) => ({
    ...r,
    da_chuyen_phan: Number(r.da_chuyen_phan) || 0,
    da_huy_phan: Number(r.da_huy_phan) || 0,
    con_lai_phan: Math.max(0, (Number(r.sl_release_phan) || 0) - (Number(r.da_chuyen_phan) || 0)),
  }));
}

// Lệnh gia công (để chuyển OQC): SL + đợt vải junction + SL đã chuyển/còn lại.
async function getGiaCongLenh(lenhId) {
  const { rows } = await query(
    `SELECT ls.id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.chuyen_id, ls.so_luong_release,
            ${GIA_CONG_DA_CHUYEN} AS da_chuyen,
            ARRAY(SELECT lsd.dot_vai_ve_id FROM lenh_sx_dot_vai lsd WHERE lsd.lenh_san_xuat_id = ls.id) AS dot_vai_ids
     FROM lenh_san_xuat ls WHERE ls.id = $1`,
    [lenhId]
  );
  return rows[0] || null;
}

// Ghi audit "Kế hoạch đã trả hàng lại cho nhà gia công" (người + giờ) — mốc để truy ai trả, lúc nào.
async function logGiaCongTraLai(lenhId, payload, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, 'GIA_CONG_TRA_LAI', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`.replace(/\s+/g, ' '),
    [String(lenhId), JSON.stringify(payload || {}), actorId]
  );
}

// ----- HỦY TEM GIA CÔNG (tab "Hủy lệnh xác nhận") -----
// Hàng gia công về nhiều lần; lỡ bấm "Chuyển OQC" sai SL thì hủy tem đó ⇒ SL quay lại phần CHƯA chuyển
// của lệnh, lệnh hiện lại ở màn Gia công để nhận tiếp. KHÔNG cộng thêm vào `so_luong_release`.
// Chỉ hủy được tem CHƯA OQC và CHƯA giao (sổ cái còn nguyên).
async function listGiaCongTemCancelable({ search = '', offset = 0, limit = 50 }) {
  const FROM = `
    FROM tem t
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id AND lc.ma_loai = 'GIA_CONG'
    LEFT JOIN nguoi_dung nd ON nd.id = t.created_by
    ${PHAN_INFO_LATERAL}
    WHERE t.trang_thai <> 'HUY' AND t.sl_oqc_dat = 0 AND t.sl_da_giao = 0
      AND ($1 = '' OR t.ma_tem ~* $1 OR ls.ma_lenh_san_xuat ~* $1
           OR ${lenhPhanInMatch('ls.id', '$1')})`;
  const dataSql = `
    SELECT t.id AS tem_id, t.ma_tem, t.so_luong, t.created_date AS tg_chuyen,
           ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.trang_thai AS lenh_trang_thai, ls.so_luong_release,
           ${GIA_CONG_DA_CHUYEN} AS da_chuyen,
           cs.ma_chuyen, cs.ten_chuyen, nd.ho_ten AS nguoi_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan,
           info.mau_vai, info.kich_vai, info.kich_phim, info.tinh_chat_in, info.han_giao_hang
    ${FROM}
    ORDER BY t.created_date DESC
    LIMIT $2 OFFSET $3`;
  const countSql = `SELECT count(*)::int AS total ${FROM}`;
  const [data, count] = await Promise.all([
    query(dataSql.replace(/\s+/g, ' '), [mauTim(search), limit, offset]),
    query(countSql.replace(/\s+/g, ' '), [mauTim(search)]),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

// 1 tem gia công + bối cảnh lệnh (để guard trước khi hủy).
async function getGiaCongTem(temId) {
  const { rows } = await query(
    `SELECT t.id AS tem_id, t.ma_tem, t.so_luong, t.trang_thai, t.sl_oqc_dat, t.sl_da_giao,
            ps.id AS phieu_id, ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.trang_thai AS lenh_trang_thai,
            ls.so_luong_release, lc.ma_loai AS ma_loai_chuyen,
            ARRAY(SELECT lsd.dot_vai_ve_id FROM lenh_sx_dot_vai lsd WHERE lsd.lenh_san_xuat_id = ls.id) AS dot_vai_ids
     FROM tem t
     JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
     LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
     WHERE t.id = $1`.replace(/\s+/g, ' '),
    [temId]
  );
  return rows[0] || null;
}

// Hủy 1 tem gia công trong transaction.
// ⚠⚠ PHẢI xóa cả `sl_kcs_dat` chứ không chỉ đặt trang_thai='HUY': danh sách OQC lọc theo SỔ CÁI
// (`con_oqc = (sl_kcs_dat + sl_sua_dat) - sl_oqc_dat > 0`) và **KHÔNG lọc tem HUY** (`TEM_CTX`),
// nên tem gia công bị hủy mà còn `sl_kcs_dat` sẽ vẫn nằm chình ình ở màn OQC.
async function cancelGiaCongTemTx(client, { temId, phieuId, lenhId, lenhTrangThai }, actorId) {
  await client.query(
    `UPDATE tem SET trang_thai='HUY', sl_kcs_dat=0, updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
    [temId, actorId]
  );
  // Hủy mềm phiên đang phơi — không có quyền DELETE `tem_xe_phoi` (19/11/2026, xem `cancelPhieuTemByLenhTx`).
  await client.query(
    `UPDATE tem_xe_phoi SET trang_thai = 'HUY', updated_by = $2, updated_date = CURRENT_TIMESTAMP
      WHERE tem_id = $1 AND trang_thai = 'DANG_PHOI'`.replace(/\s+/g, ' '), [temId, actorId]);
  // Mỗi lần nhận hàng = 1 phiếu + 1 tem ⇒ phiếu không còn tem sống thì hủy luôn cho khỏi phiếu rỗng.
  await client.query(
    `UPDATE phieu_san_xuat SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP
      WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM tem t WHERE t.phieu_san_xuat_id=$1 AND t.trang_thai <> 'HUY')`,
    [phieuId, actorId]
  );
  // Lệnh đã HOÀN TẤT (đã chuyển đủ) → trả về GIA_CONG để hiện lại ở màn Gia công mà nhận tiếp.
  if (lenhTrangThai === 'HOAN_TAT') {
    await client.query(
      `UPDATE lenh_san_xuat SET trang_thai='GIA_CONG', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
      [lenhId, actorId]
    );
  }
}

// ----- KẾ HOẠCH TẠM (mig 058): lập kế hoạch sớm cho đợt vải CHƯA QC -----
// `thoInKh` (mig 111): thợ in kế hoạch — chỉ ghi khi bên gọi truyền khóa (lập lại từ Release 1 không chọn thợ
//   ⇒ null = kế hoạch mới không có thợ, ghi đè đúng). Chép sang lệnh khi xác nhận kế hoạch tạm.
// `giaiDoan` (mig 128): 'IN' (mặc định) | 'EP_UI' — kế hoạch tạm của PHẦN ÉP ỦI. Chưa chạy mig ⇒ phần ép không lưu được
//   (409 EP_CHUA_READY — bên gọi nên kiểm `khtCoCotGd()` trước). Audit mang `giai_doan` cho dòng ép (id_ban_ghi vẫn = đợt).
// `dinhMuc` (mig 129): định mức kế hoạch SP / giờ — như thợ in: chỉ ghi khi bên gọi truyền khóa + đã có cột.
async function upsertKeHoachTam({ dotVaiId, phanInId, chuyenId, ngayKeHoach, tgBdKh, tgKtKh, soLuong, thoInKh, giaiDoan, dinhMuc }, actorId) {
  const gd = chuanGd(giaiDoan);
  const coGd = await khtCoCotGd();
  if (gd === GD_EP && !coGd) {
    throw new AppError('Phần ép ủi chỉ lập kế hoạch được khi đợt vải đã Ready (chưa chạy migration 128 — kế hoạch tạm theo công đoạn)',
      { status: 409, errorCode: 'EP_CHUA_READY' });
  }
  const themTho = thoInKh !== undefined && (await coCotThoInKh());
  const cot = ['dot_vai_ve_id', 'phan_in_id', 'chuyen_id', 'ngay_ke_hoach', 'tg_bd_kh', 'tg_kt_kh', 'so_luong', 'trang_thai', 'created_by'];
  const gt = ['$1', '$2', '$3', '$4', '$5', KT_QUA_DEM('$5', '$6'), '$7', "'CHO'", '$8'];
  const thamSo = [dotVaiId, phanInId, chuyenId || null, ngayKeHoach || null, tgBdKh || null, tgKtKh || null, soLuong || null, actorId];
  if (themTho) { thamSo.push(thoInKh || null); cot.push('tho_in_kh'); gt.push(`$${thamSo.length}`); }
  if (coGd) { thamSo.push(gd); cot.push('giai_doan'); gt.push(`$${thamSo.length}`); }
  const themDm = dinhMuc !== undefined && (await coCotDinhMuc());
  if (themDm) { thamSo.push(dinhMuc || null); cot.push('dinh_muc_gio'); gt.push(`$${thamSo.length}`); }
  await query(
    `INSERT INTO ke_hoach_tam (${cot.join(', ')}) VALUES (${gt.join(', ')})
     ON CONFLICT (dot_vai_ve_id${coGd ? ', giai_doan' : ''}) DO UPDATE SET chuyen_id=EXCLUDED.chuyen_id, ngay_ke_hoach=EXCLUDED.ngay_ke_hoach,
       tg_bd_kh=EXCLUDED.tg_bd_kh, tg_kt_kh=EXCLUDED.tg_kt_kh, so_luong=EXCLUDED.so_luong, trang_thai='CHO',
       ${themTho ? 'tho_in_kh=EXCLUDED.tho_in_kh,' : ''} ${themDm ? 'dinh_muc_gio=EXCLUDED.dinh_muc_gio,' : ''} updated_by=EXCLUDED.created_by, updated_date=now()`.replace(/\s+/g, ' '),
    thamSo
  );
  await logKeHoachTam('LUU_KE_HOACH_TAM', dotVaiId, {
    chuyen_id: chuyenId || null, ngay_ke_hoach: ngayKeHoach || null, so_luong: soLuong || null,
    ...(themTho && thoInKh ? { tho_in: thoInKh } : {}), ...(gd === GD_EP ? { giai_doan: GD_EP } : {}),
    ...(themDm && dinhMuc ? { dinh_muc_gio: dinhMuc } : {}),
  }, actorId);
}

// ─── LỊCH SỬ KẾ HOẠCH TẠM ────────────────────────────────────────────────────
// Dòng `ke_hoach_tam` bị XÓA khi xác nhận Release 1 / xóa tay ⇒ không còn dấu vết.
// Vì vậy mọi thao tác ghi 1 dòng audit_log (id_ban_ghi = dot_vai_ve_id) để tra lại được AI lập kế hoạch, LÚC NÀO.
// Tên khách/mã hàng/chuyền KHÔNG lưu trong payload — join lại lúc đọc để luôn khớp dữ liệu hiện tại.
const KHT_TABLE = 'ke_hoach_tam';
async function logKeHoachTam(hanhDong, dotVaiId, payload, actorId) {
  try {
    await query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
       VALUES ($1,$2,$3,$4::jsonb,$5,now(),$5)`,
      [KHT_TABLE, String(dotVaiId), hanhDong, JSON.stringify(payload || {}), actorId || null]
    );
  } catch (e) { console.error(`[ke-hoach-tam] ✗ ghi lịch sử lỗi: ${e.message}`); }
}

// Nguồn dùng chung cho Lịch sử + Đã hoàn thành của Kế hoạch tạm (lọc theo ngày giờ VN).
// `ls` (01/11/2026): { date } như cũ, hoặc { tim } ⇒ mọi ngày, khớp code phần / mã TDTHĐH / mã lệnh (sidebar Lịch sử).
const khtHistoryFrom = (ls = { date: true }) => `
  FROM audit_log a
  LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
  LEFT JOIN dot_vai_ve dv ON dv.id::text = a.id_ban_ghi
  LEFT JOIN phan_in pin ON pin.id = dv.phan_in_id
  LEFT JOIN ma_hang mh ON mh.id = pin.ma_hang_id
  LEFT JOIN don_hang dh ON dh.id = mh.don_hang_id
  LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
  LEFT JOIN chuyen_san_xuat cs ON cs.id::text = (a.gia_tri_moi->>'chuyen_id')
  WHERE a.ten_bang = 'ke_hoach_tam'
    AND ${LS.ngayHoacTim(ls, 'a.thoi_gian', '$1', "pin.ma_phan ~* $1 OR pin.barcode ~* $1 OR (a.gia_tri_moi->>'ma_lenh') ~* $1")}`;
const KHT_HISTORY_FROM = khtHistoryFrom();

async function keHoachTamHistoryByDate(lsIn) {
  const ls = LS.chuan(lsIn);
  const sql = `
    SELECT a.thoi_gian AS tg, nd.ho_ten AS nguoi, a.hanh_dong,
           pin.ma_phan, pin.mau_vai, dv.ma_dot_vai, cs.ten_chuyen,
           (a.gia_tri_moi->>'so_luong') AS so_luong,
           (a.gia_tri_moi->>'ngay_ke_hoach') AS ngay_ke_hoach,
           (a.gia_tri_moi->>'ma_lenh') AS ma_lenh,
           (a.gia_tri_moi->>'gio_bd') AS gio_bd, (a.gia_tri_moi->>'gio_kt') AS gio_kt,
           (a.gia_tri_moi->>'tho_in') AS tho_in, (a.gia_tri_moi->>'ly_do') AS ly_do,
           COALESCE(a.gia_tri_moi->>'giai_doan', '${GD_IN}') AS giai_doan
    ${khtHistoryFrom(ls)}
    ORDER BY a.thoi_gian DESC${LS.gioiHan(ls)}`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [LS.giaTri(ls)]);
  return rows;
}

// "Đã hoàn thành" = kế hoạch tạm đã XÁC NHẬN Release 1 trong ngày (đã ra lệnh sản xuất thật).
async function keHoachTamDoneByDate(date) {
  const sql = `
    SELECT a.thoi_gian AS tg, nd.ho_ten AS nguoi,
           COALESCE(a.gia_tri_moi->>'ma_lenh', dv.ma_dot_vai) AS ma,
           (a.gia_tri_moi->>'so_luong')::int AS so_luong,
           pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in,
           mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang, dv.han_giao_hang, cs.ten_chuyen,
           COALESCE(a.gia_tri_moi->>'giai_doan', '${GD_IN}') AS giai_doan, pin.luong_sx
    ${KHT_HISTORY_FROM} AND a.hanh_dong = 'XAC_NHAN_KE_HOACH_TAM'
    ORDER BY a.thoi_gian DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [date]);
  return rows;
}

// ─── THEO DÕI KẾ HOẠCH TẠM (21/08/2026) ─────────────────────────────────────
// "Danh sách kế hoạch tạm" — giống *Danh sách release* nhưng cho màn Kế hoạch tạm: liệt kê MỌI đợt
// vải TỪNG đi qua kế hoạch tạm, đánh dấu cái nào **đã Release 1 thật sự**, cái nào **chưa release vì
// chưa Ready**. Trả lời câu "tôi lập kế hoạch N đợt, giờ bao nhiêu đã thực sự chạy".
//
// ⚠⚠⚠ KHÔNG THỂ LẤY TỪ BẢNG `ke_hoach_tam`: dòng ở đó BỊ XÓA ngay khi xác nhận Release 1 ⇒ đo prod
//   21/08 thấy 126 dòng và **0 dòng nào đã release**. Nguồn "từng đi qua" duy nhất là
//   `audit_log` (`ten_bang='ke_hoach_tam'`, `id_ban_ghi` = **dot_vai_ve_id** kiểu VARCHAR ⇒ so `dv.id::text`).
// ⚠⚠ MỐC VÀO DÙNG `LUU_KE_HOACH_TAM` — hành động này ghi TRONG `repo.upsertKeHoachTam` nên LUÔN có.
//   ĐỪNG suy "còn ở màn hay không" từ audit: có 2 đường xóa KHÔNG ghi audit (`releaseSet` và nhánh
//   `da_don` của `confirmKeHoachTam`) ⇒ TÌNH TRẠNG phải hỏi CHÍNH bảng `ke_hoach_tam` + bảng lệnh.
// ⚠ Đo prod: 866 đã release · 125 chưa Ready · 1 đã Ready chưa bấm · 0 bỏ kế hoạch.
const KHT_TD_TINH_TRANG = `CASE
  WHEN live.con AND qc.done THEN 'SAN_SANG'
  WHEN live.con THEN 'CHO_READY'
  WHEN lsx.co THEN 'DA_RELEASE'
  ELSE 'DA_XOA' END`;

// 2 CHẾ ĐỘ NGÀY (bám *Danh sách release*, 21/08/2026):
//   NGAY_KE_HOACH = ngày hàng dự kiến LÊN CHUYỀN · NGAY_LAP = ngày BẤM lưu kế hoạch tạm ("release tạm").
// ⚠ 2 mốc này lệch nhau rất xa (kế hoạch tạm vốn để lập SỚM) ⇒ đừng gộp làm một như bên Release 1.
const KHT_TD_LOAI_NGAY = ['NGAY_KE_HOACH', 'NGAY_LAP'];

async function keHoachTamTheoDoi({ search = '', tuNgay = '', denNgay = '', loaiNgay = 'NGAY_KE_HOACH', limit = 2000 }) {
  const dkPain = await dkTrang('KH_TAM', 'pin', 'pin.id', { gd: 'k.gd' });
  const SEARCH = `($1 = '' OR pin.ma_phan ~* $1 OR kh.ten_khach_hang ~* $1 OR mh.ma_hang ~* $1
                  OR pin.mau_vai ~* $1 OR dv.ma_dot_vai ~* $1 OR dh.ma_don_hang ~* $1 OR cs.ten_chuyen ~* $1)`;
  // Ngày lọc = NGÀY KH SẢN XUẤT: dòng còn sống lấy từ bảng, dòng đã release lấy từ payload audit
  // (payload chỉ lưu chuyen_id/ngay_ke_hoach/so_luong/ma_lenh), cuối cùng lùi về ngày của LỆNH.
  const NGAY_KH = `COALESCE(kht.ngay_ke_hoach, (k.pl->>'ngay_ke_hoach')::date, lsx.ngay_ke_hoach)`;
  // ⚠⚠ Cột LỌC do `loaiNgay` quyết định — whitelist ở `KHT_TD_LOAI_NGAY`, giá trị lạ lùi về
  //   NGAY_KE_HOACH (KHÔNG nội suy chuỗi client vào SQL).
  // ⚠ `lap_dau` là timestamptz ⇒ phải quy về ngày GIỜ VN trước khi so, nếu không mốc trước 07:00
  //   sáng bị lùi 1 ngày (bẫy múi giờ §6).
  const loai = KHT_TD_LOAI_NGAY.includes(loaiNgay) ? loaiNgay : 'NGAY_KE_HOACH';
  const COT_NGAY = loai === 'NGAY_LAP'
    ? `((k.lap_dau AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)`
    : NGAY_KH;
  // Mig 128: 1 đợt có thể có kế hoạch tạm cho TỪNG công đoạn (payload audit dòng ép mang `giai_doan`) ⇒ gom theo
  //   (đợt × công đoạn); bảng sống + lệnh đã release cũng so đúng công đoạn.
  const sql = `WITH k AS (
      SELECT a.id_ban_ghi AS dv_text, COALESCE(a.gia_tri_moi->>'giai_doan', '${GD_IN}') AS gd,
             min(a.thoi_gian) FILTER (WHERE a.hanh_dong = 'LUU_KE_HOACH_TAM') AS lap_dau,
             max(a.thoi_gian) FILTER (WHERE a.hanh_dong = 'XAC_NHAN_KE_HOACH_TAM') AS moc_xac_nhan,
             (array_agg(a.gia_tri_moi ORDER BY a.thoi_gian DESC))[1] AS pl,
             (array_agg(a.nguoi_thuc_hien_id ORDER BY a.thoi_gian))[1] AS nguoi_lap_id
        FROM audit_log a WHERE a.ten_bang = 'ke_hoach_tam' GROUP BY 1, 2
       HAVING min(a.thoi_gian) FILTER (WHERE a.hanh_dong = 'LUU_KE_HOACH_TAM') IS NOT NULL)
    SELECT dv.id AS dot_vai_ve_id, k.gd AS giai_doan, pin.luong_sx, dv.ma_dot_vai, dv.barcode, dv.so_luong_vai_ve, dv.han_giao_hang,
           dv.nha_gia_cong, ldv.ten_loai AS loai_dot_vai,
           pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim,
           pin.tinh_chat_in, pin.so_luong_don_hang,
           mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
           ${hsktCols('pin.id', 'k.gd')},
           ${KHT_TD_TINH_TRANG} AS tinh_trang,
           k.lap_dau AS tg_lap_ke_hoach, k.moc_xac_nhan AS tg_xac_nhan,
           nd.ho_ten AS nguoi_lap,
           COALESCE(kht.so_luong, (k.pl->>'so_luong')::int) AS so_luong_ke_hoach,
           COALESCE(cs.ten_chuyen, csx.ten_chuyen) AS ten_chuyen,
           ${NGAY_KH} AS ngay_ke_hoach,
           lsx.ma_lenh_san_xuat, lsx.so_luong_release, lsx.tg_release
      FROM k
      JOIN dot_vai_ve dv ON dv.id::text = k.dv_text AND dv.trang_thai <> 'DA_HUY'
      JOIN phan_in pin ON pin.id = dv.phan_in_id AND pin.dang_hoat_dong
      JOIN ma_hang mh ON mh.id = pin.ma_hang_id
      JOIN don_hang dh ON dh.id = mh.don_hang_id
      JOIN khach_hang kh ON kh.id = dh.khach_hang_id
      LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
      LEFT JOIN nguoi_dung nd ON nd.id = k.nguoi_lap_id
      LEFT JOIN ke_hoach_tam kht ON kht.dot_vai_ve_id = dv.id AND kht.trang_thai = 'CHO' AND ${khtLaGdSql('kht', 'k.gd')}
      LEFT JOIN chuyen_san_xuat cs ON cs.id = kht.chuyen_id
      LEFT JOIN chuyen_san_xuat csx ON csx.id = (k.pl->>'chuyen_id')::uuid
      LEFT JOIN LATERAL (SELECT ls.ma_lenh_san_xuat, ls.so_luong_release, ls.created_date AS tg_release,
                                ls.ngay_ke_hoach, true AS co
                           FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id
                          WHERE l.dot_vai_ve_id = dv.id AND ls.trang_thai <> 'HUY' AND ${gdSql('ls')} = k.gd
                          ORDER BY ls.created_date DESC LIMIT 1) lsx ON true
      CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM ke_hoach_tam t
                            WHERE t.dot_vai_ve_id = dv.id AND t.trang_thai = 'CHO' AND ${khtLaGdSql('t', 'k.gd')}) AS con) live
      CROSS JOIN LATERAL (SELECT ${qcDotGdSql('dv', 'pin.id', 'k.gd', maQcGdSql('pin', 'k.gd'), true)} AS done) qc
     WHERE ${dkPain} AND ${SEARCH}
       AND ($2 = '' OR ${COT_NGAY} >= $2::date)
       AND ($3 = '' OR ${COT_NGAY} <= $3::date)
     ORDER BY ${COT_NGAY} NULLS LAST, kh.ten_khach_hang, pin.ma_phan
     LIMIT $4`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [mauTim(search), tuNgay || '', denNgay || '', limit]);
  return rows;
}

// `locPain` = false ⇒ bỏ cấu hình *Hiển thị theo PA in* (tab "Hủy kế hoạch tạm" ở *Hủy lệnh xác nhận* — trang
//   đó cố ý không lọc, §5.7, để không có dòng nào bị ẩn khỏi chỗ hủy).
async function listKeHoachTamRows({ search = '', offset = 0, limit = 200, locPain = true }) {
  const dkPain = locPain ? await dkTrang('KH_TAM', 'pin', 'pin.id', { gd: khtGdSql('kt') }) : 'TRUE';
  const SEARCH = `($1 = '' OR pin.ma_phan ~* $1 OR kh.ten_khach_hang ~* $1
                  OR mh.ma_hang ~* $1 OR pin.mau_vai ~* $1 OR dv.ma_dot_vai ~* $1)`;
  const FROM = `
    FROM ke_hoach_tam kt
    JOIN dot_vai_ve dv ON dv.id = kt.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = kt.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = kt.chuyen_id
    LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
    LEFT JOIN nguoi_dung ndl ON ndl.id = COALESCE(kt.updated_by, kt.created_by)
    WHERE kt.trang_thai = 'CHO' AND pin.dang_hoat_dong AND dv.trang_thai <> 'DA_HUY'
      AND ${dkPain} AND ${SEARCH}`;
  const colTho = (await coCotThoInKh()) ? 'kt.tho_in_kh' : 'NULL::text AS tho_in_kh';
  const colDm = await cotDinhMucSql('kt');
  const dataSql = `
    SELECT kt.id, kt.dot_vai_ve_id, kt.phan_in_id, kt.chuyen_id, kt.ngay_ke_hoach, kt.tg_bd_kh, kt.tg_kt_kh, kt.so_luong,
           ${khtGdSql('kt')} AS giai_doan, pin.luong_sx, pin.ep_truoc,
           COALESCE(kt.updated_date, kt.created_date) AS tg_lap, ndl.ho_ten AS nguoi_lap,
           ${colTho}, ${colDm}, dv.ma_dot_vai, dv.han_giao_hang, dv.so_luong_vai_ve, dv.ngay_vai_ve, cs.ten_chuyen, ldv.ten_loai AS loai_dot_vai,
           pin.so_luong_don_hang,
           pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in, dv.barcode, pin.barcode AS barcode_phan_in, dv.nha_gia_cong,
           mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
           ${hsktCols('pin.id', khtGdSql('kt'))},
           (SELECT gs.ma_set FROM gom_set_dot_vai gsd JOIN gom_set gs ON gs.id = gsd.gom_set_id
             WHERE gsd.dot_vai_ve_id = dv.id AND gs.trang_thai = 'MO' LIMIT 1) AS ma_set,
           ${qcDotGdSql('dv', 'pin.id', khtGdSql('kt'), maQcGdSql('pin', khtGdSql('kt')), true)} AS qc_done
    ${FROM}
    ORDER BY kt.ngay_ke_hoach NULLS LAST, kt.created_date, ${khtGdSql('kt')}
    LIMIT $2 OFFSET $3`;
  const countSql = `SELECT count(*)::int AS total ${FROM}`;
  const [data, count] = await Promise.all([
    query(dataSql.replace(/\s+/g, ' '), [mauTim(search), limit, offset]),
    query(countSql.replace(/\s+/g, ' '), [mauTim(search)]),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

// Gom set ĐANG MỞ chứa đợt vải này (nếu có) + đã đủ QC chưa. Dùng để: (1) hiện badge "thuộc set" ở
// màn Kế hoạch tạm; (2) khi xác nhận Release 1 thì release CẢ SET thành 1 lệnh chung thay vì tách lẻ.
async function getOpenSetOfDotVai(dotVaiId) {
  const { rows } = await query(
    `SELECT gs.id, gs.ma_set,
            (SELECT count(*) FROM gom_set_dot_vai d WHERE d.gom_set_id = gs.id)::int AS so_dot_vai,
            (SELECT count(*) FROM gom_set_dot_vai d JOIN dot_vai_ve dv2 ON dv2.id = d.dot_vai_ve_id
               JOIN phan_in p2 ON p2.id = dv2.phan_in_id
              WHERE d.gom_set_id = gs.id AND NOT ${qcDotSql('dv2', 'p2.id')})::int AS so_chua_ready
       FROM gom_set_dot_vai gsd JOIN gom_set gs ON gs.id = gsd.gom_set_id
      WHERE gsd.dot_vai_ve_id = $1 AND gs.trang_thai = 'MO' LIMIT 1`.replace(/\s+/g, ' '),
    [dotVaiId]
  );
  return rows[0] || null;
}

async function getKeHoachTam(id) {
  const colTho = (await coCotThoInKh()) ? 'kt.tho_in_kh' : 'NULL::text AS tho_in_kh';
  const colDm = await cotDinhMucSql('kt');
  const { rows } = await query(
    `SELECT kt.id, kt.dot_vai_ve_id, kt.phan_in_id, kt.chuyen_id, kt.ngay_ke_hoach, kt.tg_bd_kh, kt.tg_kt_kh, kt.so_luong,
            ${colTho}, ${colDm}, ${khtGdSql('kt')} AS giai_doan,
            EXISTS (SELECT 1 FROM dot_vai_ve zdv JOIN phan_in zpk ON zpk.id = kt.phan_in_id WHERE zdv.id = kt.dot_vai_ve_id
                      AND ${qcDotGdSql('zdv', 'kt.phan_in_id', khtGdSql('kt'), maQcGdSql('zpk', khtGdSql('kt')), true)}) AS qc_done
     FROM ke_hoach_tam kt WHERE kt.id = $1`.replace(/\s+/g, ' '),
    [id]
  );
  return rows[0] || null;
}

// Cập nhật bản kế hoạch tạm (chuyền / SL release / ngày kế hoạch + giờ BĐ/KT + thợ in — 19/10/2026, như panel
//   Release 1). `tgBdKh`/`tgKtKh`/`thoInKh` = undefined ⇒ GIỮ giá trị cũ (bên gọi cũ không gửi); null ⇒ xóa.
//   Giờ KT đi qua `KT_QUA_DEM` như mọi câu ghi `tg_kt_kh`. Thợ in chỉ ghi khi đã có cột (mig 111).
async function updateKeHoachTam(id, { chuyenId, ngayKeHoach, soLuong, tgBdKh, tgKtKh, thoInKh, dinhMuc }, actorId) {
  const params = [id, chuyenId || null, ngayKeHoach || null, soLuong != null ? soLuong : null, actorId];
  const set = ['chuyen_id = $2', 'ngay_ke_hoach = $3', 'so_luong = $4'];
  if (tgBdKh !== undefined || tgKtKh !== undefined) {
    params.push(tgBdKh || null, tgKtKh || null);
    const bd = `$${params.length - 1}`; const kt = `$${params.length}`;
    set.push(`tg_bd_kh = ${bd}::timestamptz`, `tg_kt_kh = ${KT_QUA_DEM(bd, kt)}`);
  }
  if (thoInKh !== undefined && (await coCotThoInKh())) {
    params.push(thoInKh || null);
    set.push(`tho_in_kh = $${params.length}`);
  }
  if (dinhMuc !== undefined && (await coCotDinhMuc())) {
    params.push(dinhMuc || null);
    set.push(`dinh_muc_gio = $${params.length}`);
  }
  const { rows } = await query(
    `UPDATE ke_hoach_tam
        SET ${set.join(', ')}, updated_by = $5, updated_date = now()
      WHERE id = $1 AND trang_thai = 'CHO'
      RETURNING id`.replace(/\s+/g, ' '),
    params
  );
  return rows[0] || null;
}

async function deleteKeHoachTam(id) {
  await query('DELETE FROM ke_hoach_tam WHERE id = $1', [id]);
}
// Chỉ dọn kế hoạch tạm của CÔNG ĐOẠN `gd` (mặc định phần in — bên gọi duy nhất là `releaseSet`, gom set chỉ có phần in).
async function deleteKeHoachTamByDotVai(dotVaiIds, gd = GD_IN) {
  if (!dotVaiIds || dotVaiIds.length === 0) return;
  await query(`DELETE FROM ke_hoach_tam kht WHERE kht.dot_vai_ve_id = ANY($1::uuid[]) AND ${khtLaGdSql('kht', '$2')}`,
    [dotVaiIds, chuanGd(gd)]);
}

// Lệnh (≠HUY) mới nhất của 1 đợt vải — để báo lỗi RÕ khi dòng kế hoạch tạm còn sót lại sau khi đợt
// đã được release ở đường khác (điển hình: release theo gom set).
async function lenhMoiNhatCuaDotVai(dotVaiId, gd = GD_IN) {
  const { rows } = await query(
    `SELECT ls.ma_lenh_san_xuat, ls.trang_thai FROM lenh_sx_dot_vai lsd
       JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
      WHERE lsd.dot_vai_ve_id = $1 AND ls.trang_thai <> 'HUY' AND ${gdSql('ls')} = $2
      ORDER BY ls.created_date DESC LIMIT 1`.replace(/\s+/g, ' '),
    [dotVaiId, chuanGd(gd)]
  );
  return rows[0] || null;
}

// ----- HỦY LỆNH / HOÀN TÁC RELEASE (lệnh RELEASE_1/RELEASE_2/GIA_CONG chưa bắt đầu sản xuất) -----
// GIA_CONG = lệnh trên chuyền loại "Gia công" đang đậu ở màn Kế hoạch > Gia công (chưa "Chuyển OQC" nên
// CHƯA có phiếu/tem) ⇒ hủy được y như Release 1/2. Thiếu mã này thì Release 1 lỡ chọn chuyền gia công
// sẽ KHÔNG hiện ở tab "Hủy lệnh sản xuất" (lỗi đã báo).
// Tem của lệnh ĐÃ ĐI TIẾP (có bất kỳ số nào trong sổ cái KCS/Sửa/OQC/Giao) ⇒ KHÔNG được hủy lệnh,
// vì hủy sẽ làm hỏng sổ cái số lượng (§11.4). Tem gia công seed sẵn `sl_kcs_dat` nên cũng rơi vào đây —
// muốn bỏ thì dùng tab "Hủy tem gia công".
const LENH_TEM_DA_XU_LY = `EXISTS (SELECT 1 FROM phieu_san_xuat ps2 JOIN tem t2 ON t2.phieu_san_xuat_id = ps2.id
  WHERE ps2.lenh_san_xuat_id = ls.id AND t2.trang_thai <> 'HUY'
    AND (t2.sl_kcs_dat + t2.sl_kcs_sua + t2.sl_kcs_huy + t2.sl_sua_dat + t2.sl_sua_huy
         + t2.sl_oqc_dat + t2.sl_da_giao) > 0)`;

// "Lệnh đã vào sản xuất" ở tab Hủy lệnh = còn phiếu CHƯA HỦY hoặc còn tem sống (19/11/2026). Phiếu HUY (Hủy xác nhận
//   chạy — chỉ khi chưa in tem · gộp lệnh — tem đã chuyển đi · hủy tùy chọn — tem hủy kèm) không giữ tem sống ⇒ lệnh
//   về Chờ chạy hủy như lệnh chưa chạy. Trước đây đếm cả phiếu HUY ⇒ lệnh đã hủy chạy chỉ còn đường Hủy tùy chọn.
const LENH_DA_CHAY_SQL = `(EXISTS (SELECT 1 FROM phieu_san_xuat psx WHERE psx.lenh_san_xuat_id = ls.id AND psx.trang_thai <> 'HUY')
  OR EXISTS (SELECT 1 FROM phieu_san_xuat psy JOIN tem ty ON ty.phieu_san_xuat_id = psy.id
              WHERE psy.lenh_san_xuat_id = ls.id AND ty.trang_thai <> 'HUY'))`;

// `moRong` = chế độ HỦY TÙY CHỌN (quyền `LENH_CANCEL_ANY`): bỏ giới hạn trạng thái + bỏ điều kiện
// "chưa có phiếu SX" ⇒ liệt kê MỌI lệnh chưa hủy, kể cả đang sản xuất / đã hoàn tất.
// `co_gop` = lệnh từng nhận lệnh khác gộp vào (audit `GOP_LENH_SX`) ⇒ modal tải các kế hoạch đang chạy chung để tách riêng.
async function listCancelableLenh({ search = '', offset = 0, limit = 50, moRong = false }) {
  const dieuKien = moRong
    ? `ls.trang_thai <> 'HUY'`
    : `ls.trang_thai IN ('RELEASE_1','RELEASE_2','GIA_CONG') AND NOT ${LENH_DA_CHAY_SQL}`;
  const FROM = `
    FROM lenh_san_xuat ls
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    ${PHAN_INFO_LATERAL}
    WHERE ${dieuKien}
      AND ($1 = '' OR ls.ma_lenh_san_xuat ~* $1 OR ${lenhPhanInMatch('ls.id', '$1')})`;
  // NGÀY XÁC NHẬN (02/10/2026) = lúc lệnh được xác nhận vào ĐÚNG trạng thái đang đứng — thứ sẽ bị hoàn
  // tác khi hủy: HOAN_TAT → Chạy hoàn tất · SAN_XUAT → Xác nhận chạy · RELEASE_2 → duyệt Release 2 (audit
  // `RELEASE_2`; lệnh bỏ Test Run vào thẳng RELEASE_2 thì không có audit ⇒ lùi về lúc tạo lệnh) ·
  // RELEASE_1 đã có test QA đạt → Test Run · còn lại (RELEASE_1 / GIA_CONG / CHO_IN_XONG) → Release 1 (tạo lệnh).
  // ⚠ Tính ở lớp NGOÀI, sau `LIMIT` ⇒ 4 câu con chỉ chạy cho đúng các dòng của trang (chế độ tùy chọn liệt
  //   kê hàng nghìn lệnh); cả 3 bảng đều có index theo lệnh (`idx_kqcp_lenh_sx`, `idx_audit_log_bang`).
  const dataSql = `
    SELECT p.*,
           CASE WHEN p.trang_thai = 'HOAN_TAT' THEN 'CHAY_HOAN_TAT' WHEN p.trang_thai = 'SAN_XUAT' THEN 'XAC_NHAN_CHAY'
                WHEN p.trang_thai = 'RELEASE_2' THEN 'RELEASE_2' WHEN xn.tg_test IS NOT NULL THEN 'TEST_RUN'
                ELSE 'RELEASE_1' END AS xn_buoc,
           CASE WHEN p.trang_thai = 'HOAN_TAT' THEN COALESCE(xn.tg_ht, xn.tg_chay, p.created_date)
                WHEN p.trang_thai = 'SAN_XUAT' THEN COALESCE(xn.tg_chay, p.created_date)
                WHEN p.trang_thai = 'RELEASE_2' THEN COALESCE(xn.tg_r2, xn.tg_test, p.created_date)
                ELSE COALESCE(xn.tg_test, p.created_date) END AS tg_xac_nhan
    FROM (
    SELECT ls.id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.so_luong_release, ls.ngay_ke_hoach, ls.created_date,
           cs.ma_chuyen, cs.ten_chuyen,
           ${LENH_DA_CHAY_SQL} AS co_phieu,
           EXISTS (SELECT 1 FROM audit_log ag WHERE ag.ten_bang = 'lenh_san_xuat' AND ag.id_ban_ghi = ls.id::text
                    AND ag.hanh_dong = 'GOP_LENH_SX') AS co_gop,
           (SELECT count(*) FROM phieu_san_xuat ps4 JOIN tem t4 ON t4.phieu_san_xuat_id = ps4.id
             WHERE ps4.lenh_san_xuat_id = ls.id AND t4.trang_thai <> 'HUY')::int AS so_tem,
           ${LENH_TEM_DA_XU_LY} AS tem_da_xu_ly,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang,
           info.mau_vai, info.kich_vai, info.kich_phim, info.ma_phan,
           info.so_luong_don_hang, info.so_luong_vai_ve,
           EXISTS (SELECT 1 FROM ket_qua_checkpoint k JOIN checkpoint c ON c.id=k.checkpoint_id
                   WHERE k.lenh_san_xuat_id=ls.id AND c.ma_checkpoint IN ('TEST_CNSP','TEST_QA') AND k.trang_thai='DAT') AS co_test,
           (SELECT count(*) FROM lenh_sx_dot_vai lsd WHERE lsd.lenh_san_xuat_id = ls.id)::int AS so_dot_vai,
           (SELECT count(DISTINCT dv2.phan_in_id) FROM lenh_sx_dot_vai lsd2
              JOIN dot_vai_ve dv2 ON dv2.id = lsd2.dot_vai_ve_id
              WHERE lsd2.lenh_san_xuat_id = ls.id)::int AS so_phan_in
    ${FROM}
    ORDER BY ls.created_date DESC
    LIMIT $2 OFFSET $3
    ) p
    LEFT JOIN LATERAL (SELECT
      (SELECT max(k.tg_xac_nhan) FROM ket_qua_checkpoint k JOIN checkpoint c ON c.id = k.checkpoint_id
        WHERE k.lenh_san_xuat_id = p.id AND c.ma_checkpoint = 'TEST_QA' AND k.trang_thai = 'DAT') AS tg_test,
      (SELECT max(a.thoi_gian) FROM audit_log a
        WHERE a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = p.id::text AND a.hanh_dong = 'RELEASE_2') AS tg_r2,
      (SELECT max(ps5.tg_bd) FROM phieu_san_xuat ps5 WHERE ps5.lenh_san_xuat_id = p.id AND ps5.trang_thai <> 'HUY') AS tg_chay,
      (SELECT max(ps6.tg_kt) FROM phieu_san_xuat ps6 WHERE ps6.lenh_san_xuat_id = p.id AND ps6.trang_thai <> 'HUY') AS tg_ht
    ) xn ON true
    ORDER BY p.created_date DESC`;
  const countSql = `SELECT count(*)::int AS total ${FROM}`;
  const [data, count] = await Promise.all([
    query(dataSql, [mauTim(search), limit, offset]),
    query(countSql, [mauTim(search)]),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

async function getLenhForCancel(lenhId) {
  const { rows } = await query(
    `SELECT ls.id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.giai_doan, ls.ngay_ke_hoach,
            ${LENH_DA_CHAY_SQL} AS co_phieu,
            EXISTS (SELECT 1 FROM gom_set gs WHERE gs.lenh_san_xuat_id = ls.id) AS tu_set,
            (SELECT count(*) FROM phieu_san_xuat ps4 JOIN tem t4 ON t4.phieu_san_xuat_id = ps4.id
              WHERE ps4.lenh_san_xuat_id = ls.id AND t4.trang_thai <> 'HUY')::int AS so_tem,
            ${LENH_TEM_DA_XU_LY} AS tem_da_xu_ly
     FROM lenh_san_xuat ls WHERE ls.id = $1`.replace(/\s+/g, ' '),
    [lenhId]
  );
  return rows[0] || null;
}

// HỦY TÙY CHỌN (quyền `LENH_CANCEL_ANY`): lệnh đã có phiếu/tem thì phải dọn tem + phiếu trước khi
// hủy lệnh. CHỈ gọi sau khi đã kiểm `tem_da_xu_ly = false` (tem chưa đi tiếp ⇒ sổ cái toàn 0,
// không cần đảo gì). Gỡ tem khỏi xe phơi để xe không còn giữ tem ma.
// ⚠ 19/11/2026: gỡ xe phơi = HỦY MỀM phiên đang phơi (như Hủy tem, `production.repository`), KHÔNG `DELETE` —
//   `claude_agent_mes` không có quyền DELETE `tem_xe_phoi` ⇒ bản cũ lỗi "permission denied" ở mọi lượt hủy tùy chọn /
//   Lùi về trạm lệnh đã in tem. Phiên `XONG` giữ làm vết.
async function cancelPhieuTemByLenhTx(client, lenhId, actorId) {
  await client.query(
    `UPDATE tem_xe_phoi SET trang_thai = 'HUY', updated_by = $2, updated_date = CURRENT_TIMESTAMP
      WHERE trang_thai = 'DANG_PHOI' AND tem_id IN (
       SELECT t.id FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
       WHERE ps.lenh_san_xuat_id = $1)`.replace(/\s+/g, ' '), [lenhId, actorId]);
  await client.query(
    `UPDATE tem SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP
      WHERE trang_thai <> 'HUY' AND phieu_san_xuat_id IN
        (SELECT id FROM phieu_san_xuat WHERE lenh_san_xuat_id = $1)`.replace(/\s+/g, ' '),
    [lenhId, actorId]);
  await client.query(
    `UPDATE phieu_san_xuat SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP
      WHERE lenh_san_xuat_id = $1 AND trang_thai <> 'HUY'`.replace(/\s+/g, ' '),
    [lenhId, actorId]);
}

// Xóa mềm lệnh: trang_thai → HUY (đợt vải quay lại pool Release 1). Test ket_qua của lệnh cũng HUY.
async function cancelLenhOrder(client, lenhId, actorId) {
  await client.query(
    "UPDATE lenh_san_xuat SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1",
    [lenhId, actorId]
  );
  await client.query(
    `UPDATE ket_qua_checkpoint SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP
     WHERE lenh_san_xuat_id=$1 AND trang_thai='DAT'`,
    [lenhId, actorId]
  );
  // Mở lại set đã release qua lệnh này (nếu có) để có thể gom/release lại.
  await client.query(
    "UPDATE gom_set SET trang_thai='MO', lenh_san_xuat_id=NULL, updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE lenh_san_xuat_id=$1 AND trang_thai='DA_RELEASE'",
    [lenhId, actorId]
  );
  // ⚠⚠ ĐƯỜNG THỨ HAI — BẮT BUỘC từ 15/08/2026 (release LẺ từng phần in trong set).
  // Câu trên chỉ mở lại được set đã đóng bằng `markSetReleased` (1 set ↔ 1 lệnh, cột
  // `lenh_san_xuat_id`). Nay 1 set có thể được release thành NHIỀU lệnh riêng ⇒ set đóng bằng
  // `dongSetDaReleaseHet` với `lenh_san_xuat_id = NULL`, câu trên không bao giờ khớp.
  // Nguyên tắc chung cho CẢ 2 kiểu dữ liệu: hủy lệnh xong mà set lại có member CHƯA release
  // ⇒ set phải mở lại. Không dựa vào `lenh_san_xuat_id` nữa.
  await client.query(
    `UPDATE gom_set gs SET trang_thai='MO', lenh_san_xuat_id=NULL,
            updated_by=$2, updated_date=CURRENT_TIMESTAMP
      WHERE gs.trang_thai='DA_RELEASE'
        AND EXISTS (SELECT 1 FROM gom_set_dot_vai d JOIN lenh_sx_dot_vai l ON l.dot_vai_ve_id = d.dot_vai_ve_id
                     WHERE d.gom_set_id = gs.id AND l.lenh_san_xuat_id = $1)
        AND EXISTS (SELECT 1 FROM gom_set_dot_vai d2 JOIN dot_vai_ve dv2 ON dv2.id = d2.dot_vai_ve_id
                     WHERE d2.gom_set_id = gs.id AND dv2.trang_thai <> 'DA_HUY'
                       AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai l2 JOIN lenh_san_xuat ls2 ON ls2.id = l2.lenh_san_xuat_id
                                        WHERE l2.dot_vai_ve_id = dv2.id AND ls2.trang_thai <> 'HUY'))`
      .replace(/\s+/g, ' '),
    [lenhId, actorId]
  );
}

// ĐÓNG SET KHI MỌI ĐỢT VẢI CỦA NÓ ĐÃ RELEASE (đường release LẺ, 15/08/2026).
// Nhận danh sách đợt vải vừa release → set nào không còn member chưa release thì chuyển 'DA_RELEASE'.
// ⚠ `lenh_san_xuat_id` để NULL: release lẻ sinh NHIỀU lệnh nên cột 1-giá-trị đó không còn ý nghĩa;
//   nhồi đại 1 lệnh vào sẽ làm câu "mở lại set khi hủy lệnh" ở trên chạy sai lệch (chỉ đúng cho
//   đúng cái lệnh được nhồi). Việc mở lại nay do nhánh EXISTS phía trên lo, không cần cột này.
// ⚠ Đợt `DA_HUY` không tính là "chưa release" — đợt đã bỏ thì không được giữ set mở mãi.
async function dongSetDaReleaseHet(dotVaiIds, actorId) {
  const ids = (dotVaiIds || []).filter(Boolean);
  if (!ids.length) return [];
  const { rows } = await query(
    `UPDATE gom_set gs SET trang_thai='DA_RELEASE', updated_by=$2, updated_date=CURRENT_TIMESTAMP
      WHERE gs.trang_thai='MO'
        AND EXISTS (SELECT 1 FROM gom_set_dot_vai d WHERE d.gom_set_id = gs.id AND d.dot_vai_ve_id = ANY($1::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM gom_set_dot_vai d2 JOIN dot_vai_ve dv2 ON dv2.id = d2.dot_vai_ve_id
                         WHERE d2.gom_set_id = gs.id AND dv2.trang_thai <> 'DA_HUY'
                           AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai l2 JOIN lenh_san_xuat ls2 ON ls2.id = l2.lenh_san_xuat_id
                                            WHERE l2.dot_vai_ve_id = dv2.id AND ls2.trang_thai <> 'HUY'))
      RETURNING gs.id, gs.ma_set`.replace(/\s+/g, ' '),
    [ids, actorId || null]
  );
  return rows;
}

// Hủy (xóa mềm) xác nhận QC_XAC_NHAN (READY) của các phần in thuộc đợt vải — khi hoàn tác "về READY".
// `gd` (14/11/2026 — READY theo công đoạn): công đoạn của lệnh bị trả ⇒ chỉ hủy QC của BỘ mà công đoạn đó đọc
//   (`readyCongDoan.maQcGdSql`: công đoạn Ép/Logo ⇒ QC_XAC_NHAN_EP; Ready 1 lần ⇒ QC gốc).
async function cancelReadyQcForDotVai(client, dotVaiIds, actorId, gd = GD_IN) {
  await client.query(
    `UPDATE ket_qua_checkpoint k SET trang_thai='HUY', nguoi_xac_nhan_id=NULL, tg_xac_nhan=NULL,
       updated_by=$2, updated_date=CURRENT_TIMESTAMP
      FROM phan_in pin
     WHERE k.trang_thai='DAT' AND pin.id = k.phan_in_id
       AND k.checkpoint_id IN (SELECT id FROM checkpoint WHERE ma_checkpoint = ${maQcGdSql('pin', `'${chuanGd(gd)}'`)})
       AND k.phan_in_id IN (SELECT DISTINCT phan_in_id FROM dot_vai_ve WHERE id = ANY($1::uuid[]))`.replace(/\s+/g, ' '),
    [dotVaiIds, actorId]
  );
}

// ─── TEST RUN KHÔNG ĐẠT → TRẢ VỀ READY (GIỮ LỆNH) ────────────────────────────
// Khác `rollbackLenh`: KHÔNG hủy lệnh, KHÔNG bỏ junction, KHÔNG mở lại gom set — để khi kỹ thuật/QC
// làm lại xong thì đợt vải nhảy THẲNG về Test Run, Kế hoạch không phải Release 1 lần nữa.

// Hủy xác nhận CHỈ các mục kỹ thuật được chọn (KHUON/FILM/MUC) của nhiều phần in.
// (`erpRepo.reopenReadyForPhanIn` hủy SẠCH mọi mục READY — ở đây chỉ hủy mục rớt.)
async function cancelReadyItemsByPhanIn(client, pinIds, maList, actorId) {
  if (!pinIds || !pinIds.length || !maList || !maList.length) return;
  await client.query(
    `UPDATE ket_qua_checkpoint SET trang_thai='HUY', nguoi_xac_nhan_id=NULL, tg_xac_nhan=NULL,
       updated_by=$3, updated_date=CURRENT_TIMESTAMP
     WHERE trang_thai='DAT' AND phan_in_id = ANY($1::uuid[])
       AND checkpoint_id IN (SELECT cp.id FROM checkpoint cp JOIN tram t ON t.id=cp.tram_id
             JOIN workflow_version wv ON wv.id=t.workflow_version_id AND wv.la_hien_hanh
            WHERE t.ma_tram='READY' AND cp.ma_checkpoint = ANY($2::text[]))`.replace(/\s+/g, ' '),
    [pinIds, maList, actorId]
  );
}

// Hủy kết quả test (TEST_CNSP/TEST_QA) của lệnh → lệnh phải test lại từ đầu. KHÔNG đụng trạng thái lệnh.
async function cancelTestResults(client, lenhId, actorId) {
  await client.query(
    `UPDATE ket_qua_checkpoint SET trang_thai='HUY', nguoi_xac_nhan_id=NULL, tg_xac_nhan=NULL,
       updated_by=$2, updated_date=CURRENT_TIMESTAMP
     WHERE lenh_san_xuat_id=$1 AND trang_thai='DAT'
       AND checkpoint_id IN (SELECT id FROM checkpoint WHERE ma_checkpoint IN ('TEST_CNSP','TEST_QA'))`.replace(/\s+/g, ' '),
    [lenhId, actorId]
  );
}

// ─── LƯỢT TEST BỊ GỠ KHI HOÀN TÁC VỀ TEST RUN (22/09/2026, KHÔNG migration) ─────────────────────
// Tab "Hủy lệnh sản xuất" → đích TEST_RUN cho người dùng CHỌN lượt test nào giữ lại (vd bỏ tích lượt
// "Đạt" bấm nhầm). Lượt bị bỏ tích KHÔNG xóa cứng: `test_run.ket_qua = 'HUY'` + ghi chú nêu kết quả cũ
// (+ audit ở service) ⇒ vẫn tra được vết. `test_run` không có cột trạng thái nên mượn `ket_qua`.
// ⚠⚠ MỌI chỗ ĐỌC `test_run` phải loại `ket_qua = 'HUY'` (hằng dưới) — đã áp 5 chỗ: `so_lan_test` ở
//   `lenhListSql` + 2 dataset báo cáo, `getTestRuns`, `testRunsByLenh`. Thêm chỗ đọc mới thì nhớ lọc.
// ⚠ `lan_test` của lượt mới vẫn = MAX+1 tính CẢ lượt đã gỡ ⇒ số lần test có thể nhảy cóc (vd 1, 3) —
//   cố ý, để số lần in trên phiếu/tem cũ không bị trùng với lượt mới.
const TEST_RUN_SONG = "tr.ket_qua IS DISTINCT FROM 'HUY'";

async function testRunsChoHuy(lenhId) {
  const { rows } = await query(
    `SELECT tr.id, tr.lan_test, tr.so_luong, tr.ket_qua, tr.ghi_chu, tr.created_date, nd.ho_ten AS nguoi
       FROM test_run tr LEFT JOIN nguoi_dung nd ON nd.id = tr.created_by
      WHERE tr.lenh_san_xuat_id = $1 AND ${TEST_RUN_SONG}
      ORDER BY tr.lan_test, tr.created_date`.replace(/\s+/g, ' '),
    [lenhId]);
  return rows;
}

// Gỡ các lượt test (chỉ lượt THUỘC lệnh này và chưa gỡ). Trả về danh sách đã gỡ kèm kết quả CŨ.
// `ghiChu` = câu nêu LÝ DO gỡ (mặc định: hoàn tác về Test Run; tab "Hủy test run" truyền lý do người dùng).
async function huyTestRunsTx(client, lenhId, ids, actorId, ghiChu = 'Gỡ khi hoàn tác về Test Run') {
  if (!ids || !ids.length) return [];
  const { rows } = await client.query(
    `WITH cu AS (SELECT tr.id, tr.lan_test, tr.ket_qua FROM test_run tr
                  WHERE tr.lenh_san_xuat_id = $1 AND tr.id = ANY($2::uuid[]) AND ${TEST_RUN_SONG} FOR UPDATE)
     UPDATE test_run t SET ket_qua = 'HUY',
            ghi_chu = concat_ws(' · ', NULLIF(t.ghi_chu, ''), $4::text || ' (kết quả cũ: ' || COALESCE(cu.ket_qua, '—') || ')'),
            updated_by = $3, updated_date = CURRENT_TIMESTAMP
       FROM cu WHERE t.id = cu.id
     RETURNING t.id, cu.lan_test, cu.ket_qua AS ket_qua_cu`.replace(/\s+/g, ' '),
    [lenhId, ids, actorId, ghiChu]);
  return rows;
}

// ─── TAB "HỦY TEST RUN" (02/10/2026) ─────────────────────────────────────────────────────────────
// Lượt test QA xác nhận NHẦM phần in ⇒ gỡ đúng lượt đó. Chỉ lệnh CHƯA vào sản xuất (RELEASE_1/RELEASE_2,
// chưa phiếu) — cùng biên của "hoàn tác chuyển trạm chỉ trước sản xuất".
// `dang_hieu_luc` = lượt ĐẠT (hoặc In không đạt cho IN) đang đứng sau kết quả TEST_QA DAT của lệnh — gỡ lượt
//   này thì lệnh phải QUAY LẠI màn Test Run (service gọi `rollbackLenh` đích TEST_RUN). Lượt khác (test lỗi,
//   lượt đạt cũ đã bị thay) chỉ đánh dấu HUY, lệnh đứng yên.
const LAN_TEST_DIEU_KIEN = `${TEST_RUN_SONG} AND ls.trang_thai IN ('RELEASE_1','RELEASE_2')
  AND NOT EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id = ls.id)`;
const LAN_TEST_HIEU_LUC = `(tr.ket_qua IN ('DAT','KHONG_DAT_CHO_IN')
  AND EXISTS (SELECT 1 FROM ket_qua_checkpoint k JOIN checkpoint c ON c.id = k.checkpoint_id
               WHERE k.lenh_san_xuat_id = ls.id AND c.ma_checkpoint = 'TEST_QA' AND k.trang_thai = 'DAT')
  AND NOT EXISTS (SELECT 1 FROM test_run t2 WHERE t2.lenh_san_xuat_id = ls.id
               AND t2.ket_qua IN ('DAT','KHONG_DAT_CHO_IN') AND t2.id <> tr.id
               AND (t2.lan_test, t2.created_date) > (tr.lan_test, tr.created_date)))`;

async function listLanTestChoHuy({ search = '', offset = 0, limit = 50 }) {
  const FROM = `FROM test_run tr JOIN lenh_san_xuat ls ON ls.id = tr.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN nguoi_dung nd ON nd.id = tr.created_by
    ${PHAN_INFO_LATERAL}
    WHERE ${LAN_TEST_DIEU_KIEN}
      AND ($1 = '' OR ls.ma_lenh_san_xuat ~* $1 OR ${lenhPhanInMatch('ls.id', '$1')})`;
  const dataSql = `SELECT tr.id, tr.lan_test, tr.so_luong, tr.ket_qua, tr.ghi_chu, tr.created_date AS tg_test,
           nd.ho_ten AS nguoi_xac_nhan, ${OWNER_CHO_IN_SQL('tr')},
           ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.so_luong_release, cs.ma_chuyen, cs.ten_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.mau_vai, info.kich_vai, info.kich_phim, info.ma_phan,
           (SELECT count(DISTINCT dv2.phan_in_id) FROM lenh_sx_dot_vai lsd2 JOIN dot_vai_ve dv2 ON dv2.id = lsd2.dot_vai_ve_id
             WHERE lsd2.lenh_san_xuat_id = ls.id)::int AS so_phan_in,
           ${LAN_TEST_HIEU_LUC} AS dang_hieu_luc
    ${FROM}
    ORDER BY tr.created_date DESC LIMIT $2 OFFSET $3`;
  const [data, count] = await Promise.all([
    query(dataSql.replace(/\s+/g, ' '), [mauTim(search), limit, offset]),
    query(`SELECT count(*)::int AS total ${FROM}`.replace(/\s+/g, ' '), [mauTim(search)]),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

async function getLanTestForHuy(testRunId) {
  const { rows } = await query(
    `SELECT tr.id, tr.lenh_san_xuat_id, tr.lan_test, tr.ket_qua, ls.ma_lenh_san_xuat, ls.trang_thai,
            EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id = ls.id) AS co_phieu,
            ${LAN_TEST_HIEU_LUC} AS dang_hieu_luc
       FROM test_run tr JOIN lenh_san_xuat ls ON ls.id = tr.lenh_san_xuat_id
      WHERE tr.id = $1`.replace(/\s+/g, ' '),
    [testRunId]);
  return rows[0] || null;
}

// Lệnh đã có kết quả Test Run nào chưa (TEST_CNSP hoặc TEST_QA còn DAT)?
// Dùng ở `rollbackLenh` đích TEST_RUN: có kết quả thì phải gỡ, không thì mới là NOOP thật.
async function coKetQuaTest(lenhId) {
  const { rows } = await query(
    `SELECT EXISTS (SELECT 1 FROM ket_qua_checkpoint k JOIN checkpoint c ON c.id = k.checkpoint_id
       WHERE k.lenh_san_xuat_id = $1 AND k.trang_thai = 'DAT'
         AND c.ma_checkpoint IN ('TEST_CNSP','TEST_QA')) AS e`.replace(/\s+/g, ' '),
    [lenhId]
  );
  return !!rows[0].e;
}

async function phanInIdsByLenh(lenhId) {
  const { rows } = await query(
    `SELECT DISTINCT dv.phan_in_id FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
      WHERE lsd.lenh_san_xuat_id = $1`,
    [lenhId]
  );
  return rows.map((r) => r.phan_in_id);
}

// Lệnh có đang chờ kỹ thuật làm lại không (khóa mọi thao tác test) + có phiếu SX chưa
// + có phần in đang ở Giao nhận không (`cho_gn` — khóa test / Release 2 / xác nhận chạy, 06/10/2026).
// Lệnh KHÔNG qua Test Run (công đoạn ép ủi / phần in Logo — `luongSanXuat.boQuaTestRunLenhSql`) — 11/11/2026.
async function lenhBoQuaTestRun(lenhId) {
  const { rows } = await query(
    `SELECT ${boQuaTestRunLenhSql('ls')} AS bo_qua FROM lenh_san_xuat ls WHERE ls.id = $1`.replace(/\s+/g, ' '), [lenhId]);
  return !!(rows[0] && rows[0].bo_qua);
}

async function lenhChoKyThuat(lenhId) {
  const { rows } = await query(
    `SELECT ${CHO_KY_THUAT_SQL('ls.id')} AS cho_ky_thuat,
            ${LENH_CHO_GN_SQL('ls.id')} AS cho_gn,
            ${LENH_CHO_KH_SQL('ls.id')} AS cho_ke_hoach,
            EXISTS (SELECT 1 FROM ket_qua_checkpoint kqa JOIN checkpoint cqa ON cqa.id = kqa.checkpoint_id AND cqa.ma_checkpoint = 'TEST_QA' WHERE kqa.lenh_san_xuat_id = ls.id AND kqa.trang_thai = 'DAT') AS qa_dat,
            EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id = ls.id) AS co_phieu
       FROM lenh_san_xuat ls WHERE ls.id = $1`.replace(/\s+/g, ' '),
    [lenhId]
  );
  return rows[0] || null;
}

// ─── TEST RUN TRẢ VỀ KẾ HOẠCH (07/10/2026, `utils/traVeKeHoach.js`) ───────────
// Khối "Test Run trả về" đầu màn Release 1: 1 dòng / (lệnh × đợt vải) của lệnh còn cờ TEST_RUN_KH, lệnh vẫn
// `RELEASE_1` chưa phiếu. Lệnh đang ở Giao nhận thì để GN giữ (không hiện). Lọc phương án in như màn Release 1.
async function listLenhTraVeKh() {
  const dkPain = await dkTrang('KH_RELEASE1', 'pin', 'pin.id', { gd: 'ls.giai_doan' });
  const colTho = (await coCotThoInKh()) ? 'ls.tho_in_kh' : 'NULL::text AS tho_in_kh';
  const sql = `
    SELECT ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.so_luong_release, ls.ngay_ke_hoach, ls.tg_bd_kh, ls.tg_kt_kh,
           ls.chuyen_id, ${colTho}, cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen,
           dv.id AS dot_vai_id, dv.ma_dot_vai, dv.so_luong_vai_ve, dv.ngay_vai_ve, dv.han_giao_hang, dv.barcode,
           dv.nha_gia_cong, COALESCE(lsd.so_luong, 0)::int AS sl_release_dot,
           pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in,
           pin.so_luong_don_hang, ldv.ten_loai AS loai_dot_vai, mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
           ${hsktCols('pin.id', 'ls.giai_doan')},
           tv.ly_do AS tra_ve_ly_do, tv.created_date AS tra_ve_tg, tv.nguoi AS tra_ve_nguoi, tv.so_lan AS tra_ve_so_lan
    FROM lenh_san_xuat ls
    JOIN LATERAL (SELECT q.ly_do, q.created_date, nd.ho_ten AS nguoi,
                         (SELECT count(DISTINCT q2.created_date) FROM qc_tra_ve q2 WHERE q2.lenh_san_xuat_id = ls.id AND q2.loai = '${LOAI_TRA_VE_KH}')::int AS so_lan
                    FROM qc_tra_ve q LEFT JOIN nguoi_dung nd ON nd.id = q.created_by
                   WHERE q.lenh_san_xuat_id = ls.id AND q.loai = '${LOAI_TRA_VE_KH}' AND q.da_xu_ly = false
                   ORDER BY q.created_date DESC LIMIT 1) tv ON true
    JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id AND pin.dang_hoat_dong
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
    WHERE ls.trang_thai = 'RELEASE_1'
      AND NOT EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id = ls.id)
      AND NOT ${LENH_CHO_GN_SQL('ls.id')}
      AND ${dkPain}
    ORDER BY tv.created_date DESC, ls.ma_lenh_san_xuat, pin.ma_phan`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim());
  return rows;
}

// Cặp (đợt vải, phần in) của 1 lệnh — ghi `qc_tra_ve` TEST_RUN_KH từng đợt.
async function dotPhanInCuaLenh(lenhId) {
  const { rows } = await query(
    `SELECT dv.id AS dot_vai_id, dv.phan_in_id FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
      WHERE lsd.lenh_san_xuat_id = $1 ORDER BY dv.ma_dot_vai`.replace(/\s+/g, ' '),
    [lenhId]
  );
  return rows;
}

// Ghi thợ in KẾ HOẠCH của lệnh (mig 111). Trả false khi chưa có cột (bên gọi báo "chưa lưu thợ in").
async function setThoInKh(lenhId, thoInKh, actorId) {
  if (!(await coCotThoInKh())) return false;
  await query('UPDATE lenh_san_xuat SET tho_in_kh = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1',
    [lenhId, thoInKh || null, actorId]);
  return true;
}

// ─── MỞ LẠI LỆNH ĐÃ HỦY (24/12/2026, Quản trị phần in › Mở lại luồng đã hủy) — đảo `cancelLenhOrder` ───
// Gọi SAU khi đã khóa đợt vải (`khoaConReleaseTx`). Kết quả Test Run chỉ bật lại dòng bị hủy CÙNG transaction với lệnh
//   (`updated_date` trùng khít — CURRENT_TIMESTAMP là giờ transaction), dòng gỡ từ trước (về Test Run…) giữ nguyên HỦY.
async function docLenhMoLaiTx(client, lenhId) {
  const { rows } = await client.query(
    `SELECT id, ma_lenh_san_xuat, trang_thai, giai_doan, updated_date FROM lenh_san_xuat WHERE id = $1 FOR UPDATE`, [lenhId]);
  if (!rows[0]) return null;
  const { rows: dot } = await client.query(
    `SELECT l.dot_vai_ve_id::text AS id, COALESCE(l.so_luong, 0)::int AS so_luong, dv.ma_dot_vai, dv.trang_thai, pin.ma_phan, pin.dang_hoat_dong
       FROM lenh_sx_dot_vai l JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id JOIN phan_in pin ON pin.id = dv.phan_in_id
      WHERE l.lenh_san_xuat_id = $1`.replace(/\s+/g, ' '), [lenhId]);
  return { ...rows[0], dot };
}
async function moLaiLenhTx(client, lenhId, trangThai, actorId) {
  const kq = await client.query(
    `UPDATE ket_qua_checkpoint k SET trang_thai = 'DAT', updated_by = $2, updated_date = clock_timestamp()
       FROM lenh_san_xuat ls
      WHERE ls.id = $1 AND k.lenh_san_xuat_id = ls.id AND k.trang_thai = 'HUY' AND k.updated_date = ls.updated_date`.replace(/\s+/g, ' '),
    [lenhId, actorId]);
  await client.query(
    'UPDATE lenh_san_xuat SET trang_thai = $3, updated_by = $2, updated_date = CURRENT_TIMESTAMP WHERE id = $1', [lenhId, actorId, trangThai]);
  return kq.rowCount;
}

async function logLenhCancel(lenhId, maLenh, lyDo, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, 'HUY_LENH', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(lenhId), JSON.stringify({ ma_lenh: maLenh, ly_do: lyDo || null }), actorId]
  );
}

// ⚠ `da_nhan` = SL hàng gia công ĐÃ nhận về (Σ tem non-HUY). Chỉ có nghĩa với lệnh `GIA_CONG`; dùng
//   để (a) service chặn hạ SL release xuống dưới mức đã nhận, (b) SidePanel hiện "đã nhận x/y".
//   Lệnh in thường luôn = 0 ở màn này (có phiếu là đã bị loại khỏi danh sách).
async function getLenhForReplan(lenhId) {
  // `tho_in_kh` (mig 111) — dò cột; thiếu ⇒ NULL (màn Lập lại kế hoạch vẫn chạy, chỉ không lưu thợ in).
  const coTho = await coCotThoInKh();
  const colDm = await cotDinhMucSql('ls');
  const { rows } = await query(
    `SELECT ls.id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.chuyen_id, ls.ngay_ke_hoach,
            ls.so_luong_release, ls.tg_bd_kh, ls.tg_kt_kh, ${coTho ? 'ls.tho_in_kh' : 'NULL::text AS tho_in_kh'}, ${colDm},
            EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id = ls.id) AS co_phieu,
            ${GIA_CONG_DA_CHUYEN} AS da_nhan
     FROM lenh_san_xuat ls WHERE ls.id = $1`.replace(/\s+/g, ' '),
    [lenhId]
  );
  return rows[0] || null;
}

// ĐỢT VẢI của lệnh kèm SL RELEASE đang giữ + trần được phép nâng lên (cho màn Lập kế hoạch lại).
// ⚠⚠ `toi_da` = SL vải về − SL đã release bởi các lệnh KHÁC (loại lệnh HUY, loại CHÍNH lệnh này):
//   1 đợt vải có thể release thành NHIỀU lệnh (release theo số lượng), nâng SL ở đây mà không trừ
//   phần lệnh khác đang giữ là **release vượt số vải thực có**.
// ⚠ Trả `so_luong` (phần lệnh này đang giữ) để FE đổ sẵn — đúng con số đã nhập lúc Release 1.
async function getReplanDotVai(lenhId) {
  const { rows } = await query(
    `SELECT lsd.dot_vai_ve_id AS dot_vai_id, dv.ma_dot_vai, pin.ma_phan, pin.mau_vai,
            COALESCE(lsd.so_luong, 0)::int AS so_luong,
            COALESCE(dv.so_luong_vai_ve, 0)::int AS so_luong_vai_ve,
            ${sucChuaSql('dv')}::int AS suc_chua, ${coBtpSql('dv')} AS btp_khac_kh, ${soDauSql('dv')} AS so_dau_btp,
            COALESCE((SELECT SUM(COALESCE(k.so_luong,0)) FROM ke_hoach_tam k WHERE k.dot_vai_ve_id = dv.id AND k.trang_thai = 'CHO'
                        AND ${khtLaGdSql('k', `(SELECT ${gdSql('s1')} FROM lenh_san_xuat s1 WHERE s1.id = $1)`)}),0)::int AS sl_ke_hoach_tam,
            COALESCE((SELECT SUM(COALESCE(l2.so_luong, 0)) FROM lenh_sx_dot_vai l2
                       JOIN lenh_san_xuat s2 ON s2.id = l2.lenh_san_xuat_id
                      WHERE l2.dot_vai_ve_id = dv.id AND s2.trang_thai <> 'HUY'
                        AND l2.lenh_san_xuat_id <> $1
                        AND ${gdSql('s2')} = (SELECT ${gdSql('s0')} FROM lenh_san_xuat s0 WHERE s0.id = $1)), 0)::int AS da_release_khac
       FROM lenh_sx_dot_vai lsd
       JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
       JOIN phan_in pin ON pin.id = dv.phan_in_id
      WHERE lsd.lenh_san_xuat_id = $1
      ORDER BY pin.ma_phan, dv.ma_dot_vai`.replace(/\s+/g, ' '),
    [lenhId]
  );
  // BTP khác KH (mig 120): sức chứa = số đầu × SL vải nhưng 1 lệnh vẫn chỉ giữ tối đa SL vải (1 đầu tấm vải).
  // `btp_cho` (29/10/2026) = đợt đang có ĐẦU BTP CHỜ lập kế hoạch (đang hiện ở Release 1) — trạng thái ô tích "BTP" ở
  //   Lập lại kế hoạch / Sửa kế hoạch (`utils/btpKhacKh.coDauCho`).
  return rows.map((r) => ({
    ...r,
    toi_da: Math.max(0, Math.min(r.so_luong_vai_ve, r.suc_chua - r.da_release_khac)),
    btp_cho: coDauCho(r.so_luong_vai_ve, r.da_release_khac + r.so_luong + r.sl_ke_hoach_tam, r.so_dau_btp),
  }));
}

// Ghi SL RELEASE mới cho từng (lệnh, đợt vải) rồi tính lại `lenh_san_xuat.so_luong_release = Σ`.
// ⚠⚠ CÙNG LUẬT với `manualentry.repository.updateReleaseTx` (trang *Cập nhật SL nhận vải / release*)
//   — nhưng thêm TRẦN TRÊN (`toi_da`) mà hàm kia không có, vì màn này cho NÂNG số lượng lên.
// ⚠⚠ `BELOW_PRINTED` NAY CHẠY THẬT (10/09/2026): từ khi màn Lập kế hoạch lại nhận cả lệnh GIA CÔNG đã
//   nhận hàng về một phần, `printed` = Σ tem đã nhận > 0 ⇒ đây là chốt chặn hạ SL release xuống dưới
//   mức đã nhận về. Trước đó nhánh này là code chết (lệnh replan luôn chưa có phiếu).
// ⚠ Chạy TRONG transaction của `replan` để đổi chuyền/ngày/SL là một thao tác duy nhất.
async function updateReleaseTx(client, lenhId, items, actorId) {
  const cu = (await client.query(
    'SELECT dot_vai_ve_id, COALESCE(so_luong,0)::int AS so_luong FROM lenh_sx_dot_vai WHERE lenh_san_xuat_id = $1',
    [lenhId]
  )).rows;
  const mapCu = new Map(cu.map((r) => [r.dot_vai_ve_id, r.so_luong]));
  const moi = new Map(mapCu);
  for (const it of items) moi.set(it.dotVaiId, it.soLuong);
  const tong = [...moi.values()].reduce((a, b) => a + b, 0);

  const printed = (await client.query(
    `SELECT COALESCE(SUM(t.so_luong), 0)::int AS v FROM phieu_san_xuat ps JOIN tem t ON t.phieu_san_xuat_id = ps.id
      WHERE ps.lenh_san_xuat_id = $1 AND t.trang_thai <> 'HUY'`.replace(/\s+/g, ' '), [lenhId]
  )).rows[0].v;
  if (tong < printed) {
    throw new AppError(`SL release mới (${tong}) nhỏ hơn SL đã in (${printed}) — không cho giảm dưới mức đã in`,
      { status: 409, errorCode: 'BELOW_PRINTED' });
  }

  for (const it of items) {
    if (!mapCu.has(it.dotVaiId)) {
      throw new AppError('Đợt vải không thuộc lệnh này', { status: 422, errorCode: 'DOT_VAI_LA' });
    }
    if (mapCu.get(it.dotVaiId) === it.soLuong) continue;
    await client.query(
      `UPDATE lenh_sx_dot_vai SET so_luong = $1, updated_date = CURRENT_TIMESTAMP, updated_by = $2
        WHERE lenh_san_xuat_id = $3 AND dot_vai_ve_id = $4`.replace(/\s+/g, ' '),
      [it.soLuong, actorId, lenhId, it.dotVaiId]
    );
  }
  await client.query(
    'UPDATE lenh_san_xuat SET so_luong_release = $1, updated_date = CURRENT_TIMESTAMP, updated_by = $2 WHERE id = $3',
    [tong, actorId, lenhId]
  );
  return tong;
}

// Cập nhật kế hoạch của lệnh. `tgBdKh`/`tgKtKh` = giờ bắt đầu/kết thúc theo kế hoạch (mig gốc 001,
// cùng 2 cột mà Release 1 / Tạo đợt SX ghi) — service đã ghép sẵn ngày + giờ trước khi gọi.
// `thoInKh` (07/10/2026, mig 111): `undefined` = GIỮ NGUYÊN thợ in kế hoạch; chuỗi/null = ghi đè. ⚠ Bên gọi
//   phải dò cột (`coCotThoInKh`) và CHỈ truyền khi đã có cột — chạy trong transaction, lỗi 42703 abort cả lượt.
// `dinhMuc` (mig 129): như `thoInKh` — undefined = giữ; số / null = ghi đè. Bên gọi dò cột (`coCotDinhMuc`).
async function updateLenhPlan(client, lenhId, { chuyenId, ngayKeHoach, tgBdKh, tgKtKh, thoInKh, dinhMuc }, actorId) {
  const params = [lenhId, chuyenId, ngayKeHoach || null, tgBdKh || null, tgKtKh || null, actorId];
  const them = [];
  if (thoInKh !== undefined) { params.push(thoInKh); them.push(`tho_in_kh = $${params.length},`); }
  if (dinhMuc !== undefined) { params.push(dinhMuc); them.push(`dinh_muc_gio = $${params.length},`); }
  await client.query(
    `UPDATE lenh_san_xuat SET chuyen_id = $2, ngay_ke_hoach = $3, tg_bd_kh = $4, tg_kt_kh = ${KT_QUA_DEM('$4', '$5')},
       ${them.join(' ')} updated_by = $6, updated_date = CURRENT_TIMESTAMP WHERE id = $1`.replace(/\s+/g, ' '),
    params
  );
}

// Đổi CHẶNG của lệnh trong cùng transaction với `updateLenhPlan` — dùng khi đổi chuyền ở màn *Lập kế
// hoạch lại* làm lệnh phải chuyển giữa dòng chảy in trong xưởng (`RELEASE_1`/`RELEASE_2`) và gia công
// ngoài (`GIA_CONG`). Xem `planning.service.chuyenChangTheoChuyen` để biết luật chọn chặng.
// ⚠ KHÔNG dùng cho hủy lệnh (đó là `cancelLenhOrder`, còn phải dọn phiếu/tem/gom set).
async function setLenhTrangThaiTx(client, lenhId, trangThai, actorId) {
  await client.query(
    `UPDATE lenh_san_xuat SET trang_thai = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    [lenhId, trangThai, actorId]
  );
}

// Ghi audit_log thay đổi kế hoạch lệnh (RELEASE_2 / REPLAN) — forward-only, pattern như logProfitChange.
async function logPlanChange(client, lenhId, hanhDong, giaTriCu, giaTriMoi, actorId) {
  const run = client || { query };
  await run.query(
    `INSERT INTO audit_log
       (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, $2, $3::jsonb, $4::jsonb, $5, CURRENT_TIMESTAMP, $5)`,
    [String(lenhId), hanhDong, JSON.stringify(giaTriCu || {}), JSON.stringify(giaTriMoi || {}), actorId]
  );
}

// Lịch sử kế hoạch theo ngày (giờ VN): duyệt Release 2 + lập kế hoạch lại.
async function planHistoryByDate(lsIn) {
  const ls = LS.chuan(lsIn);
  const { rows } = await query(
    `SELECT a.thoi_gian AS tg, nd.ho_ten AS nguoi, a.hanh_dong,
            ls.ma_lenh_san_xuat AS ma_lenh, ${LS.maPhanLenhSql('ls.id')} AS ma_phan,
            csc.ten_chuyen AS ten_chuyen_cu, csm.ten_chuyen AS ten_chuyen_moi,
            a.gia_tri_cu->>'ngay_ke_hoach' AS ngay_cu,
            a.gia_tri_moi->>'ngay_ke_hoach' AS ngay_moi,
            a.gia_tri_cu->>'gio_bd' AS gio_bd_cu, a.gia_tri_cu->>'gio_kt' AS gio_kt_cu,
            a.gia_tri_moi->>'gio_bd' AS gio_bd_moi, a.gia_tri_moi->>'gio_kt' AS gio_kt_moi,
            a.gia_tri_moi->>'ly_do' AS ly_do
     FROM audit_log a
     JOIN lenh_san_xuat ls ON ls.id = a.id_ban_ghi::uuid
     LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
     LEFT JOIN chuyen_san_xuat csc ON csc.id = (a.gia_tri_cu->>'chuyen_id')::uuid
     LEFT JOIN chuyen_san_xuat csm ON csm.id = (a.gia_tri_moi->>'chuyen_id')::uuid
     WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong IN ('RELEASE_2','REPLAN')
       AND ${LS.ngayHoacTim(ls, 'a.thoi_gian', '$1', `ls.ma_lenh_san_xuat ~* $1 OR ${LS.lenhKhop('ls.id', '$1')}`)}
     ORDER BY a.thoi_gian DESC${LS.gioiHan(ls)}`.replace(/\s+/g, ' '),
    [LS.giaTri(ls)]
  );
  return rows;
}

// ĐỢT VẢI của NHIỀU lệnh trong 1 LƯỢT QUERY → `{ [lenhId]: [dotVaiId, …] }`.
//
// ⚠⚠ Thay cho vòng `Promise.all(rows.map(r => tracking.dotVaiFromLenh(r.id)))` ở
//   `planning.service.listTestRunCandidates` — mỗi lệnh chờ kỹ thuật tốn 1 query riêng (đo prod
//   19/08/2026: 24 lệnh = 24 lượt gọi DB). Cùng khuôn đã dùng cho `phanInRowsByLenh` ở đây và ở
//   `production.repository` ("gộp 1 query thay vì gọi cho từng lệnh (N+1 → IPS reset)").
// ⚠ Lệnh không có đợt vải nào sẽ KHÔNG có khóa trong map ⇒ bên gọi phải `|| []`.
async function dotVaiIdsByLenh(lenhIds = []) {
  if (!lenhIds.length) return {};
  const { rows } = await query(
    'SELECT lenh_san_xuat_id, dot_vai_ve_id FROM lenh_sx_dot_vai WHERE lenh_san_xuat_id = ANY($1::uuid[])',
    [lenhIds]
  );
  const m = {};
  for (const r of rows) (m[r.lenh_san_xuat_id] ||= []).push(r.dot_vai_ve_id);
  return m;
}

async function getLenhDotVai(lenhId) {
  const { rows } = await query(
    `SELECT dv.id AS dot_vai_id, dv.ma_dot_vai, dv.so_luong_vai_ve,
            pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, kh.ten_khach_hang
     FROM lenh_sx_dot_vai lsd
     JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
     JOIN phan_in pin ON pin.id = dv.phan_in_id
     JOIN ma_hang mh ON mh.id = pin.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE lsd.lenh_san_xuat_id = $1
     ORDER BY pin.ma_phan, dv.ma_dot_vai`,
    [lenhId]
  );
  return rows;
}

async function getTestRuns(lenhId) {
  const { rows } = await query(
    `SELECT tr.id, tr.lan_test, tr.so_luong, tr.ket_qua, tr.tg_bd_test, tr.tg_kt_test, tr.ghi_chu, tr.created_date,
            ${OWNER_CHO_IN_SQL('tr')}
     FROM test_run tr WHERE tr.lenh_san_xuat_id = $1 AND tr.ket_qua IS DISTINCT FROM 'HUY' ORDER BY tr.lan_test`.replace(/\s+/g, ' '),
    [lenhId]
  );
  return rows;
}

// Trạng thái Test Run của lệnh + NGƯỜI + GIỜ xác nhận từng mục (CNSP/QA) — cho sidebar hiển thị.
// Mỗi (lenh, checkpoint) chỉ có tối đa 1 dòng ket_qua_checkpoint nên LEFT JOIN không nhân dòng.
async function getLenhTestStatus(lenhId, cnspId, qaId) {
  const { rows } = await query(
    `SELECT
       (cn.id IS NOT NULL) AS cnsp_done, cnu.ho_ten AS cnsp_nguoi, cn.tg_xac_nhan AS cnsp_tg,
       (qa.id IS NOT NULL) AS qa_done, qau.ho_ten AS qa_nguoi, qa.tg_xac_nhan AS qa_tg
     FROM (SELECT 1) x
     LEFT JOIN ket_qua_checkpoint cn ON cn.lenh_san_xuat_id=$1 AND cn.checkpoint_id=$2 AND cn.trang_thai='DAT'
     LEFT JOIN nguoi_dung cnu ON cnu.id = cn.nguoi_xac_nhan_id
     LEFT JOIN ket_qua_checkpoint qa ON qa.lenh_san_xuat_id=$1 AND qa.checkpoint_id=$3 AND qa.trang_thai='DAT'
     LEFT JOIN nguoi_dung qau ON qau.id = qa.nguoi_xac_nhan_id`,
    [lenhId, cnspId, qaId]
  );
  return rows[0];
}

const INSERT_TEST_RUN_SQL =
  `INSERT INTO test_run (lenh_san_xuat_id, lan_test, so_luong, ket_qua, tg_bd_test, ghi_chu, created_by)
   VALUES ($1,
           (SELECT COALESCE(MAX(lan_test),0)+1 FROM test_run WHERE lenh_san_xuat_id=$1),
           $2,$3,CURRENT_TIMESTAMP,$4,$5)
   RETURNING id, lan_test`;

async function insertTestRun(lenhId, { soLuong, ketQua, ghiChu }, actorId) {
  const { rows } = await query(INSERT_TEST_RUN_SQL, [lenhId, soLuong ?? null, ketQua ?? null, ghiChu ?? null, actorId]);
  return rows[0];
}

// Bản transaction (dùng khi ghi lần test đạt cùng lúc với xác nhận QA).
async function insertTestRunTx(client, lenhId, { soLuong, ketQua, ghiChu }, actorId) {
  const { rows } = await client.query(INSERT_TEST_RUN_SQL, [lenhId, soLuong ?? null, ketQua ?? null, ghiChu ?? null, actorId]);
  return rows[0];
}

async function upsertLenhResult(client, { lenhId, checkpointId, trangThai, nguoiXacNhanId, actorId, giaTriText = null, ghiChu = null }) {
  const ex = await client.query(
    'SELECT id FROM ket_qua_checkpoint WHERE lenh_san_xuat_id=$1 AND checkpoint_id=$2',
    [lenhId, checkpointId]
  );
  if (ex.rows[0]) {
    await client.query(
      `UPDATE ket_qua_checkpoint SET trang_thai=$2, nguoi_xac_nhan_id=$3, tg_xac_nhan=CURRENT_TIMESTAMP,
         gia_tri_text=COALESCE($5, gia_tri_text), ghi_chu=COALESCE($6, ghi_chu),
         updated_by=$4, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
      [ex.rows[0].id, trangThai, nguoiXacNhanId, actorId, giaTriText, ghiChu]
    );
    return ex.rows[0].id;
  }
  const { rows } = await client.query(
    `INSERT INTO ket_qua_checkpoint (checkpoint_id, lenh_san_xuat_id, trang_thai, nguoi_xac_nhan_id, tg_xac_nhan, gia_tri_text, ghi_chu, created_by)
     VALUES ($1,$2,$3,$4,CURRENT_TIMESTAMP,$6,$7,$5) RETURNING id`,
    [checkpointId, lenhId, trangThai, nguoiXacNhanId, actorId, giaTriText, ghiChu]
  );
  return rows[0].id;
}

async function insertStatusLog(client, { ketQuaId, trangThaiMoiId, nguoiId, lyDo }) {
  await client.query(
    `INSERT INTO lich_su_trang_thai (ket_qua_checkpoint_id, trang_thai_moi_id, ly_do, nguoi_thuc_hien_id, tg_thuc_hien, created_by)
     VALUES ($1,$2,$3,$4,CURRENT_TIMESTAMP,$4)`,
    [ketQuaId, trangThaiMoiId, lyDo || null, nguoiId]
  );
}

// Hủy (xóa mềm) 1 xác nhận Test Run mức lệnh (TEST_CNSP/TEST_QA): DAT → HUY.
async function cancelLenhResult(client, lenhId, checkpointId, actorId) {
  const { rowCount } = await client.query(
    `UPDATE ket_qua_checkpoint SET trang_thai = 'HUY', nguoi_xac_nhan_id = NULL, tg_xac_nhan = NULL,
       updated_by = $3, updated_date = CURRENT_TIMESTAMP
     WHERE lenh_san_xuat_id = $1 AND checkpoint_id = $2 AND trang_thai = 'DAT'`,
    [lenhId, checkpointId, actorId]
  );
  return rowCount > 0;
}

// Ghi audit hủy xác nhận Test Run (đọc ở "Lịch sử kế hoạch" nếu cần).
async function logTestCancel(lenhId, maCheckpoint, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, 'HUY_XAC_NHAN_TEST', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(lenhId), JSON.stringify({ checkpoint: maCheckpoint }), actorId]
  );
}

async function setLenhTrangThai(client, lenhId, trangThai, actorId) {
  await client.query(
    'UPDATE lenh_san_xuat SET trang_thai=$2, updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1',
    [lenhId, trangThai, actorId]
  );
}

// Lịch sử xác nhận Test Run theo ngày (giờ VN) — từ lich_su_trang_thai (TEST_CNSP/TEST_QA, mức lệnh).
async function testRunHistoryByDate(lsIn) {
  const ls = LS.chuan(lsIn);
  const khop = `ls.ma_lenh_san_xuat ~* $1 OR ${LS.lenhKhop('ls.id', '$1')}`;
  // `sl_test` (02/12/2026, người dùng: "thêm cột số lượng test run") = Σ SL các lần test (bỏ lượt HỦY) của lệnh TÍNH TỚI lượt xác
  //   nhận đó (lần test ghi cùng lúc xác nhận — đo prod 10 ngày lệch 0 s ⇒ chừa 1 phút). Dòng "Không test run" ⇒ NULL.
  const sql = `
    SELECT l.tg_thuc_hien AS tg, nd.ho_ten AS nguoi, l.ly_do AS hanh_dong,
           ls.ma_lenh_san_xuat AS doi_tuong, kq.gia_tri_text AS chi_tiet, ${LS.maPhanLenhSql('ls.id')} AS ma_phan,
           (SELECT COALESCE(SUM(tr.so_luong), 0) FROM test_run tr WHERE tr.lenh_san_xuat_id = ls.id
               AND tr.ket_qua IS DISTINCT FROM 'HUY' AND tr.created_date <= l.tg_thuc_hien + interval '1 minute')::int AS sl_test,
           ls.so_luong_release AS sl_release
    FROM lich_su_trang_thai l
    JOIN ket_qua_checkpoint kq ON kq.id = l.ket_qua_checkpoint_id
    JOIN checkpoint cp ON cp.id = kq.checkpoint_id
    JOIN lenh_san_xuat ls ON ls.id = kq.lenh_san_xuat_id
    LEFT JOIN nguoi_dung nd ON nd.id = l.nguoi_thuc_hien_id
    WHERE cp.ma_checkpoint IN ('TEST_CNSP', 'TEST_QA')
      AND ${LS.ngayHoacTim(ls, 'l.tg_thuc_hien', '$1', khop)}
    UNION ALL
    SELECT a.thoi_gian AS tg, nd.ho_ten AS nguoi, 'Không test run' AS hanh_dong,
           ls.ma_lenh_san_xuat || COALESCE(' · ' || (SELECT string_agg(DISTINCT pin.ma_phan, ', ')
             FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
             JOIN phan_in pin ON pin.id = dv.phan_in_id WHERE lsd.lenh_san_xuat_id = ls.id), '') AS doi_tuong,
           NULLIF(concat_ws(' · ', 'Lý do: ' || NULLIF(a.gia_tri_moi->>'ly_do', ''),
             'Cộng vào lệnh đang chạy ' || NULLIF(a.gia_tri_moi->>'cong_vao_lenh', ''),
             CASE WHEN COALESCE(a.gia_tri_moi->>'cong_vao_lenh', '') = '' THEN 'Vào chờ sản xuất' END), '') AS chi_tiet,
           ${LS.maPhanLenhSql('ls.id')} AS ma_phan, NULL::int AS sl_test, ls.so_luong_release AS sl_release
      FROM audit_log a
      JOIN lenh_san_xuat ls ON ls.id = (CASE WHEN a.id_ban_ghi ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                            THEN a.id_ban_ghi::uuid END)
      LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
     WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'RELEASE_2'
       AND COALESCE((a.gia_tri_moi->>'bo_test_run')::boolean, false)
       AND ${LS.ngayHoacTim(ls, 'a.thoi_gian', '$1', khop)}
    ORDER BY 1 DESC${LS.gioiHan(ls)}`;
  const { rows } = await query(sql, [LS.giaTri(ls)]);
  return rows;
}

// ===== Danh sách "đã hoàn thành" theo ngày (giờ VN) cho DonePanel — hình dạng đối tượng =====
const DONE_INFO = `info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan,
                   info.mau_vai, info.kich_vai, info.kich_phim, info.tinh_chat_in, info.han_giao_hang`;

// Release 1: lệnh sản xuất được tạo trong ngày (mỗi đợt vải 1 lệnh).
// ⚠⚠ LOẠI LỆNH ĐÃ HỦY (fix 2026-08-12): lệnh bị hủy = thao tác Release 1 ĐÃ BỊ HOÀN TÁC, đợt vải quay
//   về pool Release 1 ⇒ để nó trong "Đã hoàn thành" là đếm khống. Ca thật 12/08: sidebar hiện **57**
//   trong khi số lệnh thật còn sống là **53** — đúng 4 lệnh (LSX0819/0862/0863/0864) vừa bị hủy khi
//   trả 5 phần in SD-2607-001-A19 về Kỹ thuật. Người dùng đối chiếu với màn khác thấy lệch 4.
// Số phần in KHÁC NHAU của 1 lệnh — để `attachPhanInList` biết lệnh nào là GOM SET.
// ⚠ Cùng biểu thức với `lenhListSql`; sidebar "Đã hoàn thành" trước đây thiếu nó nên chỉ hiện phần in
//   ĐẠI DIỆN (`PHAN_INFO_LATERAL` `LIMIT 1`) ⇒ số phần in trên sidebar THẤP HƠN dải "Theo dõi".
const SO_PHAN_IN_SQL = `(SELECT count(DISTINCT dvx.phan_in_id) FROM lenh_sx_dot_vai lsdx
    JOIN dot_vai_ve dvx ON dvx.id = lsdx.dot_vai_ve_id
    JOIN phan_in pinx ON pinx.id = dvx.phan_in_id AND pinx.dang_hoat_dong
   WHERE lsdx.lenh_san_xuat_id = ls.id)::int AS so_phan_in`;

async function release1DoneByDate(date) {
  const sql = `
    SELECT ls.created_date AS tg, nd.ho_ten AS nguoi,
           ls.ma_lenh_san_xuat || CASE WHEN ls.trang_thai = 'HUY' THEN COALESCE(' → gộp vào ' || gv.vao_lenh, '') ELSE '' END AS ma,
           ls.id AS lenh_id, ${SO_PHAN_IN_SQL},
           ls.so_luong_release AS so_luong, cs.ten_chuyen, ${DONE_INFO}
    FROM lenh_san_xuat ls
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN nguoi_dung nd ON nd.id = ls.created_by
    LEFT JOIN LATERAL (SELECT CASE WHEN a.hanh_dong = 'GOP_VAO_LENH' THEN a.gia_tri_moi->>'vao_lenh' END AS vao_lenh FROM audit_log a
                        WHERE a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = ls.id::text AND a.hanh_dong IN ('GOP_VAO_LENH', 'TACH_LENH_GOP')
                        ORDER BY a.thoi_gian DESC LIMIT 1) gv ON true
    ${PHAN_INFO_LATERAL}
    WHERE (ls.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date
      AND (ls.trang_thai <> 'HUY' OR gv.vao_lenh IS NOT NULL)
    ORDER BY ls.created_date DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [date]);
  return rows;
}

// Release 2 / Lập kế hoạch lại: audit_log (RELEASE_2 | REPLAN) trong ngày.
async function planDoneByDate(date, hanhDong) {
  const sql = `
    SELECT a.thoi_gian AS tg, nd.ho_ten AS nguoi, ls.ma_lenh_san_xuat AS ma,
           ls.id AS lenh_id, ${SO_PHAN_IN_SQL},
           ls.so_luong_release AS so_luong, cs.ten_chuyen, ${DONE_INFO}
    FROM audit_log a
    JOIN lenh_san_xuat ls ON ls.id = a.id_ban_ghi::uuid
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
    ${PHAN_INFO_LATERAL}
    WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = $2
      AND (a.thoi_gian AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date
    ORDER BY a.thoi_gian DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [date, hanhDong]);
  return rows;
}

// Test Run CNSP / QA: lệnh được xác nhận (lich_su_trang_thai) trong ngày theo checkpoint.
// `lsIn` = ngày HOẶC { date, tim } (`utils/lichSuTim`, 02/12/2026 — người dùng: "nhập code phần ở Đã hoàn thành mà không chọn
//   ngày thì không tìm được"): không ngày ⇒ tìm MỌI NGÀY theo mã lệnh / code phần / TDTHĐH (≤ 500 lượt mới nhất).
// `sl_test` = Σ SL các lần test (bỏ lượt HỦY) của lệnh — cột "SL test run".
async function testDoneByDate(lsIn, maCheckpoint) {
  const ls = LS.chuan(lsIn);
  const khop = `ls.ma_lenh_san_xuat ~* $1 OR ${LS.lenhKhop('ls.id', '$1')}`;
  const sql = `
    SELECT l.tg_thuc_hien AS tg, nd.ho_ten AS nguoi, ls.ma_lenh_san_xuat AS ma, ls.id AS lenh_id,
           ${SO_PHAN_IN_SQL},
           ls.so_luong_release AS so_luong, cs.ten_chuyen, ${DONE_INFO},
           (SELECT COALESCE(SUM(tr.so_luong), 0) FROM test_run tr
             WHERE tr.lenh_san_xuat_id = ls.id AND tr.ket_qua IS DISTINCT FROM 'HUY')::int AS sl_test
    FROM lich_su_trang_thai l
    JOIN ket_qua_checkpoint kq ON kq.id = l.ket_qua_checkpoint_id
    JOIN checkpoint cp ON cp.id = kq.checkpoint_id
    JOIN lenh_san_xuat ls ON ls.id = kq.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN nguoi_dung nd ON nd.id = l.nguoi_thuc_hien_id
    ${PHAN_INFO_LATERAL}
    WHERE cp.ma_checkpoint = $2
      AND ${LS.ngayHoacTim(ls, 'l.tg_thuc_hien', '$1', khop)}
    ORDER BY l.tg_thuc_hien DESC${LS.gioiHan(ls)}`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [LS.giaTri(ls), maCheckpoint]);
  return rows;
}

// Các LẦN TEST của những lệnh đã cho (kết quả + nguyên nhân nếu lỗi) — query NHẸ theo PK (IPS-safe),
// tách khỏi testDoneByDate để gắn cột "Lần test 1..N" cho sidebar Đã hoàn thành / Excel.
async function testRunsByLenh(lenhIds = []) {
  if (!lenhIds.length) return [];
  const { rows } = await query(
    // `ghi_chu` của lần "In không đạt" cũ (trước 30/09/2026) chỉ có lý do (thường trống) — lỗi thật nằm
    // trong ghi chú QA của lệnh dạng "In không đạt — <owner> cho IN[: lý do] · <ghi chú>" ⇒ bóc tiền tố.
    `SELECT tr.lenh_san_xuat_id, tr.lan_test, tr.ket_qua,
            CASE WHEN tr.ket_qua = '${KET_QUA_IN_KHONG_DAT}' AND COALESCE(btrim(tr.ghi_chu),'') = '' THEN
              NULLIF(btrim(regexp_replace(regexp_replace(
                (SELECT k.ghi_chu FROM ket_qua_checkpoint k JOIN checkpoint c ON c.id = k.checkpoint_id
                  WHERE k.lenh_san_xuat_id = tr.lenh_san_xuat_id AND c.ma_checkpoint = 'TEST_QA' LIMIT 1),
                '^In không đạt — .*? cho IN', ''), '^\\s*[:·]\\s*', '')), '')
            ELSE tr.ghi_chu END AS ghi_chu,
            ${OWNER_CHO_IN_SQL('tr')}
     FROM test_run tr WHERE tr.lenh_san_xuat_id = ANY($1::uuid[]) AND tr.ket_qua IS DISTINCT FROM 'HUY'
     ORDER BY tr.lenh_san_xuat_id, tr.lan_test, tr.created_date`.replace(/\s+/g, ' '),
    [lenhIds]
  );
  return rows;
}

// "XÁC NHẬN IN KHÔNG ĐẠT" (Test Run QA): test không đạt nhưng owner chịu trách nhiệm CHO IN.
// Lần test đó ghi test_run.ket_qua = KET_QUA_IN_KHONG_DAT; DANH SÁCH OWNER lưu ở audit_log
// (ten_bang='test_run', id_ban_ghi = test_run.id, hanh_dong='IN_KHONG_DAT') — KHÔNG cần migration.
const KET_QUA_IN_KHONG_DAT = 'KHONG_DAT_CHO_IN';
// Chuỗi tên owner (ngăn bằng ", ") của 1 lần test; NULL nếu không phải lần "in không đạt".
const OWNER_CHO_IN_SQL = (alias) =>
  `(SELECT (SELECT string_agg(x.v, ', ') FROM jsonb_array_elements_text(a.gia_tri_moi->'owner_ten') x(v))
      FROM audit_log a WHERE a.ten_bang = 'test_run' AND a.id_ban_ghi = ${alias}.id::text
       AND a.hanh_dong = 'IN_KHONG_DAT' ORDER BY a.thoi_gian DESC LIMIT 1) AS owner_cho_in`;

async function usersByUsernames(usernames = []) {
  if (!usernames.length) return [];
  const { rows } = await query(
    `SELECT id, ten_dang_nhap, ho_ten FROM nguoi_dung
     WHERE ten_dang_nhap = ANY($1::text[]) AND dang_hoat_dong = true ORDER BY ten_dang_nhap`.replace(/\s+/g, ' '),
    [usernames]
  );
  return rows;
}

async function logInKhongDatTx(client, testRunId, payload, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('test_run', $1, 'IN_KHONG_DAT', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`.replace(/\s+/g, ' '),
    [String(testRunId), JSON.stringify(payload || {}), actorId]
  );
}

// ----- CÀI ĐẶT CA THEO TUẦN (migration 046) — best-effort nếu bảng chưa tạo -----
// Mig 112 (07/10/2026): thêm `loai_chuyen` ('' = CHUNG · MAY · BAN · ROBOT), UNIQUE (nam, tuan, loai_chuyen).
// ⚠ Dò cột trước khi dùng (khuôn `coCotThoInKh`): có ⇒ nhớ mãi; chưa ⇒ nhớ 60 s rồi dò lại (chạy migration
//   xong tối đa 1 phút là nhận, không restart BE). Thiếu cột ⇒ đọc/ghi như cũ (1 loại ca / tuần).
let caCoLoai = false;
let caDoLuc = 0;
async function caTuanCoLoaiChuyen() {
  if (caCoLoai) return true;
  if (Date.now() - caDoLuc < 60000) return false;
  try {
    const { rows } = await query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='cai_dat_ca_tuan' AND column_name='loai_chuyen'");
    caCoLoai = rows.length > 0;
  } catch (e) { caCoLoai = false; }
  caDoLuc = Date.now();
  return caCoLoai;
}

// Mig 125 (08/11/2026): `ca_dem` 'SAU' | 'TRUOC' — ca qua nửa đêm thuộc ngày bắt đầu / ngày kết thúc (`utils/ca.js`).
//   Dò cột, nhớ 60 giây CẢ HAI chiều (rollback bỏ cột thì lượt sau tự thôi đọc — không làm hỏng `caModeMap`).
let caCoDem = false;
let caDemDoLuc = 0;
async function caTuanCoCaDem() {
  if (Date.now() - caDemDoLuc < 60000) return caCoDem;
  try {
    const { rows } = await query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='cai_dat_ca_tuan' AND column_name='ca_dem'");
    caCoDem = rows.length > 0;
  } catch (e) { caCoDem = false; }
  caDemDoLuc = Date.now();
  return caCoDem;
}

async function listCaTuan() {
  try {
    const [coLoai, coDem] = await Promise.all([caTuanCoLoaiChuyen(), caTuanCoCaDem()]);
    const { rows } = await query(
      `SELECT id, nam, tuan, loai_ca, ghi_chu, updated_date, ${coLoai ? 'loai_chuyen' : "''::text AS loai_chuyen"},
              ${coDem ? 'ca_dem' : "'SAU'::text AS ca_dem"}
       FROM cai_dat_ca_tuan ORDER BY nam DESC, tuan DESC${coLoai ? ', loai_chuyen' : ''}`.replace(/\s+/g, ' ')
    );
    return rows;
  } catch (e) { return []; }
}

// Map "nam-tuan" (dòng CHUNG) / "nam-tuan|MAY" (dòng riêng loại chuyền) → loai_ca. Đọc qua
// `utils/ca.js loaiCaCua` — đừng `get()` thẳng. Rỗng nếu bảng chưa có.
// `map.caDem` (mig 125) = Map cùng khóa → 'SAU' | 'TRUOC' (đọc qua `utils/ca.js loaiCaChiTiet` / `caDemCua`).
async function caModeMap() {
  const map = new Map();
  map.caDem = new Map();
  try {
    const [coLoai, coDem] = await Promise.all([caTuanCoLoaiChuyen(), caTuanCoCaDem()]);
    const { rows } = await query(
      `SELECT nam, tuan, loai_ca${coLoai ? ', loai_chuyen' : ''}${coDem ? ', ca_dem' : ''} FROM cai_dat_ca_tuan`);
    rows.forEach((r) => {
      const khoa = `${r.nam}-${r.tuan}${r.loai_chuyen ? `|${r.loai_chuyen}` : ''}`;
      map.set(khoa, r.loai_ca);
      if (r.ca_dem === 'TRUOC') map.caDem.set(khoa, 'TRUOC');
    });
  } catch (e) { /* bảng chưa tạo → mặc định NGAN ở nơi dùng */ }
  return map;
}

// `loaiChuyen` '' = CHUNG. Lưu CHUNG ⇒ các dòng riêng Máy/Bàn/Robot cùng tuần cũng đổi theo (CHUNG = "cả xưởng đi ca
// này" — không có quyền DELETE nên không xóa dòng riêng được, đổi về cùng giá trị là tương đương). Dòng 'KHAC'
// (Gia công, Máy tròn, Logo, Ép — mặc định Hành chính, 09/10/2026) KHÔNG đổi theo.
// `caDem` (mig 125) 'SAU' | 'TRUOC' | undefined (= giữ giá trị đang có; dòng mới ⇒ 'SAU'). Lưu CHUNG ⇒ kéo luôn ca đêm
//   của các dòng riêng Máy/Bàn/Robot (như loại ca).
async function upsertCaTuan({ nam, tuan, loaiCa, ghiChu, loaiChuyen = '', caDem }, actorId) {
  const [coLoai, coDem] = await Promise.all([caTuanCoLoaiChuyen(), caTuanCoCaDem()]);
  const ghiDem = coDem && (caDem === 'SAU' || caDem === 'TRUOC');
  if (!coLoai) {
    const { rows } = await query(
      `INSERT INTO cai_dat_ca_tuan (nam, tuan, loai_ca, ghi_chu, created_by, updated_by, updated_date)
       VALUES ($1,$2,$3,$4,$5,$5, now())
       ON CONFLICT (nam, tuan) DO UPDATE
         SET loai_ca = EXCLUDED.loai_ca, ghi_chu = EXCLUDED.ghi_chu,
             updated_by = EXCLUDED.updated_by, updated_date = now()
       RETURNING id, nam, tuan, loai_ca, ghi_chu, ''::text AS loai_chuyen`.replace(/\s+/g, ' '),
      [nam, tuan, loaiCa, ghiChu || null, actorId]
    );
    return rows[0];
  }
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO cai_dat_ca_tuan (nam, tuan, loai_chuyen, loai_ca, ghi_chu, created_by, updated_by, updated_date${ghiDem ? ', ca_dem' : ''})
       VALUES ($1,$2,$3,$4,$5,$6,$6, now()${ghiDem ? ', $7' : ''})
       ON CONFLICT (nam, tuan, loai_chuyen) DO UPDATE
         SET loai_ca = EXCLUDED.loai_ca, ghi_chu = EXCLUDED.ghi_chu,${ghiDem ? ' ca_dem = EXCLUDED.ca_dem,' : ''}
             updated_by = EXCLUDED.updated_by, updated_date = now()
       RETURNING id, nam, tuan, loai_chuyen, loai_ca, ghi_chu${coDem ? ', ca_dem' : ''}`.replace(/\s+/g, ' '),
      [nam, tuan, loaiChuyen || '', loaiCa, ghiChu || null, actorId, ...(ghiDem ? [caDem] : [])]
    );
    if (!loaiChuyen) {
      await client.query(
        `UPDATE cai_dat_ca_tuan SET loai_ca = $3,${ghiDem ? ' ca_dem = $5,' : ''} updated_by = $4, updated_date = now()
          WHERE nam = $1 AND tuan = $2 AND loai_chuyen NOT IN ('', 'KHAC')
            AND (loai_ca <> $3${ghiDem ? ' OR ca_dem <> $5' : ''})`.replace(/\s+/g, ' '),
        [nam, tuan, loaiCa, actorId, ...(ghiDem ? [caDem] : [])]);
    }
    return rows[0];
  });
}

// DANH SÁCH RELEASE — cho modal/report + Excel/In. IPS-safe (SQL gộp 1 dòng, không comment `--`).
//
// ⚠⚠ MỖI (LỆNH × PHẦN IN) = 1 DÒNG (fix 2026-08-12). Bản cũ dùng `JOIN LATERAL (… LIMIT 1)` nên
//   **lệnh GOM SET chỉ hiện ĐÚNG 1 phần in**, các phần in còn lại biến mất khỏi cả bảng lẫn số
//   "Tổng phần". Đo prod 12/08: 29/134 lệnh của ngày là gom set ⇒ đúng phải 174 dòng, đang ra 134
//   (thiếu 40 phần in). Xưởng in theo code phần nên thiếu dòng là thiếu việc.
//   · `sl_release_phan` / `slnv` TÁCH THEO PHẦN IN (Σ `lenh_sx_dot_vai.so_luong` và Σ `so_luong_vai_ve`
//     của các đợt vải thuộc phần in đó trong lệnh này) ⇒ Σ các dòng = ĐÚNG `so_luong_release` của lệnh,
//     không đếm trùng khi cộng tổng.
//   · `sl_da_in` / `sl_da_giao` chỉ tính được ở mức LỆNH (bảng `tem` KHÔNG lưu đợt vải/phần in —
//     giới hạn đã biết, xem DATABASE.md §4) ⇒ service chỉ để số này ở DÒNG ĐẦU của mỗi lệnh, dòng
//     sau bỏ trống để không ai cộng dồn thành số sai.
//
// `mode`: 'KE_HOACH' (mặc định) = lọc theo `ngay_ke_hoach` (ngày hàng lên chuyền — dùng để in phiếu
//   release) · 'RELEASE' = lọc theo ngày TẠO LỆNH (ngày bấm Release 1) ⇒ khớp đúng với sidebar
//   "Đã hoàn thành" của màn Release 1.
// Đợt (ĐÃ RELEASE) có xác nhận mục `ma` còn hiệu lực: dòng TỔNG của phần in DAT, hoặc dòng RIÊNG của đợt
// (`ready_xac_nhan_dot`) DAT. ⚠ CỐ Ý KHÔNG dùng `tech.dotMucDatSql`: luật đó so thêm mốc `tg_chuyen_ready`
//   để phân biệt đợt MỚI về sau lần xác nhận (câu hỏi của màn READY). Đợt đã nằm trong lệnh thì chắc chắn
//   đã qua READY; dữ liệu trước mig 056 có `tg_chuyen_ready` điền bù SAU ngày xác nhận ⇒ luật mốc trả
//   "chưa" oan (đã gặp trên THLA_TEST 06/10/2026). Dòng tổng đang HUY (Mở READY / trả về KT) ⇒ rỗng = đúng hiện trạng.
const daXacNhanMucSql = (dvAlias, ma) => `(EXISTS (SELECT 1 FROM ket_qua_checkpoint zrk JOIN checkpoint zrc ON zrc.id = zrk.checkpoint_id AND zrc.ma_checkpoint = '${ma}' WHERE zrk.phan_in_id = ${dvAlias}.phan_in_id AND zrk.trang_thai = 'DAT') OR EXISTS (SELECT 1 FROM ready_xac_nhan_dot zrx JOIN checkpoint zrxc ON zrxc.id = zrx.checkpoint_id AND zrxc.ma_checkpoint = '${ma}' WHERE zrx.dot_vai_ve_id = ${dvAlias}.id AND zrx.trang_thai = 'DAT'))`;

// ⚠ CỘT THEO MẪU "BẢNG CHECKLIST RELEASE" (06/10/2026, người dùng chốt "điền sẵn từ MES"):
//   · mức PHẦN IN (trong lệnh): `tinh_chat_in` · `han_giao` (hạn hoàn thành = hạn giao sớm nhất các đợt của
//     phần in trong lệnh) · `khuon_ok`/`muc_ok` = MỌI đợt của phần in trong lệnh đã có xác nhận mục đó
//     (`daXacNhanMucSql`).
//   · mức LỆNH: `dinh_muc_gio` (chuyền) · `to_in` (tổ in phiếu gần nhất) · `tho_in` (phân công) · cờ test
//     (`test_qa_dat` · `test_kd_cho_in` · `test_loi`) · sổ cái tem `tl.*` — Đạt/Sửa đạt/Hủy chỉ tính TEM GỐC
//     (tem 17 con mang sẵn phần sửa đạt — cộng là đếm đôi), OQC = Σ `sl_oqc_dat` mọi tem (cả lô qua giao),
//     cùng công thức thẻ trạm "Hành trình phần in" (`orders.repository qtySql`). Tem không lưu phần in ⇒ số
//     mức lệnh chỉ để ở DÒNG ĐẦU của lệnh (service).
// 'IN_TEM' (26/10/2026 — Danh sách release của Sản xuất) = lệnh có TEM GỐC (sống, không phải tem `HT-` của script) thuộc
//   NGÀY SẢN XUẤT trong khoảng [$1, $2] = ngày trong mã ngày ca của tem (ca trước / ca sau — `utils/ngaySxTem.js`).
//   ⚠ Tập lệnh lấy bằng 1 CÂU RIÊNG rồi lọc `ls.id = ANY(...)` (lọc thẳng trên bảng gốc như ngày kế hoạch). Viết thành
//   EXISTS / IN-subquery trong câu chính thì planner tính các LATERAL cho MỌI lệnh trước khi lọc — đo prod 26/10/2026:
//   1–4 s cho 33 dòng. Chế độ này cũng KHÔNG tính `giai_doan_hien_tai` (`dominantStageScalar` nặng với phần in đang sản
//   xuất) — người gọi duy nhất (`production/dsReleaseSx`) tự tính trạng thái theo CHÍNH lệnh.
async function releaseListByDate(date, mode = 'KE_HOACH', denNgay = null) {
  const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
  let thamSo = [date];
  if (mode === 'IN_TEM') {
    const { rows: ids } = await query(
      `SELECT DISTINCT psn.lenh_san_xuat_id AS id FROM tem tn JOIN phieu_san_xuat psn ON psn.id = tn.phieu_san_xuat_id
        WHERE tn.trang_thai <> 'HUY' AND tn.tem_goc_id IS NULL AND tn.ma_tem NOT LIKE 'HT-%'
          AND ${temTrongKySql('tn', '$1', '$2')}`.replace(/\s+/g, ' '),
      [date, denNgay || date]
    );
    if (!ids.length) return [];
    thamSo = [ids.map((x) => x.id)];
  }
  const dkNgay = mode === 'RELEASE'
    ? `(ls.created_date ${VN})::date = $1::date`
    : mode === 'IN_TEM' ? 'ls.id = ANY($1::uuid[])' : 'ls.ngay_ke_hoach = $1::date';
  return docDongRelease(`ls.trang_thai <> 'HUY' AND ${dkNgay}`, thamSo, { tinhGiaiDoan: mode !== 'IN_TEM' });
}

// Lệnh HỦY VÌ BỊ GỘP (audit `GOP_VAO_LENH`) có ngày kế hoạch (`KE_HOACH`) / ngày release (`RELEASE`) = `date` — phần kế
//   hoạch gốc mà Sản xuất đã chạy chung trong lệnh khác (`planning/keHoachGoc.js`).
async function lenhGopTheoNgay(date, mode = 'KE_HOACH') {
  const dk = mode === 'RELEASE'
    ? "(ls.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date" : 'ls.ngay_ke_hoach = $1::date';
  const { rows } = await query(
    `SELECT ls.id::text AS id FROM lenh_san_xuat ls
      WHERE ls.trang_thai = 'HUY' AND ${dk}
        AND EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'GOP_VAO_LENH'
                     AND a.id_ban_ghi = ls.id::text)`.replace(/\s+/g, ' '),
    [date]
  );
  return rows.map((r) => r.id);
}

// Dòng Danh sách release của các lệnh `ids` (kể cả lệnh HỦY) — cùng câu với `releaseListByDate`.
async function dongReleaseTheoLenh(ids) {
  if (!ids || !ids.length) return [];
  return docDongRelease('ls.id = ANY($1::uuid[])', [ids], { tinhGiaiDoan: true });
}

// ─── HỦY KẾ HOẠCH ĐÃ GỘP, GIỮ SẢN XUẤT (02/12/2026 — `planning.service huyKeHoachGop`) ─────────────────────────────
// Lần gộp MỚI NHẤT của lệnh `id` (`GOP_VAO_LENH`): { thoi_gian, vao_lenh_id } | null.
async function gopMoiNhatTx(client, id) {
  const { rows } = await client.query(
    `SELECT a.thoi_gian, a.gia_tri_moi->>'vao_lenh_id' AS vao_lenh_id FROM audit_log a
      WHERE a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = $1 AND a.hanh_dong = 'GOP_VAO_LENH'
      ORDER BY a.thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '), [String(id)]);
  return rows[0] || null;
}
// Khóa lệnh NGUỒN rồi đọc: kế hoạch của nó (ngày / giờ / chuyền / SL = Σ dòng đợt — lệnh HỦY vì gộp giữ nguyên dòng đợt), lần gộp
//   mới nhất, và vết tách / hủy kế hoạch SAU lần gộp đó (`sau_gop`).
async function docNguonGopTx(client, id) {
  const { rows } = await client.query(
    `SELECT ls.id::text AS id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.ngay_ke_hoach, ls.tg_bd_kh, ls.tg_kt_kh,
            (SELECT cs.ma_chuyen FROM chuyen_san_xuat cs WHERE cs.id = ls.chuyen_id) AS ma_chuyen,
            COALESCE((SELECT SUM(COALESCE(x.so_luong,0)) FROM lenh_sx_dot_vai x WHERE x.lenh_san_xuat_id = ls.id),0)::int AS sl
       FROM lenh_san_xuat ls WHERE ls.id = $1 FOR UPDATE OF ls`.replace(/\s+/g, ' '), [id]);
  const s = rows[0];
  if (!s) return null;
  s.gop = await gopMoiNhatTx(client, id);
  s.sau_gop = null;
  if (s.gop) {
    const { rows: sau } = await client.query(
      `SELECT a.hanh_dong FROM audit_log a WHERE a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = $1
          AND a.hanh_dong IN ('TACH_LENH_GOP', 'HUY_KE_HOACH_GOP') AND a.thoi_gian > $2
        ORDER BY a.thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '), [String(id), s.gop.thoi_gian]);
    s.sau_gop = sau[0] ? sau[0].hanh_dong : null;
  }
  return s;
}
// Đi theo chuỗi gộp từ `id` tới lệnh CÒN SỐNG (không HUY) — lệnh đang mang SL: { id, ma_lenh_san_xuat, trang_thai } | null.
async function lenhSongTheoGopTx(client, id) {
  let x = id ? String(id) : null;
  for (let i = 0; i < 20 && x; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const r = (await client.query('SELECT id::text AS id, ma_lenh_san_xuat, trang_thai FROM lenh_san_xuat WHERE id = $1', [x])).rows[0];
    if (!r) return null;
    if (r.trang_thai !== 'HUY') return r;
    // eslint-disable-next-line no-await-in-loop
    const g = await gopMoiNhatTx(client, x);
    x = g ? g.vao_lenh_id : null;
  }
  return null;
}
async function ghiHuyKeHoachGopTx(client, id, cu, moi, actorId) {
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('lenh_san_xuat', $1, 'HUY_KE_HOACH_GOP', $2::jsonb, $3::jsonb, $4, clock_timestamp(), $4)`.replace(/\s+/g, ' '),
    [String(id), JSON.stringify(cu), JSON.stringify(moi), actorId]);
}

// Audit gộp lệnh + sửa kế hoạch của các lệnh `ids` (`planning/keHoachGoc.js`).
async function auditGopLenh(ids, hanhDong) {
  if (!ids || !ids.length) return [];
  const { rows } = await query(
    `SELECT a.id_ban_ghi AS lenh_id, a.hanh_dong, a.thoi_gian, a.gia_tri_cu, a.gia_tri_moi
       FROM audit_log a
      WHERE a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = ANY($1::text[]) AND a.hanh_dong = ANY($2::text[])
      ORDER BY a.thoi_gian`.replace(/\s+/g, ' '),
    [ids.map(String), hanhDong]
  );
  return rows;
}

// Mã · trạng thái · SL (Σ `lenh_sx_dot_vai`, lệnh HỦY giữ nguyên dòng đợt của nó) của các lệnh `ids`.
async function slLenhTheoId(ids) {
  if (!ids || !ids.length) return [];
  const { rows } = await query(
    `SELECT ls.id::text AS id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.ngay_ke_hoach,
            COALESCE((SELECT SUM(COALESCE(x.so_luong,0)) FROM lenh_sx_dot_vai x WHERE x.lenh_san_xuat_id = ls.id),0)::int AS sl
       FROM lenh_san_xuat ls WHERE ls.id = ANY($1::uuid[])`.replace(/\s+/g, ' '),
    [ids]
  );
  return rows;
}

// Câu đọc dòng Danh sách release theo điều kiện `dk` trên `ls` (tham số `thamSo`).
// `phuong_an_in` = PA THEO CÔNG ĐOẠN CỦA LỆNH (lệnh ép ủi ⇒ Ép / Logo — `paCongDoanSql`), cùng nguồn cột PA của Lập lại KH /
//   Release 2 / Test Run; panel tra cứu phần in hiện số này (PA của HSKT là PA công đoạn In — lệnh ép kiếng ủi ra "Bàn" là sai).
async function docDongRelease(dk, thamSo, { tinhGiaiDoan = true } = {}) {
  // `tho_in_kh` (mig 111) = thợ in KẾ HOẠCH chọn lúc Release 1; cột "Thợ in" hiện phân công thật trước, chưa có thì kế hoạch.
  const colTho = (await coCotThoInKh()) ? 'ls.tho_in_kh' : 'NULL::text AS tho_in_kh';
  // 4 giá của phần in (mig 113, ERP `GiaIn`/`Giaep`/`giainkieng`/`Dongia`) — cột "Doanh thu" = `don_gia` × SL release của dòng (`sl_release_phan`); thiếu cột ⇒ NULL.
  const colGia = await cotGiaSql('pin');
  // Định mức kế hoạch của lệnh (mig 129, SP / giờ) — `dinh_muc_kh`; `cs.dinh_muc_gio` bên dưới là định mức CHUYỀN.
  const colDm = await cotDinhMucSql('ls');
  const sql = `
    SELECT ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.so_luong_release, ls.ngay_ke_hoach, ls.created_date,
           ls.tg_bd_kh, ls.tg_kt_kh, ls.giai_doan, ls.trang_thai AS lenh_trang_thai, ${colTho}, ${colDm},
           pin.id AS phan_in_id, ${colGia},
           ${tinhGiaiDoan ? dominantStageScalar('pin.id') : 'NULL::text'} AS giai_doan_hien_tai,
           cs.ma_chuyen, cs.ten_chuyen, cs.dinh_muc_gio, lc.ma_loai AS ma_loai_chuyen, lc.ten_loai AS ten_loai_chuyen,
           pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.so_luong_don_hang, pin.tinh_chat_in,
           ${paCongDoanSql(HSKT_SUB('pin.id', 'h.phuong_an_in'), 'ls.giai_doan', 'pin.id')} AS phuong_an_in,
           mh.ma_hang, mh.ten_ma_hang, dh.ma_don_hang, dh.so_po, kh.ten_khach_hang,
           u.ho_ten AS owner,
           pv.sl_release_phan, pv.slnv, pv.han_giao, pv.khuon_ok, pv.muc_ok,
           count(*) OVER (PARTITION BY ls.id)::int AS so_phan_in,
           tl.sl_da_in, tl.sl_da_giao, tl.sl_dat, tl.sl_sua_dat, tl.sl_huy, tl.sl_oqc,
           (SELECT string_agg(DISTINCT pc.tho_in, ', ') FROM phieu_san_xuat ps2 JOIN phan_cong_san_xuat pc ON pc.phieu_san_xuat_id=ps2.id WHERE ps2.lenh_san_xuat_id=ls.id AND COALESCE(pc.tho_in,'')<>'') AS tho_in,
           (SELECT ti.ma_to FROM phieu_san_xuat ps3 JOIN to_in ti ON ti.id=ps3.to_in_id WHERE ps3.lenh_san_xuat_id=ls.id ORDER BY ps3.tg_bd DESC NULLS LAST LIMIT 1) AS to_in,
           EXISTS (SELECT 1 FROM ket_qua_checkpoint kt JOIN checkpoint ct ON ct.id=kt.checkpoint_id AND ct.ma_checkpoint='TEST_QA' WHERE kt.lenh_san_xuat_id=ls.id AND kt.trang_thai='DAT') AS test_qa_dat,
           EXISTS (SELECT 1 FROM test_run tr WHERE tr.lenh_san_xuat_id=ls.id AND tr.ket_qua='${KET_QUA_IN_KHONG_DAT}') AS test_kd_cho_in,
           EXISTS (SELECT 1 FROM test_run tr WHERE tr.lenh_san_xuat_id=ls.id AND tr.ket_qua='CO_LOI') AS test_loi
    FROM lenh_san_xuat ls
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
    JOIN LATERAL (SELECT dv.phan_in_id, COALESCE(SUM(lsd.so_luong),0)::int AS sl_release_phan, COALESCE(SUM(dv.so_luong_vai_ve),0)::int AS slnv,
                         min(dv.han_giao_hang) AS han_giao,
                         bool_and(${daXacNhanMucSql('dv', 'KHUON')}) AS khuon_ok,
                         bool_and(${daXacNhanMucSql('dv', 'MUC')}) AS muc_ok
                    FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id WHERE lsd.lenh_san_xuat_id=ls.id GROUP BY dv.phan_in_id) pv ON true
    LEFT JOIN LATERAL (SELECT COALESCE(SUM(t.so_luong),0)::int AS sl_da_in, COALESCE(SUM(t.sl_da_giao),0)::int AS sl_da_giao,
                              COALESCE(SUM(t.sl_kcs_dat) FILTER (WHERE t.tem_goc_id IS NULL),0)::int AS sl_dat,
                              COALESCE(SUM(t.sl_sua_dat) FILTER (WHERE t.tem_goc_id IS NULL),0)::int AS sl_sua_dat,
                              COALESCE(SUM(COALESCE(t.sl_kcs_huy,0) + COALESCE(t.sl_sua_huy,0)) FILTER (WHERE t.tem_goc_id IS NULL),0)::int AS sl_huy,
                              COALESCE(SUM(t.sl_oqc_dat),0)::int AS sl_oqc
                         FROM phieu_san_xuat ps JOIN tem t ON t.phieu_san_xuat_id=ps.id WHERE ps.lenh_san_xuat_id=ls.id AND t.trang_thai<>'HUY') tl ON true
    JOIN phan_in pin ON pin.id = pv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    LEFT JOIN nguoi_dung u ON u.id = ls.created_by
    WHERE ${dk}
    ORDER BY cs.ten_chuyen NULLS LAST, kh.ten_khach_hang, dh.ma_don_hang, ls.created_date, ls.id, pin.ma_phan`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), thamSo);
  return rows;
}

// SL ĐÃ IN / SL GIAO THEO CODE PHẦN (29/10/2026, người dùng: "phải lấy theo code phần — đợt vải trước của phần đó đã in
//   hay đã giao thì phải hiện ở đây, đang toàn bộ bằng 0"): Σ tem của MỌI lệnh còn sống chứa phần in (cả đợt trước) —
//   đã in = tem GỐC chưa hủy (`so_luong`), giao = `sl_da_giao` mọi tem chưa hủy. Cùng cách `production/dsReleaseSx` (lệnh
//   gom set cũ: tem của lệnh tính cho mọi phần in của lệnh — tem không lưu phần in). Giao: phần in 2 công đoạn chỉ đếm tem công
//   đoạn đi giao (`lenhTinhGiaoSql`, 16/12/2026).
async function daInGiaoTheoPhanIn(pinIds) {
  if (!pinIds || !pinIds.length) return new Map();
  const { rows } = await query(
    `WITH p AS (SELECT DISTINCT dv.phan_in_id, lsd.lenh_san_xuat_id AS lenh_id
                  FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
                  JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
                 WHERE ls.trang_thai <> 'HUY' AND dv.phan_in_id = ANY($1::uuid[]))
     SELECT p.phan_in_id,
            COALESCE(SUM(t.so_luong) FILTER (WHERE t.tem_goc_id IS NULL), 0)::int AS da_in,
            COALESCE(SUM(t.sl_da_giao) FILTER (WHERE ${lenhTinhGiaoSql('ls', 'p.phan_in_id')}), 0)::int AS da_giao
       FROM p JOIN lenh_san_xuat ls ON ls.id = p.lenh_id JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = p.lenh_id
       JOIN tem t ON t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY'
      GROUP BY p.phan_in_id`.replace(/\s+/g, ' '),
    [pinIds]
  );
  return new Map(rows.map((r) => [r.phan_in_id, r]));
}

// ----- Trả về Kỹ thuật (Release 1 → READY) -----
async function phanInIdByDotVai(dotVaiId) {
  const { rows } = await query('SELECT phan_in_id FROM dot_vai_ve WHERE id = $1', [dotVaiId]);
  return rows[0] ? rows[0].phan_in_id : null;
}
// `gd` (14/11/2026): chỉ xét lệnh của công đoạn đó (dòng Ép/Logo ở Release 1 trả về KT khi phần in đã release).
async function dotVaiReleasedOne(dotVaiId, gd = GD_IN) {
  const { rows } = await query(
    `SELECT EXISTS(SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id WHERE lsd.dot_vai_ve_id=$1 AND ls.trang_thai<>'HUY' AND ${gdSql('ls')} = '${chuanGd(gd)}') AS e`,
    [dotVaiId]
  );
  return !!rows[0].e;
}
async function auditTraVeKyThuat(pinId, dotVaiId, lyDo, actorId) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by) VALUES ('phan_in',$1,'TRA_VE_KY_THUAT',$2::jsonb,$3,now(),$3)`,
    [String(pinId), JSON.stringify({ dot_vai_id: dotVaiId, ly_do: (lyDo || '').trim() || null }), actorId]
  );
}

// ─── BTP KHÁC KẾ HOẠCH (mig 120, 28/10/2026) — trang *Hệ thống › BTP khác kế hoạch* ───────────────────────────────
// Tìm phần in (code phần / mã TDTHĐH / mã hàng / màu, ≤ 20 phần in) ⇒ mọi đợt vải SỐNG kèm SL vải · đã release · cờ ·
// "còn release" (cùng luật Release 1) · các lệnh đã release · có kế hoạch tạm không.
async function timBtpKhacKh(q) {
  const { sqlKhopMa } = require('../../utils/maPhanIn');
  const ma = String(q || '').trim();
  if (ma.length < 3) return [];
  const DA = DA_REL;
  const { rows } = await query(
    `WITH p AS (
       SELECT pin.id FROM phan_in pin
        WHERE pin.dang_hoat_dong AND (upper(pin.ma_phan) = upper($1) OR ${sqlKhopMa('pin.barcode', '$1')}
              OR pin.ma_phan ~* $2)
        ORDER BY (upper(pin.ma_phan) = upper($1)) DESC, pin.ma_phan LIMIT 20)
     SELECT pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.so_luong_don_hang,
            mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
            dv.id AS dot_vai_id, dv.ma_dot_vai, COALESCE(dv.so_luong_vai_ve,0)::int AS so_luong_vai_ve,
            dv.ngay_vai_ve, dv.han_giao_hang, dv.nha_gia_cong, ldv.ten_loai AS loai_dot_vai,
            dv.tg_chuyen_ready IS NOT NULL AS da_len_ready,
            ${coBtpSql('dv')} AS btp_khac_kh, ${soDauSql('dv')} AS so_dau_btp,
            COALESCE((SELECT SUM(COALESCE(k.so_luong,0)) FROM ke_hoach_tam k WHERE k.dot_vai_ve_id = dv.id AND k.trang_thai = 'CHO'
                        AND ${khtLaGdSql('k')}),0)::int AS sl_ke_hoach_tam,
            (to_jsonb(dv)->>'btp_khac_kh_tg')::timestamptz AS btp_khac_kh_tg,
            nd.ho_ten AS btp_khac_kh_nguoi,
            ${DA}::int AS da_release,
            ${conReleaseSql('dv', DA)}::int AS con_release,
            EXISTS (SELECT 1 FROM ke_hoach_tam kht WHERE kht.dot_vai_ve_id = dv.id AND kht.trang_thai = 'CHO' AND ${khtLaGdSql('kht')}) AS co_ke_hoach_tam,
            COALESCE((SELECT json_agg(json_build_object('ma', ls.ma_lenh_san_xuat, 'sl', lsd.so_luong, 'trang_thai', ls.trang_thai,
                                                         'chuyen', cs.ma_chuyen, 'ngay', ls.ngay_ke_hoach) ORDER BY ls.created_date)
                        FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
                        LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
                       WHERE lsd.dot_vai_ve_id = dv.id AND ls.trang_thai <> 'HUY'), '[]'::json) AS lenh
       FROM p JOIN phan_in pin ON pin.id = p.id
       JOIN ma_hang mh ON mh.id = pin.ma_hang_id
       JOIN don_hang dh ON dh.id = mh.don_hang_id
       JOIN khach_hang kh ON kh.id = dh.khach_hang_id
       JOIN dot_vai_ve dv ON dv.phan_in_id = pin.id AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY')
       LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
       LEFT JOIN nguoi_dung nd ON nd.id = (to_jsonb(dv)->>'btp_khac_kh_boi')::uuid
      ORDER BY pin.ma_phan, dv.ngay_vai_ve NULLS LAST, dv.ma_dot_vai`.replace(/\s+/g, ' '),
    [ma, mauTim(ma)]
  );
  return rows;
}

// Khóa 1 đợt vải + đọc lại số trong transaction (thêm / bỏ đầu BTP ở trang Hệ thống — ghi qua `btpKhacKh.datSoDauTx`).
async function docDotBtpTx(client, dotVaiId) {
  const { rows } = await client.query(
    `SELECT dv.id::text AS id, dv.ma_dot_vai, ${soDauSql('dv')} AS so_dau_btp, COALESCE(dv.so_luong_vai_ve,0)::int AS so_luong,
            dv.trang_thai, pin.ma_phan,
            ${DA_REL}::int AS da_release
       FROM dot_vai_ve dv JOIN phan_in pin ON pin.id = dv.phan_in_id
      WHERE dv.id = $1 FOR UPDATE OF dv`.replace(/\s+/g, ' '),
    [dotVaiId]
  );
  return rows[0] || null;
}

module.exports = {
  // Mảnh SQL thông tin phần in đại diện của lệnh (alias `ls`) — dùng lại ở `production/theoDoiTo.js` (21/10/2026).
  PHAN_INFO_LATERAL,
  releaseListByDate, daInGiaoTheoPhanIn, lenhGopTheoNgay, dongReleaseTheoLenh, auditGopLenh, slLenhTheoId,
  docNguonGopTx, lenhSongTheoGopTx, ghiHuyKeHoachGopTx,
  phanInIdByDotVai, dotVaiReleasedOne, auditTraVeKyThuat,
  listCaTuan, caModeMap, upsertCaTuan, caTuanCoLoaiChuyen, caTuanCoCaDem,
  listRelease1Candidates, phanInDangOGnTheoDot, release1HistoryByDate, nextMaLenh, nextMaLenhTx, createLenh,
  release1DoneByDate, planDoneByDate, testDoneByDate,
  testedDotVaiIds, getDotVaiQty, getDotVaiRemaining, khoaConReleaseTx, getDotVaiForCompose, getPainVsChuyen, phanInDangChay, lenhDangChayCuaPhanIn, addLenhDotVai, dotVaiAlreadyReleased,
  activateEpUi, getLenhGiaiDoan, getChuyenLoai,
  listGopCandidates, getDotVaiForMerge, adjustDotVaiQty, markDotVaiGop, insertGopHistory, gopHistoryByDate,
  listTestRunCandidates, listRelease2Candidates, getLenhBasic, phanInChuyenCuaLenh, doiChuyenLenhTx, getLenhDotVai, dotVaiIdsByLenh, getTestRuns,
  getLenhTestStatus, insertTestRun, insertTestRunTx, upsertLenhResult, insertStatusLog, setLenhTrangThai,
  testRunHistoryByDate, testRunsByLenh,
  KET_QUA_IN_KHONG_DAT, OWNER_CHO_IN_SQL, usersByUsernames, logInKhongDatTx,
  listReplanCandidates, listReplanIds, listReplanMaQuet, getLenhForReplan, getReplanDotVai, updateReleaseTx, updateLenhPlan, setLenhTrangThaiTx, logPlanChange, planHistoryByDate,
  phanInRowsByLenh,
  listGiaCongLenh, getGiaCongLenh, listGiaCongHistory, giaCongPhanInRows, temCoCotDotVai,
  listGiaCongTemCancelable, getGiaCongTem, cancelGiaCongTemTx, logGiaCongTraLai,
  upsertKeHoachTam, listKeHoachTamRows, keHoachTamTheoDoi, getKeHoachTam, getOpenSetOfDotVai, updateKeHoachTam, deleteKeHoachTam, deleteKeHoachTamByDotVai,
  lenhMoiNhatCuaDotVai,
  logKeHoachTam, keHoachTamHistoryByDate, keHoachTamDoneByDate,
  listCancelableLenh, getLenhForCancel, cancelLenhOrder, cancelReadyQcForDotVai, logLenhCancel,
  cancelPhieuTemByLenhTx, docLenhMoLaiTx, moLaiLenhTx,
  cancelReadyItemsByPhanIn, cancelTestResults, coKetQuaTest, testRunsChoHuy, huyTestRunsTx, phanInIdsByLenh, lenhChoKyThuat, lenhBoQuaTestRun,
  listLenhTraVeKh, dotPhanInCuaLenh, setThoInKh,
  listLanTestChoHuy, getLanTestForHuy,
  // Luật "lệnh đang chờ kỹ thuật làm lại" — bảng theo dõi Dashboard (siso) dùng để loại lệnh này khỏi nghẽn Test Run.
  CHO_KY_THUAT_SQL,
  listReleasableSets, getOpenSetMembers, getSetForRelease, getSetMembersForRelease, markSetReleased, logGomSetReleased,
  dongSetDaReleaseHet,
  timBtpKhacKh, docDotBtpTx,
};
