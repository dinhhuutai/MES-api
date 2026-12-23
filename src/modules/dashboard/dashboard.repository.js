'use strict';

const { query } = require('../../config/db');
const { chuyenTemSql } = require('../../utils/temChuyen');
const ordersRepo = require('../orders/orders.repository');
const { dotStageCase, readyFallback, ORDER_SQL_ARRAY } = require('../../utils/stage');
const { thuTuLenhDotSql } = require('../../utils/luongSanXuat');
const { techDoneSql, mocDotMucSql, qcDotSql, ktTraVeSql, hsktMocPinSql } = require('../../utils/tech');
const { slaReadyHanSql, canhBaoReadyHanSql, slaQcReadySql, slaTestRunSql, canhBaoTestRunSql, gioSxKhSql, giaHanTraVeKtSql, giaHanTestRunLaiSql,
  slaPhutTheoMaSql, hanSxDangChaySql, hanReadyMucSql, paPinSql } = require('../../utils/slaTheoGio');
const { LENH_CHO_KH_SQL, MOC_TRA_VE_KH_SQL, LOAI_TRA_VE_KH } = require('../../utils/traVeKeHoach');
// Hiển thị theo PHƯƠNG ÁN IN — cấu hình động từng trang (mig 067), mặc định BẬT HẾT = không lọc.
const { dkTrang } = require('../../utils/phuongAnIn');
const { maTemUngVien } = require('../../utils/temPrefix');
const { mauTim } = require('../../utils/timKiem');
const { kcsTachIdSql, slKcsTachSql } = require('../../utils/temCon');

// "Đủ mục KT" (READY) trong flowRows: dùng cờ hk/hf/hm của CTE `kt` + tên khách của đợt (b.ten_khach_hang).
// Khách II/AD: Khuôn không bắt buộc (chỉ cần Film + Mực). Xem utils/tech.js.
// 16/11/2026: + phần in ⇒ yêu cầu KT của công đoạn Ép/Logo theo tính chất in (`tech.ktYcSql`).
const KT_DONE_FLOW = techDoneSql('b.ten_khach_hang', 'COALESCE(kt.hk,false)', 'COALESCE(kt.hf,false)', 'COALESCE(kt.hm,false)', 'b.phan_in_id');

// Đợt vải gắn lệnh trên chuyền loại GIA_CONG (gia công) — KHÔNG tính nghẽn ở mọi trạm SAU release (sla_phut=0 ⇒ luôn OK;
//   23/12/2026, người dùng chốt: "gia công thì không vào nghẽn"; trước đó chỉ miễn ở OQC). READY / Release 1 vẫn tính.
const TRAM_TRUOC_RELEASE = "('OPEN','READY','RELEASE_1')";
// Lệnh GIA CÔNG (chuyền loại GIA_CONG hoặc lệnh đang ở nhà gia công): tem của nó (13 · HT) có `sl_kcs_dat` = SL hàng về
//   mà KHÔNG qua KCS ⇒ mọi số "KCS" của Dashboard BỎ HẲN tem gia công (21/12/2026, người dùng chốt).
const LENH_GIA_CONG = (ls) => `(${ls}.trang_thai='GIA_CONG' OR EXISTS (SELECT 1 FROM chuyen_san_xuat gcs JOIN loai_chuyen glc ON glc.id=gcs.loai_chuyen_id WHERE gcs.id=${ls}.chuyen_id AND glc.ma_loai='GIA_CONG'))`;
const GIA_CONG_DOT = (dv) => `EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id AND ls.trang_thai<>'HUY' JOIN chuyen_san_xuat cs ON cs.id=ls.chuyen_id JOIN loai_chuyen lc ON lc.id=cs.loai_chuyen_id WHERE lsd.dot_vai_ve_id=${dv} AND lc.ma_loai='GIA_CONG')`;

const groupMap = (rows, keyCol, valCol = 'n') =>
  rows.reduce((acc, r) => { acc[r[keyCol]] = Number(r[valCol]); return acc; }, {});

async function summary() {
  const [
    donHang, donHangTT, phanIn, lenhTT, temTT, xePhoi, giaoHangTT, giaoSl, kcs, oqc, nghen,
  ] = await Promise.all([
    query('SELECT count(*)::int AS n FROM don_hang'),
    query('SELECT trang_thai, count(*)::int AS n FROM don_hang GROUP BY trang_thai'),
    query(`SELECT
             count(*)::int AS total,
             count(*) FILTER (WHERE EXISTS (SELECT 1 FROM ket_qua_checkpoint kq JOIN checkpoint cp ON cp.id=kq.checkpoint_id
                WHERE kq.phan_in_id=pin.id AND cp.ma_checkpoint='QC_XAC_NHAN' AND kq.trang_thai='DAT'))::int AS ready,
             count(*) FILTER (WHERE pin.loi_nhuan IS NOT NULL)::int AS co_loi_nhuan
           FROM phan_in pin WHERE pin.dang_hoat_dong`),
    query("SELECT trang_thai, count(*)::int AS n FROM lenh_san_xuat GROUP BY trang_thai"),
    query('SELECT trang_thai, count(*)::int AS n FROM tem GROUP BY trang_thai'),
    query("SELECT count(*)::int AS n FROM tem_xe_phoi WHERE trang_thai='DANG_PHOI'"),
    query('SELECT trang_thai, count(*)::int AS n FROM giao_hang GROUP BY trang_thai'),
    query("SELECT COALESCE(SUM(gt.so_luong_giao),0)::int AS n FROM giao_hang_tem gt JOIN giao_hang gh ON gh.id=gt.giao_hang_id WHERE gh.trang_thai='DA_GIAO'"),
    query('SELECT count(*)::int AS n FROM kcs'),
    query("SELECT count(*) FILTER (WHERE ket_qua='DAT')::int AS dat, count(*) FILTER (WHERE ket_qua='KHONG_DAT')::int AS khong_dat FROM oqc"),
    query("SELECT count(*)::int AS n FROM nghen WHERE trang_thai='DANG_NGHEN'"),
  ]);

  return {
    don_hang: { total: donHang.rows[0].n, by_trang_thai: groupMap(donHangTT.rows, 'trang_thai') },
    phan_in: phanIn.rows[0],
    lenh: groupMap(lenhTT.rows, 'trang_thai'),
    tem: groupMap(temTT.rows, 'trang_thai'),
    xe_phoi: { dang_phoi: xePhoi.rows[0].n },
    giao_hang: { by_trang_thai: groupMap(giaoHangTT.rows, 'trang_thai'), tong_sl_da_giao: giaoSl.rows[0].n },
    chat_luong: { so_kcs: kcs.rows[0].n, oqc_dat: oqc.rows[0].dat, oqc_khong_dat: oqc.rows[0].khong_dat },
    nghen: { dang_nghen: nghen.rows[0].n },
  };
}

// Hoạt động gần đây — GỘP MỌI XÁC NHẬN checkpoint/checklist từ READY → Giao
// (ket_qua_checkpoint READY+Test · Release lệnh · bắt đầu SX · KCS/Sửa/OQC/QC in-line · Giao).
async function activity(limit = 20) {
  const sql = `
    WITH ev AS (
      SELECT COALESCE(k.tg_xac_nhan, k.created_date) AS tg,
             COALESCE(k.nguoi_xac_nhan_id, k.created_by) AS nguoi_id,
             'Xác nhận' AS loai,
             (cp.ten_checkpoint || COALESCE(' · ' || pi.ma_phan, ' · ' || l.ma_lenh_san_xuat, '')) AS mo_ta
      FROM ket_qua_checkpoint k
      JOIN checkpoint cp ON cp.id = k.checkpoint_id
      LEFT JOIN phan_in pi ON pi.id = k.phan_in_id
      LEFT JOIN lenh_san_xuat l ON l.id = k.lenh_san_xuat_id
      WHERE k.trang_thai = 'DAT'
        AND (k.phan_in_id IS NULL OR pi.dang_hoat_dong)
        AND (k.lenh_san_xuat_id IS NULL OR l.trang_thai <> 'HUY')
      UNION ALL
      SELECT ls.created_date, ls.created_by, 'Release', ('Release 1 · lệnh ' || ls.ma_lenh_san_xuat)
      FROM lenh_san_xuat ls WHERE ls.trang_thai <> 'HUY'
      UNION ALL
      SELECT a.thoi_gian, a.nguoi_thuc_hien_id, 'Release', ('Release 2 · lệnh ' || l.ma_lenh_san_xuat)
      FROM audit_log a JOIN lenh_san_xuat l ON l.id = a.id_ban_ghi::uuid
      WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'RELEASE_2' AND l.trang_thai <> 'HUY'
      UNION ALL
      SELECT ps.created_date, ps.created_by, 'Bắt đầu SX', ('Phiếu ' || ps.ma_phieu_san_xuat)
      FROM phieu_san_xuat ps WHERE ps.trang_thai <> 'HUY'
      UNION ALL
      SELECT k.created_date, k.created_by, 'KCS', ('Tem ' || t.ma_tem || ' · đạt ' || COALESCE(k.so_luong_dat,0))
      FROM kcs k JOIN tem t ON t.id = k.tem_id AND t.trang_thai <> 'HUY'
      UNION ALL
      SELECT s.created_date, s.created_by, 'Sửa', ('Tem ' || t.ma_tem || ' · đạt ' || COALESCE(s.so_luong_sua_dat,0))
      FROM sua s JOIN tem t ON t.id = s.tem_id AND t.trang_thai <> 'HUY'
      UNION ALL
      SELECT o.created_date, o.created_by, 'OQC', ('Tem ' || t.ma_tem || ' · ' || o.ket_qua)
      FROM oqc o JOIN tem t ON t.id = o.tem_id AND t.trang_thai <> 'HUY'
      UNION ALL
      SELECT q.created_date, q.created_by, 'QC in-line', ('Phiếu ' || ps.ma_phieu_san_xuat || ' · ' || q.ket_qua)
      FROM qc_in_line q JOIN phieu_san_xuat ps ON ps.id = q.phieu_san_xuat_id AND ps.trang_thai <> 'HUY'
      UNION ALL
      SELECT COALESCE(gh.ngay_giao::timestamptz, gh.created_date), gh.created_by, 'Giao', ('Phiếu giao ' || gh.ma_phieu_giao)
      FROM giao_hang gh WHERE gh.trang_thai = 'DA_GIAO'
    )
    SELECT ev.tg, ev.loai, ev.mo_ta, u.ho_ten AS nguoi
    FROM ev LEFT JOIN nguoi_dung u ON u.id = ev.nguoi_id
    ORDER BY ev.tg DESC NULLS LAST
    LIMIT $1`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [limit]);
  return rows.map((r, i) => ({ ...r, id: i }));
}

// Xác nhận HÔM NAY (giờ VN) gộp theo checkpoint/checklist — cho thẻ "Hoàn thành hôm nay".
async function confirmTodayGroups() {
  const sql = `
    WITH ev AS (
      SELECT cp.ten_checkpoint AS nhom, COALESCE(k.tg_xac_nhan, k.created_date) AS tg, COALESCE(k.nguoi_xac_nhan_id, k.created_by) AS nguoi_id
      FROM ket_qua_checkpoint k JOIN checkpoint cp ON cp.id = k.checkpoint_id WHERE k.trang_thai = 'DAT'
        AND (k.phan_in_id IS NULL OR EXISTS (SELECT 1 FROM phan_in p WHERE p.id=k.phan_in_id AND p.dang_hoat_dong))
        AND (k.lenh_san_xuat_id IS NULL OR EXISTS (SELECT 1 FROM lenh_san_xuat l WHERE l.id=k.lenh_san_xuat_id AND l.trang_thai<>'HUY'))
      UNION ALL SELECT 'KCS', k.created_date, k.created_by FROM kcs k WHERE EXISTS (SELECT 1 FROM tem t WHERE t.id=k.tem_id AND t.trang_thai<>'HUY')
      UNION ALL SELECT 'Sửa', s.created_date, s.created_by FROM sua s WHERE EXISTS (SELECT 1 FROM tem t WHERE t.id=s.tem_id AND t.trang_thai<>'HUY')
      UNION ALL SELECT 'OQC', o.created_date, o.created_by FROM oqc o WHERE EXISTS (SELECT 1 FROM tem t WHERE t.id=o.tem_id AND t.trang_thai<>'HUY')
      UNION ALL SELECT 'QC in-line', q.created_date, q.created_by FROM qc_in_line q
      UNION ALL SELECT 'Giao', COALESCE(gh.ngay_giao::timestamptz, gh.created_date), gh.created_by FROM giao_hang gh WHERE gh.trang_thai = 'DA_GIAO'
    )
    SELECT e.nhom, count(*)::int AS n, max(e.tg) AS last_tg,
           (array_agg(u.ho_ten ORDER BY e.tg DESC))[1] AS last_nguoi
    FROM ev e LEFT JOIN nguoi_dung u ON u.id = e.nguoi_id
    WHERE (e.tg AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
    GROUP BY e.nhom ORDER BY n DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim());
  return rows;
}

// Chi tiết xác nhận HÔM NAY (giờ VN): mỗi lượt kèm đối tượng (phần in / tem / lệnh / phiếu giao) + người.
// Suy phần in từ 1 tem `t` (tem → phiếu → lệnh → đợt vải → phần in); LIMIT 1 khi gom set nhiều đợt.
const TEM_PIN = `SELECT dv.phan_in_id, pi.ma_phan, pi.mau_vai, mh.ma_hang
  FROM phieu_san_xuat ps
  JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ps.lenh_san_xuat_id
  JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
  JOIN phan_in pi ON pi.id = dv.phan_in_id
  JOIN ma_hang mh ON mh.id = pi.ma_hang_id
  WHERE ps.id = t.phieu_san_xuat_id LIMIT 1`;

async function confirmTodayDetail() {
  const sql = `
    WITH ev AS (
      SELECT cp.ten_checkpoint AS nhom, pi.ma_phan AS doi_tuong, k.phan_in_id, pi.ma_phan,
             pi.mau_vai, mh.ma_hang, COALESCE(k.tg_xac_nhan, k.created_date) AS tg, COALESCE(k.nguoi_xac_nhan_id, k.created_by) AS nguoi_id
      FROM ket_qua_checkpoint k JOIN checkpoint cp ON cp.id = k.checkpoint_id
      JOIN phan_in pi ON pi.id = k.phan_in_id JOIN ma_hang mh ON mh.id = pi.ma_hang_id
      WHERE k.trang_thai = 'DAT' AND k.phan_in_id IS NOT NULL
      UNION ALL
      SELECT cp.ten_checkpoint, l.ma_lenh_san_xuat, lpin.phan_in_id, lpin.ma_phan, lpin.mau_vai, lpin.ma_hang,
             COALESCE(k.tg_xac_nhan, k.created_date), COALESCE(k.nguoi_xac_nhan_id, k.created_by)
      FROM ket_qua_checkpoint k JOIN checkpoint cp ON cp.id = k.checkpoint_id
      JOIN lenh_san_xuat l ON l.id = k.lenh_san_xuat_id
      LEFT JOIN LATERAL (SELECT dv.phan_in_id, pi.ma_phan, pi.mau_vai, mh.ma_hang
        FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
        JOIN phan_in pi ON pi.id = dv.phan_in_id JOIN ma_hang mh ON mh.id = pi.ma_hang_id
        WHERE lsd.lenh_san_xuat_id = l.id LIMIT 1) lpin ON true
      WHERE k.trang_thai = 'DAT' AND k.phan_in_id IS NULL AND k.lenh_san_xuat_id IS NOT NULL
      UNION ALL
      SELECT 'KCS', t.ma_tem, tp.phan_in_id, tp.ma_phan, tp.mau_vai, tp.ma_hang, k.created_date, k.created_by
      FROM kcs k JOIN tem t ON t.id = k.tem_id LEFT JOIN LATERAL (${TEM_PIN}) tp ON true
      UNION ALL
      SELECT 'Sửa', t.ma_tem, tp.phan_in_id, tp.ma_phan, tp.mau_vai, tp.ma_hang, s.created_date, s.created_by
      FROM sua s JOIN tem t ON t.id = s.tem_id LEFT JOIN LATERAL (${TEM_PIN}) tp ON true
      UNION ALL
      SELECT 'OQC', t.ma_tem, tp.phan_in_id, tp.ma_phan, tp.mau_vai, tp.ma_hang, o.created_date, o.created_by
      FROM oqc o JOIN tem t ON t.id = o.tem_id LEFT JOIN LATERAL (${TEM_PIN}) tp ON true
      UNION ALL
      SELECT 'Giao', gh.ma_phieu_giao, ghp.phan_in_id, ghp.ma_phan, ghp.mau_vai, ghp.ma_hang,
             COALESCE(gh.ngay_giao::timestamptz, gh.created_date), gh.created_by
      FROM giao_hang gh
      LEFT JOIN LATERAL (SELECT dv.phan_in_id, pi.ma_phan, pi.mau_vai, mh.ma_hang
        FROM giao_hang_tem ght JOIN tem t ON t.id = ght.tem_id
        JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
        JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ps.lenh_san_xuat_id
        JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
        JOIN phan_in pi ON pi.id = dv.phan_in_id JOIN ma_hang mh ON mh.id = pi.ma_hang_id
        WHERE ght.giao_hang_id = gh.id LIMIT 1) ghp ON true
      WHERE gh.trang_thai = 'DA_GIAO'
      UNION ALL
      SELECT 'Release 1', ls.ma_lenh_san_xuat, lp.phan_in_id, lp.ma_phan, lp.mau_vai, lp.ma_hang, ls.created_date, ls.created_by
      FROM lenh_san_xuat ls
      LEFT JOIN LATERAL (SELECT dv.phan_in_id, pi.ma_phan, pi.mau_vai, mh.ma_hang
        FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
        JOIN phan_in pi ON pi.id = dv.phan_in_id JOIN ma_hang mh ON mh.id = pi.ma_hang_id
        WHERE lsd.lenh_san_xuat_id = ls.id LIMIT 1) lp ON true
      WHERE ls.trang_thai <> 'HUY'
      UNION ALL
      SELECT 'Release 2', l.ma_lenh_san_xuat, lp.phan_in_id, lp.ma_phan, lp.mau_vai, lp.ma_hang, a.thoi_gian, a.nguoi_thuc_hien_id
      FROM audit_log a JOIN lenh_san_xuat l ON l.id = a.id_ban_ghi::uuid
      LEFT JOIN LATERAL (SELECT dv.phan_in_id, pi.ma_phan, pi.mau_vai, mh.ma_hang
        FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
        JOIN phan_in pi ON pi.id = dv.phan_in_id JOIN ma_hang mh ON mh.id = pi.ma_hang_id
        WHERE lsd.lenh_san_xuat_id = l.id LIMIT 1) lp ON true
      WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'RELEASE_2'
    )
    SELECT ev.nhom, ev.doi_tuong, ev.phan_in_id, ev.ma_phan, ev.mau_vai, ev.ma_hang, ev.tg, u.ho_ten AS nguoi
    FROM ev LEFT JOIN nguoi_dung u ON u.id = ev.nguoi_id
    WHERE (ev.tg AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
      AND (ev.phan_in_id IS NULL OR EXISTS (SELECT 1 FROM phan_in p WHERE p.id=ev.phan_in_id AND p.dang_hoat_dong))
    ORDER BY ev.tg DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim());
  return rows;
}

// ============ ĐẾM THEO GIAI ĐOẠN (cho Dashboard) ============
// Đơn vị = đợt vải, nhưng GIAI ĐOẠN suy ra TỪ TRẠNG THÁI RUNTIME (lệnh/tem/ket_qua_checkpoint) —
// KHÔNG phụ thuộc ton_tram (029) để tránh lệch khi ton_tram chưa đồng bộ. Nhất quán với màn Đơn hàng.
// Một phần in có thể ở nhiều giai đoạn (nhiều đợt vải rải rác) → đếm distinct phần in / mã hàng theo từng giai đoạn.
async function stageCounts() {
  const dkPain = await dkTrang('DB_TONG_QUAN', 'pin', 'dom0.phan_in_id');
  // GIAI ĐOẠN DOMINANT mỗi phần in ("mỗi phần in 1 trạm" — utils/stage.js), dùng CHUNG logic với
  // orders.stageCondition ⇒ Σ(phần in mỗi stage) = tổng phần in, khớp mọi danh sách + đường vàng.
  const lenh = (col) => `(SELECT ls.${col} FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id WHERE lsd.dot_vai_ve_id=d.id AND ls.trang_thai<>'HUY' ORDER BY ${thuTuLenhDotSql('ls', 'd.phan_in_id')} LIMIT 1)`; // mig 126: lệnh có tem đi KCS trước — gương `utils/stage.js dotSource`
  // `dom` lọc theo cấu hình HIỂN THỊ THEO PHƯƠNG ÁN IN (mig 067) nhưng CHỪA giai đoạn READY:
  // READY đã có khóa cấu hình riêng ở màn của nó (KT_READY / CL_QC_READY), lọc thêm ở đây sẽ lệch số.
  // ⚠ KHÔNG viết chú thích dạng `-- …` bên trong chuỗi SQL: nhiều query gộp về 1 dòng (IPS-safe)
  //    ⇒ dấu `--` nuốt sạch phần còn lại → `42601 syntax error at end of input` (đã mắc thật).
  // ⚠⚠ `dvs`/`st` PHẢI `MATERIALIZED` (01/10/2026, EXPLAIN ANALYZE prod): không ép thì Postgres NHÚNG
  //   CTE vào chỗ dùng ⇒ subquery `lenh_id`/`lenh_tt` bị tính LẠI ở MỖI lần `dotStageCase` nhắc tới
  //   `dvs.lenh_id` (~15 lần/đợt) + vòng lặp 5.340 × 5.340 quét lại `pin_active` ⇒ 8 s. Ép vật chất hóa
  //   = mỗi đợt tính đúng 1 lần, kết quả Y HỆT (đã so từng dòng trước/sau).
  const DOM_CTE = `
    WITH pin_active AS (
      SELECT pi.id AS phan_in_id, pi.ma_hang_id
      FROM phan_in pi JOIN ma_hang mh ON mh.id = pi.ma_hang_id
      JOIN don_hang dh ON dh.id = mh.don_hang_id AND dh.trang_thai IS DISTINCT FROM 'CLOSED_FINANCE'
      WHERE pi.dang_hoat_dong
        AND EXISTS (SELECT 1 FROM dot_vai_ve dr WHERE dr.phan_in_id=pi.id AND dr.trang_thai NOT IN ('DA_GOP','DA_HUY') AND dr.tg_chuyen_ready IS NOT NULL)
    ),
    dvs AS MATERIALIZED (
      SELECT d.id, d.phan_in_id, d.tg_chuyen_ready, d.created_date, ${lenh('id')} AS lenh_id, ${lenh('trang_thai')} AS lenh_tt
      FROM dot_vai_ve d JOIN pin_active p ON p.phan_in_id = d.phan_in_id
      WHERE d.trang_thai NOT IN ('DA_GOP','DA_HUY') AND d.tg_chuyen_ready IS NOT NULL
    ),
    st AS MATERIALIZED (SELECT phan_in_id, (${dotStageCase('dvs')}) AS stage FROM dvs),
    rk AS (SELECT phan_in_id, stage, array_position(${ORDER_SQL_ARRAY}, stage) AS rnk FROM st),
    dom0 AS (
      SELECT DISTINCT ON (p.phan_in_id) p.phan_in_id, p.ma_hang_id,
             COALESCE(r.stage, ${readyFallback('p.phan_in_id')}) AS stage
      FROM pin_active p LEFT JOIN rk r ON r.phan_in_id = p.phan_in_id
      ORDER BY p.phan_in_id, r.rnk ASC NULLS LAST
    ),
    dom AS (
      SELECT * FROM dom0
       WHERE stage IN ('READY_KT','READY_QA') OR ${dkPain}
    )`;
  // ⚠ GỘP 1 CÂU (01/10/2026): trước đây đếm theo giai đoạn + dòng tổng là 2 câu, mỗi câu dựng lại
  //   NGUYÊN CTE dominant (đo prod: 6–9 s MỖI câu, chạy song song ⇒ DB gánh gấp đôi). `dom` được tham
  //   chiếu 2 lần trong cùng câu ⇒ Postgres tự MATERIALIZE, chỉ tính 1 lần. Dòng tổng mang stage
  //   `__TONG__` (không trùng mã giai đoạn nào).
  const stageSql = `${DOM_CTE}
    SELECT stage, count(*)::int AS n_phan_in, count(DISTINCT ma_hang_id)::int AS n_ma, NULL::int AS so_don
      FROM dom GROUP BY stage
    UNION ALL
    SELECT '__TONG__', count(*)::int, count(DISTINCT d.ma_hang_id)::int, count(DISTINCT mh.don_hang_id)::int
      FROM dom d JOIN ma_hang mh ON mh.id = d.ma_hang_id`;

  // Tổng pcs đã in theo giai đoạn — tính ở MỨC LỆNH (tránh nhân đôi khi gom set nhiều đợt vải chung 1 lệnh).
  const temEx2 = (cond) => `EXISTS (SELECT 1 FROM phieu_san_xuat ps JOIN tem t ON t.phieu_san_xuat_id=ps.id WHERE ps.lenh_san_xuat_id=ls.id AND t.trang_thai<>'HUY' AND ${cond})`;
  const pcsSql = `
    SELECT stage, COALESCE(SUM(pcs),0)::int AS pcs FROM (
      SELECT ls.id,
        CASE
          WHEN EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id=ls.id AND ps.trang_thai='DANG_CHAY') THEN 'SAN_XUAT'
          WHEN ${temEx2("t.trang_thai IN ('IN','DANG_PHOI')")} THEN 'CHO_KHO'
          WHEN ${temEx2("t.trang_thai = 'DA_KHO'")} THEN 'KCS'
          WHEN ${temEx2("t.trang_thai = 'CHO_SUA'")} THEN 'SUA'
          WHEN ${temEx2("t.trang_thai = 'CHO_OQC'")} THEN 'OQC'
          WHEN ${temEx2("t.trang_thai = 'OQC_DAT'")} THEN 'DANG_GIAO'
          WHEN ${temEx2("t.trang_thai = 'DA_GIAO'")} THEN 'DA_GIAO'
          ELSE NULL
        END AS stage,
        COALESCE((SELECT SUM(t.so_luong) FROM phieu_san_xuat ps JOIN tem t ON t.phieu_san_xuat_id=ps.id WHERE ps.lenh_san_xuat_id=ls.id AND t.trang_thai<>'HUY'),0) AS pcs
      FROM lenh_san_xuat ls
      WHERE ls.trang_thai<>'HUY' AND EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id=ls.id)
    ) x WHERE stage IS NOT NULL GROUP BY stage`;

  // Số lượng TEM đang ở các giai đoạn theo tem (Chờ khô / KCS / Sửa) — đếm tem theo trạng thái thực tế.
  // Đếm TEM + pcs theo sổ cái (Chờ khô/KCS/Sửa theo trạng thái; OQC/Chờ giao/Đã giao theo con_X) — query nhẹ.
  const temCountSql = `
    SELECT
      count(*) FILTER (WHERE t.trang_thai IN ('IN','DANG_PHOI'))::int AS cho_kho,
      count(*) FILTER (WHERE t.trang_thai = 'DA_KHO')::int AS kcs,
      count(*) FILTER (WHERE t.trang_thai = 'CHO_SUA')::int AS sua,
      count(*) FILTER (WHERE (COALESCE(t.sl_kcs_dat,0)+COALESCE(t.sl_sua_dat,0)-COALESCE(t.sl_sua_tach,0)) > COALESCE(t.sl_oqc_dat,0))::int AS oqc,
      COALESCE(SUM((COALESCE(t.sl_kcs_dat,0)+COALESCE(t.sl_sua_dat,0)-COALESCE(t.sl_sua_tach,0)) - COALESCE(t.sl_oqc_dat,0))
               FILTER (WHERE (COALESCE(t.sl_kcs_dat,0)+COALESCE(t.sl_sua_dat,0)-COALESCE(t.sl_sua_tach,0)) > COALESCE(t.sl_oqc_dat,0)),0)::int AS oqc_pcs,
      count(*) FILTER (WHERE COALESCE(t.sl_oqc_dat,0) > COALESCE(t.sl_da_giao,0))::int AS dg_tem,
      COALESCE(SUM(COALESCE(t.sl_oqc_dat,0)-COALESCE(t.sl_da_giao,0)) FILTER (WHERE COALESCE(t.sl_oqc_dat,0) > COALESCE(t.sl_da_giao,0)),0)::int AS dg_pcs,
      count(*) FILTER (WHERE COALESCE(t.sl_da_giao,0) > 0 AND COALESCE(t.sl_oqc_dat,0) = COALESCE(t.sl_da_giao,0))::int AS gd_tem,
      COALESCE(SUM(COALESCE(t.sl_da_giao,0)),0)::int AS gd_pcs
    FROM tem t
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
    WHERE t.trang_thai <> 'HUY'`;

  const [stageRows, pcsRows, temRows] = await Promise.all([
    query(stageSql.replace(/\s+/g, ' ')),
    query(pcsSql.replace(/\s+/g, ' ')),
    query(temCountSql.replace(/\s+/g, ' ')),
  ]);
  const stages = {};
  const dongTong = stageRows.rows.find((r) => r.stage === '__TONG__') || {};
  const totals = { so_don: dongTong.so_don || 0, so_ma: dongTong.n_ma || 0, so_phan_in: dongTong.n_phan_in || 0 };
  stageRows.rows.filter((r) => r.stage !== '__TONG__')
    .forEach((r) => { stages[r.stage] = { phan_in: r.n_phan_in, ma: r.n_ma, pcs: 0 }; });
  pcsRows.rows.forEach((r) => {
    stages[r.stage] = stages[r.stage] || { phan_in: 0, ma: 0, pcs: 0 };
    stages[r.stage].pcs = r.pcs;
  });
  // Gắn số TEM/pcs (sổ cái tem) cho các giai đoạn tem — số PHẦN IN/MÃ giữ nguyên theo DOMINANT (dom).
  const tc = temRows.rows[0] || {};
  const setTem = (stage, n) => {
    stages[stage] = stages[stage] || { phan_in: 0, ma: 0, pcs: 0 };
    stages[stage].so_tem = n;
  };
  setTem('CHO_KHO', tc.cho_kho || 0);
  setTem('KCS', tc.kcs || 0);
  setTem('SUA', tc.sua || 0);
  setTem('OQC', tc.oqc || 0);
  if (stages.OQC) stages.OQC.pcs = tc.oqc_pcs || 0;
  // GIAO: số PHẦN IN/MÃ theo DOMINANT (đã có trong stages.DANG_GIAO/DA_GIAO); chỉ overlay TEM/PCS theo sổ cái tem.
  stages.DANG_GIAO = stages.DANG_GIAO || { phan_in: 0, ma: 0, pcs: 0 };
  stages.DA_GIAO = stages.DA_GIAO || { phan_in: 0, ma: 0, pcs: 0 };
  stages.DANG_GIAO.so_tem = tc.dg_tem || 0; stages.DANG_GIAO.pcs = tc.dg_pcs || 0;
  stages.DA_GIAO.so_tem = tc.gd_tem || 0; stages.DA_GIAO.pcs = tc.gd_pcs || 0;
  return { totals, stages };
}

// CACHE 30s cho `stageCounts` (01/10/2026) — câu dominant mất ~6 s trên prod, Dashboard tải lại theo
// socket BROADCAST ⇒ không cache thì mỗi thao tác × N người mở Dashboard là N lượt 6 s chồng lên DB.
// ⚠ Khuôn `siso.service bangCached`: giữ PROMISE (gộp các lượt gọi tới khi query còn chạy) và XÓA
//   NGAY KHI LỖI (giữ promise reject là 30s sau cùng hỏng theo).
const TTL_STAGE_MS = 30000;
let _nhoStage = null;
function stageCountsCached() {
  if (_nhoStage && Date.now() - _nhoStage.at < TTL_STAGE_MS) return _nhoStage.p;
  const p = stageCounts().catch((e) => { _nhoStage = null; throw e; });
  _nhoStage = { at: Date.now(), p };
  return p;
}

// Chi tiết biểu đồ: OQC (pcs sổ cái tem theo nguồn KCS/Sửa) + READY (phần in chưa release, đã xác nhận từng mục).
async function chartDetail() {
  const dkPain = await dkTrang('DB_TONG_QUAN', 'pin', 'pin.id');
  // OQC: chờ = tem đã tới OQC chưa kiểm (con_oqc); đã xác nhận = đã qua OQC (sổ cái sl_oqc_dat) — tách nguồn KCS(15-)/Sửa(17-).
  //   BỎ tem gia công (`LENH_GIA_CONG` — không qua KCS, 21/12/2026).
  const oqcSql = `SELECT
      COALESCE(SUM(GREATEST(COALESCE(t.sl_kcs_dat,0) - ${slKcsTachSql('t')} - (COALESCE(t.sl_oqc_dat,0) - COALESCE(t.sl_oqc_dat_sua,0)),0)),0)::int AS kcs_cho,
      COALESCE(SUM(GREATEST(COALESCE(t.sl_oqc_dat,0) - COALESCE(t.sl_oqc_dat_sua,0),0)),0)::int AS kcs_dat,
      COALESCE(SUM(GREATEST(COALESCE(t.sl_sua_dat,0) - COALESCE(t.sl_oqc_dat_sua,0),0)),0)::int AS sua_cho,
      COALESCE(SUM(COALESCE(t.sl_oqc_dat_sua,0)),0)::int AS sua_dat,
      COALESCE(SUM(COALESCE(t.sl_oqc_dat,0)),0)::int AS tong_dat
    FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
    WHERE t.trang_thai <> 'HUY' AND NOT ${LENH_GIA_CONG('ls')}`;
  let oqc;
  try {
    const { rows } = await query(oqcSql.replace(/\s+/g, ' '));
    const r = rows[0] || {};
    oqc = { kcs_cho: r.kcs_cho || 0, kcs_dat: r.kcs_dat || 0, sua_cho: r.sua_cho || 0, sua_dat: r.sua_dat || 0,
            tong_cho: (r.kcs_cho || 0) + (r.sua_cho || 0), tong_dat: r.tong_dat || 0 };
  } catch (e) {
    // Chưa chạy mig 047 (thiếu sl_oqc_dat_sua) → gộp chung nguồn.
    const fb = `SELECT
        COALESCE(SUM(GREATEST((COALESCE(t.sl_kcs_dat,0)+COALESCE(t.sl_sua_dat,0)-COALESCE(t.sl_sua_tach,0)) - COALESCE(t.sl_oqc_dat,0),0)),0)::int AS tong_cho,
        COALESCE(SUM(COALESCE(t.sl_oqc_dat,0)),0)::int AS tong_dat
      FROM tem t JOIN phieu_san_xuat ps ON ps.id=t.phieu_san_xuat_id
      JOIN lenh_san_xuat ls ON ls.id=ps.lenh_san_xuat_id AND ls.trang_thai<>'HUY' WHERE t.trang_thai<>'HUY' AND NOT ${LENH_GIA_CONG('ls')}`;
    const { rows } = await query(fb.replace(/\s+/g, ' '));
    const r = rows[0] || {};
    oqc = { kcs_cho: r.tong_cho || 0, kcs_dat: r.tong_dat || 0, sua_cho: 0, sua_dat: 0, tong_cho: r.tong_cho || 0, tong_dat: r.tong_dat || 0 };
  }

  // READY: pool = phần in CHƯA release (chưa vào lệnh ≠ HUY). tong = pool; *_dat = số đã xác nhận từng mục.
  const done = (ma) => `EXISTS (SELECT 1 FROM ket_qua_checkpoint k JOIN checkpoint c ON c.id=k.checkpoint_id WHERE k.phan_in_id=pin.id AND c.ma_checkpoint='${ma}' AND k.trang_thai='DAT')`;
  const readySql = `SELECT count(*)::int AS tong,
      count(*) FILTER (WHERE khuon)::int AS khuon_dat,
      count(*) FILTER (WHERE film)::int AS film_dat,
      count(*) FILTER (WHERE muc)::int AS muc_dat,
      count(*) FILTER (WHERE qc)::int AS qc_dat
    FROM (
      SELECT ${done('KHUON')} AS khuon, ${done('FILM')} AS film, ${done('MUC')} AS muc, ${done('QC_XAC_NHAN')} AS qc
      FROM phan_in pin
      WHERE pin.dang_hoat_dong
        AND NOT EXISTS (SELECT 1 FROM dot_vai_ve dvr JOIN lenh_sx_dot_vai lsr ON lsr.dot_vai_ve_id=dvr.id
                        JOIN lenh_san_xuat lr ON lr.id=lsr.lenh_san_xuat_id
                        WHERE dvr.phan_in_id=pin.id AND lr.trang_thai<>'HUY')
    ) q`;
  const { rows: rr } = await query(readySql.replace(/\s+/g, ' '));
  const r = rr[0] || {};
  const ready = { tong: r.tong || 0, KHUON: r.khuon_dat || 0, FILM: r.film_dat || 0, MUC: r.muc_dat || 0, QA: r.qc_dat || 0 };

  // Đã xác nhận tại trạm & CHƯA GIAO: phần in đã qua/xác nhận từng trạm mà phần in đó chưa giao xong.
  const chain = `dot_vai_ve dvv JOIN lenh_sx_dot_vai lsdd ON lsdd.dot_vai_ve_id=dvv.id JOIN phieu_san_xuat pss ON pss.lenh_san_xuat_id=lsdd.lenh_san_xuat_id JOIN tem tt ON tt.phieu_san_xuat_id=pss.id`;
  // Chưa giao xong = phần in KHÔNG ở trạng thái "mọi tem đã giao" (chưa có tem hoặc còn tem chưa DA_GIAO).
  const notDelivered = `NOT (EXISTS(SELECT 1 FROM ${chain} WHERE dvv.phan_in_id=pin.id AND tt.trang_thai<>'HUY') AND NOT EXISTS(SELECT 1 FROM ${chain} WHERE dvv.phan_in_id=pin.id AND tt.trang_thai NOT IN ('DA_GIAO','HUY')))`;
  const hasLenh = `EXISTS(SELECT 1 FROM dot_vai_ve dv2 JOIN lenh_sx_dot_vai ls2 ON ls2.dot_vai_ve_id=dv2.id JOIN lenh_san_xuat l2 ON l2.id=ls2.lenh_san_xuat_id WHERE dv2.phan_in_id=pin.id`;
  const pReady = `EXISTS(SELECT 1 FROM ket_qua_checkpoint k JOIN checkpoint c ON c.id=k.checkpoint_id WHERE k.phan_in_id=pin.id AND c.ma_checkpoint='QC_XAC_NHAN' AND k.trang_thai='DAT')`;
  const pRel1 = `${hasLenh} AND l2.trang_thai<>'HUY')`;
  const pTest = `EXISTS(SELECT 1 FROM dot_vai_ve dv2 JOIN lenh_sx_dot_vai ls2 ON ls2.dot_vai_ve_id=dv2.id JOIN ket_qua_checkpoint k ON k.lenh_san_xuat_id=ls2.lenh_san_xuat_id JOIN checkpoint c ON c.id=k.checkpoint_id WHERE dv2.phan_in_id=pin.id AND c.ma_checkpoint='TEST_QA' AND k.trang_thai='DAT')`;
  const pSanXuat = `EXISTS(SELECT 1 FROM ${chain} WHERE dvv.phan_in_id=pin.id AND tt.trang_thai<>'HUY')`;
  const pRel2 = `(${hasLenh} AND l2.trang_thai IN ('RELEASE_2','SAN_XUAT')) OR ${pSanXuat})`;
  const pOqc = `EXISTS(SELECT 1 FROM ${chain} JOIN oqc oo ON oo.tem_id=tt.id WHERE dvv.phan_in_id=pin.id)`;
  const pGiao = `EXISTS(SELECT 1 FROM ${chain} WHERE dvv.phan_in_id=pin.id AND tt.trang_thai IN ('OQC_DAT','DA_GIAO'))`;
  const scSql = `SELECT
      count(*) FILTER (WHERE ready)::int AS ready, count(*) FILTER (WHERE release_1)::int AS release_1,
      count(*) FILTER (WHERE test)::int AS test, count(*) FILTER (WHERE release_2)::int AS release_2,
      count(*) FILTER (WHERE san_xuat)::int AS san_xuat,
      count(*) FILTER (WHERE oqc)::int AS oqc, count(*) FILTER (WHERE giao)::int AS giao
    FROM (
      SELECT ${pReady} AS ready, ${pRel1} AS release_1, ${pTest} AS test, ${pRel2} AS release_2,
             ${pSanXuat} AS san_xuat, ${pOqc} AS oqc, ${pGiao} AS giao
      FROM phan_in pin WHERE pin.dang_hoat_dong AND ${notDelivered}
        AND ${dkPain}
    ) q`;
  let station_confirmed = { ready: 0, release_1: 0, test: 0, release_2: 0, san_xuat: 0, oqc: 0, giao: 0 };
  try {
    const { rows: scr } = await query(scSql.replace(/\s+/g, ' '));
    if (scr[0]) station_confirmed = scr[0];
  } catch (e) { /* query nặng bị reset → giữ 0, không phá OQC/READY */ }

  return { oqc, ready, station_confirmed };
}

// Đếm cho Bảng điều phối: QC trả về chưa xử lý, giao đặc biệt chờ (OQC không đạt chưa cho giao), chuyền đang chạy/tổng.
async function dieuPhoiExtra() {
  const sql = `SELECT
      (SELECT count(*) FROM qc_tra_ve q WHERE q.da_xu_ly = false
         AND (q.phan_in_id IS NULL OR EXISTS (SELECT 1 FROM phan_in p WHERE p.id=q.phan_in_id AND p.dang_hoat_dong))
         AND (q.dot_vai_ve_id IS NULL OR EXISTS (SELECT 1 FROM dot_vai_ve d WHERE d.id=q.dot_vai_ve_id AND d.trang_thai<>'DA_HUY'))
         AND (q.tem_id IS NULL OR EXISTS (SELECT 1 FROM tem t WHERE t.id=q.tem_id AND t.trang_thai<>'HUY')))::int AS qc_tra_ve,
      (SELECT count(*) FROM tem t WHERE t.trang_thai = 'CHO_OQC'
         AND EXISTS (SELECT 1 FROM oqc o WHERE o.tem_id = t.id AND o.ket_qua = 'KHONG_DAT' AND COALESCE(o.cho_giao,false) = false))::int AS oqc_khong_dat,
      (SELECT count(DISTINCT ps.chuyen_id) FROM phieu_san_xuat ps WHERE ps.trang_thai = 'DANG_CHAY' AND ps.chuyen_id IS NOT NULL)::int AS chuyen_dang_chay,
      (SELECT count(*) FROM chuyen_san_xuat WHERE COALESCE(dang_hoat_dong,true) = true)::int AS chuyen_tong`;
  try {
    const { rows } = await query(sql.replace(/\s+/g, ' '));
    return rows[0] || { qc_tra_ve: 0, oqc_khong_dat: 0, chuyen_dang_chay: 0, chuyen_tong: 0 };
  } catch (e) {
    return { qc_tra_ve: 0, oqc_khong_dat: 0, chuyen_dang_chay: 0, chuyen_tong: 0 };
  }
}

// ============ KIOSK: TÌNH TRẠNG ĐƠN HÀNG THEO TRẠM ============

// Các đợt vải đang trong dòng chảy (chưa CLOSED_FINANCE) — rows để tính tổng quan + danh sách nghẽn.
async function tinhTrangActiveRows() {
  const { rows } = await query(
    `SELECT dv.phan_in_id, tr.ma_tram, tr.ten_tram,
            CASE WHEN tr.ma_tram NOT IN ${TRAM_TRUOC_RELEASE} AND ${GIA_CONG_DOT('dv.id')} THEN 0
                 WHEN tr.ma_tram='CHO_KHO' THEN tr.thoi_gian_quy_dinh_phut + COALESCE(pi.thoi_gian_cho_kho_phut, 60)
                 ELSE ${slaPhutTheoMaSql('tr.ma_tram', 'tt.tg_vao', 'tr.thoi_gian_quy_dinh_phut')} END AS sla_phut, tr.canh_bao_truoc_phut,
            floor(EXTRACT(EPOCH FROM (now() - tt.tg_vao)) / 60)::int AS phut_da_o,
            pi.ma_phan, pi.mau_vai, pi.kich_vai, pi.kich_phim,
            mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang
     FROM ton_tram tt JOIN tram tr ON tr.id = tt.tram_id
     JOIN dot_vai_ve dv ON dv.id = tt.dot_vai_ve_id AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY')
     JOIN phan_in pi ON pi.id = dv.phan_in_id AND pi.dang_hoat_dong
     JOIN ma_hang mh ON mh.id = pi.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE tt.dot_vai_ve_id IS NOT NULL AND tr.ma_tram <> 'CLOSED_FINANCE'`.replace(/\s+/g, ' ')
  );
  return rows;
}

// Tìm phần in (cho màn Sơ đồ phần in). Tìm rỗng → phần in MỚI NHẤT; có tìm → khớp, giới hạn số dòng.
// KHÔNG tải hết (có thể vài ngàn phần in) — người dùng nhập/quét QR để ra phần in.
// Giải mã 1 mã quét → xác định loại + đối tượng (cho nút Quét ở bottom nav / PWA).
//  - Barcode HSKT (ho_so_ky_thuat.barcode_hskt) → { type:'HSKT', barcode_hskt }.
//  - Code phần / barcode đợt vải / mã tem (bỏ tiền tố công đoạn + hậu tố lần giao) → { type:'PHAN_IN', ma_phan }.
async function resolveScanCode(code) {
  const c = String(code || '').trim();
  if (!c) return { type: null };
  // Đưa về đúng `ma_tem` đang lưu. ⚠ THỬ NGUYÊN VĂN TRƯỚC rồi mới tới mã gốc suy ra: từ 06/09/2026
  // tem 17 (sửa đạt) / 13 (gia công về) có mã RIÊNG của ERP nên `baseMaTem` một mình sẽ tra hụt —
  // tệ hơn là trúng tem của lô khác (xem `utils/temPrefix.js`).
  const dsMa = maTemUngVien(c);
  const h = await query('SELECT barcode_hskt FROM ho_so_ky_thuat WHERE barcode_hskt=$1 AND dang_hoat_dong=true LIMIT 1', [c]);
  if (h.rows[0]) return { type: 'HSKT', barcode_hskt: h.rows[0].barcode_hskt };
  let p = await query('SELECT ma_phan FROM phan_in WHERE ma_phan=$1 AND dang_hoat_dong LIMIT 1', [c]);
  if (p.rows[0]) return { type: 'PHAN_IN', ma_phan: p.rows[0].ma_phan };
  p = await query('SELECT pin.ma_phan FROM dot_vai_ve dv JOIN phan_in pin ON pin.id=dv.phan_in_id WHERE dv.barcode=$1 AND pin.dang_hoat_dong LIMIT 1', [c]);
  if (p.rows[0]) return { type: 'PHAN_IN', ma_phan: p.rows[0].ma_phan };
  p = await query('SELECT pin.ma_phan FROM tem t JOIN phieu_san_xuat ps ON ps.id=t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id=ps.lenh_san_xuat_id JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id=ls.id JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id JOIN phan_in pin ON pin.id=dv.phan_in_id WHERE t.ma_tem = ANY($1::text[]) ORDER BY array_position($1::text[], t.ma_tem) LIMIT 1', [dsMa]);
  if (p.rows[0]) return { type: 'PHAN_IN', ma_phan: p.rows[0].ma_phan };
  return { type: null };
}

async function tinhTrangPhanInList(search = '', limit = 30) {
  const s = String(search || '').trim();
  const lim = Math.max(1, Math.min(Number(limit) || 30, 100));

  // KHÔNG nhập tìm kiếm → ưu tiên phần in ĐANG Ở TRẠM GIAO (còn hàng chờ giao: con_giao = sl_oqc_dat - sl_da_giao > 0)
  // MỚI NHẤT (theo lần OQC đạt gần nhất) — mở trang là thấy ngay việc đang giao. Không có → lùi về "mới nhất theo đợt vải".
  if (!s) {
    const { rows: giao } = await query(
      `SELECT pi.id, pi.ma_phan, pi.mau_vai, pi.kich_vai, pi.kich_phim,
              mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang, g.recency
       FROM phan_in pi
       JOIN ma_hang mh ON mh.id = pi.ma_hang_id
       JOIN don_hang dh ON dh.id = mh.don_hang_id
       JOIN khach_hang kh ON kh.id = dh.khach_hang_id
       JOIN LATERAL (
         SELECT max(o.created_date) AS recency
         FROM dot_vai_ve dv
         JOIN lenh_sx_dot_vai lsd ON lsd.dot_vai_ve_id = dv.id
         JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = lsd.lenh_san_xuat_id
         JOIN tem t ON t.phieu_san_xuat_id = ps.id
         JOIN oqc o ON o.tem_id = t.id
         WHERE dv.phan_in_id = pi.id AND t.trang_thai <> 'HUY'
           AND (t.sl_oqc_dat - t.sl_da_giao) > 0
       ) g ON g.recency IS NOT NULL
       WHERE pi.dang_hoat_dong
       ORDER BY g.recency DESC
       LIMIT ${lim}`.replace(/\s+/g, ' ')
    );
    if (giao.length) return giao;
  }

  // TÌM THEO MÃ TEM (08/11/2026, người dùng: "trang sơ đồ phần in cho tìm kiếm theo mã tem"): mã khớp CHÍNH XÁC 1 tem
  //   (nhãn 15/16 ⇒ tem gốc, tem 17 / 13 mã riêng, mã cũ `15-TEM…` — `maTemUngVien`) ⇒ mọi phần in của lệnh in ra tem đó
  //   (lệnh gom set ⇒ nhiều phần in), xếp LÊN ĐẦU danh sách. Tra trước bằng khóa `ma_tem` (index UNIQUE) rồi mới lọc phần in.
  let pinTem = [];
  if (s) {
    const { rows: rt } = await query(
      `SELECT DISTINCT dv.phan_in_id::text AS id FROM tem t
         JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
         JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ps.lenh_san_xuat_id
         JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
        WHERE t.ma_tem = ANY($1::text[])`.replace(/\s+/g, ' '),
      [maTemUngVien(s)]
    );
    pinTem = rt.map((x) => x.id);
  }
  // Phần in tìm ra bằng mã tem KHÔNG bị bắt có đợt vải sống: hủy đợt sau khi đã in / giao xong vẫn xem lại được sơ đồ.
  const { rows } = await query(
    `SELECT pi.id, pi.ma_phan, pi.mau_vai, pi.kich_vai, pi.kich_phim,
            mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
            (SELECT max(dv2.created_date) FROM dot_vai_ve dv2 WHERE dv2.phan_in_id = pi.id) AS recency,
            (pi.id = ANY($2::uuid[])) AS khop_tem
     FROM phan_in pi
     JOIN ma_hang mh ON mh.id = pi.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE (pi.id = ANY($2::uuid[]) OR (pi.dang_hoat_dong
       AND EXISTS (SELECT 1 FROM dot_vai_ve dv WHERE dv.phan_in_id = pi.id AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY'))
       AND ($1 = '' OR pi.ma_phan ~* $1 OR dh.ma_don_hang ~* $1
            OR mh.ma_hang ~* $1 OR pi.mau_vai ~* $1
            OR pi.kich_vai ~* $1 OR pi.kich_phim ~* $1)))
     ORDER BY (pi.id = ANY($2::uuid[])) DESC, recency DESC NULLS LAST, pi.ma_phan
     LIMIT ${lim}`.replace(/\s+/g, ' '),
    [mauTim(s), pinTem]
  );
  return rows;
}

// Đồ thị dòng chảy phân nhánh của 1 phần in: đợt vải → tem → nhánh KCS/Sửa/OQC.
async function tinhTrangDetail(phanInId) {
  const info = (await query(
    `SELECT pi.id, pi.ma_phan, pi.mau_vai, pi.kich_vai, pi.kich_phim,
            mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang
     FROM phan_in pi JOIN ma_hang mh ON mh.id = pi.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE pi.id = $1`.replace(/\s+/g, ' '),
    [phanInId]
  )).rows[0];
  if (!info) return null;

  const dotVai = (await query(
    `SELECT dv.id, dv.ma_dot_vai, dv.so_luong_vai_ve, dv.han_giao_hang,
            tr.ma_tram AS cur_ma_tram, tr.ten_tram AS cur_ten_tram, tt.tg_vao AS cur_tg_vao,
            tr.thoi_gian_quy_dinh_phut AS cur_sla, tr.canh_bao_truoc_phut AS cur_cb
     FROM dot_vai_ve dv
     LEFT JOIN ton_tram tt ON tt.dot_vai_ve_id = dv.id
     LEFT JOIN tram tr ON tr.id = tt.tram_id
     WHERE dv.phan_in_id = $1 ORDER BY dv.ma_dot_vai`.replace(/\s+/g, ' '),
    [phanInId]
  )).rows;
  const dotIds = dotVai.map((d) => d.id);

  const timelines = dotIds.length ? (await query(
    `SELECT ls.dot_vai_ve_id, ls.tg_bd, ls.tg_kt, ls.so_luong,
            t1.ten_tram AS tu_ten, t2.ma_tram AS den_tram, t2.ten_tram AS den_ten,
            u.ho_ten AS nguoi,
            CASE WHEN ls.tg_bd IS NOT NULL AND ls.tg_kt IS NOT NULL
                 THEN floor(EXTRACT(EPOCH FROM (ls.tg_kt - ls.tg_bd)) / 60)::int END AS phut
     FROM lich_su_luan_chuyen ls
     LEFT JOIN tram t1 ON t1.id = ls.tu_tram_id
     LEFT JOIN tram t2 ON t2.id = ls.den_tram_id
     LEFT JOIN nguoi_dung u ON u.id = ls.created_by
     WHERE ls.dot_vai_ve_id = ANY($1::uuid[])
     ORDER BY ls.tg_kt NULLS LAST, ls.created_date`.replace(/\s+/g, ' '),
    [dotIds]
  )).rows : [];

  const tems = dotIds.length ? (await query(
    `SELECT lsd.dot_vai_ve_id, t.id AS tem_id, t.ma_tem, t.so_luong, t.trang_thai,
            k.ket_qua AS kcs_ket_qua, k.so_luong_dat AS kcs_dat, k.so_luong_loi AS kcs_loi,
            ku.ho_ten AS kcs_nguoi, k.created_date AS kcs_tg,
            s.so_luong_sua_dat AS sua_dat, su.ho_ten AS sua_nguoi, s.created_date AS sua_tg,
            o.ket_qua AS oqc_ket_qua, o.cho_giao AS oqc_cho_giao, ou.ho_ten AS oqc_nguoi, o.created_date AS oqc_tg
     FROM lenh_sx_dot_vai lsd
     JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = lsd.lenh_san_xuat_id
     JOIN tem t ON t.phieu_san_xuat_id = ps.id
     LEFT JOIN LATERAL (SELECT ket_qua, so_luong_dat, so_luong_loi, created_by, created_date FROM kcs WHERE tem_id = t.id ORDER BY created_date DESC LIMIT 1) k ON true
     LEFT JOIN nguoi_dung ku ON ku.id = k.created_by
     LEFT JOIN LATERAL (SELECT so_luong_sua_dat, created_by, created_date FROM sua WHERE tem_id = t.id ORDER BY created_date DESC LIMIT 1) s ON true
     LEFT JOIN nguoi_dung su ON su.id = s.created_by
     LEFT JOIN LATERAL (SELECT ket_qua, cho_giao, created_by, created_date FROM oqc WHERE tem_id = t.id ORDER BY created_date DESC LIMIT 1) o ON true
     LEFT JOIN nguoi_dung ou ON ou.id = o.created_by
     WHERE lsd.dot_vai_ve_id = ANY($1::uuid[]) AND t.trang_thai <> 'HUY'
     ORDER BY t.ma_tem`.replace(/\s+/g, ' '),
    [dotIds]
  )).rows : [];

  const tlByDot = {}; timelines.forEach((t) => { (tlByDot[t.dot_vai_ve_id] = tlByDot[t.dot_vai_ve_id] || []).push(t); });
  const temByDot = {}; tems.forEach((t) => { (temByDot[t.dot_vai_ve_id] = temByDot[t.dot_vai_ve_id] || []).push(t); });

  // Tổng hợp số lượng theo tem (hợp nhất theo phần in) — pcs / đạt / sửa / sửa đạt.
  const temSummary = (await query(
    `WITH tp AS (
       SELECT tm.id, tm.so_luong, tm.trang_thai FROM tem tm
       JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id
       JOIN lenh_san_xuat ls ON ls.id=ps.lenh_san_xuat_id AND ls.trang_thai<>'HUY'
       JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id=ls.id
       JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id AND dv.phan_in_id=$1)
     SELECT COALESCE(SUM(so_luong) FILTER (WHERE trang_thai<>'HUY'),0)::int AS pcs_in,
            count(*) FILTER (WHERE trang_thai<>'HUY')::int AS so_tem,
            (SELECT COALESCE(SUM(so_luong_dat),0)::int FROM kcs k WHERE k.tem_id IN (SELECT id FROM tp)) AS sl_dat,
            (SELECT COALESCE(SUM(GREATEST(so_luong_loi-COALESCE(so_luong_huy,0),0)),0)::int FROM kcs k WHERE k.tem_id IN (SELECT id FROM tp)) AS sl_sua,
            (SELECT COALESCE(SUM(so_luong_sua_dat),0)::int FROM sua s WHERE s.tem_id IN (SELECT id FROM tp)) AS sl_sua_dat
     FROM tp`.replace(/\s+/g, ' '),
    [phanInId]
  )).rows[0];

  const [kcsByDot, stagePcs] = await Promise.all([
    ordersRepo.getPhanInKcsByDot(phanInId), ordersRepo.getPhanInStagePcs(phanInId),
  ]);

  return {
    phan_in: info,
    tem_summary: temSummary,
    kcs_by_dot: kcsByDot,
    stage_pcs: stagePcs,
    dot_vai: dotVai.map((d) => ({
      ...d,
      current: d.cur_ma_tram ? {
        ma_tram: d.cur_ma_tram, ten_tram: d.cur_ten_tram, tg_vao: d.cur_tg_vao,
        sla_phut: d.cur_sla, canh_bao_truoc_phut: d.cur_cb,
      } : null,
      timeline: tlByDot[d.id] || [],
      tems: temByDot[d.id] || [],
    })),
  };
}

// ============ DÒNG CHẢY (theo dõi chủ động — migration 029) ============

// Các đợt vải đang ở 1 trạm (ton_tram) + SLA trạm + phần in + owner xử lý.
// tramMa='' → tất cả; luôn loại CLOSED_FINANCE (đã ra khỏi dòng chảy).
// Trạm HIỆN TẠI của mỗi đợt vải suy TRỰC TIẾP từ trạng thái runtime (KHÔNG dùng ton_tram — hay bị kẹt).
// tg_vao = mốc vào trạm hiện tại (xấp xỉ theo nguồn tin cậy nhất của từng giai đoạn) để tính SLA.
// ⚠ 02/10/2026 (khớp bảng theo dõi Dashboard `siso.repository NGHEN_CON`): RELEASE_1 đếm từ lúc QC xác nhận
//   CHÍNH đợt đó (`tech.mocDotMucSql`; bản cũ lấy QC muộn nhất của CẢ phần in) · SAN_XUAT chờ chạy đếm từ lúc
//   duyệt Release 2 (audit `RELEASE_2`; bản cũ lấy lúc QA test đạt ⇒ thời gian chờ duyệt R2 bị tính 2 lần).
//   2 subquery nằm trong nhánh CASE ⇒ chỉ chạy cho đợt đang ở đúng trạm đó.
//   Đợt CHƯA có lệnh chỉ ở RELEASE_1 khi CHÍNH ĐỢT đã được QC phủ (`tech.qcDotSql` — gương `dotStageCase`); bản cũ
//   hỏi "phần in có QC chưa" ⇒ đợt mới về sau lần QC cũ (đang Chờ Ready) bị đo như hàng chờ release.
// ⚠ 07/10/2026: lệnh bị Test Run trả về Kế hoạch (giữ lệnh, `utils/traVeKeHoach.js`) ⇒ RELEASE_1, đồng hồ từ lúc bị
//   trả về (gương `dotStageCase`) · READY Kỹ thuật bị trạm khác trả về ⇒ gia hạn 1 giờ (`slaTheoGio.giaHanTraVeKtSql`).
// ⚠ 09/10/2026: lệnh đó được Kế hoạch xác nhận lại ⇒ SLA Test Run tối thiểu tính lại từ lúc xác nhận lại (CTE `xkh`,
//   `slaTheoGio.giaHanTestRunLaiSql` luật (6)).
// ⚠ 23/12/2026: lệnh đã in xong mà chỉ còn tem KHÔNG ĐI KCS (BTP trước / công đoạn ẩn — `cong_doan_dau`) hoặc tem loại hết ⇒
//   không còn việc ở trạm nào ⇒ ra khỏi danh sách (`het_viec`); bản cũ rơi về SAN_XUAT và kẹt "nghẽn" mãi.
async function flowRows(tramMa = '') {
  const dkPain = await dkTrang('DB_NGHEN', 'pin', 'b.phan_in_id');
  const sql = `
    WITH dvbase AS (
      SELECT dv.id AS dot_vai_ve_id, dv.phan_in_id, dv.ma_dot_vai, dv.han_giao_hang,
             COALESCE(dv.created_date, dv.ngay_vai_ve::timestamptz) AS dv_tg,
             pi.ma_phan, pi.mau_vai, pi.kich_vai, pi.kich_phim, pi.thoi_gian_cho_kho_phut AS cho_kho_phut,
             mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang
      FROM dot_vai_ve dv
      JOIN phan_in pi ON pi.id = dv.phan_in_id AND pi.dang_hoat_dong
      JOIN ma_hang mh ON mh.id = pi.ma_hang_id
      JOIN don_hang dh ON dh.id = mh.don_hang_id AND dh.trang_thai IS DISTINCT FROM 'CLOSED_FINANCE'
      JOIN khach_hang kh ON kh.id = dh.khach_hang_id
      WHERE dv.trang_thai NOT IN ('DA_GOP','DA_HUY')
    ),
    lk AS (
      SELECT DISTINCT ON (lsd.dot_vai_ve_id) lsd.dot_vai_ve_id, ls.id AS lenh_id, ls.trang_thai AS lenh_tt, ls.created_date AS lenh_tg, ${gioSxKhSql('ls.tg_bd_kh', 'ls.ngay_ke_hoach')} AS lenh_bd_kh
      FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
      WHERE ls.trang_thai <> 'HUY'
      ORDER BY lsd.dot_vai_ve_id, ${thuTuLenhDotSql('ls', '(SELECT zdv.phan_in_id FROM dot_vai_ve zdv WHERE zdv.id = lsd.dot_vai_ve_id)')}
    ),
    ph AS (
      SELECT lk.dot_vai_ve_id, min(ps.tg_bd) AS phieu_tg, bool_or(ps.trang_thai='DANG_CHAY') AS co_chay
      FROM lk JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = lk.lenh_id
      GROUP BY lk.dot_vai_ve_id
    ),
    ta AS (
      SELECT lk.dot_vai_ve_id,
             COALESCE(SUM(t.so_luong) FILTER (WHERE t.trang_thai<>'HUY'),0)::int AS pcs,
             min(t.created_date) AS tem_tg,
             max(t.created_date) FILTER (WHERE t.trang_thai<>'HUY' AND t.tem_goc_id IS NULL) AS tem_cuoi,
             bool_or(t.trang_thai='DA_GIAO') AS has_giao,
             bool_or(t.trang_thai='OQC_DAT') AS has_oqcdat,
             bool_or(t.trang_thai='CHO_OQC') AS has_choqc,
             bool_or(t.trang_thai='CHO_SUA') AS has_chosua,
             bool_or(t.trang_thai='DA_KHO') AS has_dakho, min(t.created_date) FILTER (WHERE t.trang_thai='DA_KHO') AS dakho_tg,
             bool_or(t.trang_thai IN ('IN','DANG_PHOI') AND NOT t.cong_doan_dau) AS has_phoi,
             bool_or(t.trang_thai = 'LOAI' OR (t.trang_thai <> 'HUY' AND t.cong_doan_dau)) AS het_viec
      FROM lk JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = lk.lenh_id
      JOIN tem t ON t.phieu_san_xuat_id = ps.id
      GROUP BY lk.dot_vai_ve_id
    ),
    ev AS (
      SELECT lk.dot_vai_ve_id,
             max(k.created_date) AS kcs_tg, max(s.created_date) AS sua_tg,
             max(o.created_date) AS oqc_tg, max(txp.tg_kt_phoi) AS dry_tg
      FROM lk JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = lk.lenh_id
      JOIN tem t ON t.phieu_san_xuat_id = ps.id
      LEFT JOIN kcs k ON k.tem_id = t.id
      LEFT JOIN sua s ON s.tem_id = t.id
      LEFT JOIN oqc o ON o.tem_id = t.id
      LEFT JOIN tem_xe_phoi txp ON txp.tem_id = t.id
      GROUP BY lk.dot_vai_ve_id
    ),
    qc AS (
      SELECT kq.phan_in_id, max(COALESCE(kq.tg_xac_nhan, kq.created_date)) AS qc_tg
      FROM ket_qua_checkpoint kq JOIN checkpoint c ON c.id = kq.checkpoint_id
      WHERE c.ma_checkpoint = 'QC_XAC_NHAN' AND kq.trang_thai = 'DAT'
      GROUP BY kq.phan_in_id
    ),
    kt AS (
      SELECT kq.phan_in_id,
             bool_or(c.ma_checkpoint='KHUON' AND kq.trang_thai='DAT') AS hk,
             bool_or(c.ma_checkpoint='FILM' AND kq.trang_thai='DAT') AS hf,
             bool_or(c.ma_checkpoint='MUC' AND kq.trang_thai='DAT') AS hm,
             max(COALESCE(kq.tg_xac_nhan, kq.created_date)) FILTER (WHERE kq.trang_thai = 'DAT') AS kt_tg,
             max(COALESCE(kq.tg_xac_nhan, kq.created_date)) FILTER (WHERE kq.trang_thai = 'DAT' AND c.ma_checkpoint='KHUON') AS khuon_tg,
             max(COALESCE(kq.tg_xac_nhan, kq.created_date)) FILTER (WHERE kq.trang_thai = 'DAT' AND c.ma_checkpoint='FILM') AS film_tg,
             max(COALESCE(kq.tg_xac_nhan, kq.created_date)) FILTER (WHERE kq.trang_thai = 'DAT' AND c.ma_checkpoint='MUC') AS muc_tg
      FROM ket_qua_checkpoint kq JOIN checkpoint c ON c.id = kq.checkpoint_id
      WHERE c.ma_checkpoint IN ('KHUON','FILM','MUC')
      GROUP BY kq.phan_in_id
    ),
    qa AS (
      SELECT kq.lenh_san_xuat_id AS lenh_id, max(COALESCE(kq.tg_xac_nhan, kq.created_date)) AS qa_tg
      FROM ket_qua_checkpoint kq JOIN checkpoint c ON c.id = kq.checkpoint_id
      WHERE c.ma_checkpoint = 'TEST_QA' AND kq.trang_thai = 'DAT' AND kq.lenh_san_xuat_id IS NOT NULL
      GROUP BY kq.lenh_san_xuat_id
    ),
    gc AS (
      SELECT lk.dot_vai_ve_id, (lc.ma_loai='GIA_CONG') AS is_gia_cong
      FROM lk JOIN lenh_san_xuat ls ON ls.id = lk.lenh_id
      LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
      LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
    ),
    xkh AS (
      SELECT lenh_san_xuat_id AS lenh_id, max(updated_date) AS xn_lai FROM qc_tra_ve
      WHERE loai = '${LOAI_TRA_VE_KH}' AND da_xu_ly = true AND lenh_san_xuat_id IS NOT NULL
      GROUP BY lenh_san_xuat_id
    ),
    qcp AS (
      SELECT c.thoi_gian_quy_dinh_phut AS sla, c.canh_bao_truoc_phut AS cb
      FROM checkpoint c JOIN tram t ON t.id = c.tram_id
      JOIN workflow_version wv ON wv.id = t.workflow_version_id AND wv.la_hien_hanh = true
      WHERE c.ma_checkpoint = 'QC_XAC_NHAN' LIMIT 1
    )
    SELECT b.dot_vai_ve_id AS id, b.dot_vai_ve_id, b.phan_in_id, lk.lenh_id,
           b.ma_dot_vai, b.han_giao_hang, b.ma_phan, b.mau_vai, b.kich_vai, b.kich_phim,
           b.ma_hang, b.ma_don_hang, b.ten_khach_hang,
           COALESCE(ta.pcs,0) AS pcs,
           cur.ma_tram, tr.ten_tram, tr.thu_tu,
           CASE WHEN cur.ma_tram NOT IN ${TRAM_TRUOC_RELEASE} AND COALESCE(gc.is_gia_cong,false) THEN 0
                WHEN cur.ma_tram='READY' AND ${KT_DONE_FLOW} THEN ${slaQcReadySql('kt.kt_tg', 'qcp.sla')}
                WHEN cur.ma_tram='READY' THEN ${giaHanTraVeKtSql(`LEAST(${slaReadyHanSql('tv.tg_vao', 'b.han_giao_hang', 'b.dv_tg', 'tr.thoi_gian_quy_dinh_phut')},
                  GREATEST(1, ceil(EXTRACT(EPOCH FROM (${hanReadyMucSql('tv.tg_vao', { khach: 'b.ten_khach_hang', pin: 'b.phan_in_id',
                    khuon: 'kt.khuon_tg', film: 'kt.film_tg', muc: 'kt.muc_tg', hskt: hsktMocPinSql('b.phan_in_id'), pa: paPinSql('b.phan_in_id') })} - tv.tg_vao)) / 60))::int)`,
                  'tv.tg_vao', ktTraVeSql('b.phan_in_id'))}
                WHEN cur.ma_tram='TEST_RUN' THEN ${giaHanTestRunLaiSql(slaTestRunSql('tv.tg_vao', 'lk.lenh_bd_kh', 'tr.thoi_gian_quy_dinh_phut'), 'tv.tg_vao', 'xkh.xn_lai')}
                WHEN cur.ma_tram='CHO_KHO' THEN tr.thoi_gian_quy_dinh_phut + COALESCE(b.cho_kho_phut, 60)
                WHEN cur.ma_tram='SAN_XUAT' AND COALESCE(ph.co_chay, false) AND ${hanSxDangChaySql('ph.phieu_tg', 'ta.tem_cuoi')} IS NOT NULL
                  THEN GREATEST(1, ceil(EXTRACT(EPOCH FROM (${hanSxDangChaySql('ph.phieu_tg', 'ta.tem_cuoi')} - tv.tg_vao)) / 60))::int
                ELSE ${slaPhutTheoMaSql('cur.ma_tram', 'tv.tg_vao', 'tr.thoi_gian_quy_dinh_phut')} END AS sla_phut,
           CASE WHEN cur.ma_tram='READY' AND ${KT_DONE_FLOW} THEN qcp.cb
                WHEN cur.ma_tram='READY' THEN ${canhBaoReadyHanSql('b.han_giao_hang', 'tr.canh_bao_truoc_phut')}
                WHEN cur.ma_tram='TEST_RUN' THEN ${canhBaoTestRunSql('lk.lenh_bd_kh', 'tr.canh_bao_truoc_phut')}
                ELSE tr.canh_bao_truoc_phut END AS canh_bao_truoc_phut,
           tv.tg_vao,
           floor(EXTRACT(EPOCH FROM (now() - tv.tg_vao)) / 60)::int AS phut_da_o,
           NULL::text AS owner_ho_ten
    FROM dvbase b
    LEFT JOIN lk ON lk.dot_vai_ve_id = b.dot_vai_ve_id
    LEFT JOIN ph ON ph.dot_vai_ve_id = b.dot_vai_ve_id
    LEFT JOIN ta ON ta.dot_vai_ve_id = b.dot_vai_ve_id
    LEFT JOIN ev ON ev.dot_vai_ve_id = b.dot_vai_ve_id
    LEFT JOIN qc ON qc.phan_in_id = b.phan_in_id
    LEFT JOIN kt ON kt.phan_in_id = b.phan_in_id
    LEFT JOIN gc ON gc.dot_vai_ve_id = b.dot_vai_ve_id
    LEFT JOIN qa ON qa.lenh_id = lk.lenh_id
    LEFT JOIN xkh ON xkh.lenh_id = lk.lenh_id
    CROSS JOIN qcp
    CROSS JOIN LATERAL (SELECT (CASE
        WHEN lk.lenh_id IS NULL THEN (CASE WHEN EXISTS (SELECT 1 FROM dot_vai_ve zqd
               WHERE zqd.id = b.dot_vai_ve_id AND ${qcDotSql('zqd', 'zqd.phan_in_id')}) THEN 'RELEASE_1' ELSE 'READY' END)
        WHEN lk.lenh_tt='RELEASE_1' AND ph.dot_vai_ve_id IS NULL AND qc.phan_in_id IS NULL THEN 'READY'
        WHEN lk.lenh_tt='RELEASE_1' AND ph.dot_vai_ve_id IS NULL AND ${LENH_CHO_KH_SQL('lk.lenh_id')} THEN 'RELEASE_1'
        WHEN lk.lenh_tt='GIA_CONG' THEN 'GIA_CONG'
        WHEN ph.co_chay THEN 'SAN_XUAT'
        WHEN lk.lenh_tt='RELEASE_2' THEN 'SAN_XUAT'
        WHEN ta.has_phoi THEN 'CHO_KHO'
        WHEN ta.has_dakho THEN 'KIEM'
        WHEN ta.has_chosua THEN 'SUA'
        WHEN ta.has_choqc THEN 'OQC'
        WHEN ta.has_oqcdat THEN 'FINISH'
        WHEN ta.has_giao THEN 'DONE_DELIVERY'
        WHEN lk.lenh_tt IN ('SAN_XUAT','HOAN_TAT') AND ta.het_viec THEN NULL
        WHEN lk.lenh_tt IN ('SAN_XUAT','HOAN_TAT') THEN 'SAN_XUAT'
        WHEN qa.qa_tg IS NOT NULL THEN 'RELEASE_2'
        ELSE 'TEST_RUN'
      END) AS ma_tram) cur
    CROSS JOIN LATERAL (SELECT (CASE cur.ma_tram
        WHEN 'READY' THEN (CASE WHEN ${KT_DONE_FLOW} THEN kt.kt_tg ELSE b.dv_tg END)
        WHEN 'RELEASE_1' THEN COALESCE(${MOC_TRA_VE_KH_SQL('lk.lenh_id')}, (SELECT ${mocDotMucSql('zrd', 'zrd.phan_in_id', 'QC_XAC_NHAN')}
                                          FROM dot_vai_ve zrd WHERE zrd.id = b.dot_vai_ve_id), qc.qc_tg, b.dv_tg)
        WHEN 'TEST_RUN' THEN lk.lenh_tg
        WHEN 'RELEASE_2' THEN COALESCE(qa.qa_tg, lk.lenh_tg)
        WHEN 'SAN_XUAT' THEN COALESCE(ph.phieu_tg, (SELECT max(za.thoi_gian) FROM audit_log za
                                          WHERE za.ten_bang = 'lenh_san_xuat' AND za.id_ban_ghi = lk.lenh_id::text
                                            AND za.hanh_dong = 'RELEASE_2'), qa.qa_tg, lk.lenh_tg)
        WHEN 'CHO_KHO' THEN ta.tem_tg
        WHEN 'KIEM' THEN COALESCE(ev.dry_tg, ta.dakho_tg, ta.tem_tg)
        WHEN 'SUA' THEN COALESCE(ev.kcs_tg, ta.tem_tg)
        WHEN 'OQC' THEN COALESCE(GREATEST(ev.kcs_tg, ev.sua_tg), ta.tem_tg)
        WHEN 'FINISH' THEN COALESCE(ev.oqc_tg, ta.tem_tg)
        ELSE b.dv_tg
      END) AS tg_vao) tv
    JOIN tram tr ON tr.ma_tram = cur.ma_tram
    JOIN workflow_version wv ON wv.id = tr.workflow_version_id AND wv.la_hien_hanh = true
    WHERE cur.ma_tram <> 'DONE_DELIVERY'
      AND (cur.ma_tram = 'READY' OR ${dkPain})
      AND ($1 = '' OR cur.ma_tram = $1)
    ORDER BY tr.thu_tu NULLS LAST, phut_da_o DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [tramMa]);
  return rows;
}

// Timeline dòng chảy của 1 đợt vải + trạm hiện tại.
async function flowTimeline(dotVaiId) {
  const [{ rows: timeline }, { rows: cur }] = await Promise.all([
    query(
      `SELECT ls.id, ls.tg_bd, ls.tg_kt, ls.so_luong,
              t1.ma_tram AS tu_tram, t1.ten_tram AS tu_ten,
              t2.ma_tram AS den_tram, t2.ten_tram AS den_ten,
              CASE WHEN ls.tg_bd IS NOT NULL AND ls.tg_kt IS NOT NULL
                   THEN floor(EXTRACT(EPOCH FROM (ls.tg_kt - ls.tg_bd)) / 60)::int END AS phut
       FROM lich_su_luan_chuyen ls
       LEFT JOIN tram t1 ON t1.id = ls.tu_tram_id
       LEFT JOIN tram t2 ON t2.id = ls.den_tram_id
       WHERE ls.dot_vai_ve_id = $1
       ORDER BY ls.tg_kt NULLS LAST, ls.created_date`.replace(/\s+/g, ' '),
      [dotVaiId]
    ),
    query(
      `SELECT tr.ma_tram, tr.ten_tram, tt.tg_vao, ${slaPhutTheoMaSql('tr.ma_tram', 'tt.tg_vao', 'tr.thoi_gian_quy_dinh_phut')} AS sla_phut,
              tr.canh_bao_truoc_phut,
              floor(EXTRACT(EPOCH FROM (now() - tt.tg_vao)) / 60)::int AS phut_da_o
       FROM ton_tram tt JOIN tram tr ON tr.id = tt.tram_id
       WHERE tt.dot_vai_ve_id = $1`.replace(/\s+/g, ' '),
      [dotVaiId]
    ),
  ]);
  return { timeline, current: cur[0] || null };
}

// Owner cấu hình theo trạm (workflow hiện hành) — gộp tên theo trạm + loại (để hiển thị trên board).
async function tramOwnersActive() {
  const { rows } = await query(
    `SELECT tr.ma_tram, o.loai,
            COALESCE(u.ho_ten, r.ten_role, pb.ten_phong_ban) AS ten
     FROM tram_owner o
     JOIN tram tr ON tr.id = o.tram_id
     JOIN workflow_version wv ON wv.id = tr.workflow_version_id AND wv.la_hien_hanh = true
     LEFT JOIN nguoi_dung u ON u.id = o.user_id
     LEFT JOIN vai_tro r ON r.id = o.role_id
     LEFT JOIN phong_ban pb ON pb.id = o.phong_ban_id
     ORDER BY tr.ma_tram`.replace(/\s+/g, ' ')
  );
  return rows;
}

// Owner cấu hình theo checkpoint (workflow hiện hành) — cho hiển thị "ai cần xử lý" ở các màn checkpoint.
async function checkpointOwnersActive() {
  const { rows } = await query(
    `SELECT cp.ma_checkpoint, o.loai,
            COALESCE(u.ho_ten, r.ten_role, pb.ten_phong_ban) AS ten
     FROM checkpoint_owner o
     JOIN checkpoint cp ON cp.id = o.checkpoint_id
     JOIN tram tr ON tr.id = cp.tram_id
     JOIN workflow_version wv ON wv.id = tr.workflow_version_id AND wv.la_hien_hanh = true
     LEFT JOIN nguoi_dung u ON u.id = o.user_id
     LEFT JOIN vai_tro r ON r.id = o.role_id
     LEFT JOIN phong_ban pb ON pb.id = o.phong_ban_id
     ORDER BY cp.ma_checkpoint`.replace(/\s+/g, ' ')
  );
  return rows;
}

// ─── SƠ ĐỒ DÒNG CHẢY › TÌM CODE PHẦN (26/10/2026, người dùng: "nhập code phần sẽ trỏ ra vị trí code phần đang ở trạm
//   nào để biết liên hệ ai khi không thấy ở trạm của mình") ────────────────────────────────────────────────────────
// Không chép luật giai đoạn: mỗi ĐỢT VẢI sống lấy giai đoạn bằng CHÍNH `dotStageCase` (dashboard / chip Danh sách phần
//   in) — 1 phần in có thể ở nhiều trạm cùng lúc (đợt 1 đang SX, đợt 2 ở READY). Phần sau sản xuất đi theo TEM (sổ cái,
//   cùng biểu thức `quality.repository`): tem đang phơi · chờ KCS · chờ sửa · chờ OQC · chờ giao · đã giao — vì 1 lệnh có
//   tem rải nhiều trạm mà `dotStageCase` chỉ trả 1. Kèm cờ "đang trả về Giao nhận" (`traVeGn.CHO_GN_SQL` — phần in tạm
//   rời mọi màn, hay là lý do "không thấy"). Tối đa 10 phần in; khớp CHÍNH XÁC code phần / mã TDTHĐH thì chỉ trả bản đó.
async function timViTriPhanIn(q) {
  const { CHO_GN_SQL } = require('../../utils/traVeGn');
  // Mã TDTHĐH (`phan_in.barcode`) CÓ THỂ LÀ DANH SÁCH ngăn dấu phẩy (prod 26/10: 2.152/7.697 phần in) ⇒ so TỪNG mã.
  const { sqlKhopMa } = require('../../utils/maPhanIn');
  const qa = require('../quality/quality.repository');
  const conKcs = qa.conKcsSql();
  const ma = String(q || '').trim();
  if (ma.length < 3) return { ds: [], qua_nhieu: false };
  // TÌM THEO MÃ TEM (10/11/2026, người dùng: "Sơ đồ dòng chảy trên header cho tìm kiếm theo mã tem"): khớp CHÍNH XÁC 1 tem
  //   (nhãn 15/16 ⇒ tem gốc · tem 17 / 13 mã riêng · mã cũ — `maTemUngVien`, nguyên văn trước) ⇒ `tem_tim` = vị trí của CHÍNH
  //   tem đó theo sổ cái (cùng biểu thức `quality.repository`) + phần in của lệnh in ra tem (gom set ⇒ nhiều phần in).
  //   Không khớp tem nào ⇒ tìm code phần như cũ.
  const temTim = await timTemSoDo(ma, qa);
  const { rows: pins } = temTim ? await query(
    `SELECT pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.dang_hoat_dong,
            kh.ten_khach_hang AS khach, dh.ma_don_hang AS don, mh.ma_hang, true AS chinh_xac,
            ${CHO_GN_SQL('pin.id')} AS dang_o_gn
       FROM phan_in pin
       LEFT JOIN ma_hang mh ON mh.id = pin.ma_hang_id
       LEFT JOIN don_hang dh ON dh.id = mh.don_hang_id
       LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
      WHERE pin.id = ANY($1::uuid[]) ORDER BY pin.ma_phan LIMIT 11`.replace(/\s+/g, ' '),
    [temTim.pin_ids || []]
  ) : await query(
    `SELECT pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.dang_hoat_dong,
            kh.ten_khach_hang AS khach, dh.ma_don_hang AS don, mh.ma_hang,
            (upper(pin.ma_phan) = upper($1) OR ${sqlKhopMa('pin.barcode', '$1')}) AS chinh_xac,
            ${CHO_GN_SQL('pin.id')} AS dang_o_gn
       FROM phan_in pin
       LEFT JOIN ma_hang mh ON mh.id = pin.ma_hang_id
       LEFT JOIN don_hang dh ON dh.id = mh.don_hang_id
       LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
      WHERE pin.ma_phan ~* $2 OR ${sqlKhopMa('pin.barcode', '$1')} OR COALESCE(pin.barcode, '') ~* $2
      ORDER BY 8 DESC, pin.dang_hoat_dong DESC, pin.ma_phan LIMIT 11`.replace(/\s+/g, ' '),
    [ma, mauTim(ma)]
  );
  let ds = pins.some((p) => p.chinh_xac) ? pins.filter((p) => p.chinh_xac) : pins;
  const quaNhieu = ds.length > 10;
  ds = ds.slice(0, 10);
  if (!ds.length) return { ds: [], qua_nhieu: false, tem_tim: temTim ? { ...temTim, pin_ids: undefined } : null };
  const ids = ds.map((p) => p.phan_in_id);
  // ⚠⚠ PHẦN IN 2 CÔNG ĐOẠN (02/12/2026, người dùng: "GL-2610-018-A06-F01-C01 công đoạn In ở Test Run, công đoạn Logo ở chờ chạy
  //   mà tìm chỉ thấy ở Sản xuất"): `dotSource` chọn 1 lệnh / đợt (ưu tiên công đoạn CUỐI) ⇒ công đoạn kia biến mất. Ở đây mỗi
  //   đợt tách 1 dòng / CÔNG ĐOẠN của đợt (`dotGdSql`: đợt 1 công đoạn ⇒ 1 dòng, đợt cả hai ⇒ In + Ép/Logo), mỗi dòng lấy lệnh
  //   MỚI NHẤT của đúng công đoạn đó (`gdSql`) rồi chấm bằng CHÍNH `dotStageCase` — công đoạn chưa có lệnh ⇒ READY / Release 1.
  //   Phần in 1 công đoạn: 1 dòng / đợt, lệnh như `dotSource`. Đánh số đợt TRƯỚC khi tách (Đợt x/y đếm đợt, không đếm dòng).
  const L = require('../../utils/luongSanXuat');
  const lenhCd = (col) => `(SELECT ls.${col} FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
      WHERE lsd.dot_vai_ve_id = dot.id AND ls.trang_thai <> 'HUY' AND (x.gd IS NULL OR ${L.gdSql('ls')} = x.gd)
      ORDER BY ls.la_cong_doan_dau, ls.created_date DESC LIMIT 1)`;
  const gdDot = L.dotGdSql('dot', 'p.luong_sx');
  const [dots, tems] = await Promise.all([
    query(
      `WITH dot AS (
         SELECT d.*, row_number() OVER (PARTITION BY d.phan_in_id ORDER BY d.created_date, d.id)::int AS thu_tu,
                count(*) OVER (PARTITION BY d.phan_in_id)::int AS so_dot
           FROM dot_vai_ve d
          WHERE d.phan_in_id = ANY($1::uuid[]) AND d.trang_thai NOT IN ('DA_GOP','DA_HUY') AND d.tg_chuyen_ready IS NOT NULL),
       s AS (
         SELECT dot.id, dot.phan_in_id, dot.tg_chuyen_ready, dot.created_date, dot.thu_tu, dot.so_dot, dot.ma_dot_vai,
                dot.so_luong_vai_ve, dot.han_giao_hang, p.luong_sx, p.tinh_chat_in, x.gd, ${L.dotInKiengSql('dot', 'p.luong_sx')} AS in_kieng,
                ${lenhCd('id')} AS lenh_id, ${lenhCd('trang_thai')} AS lenh_tt
           FROM dot JOIN phan_in p ON p.id = dot.phan_in_id
           CROSS JOIN LATERAL unnest(CASE WHEN ${L.haiCongDoanSql('p')}
               THEN (CASE WHEN ${gdDot} IS NULL THEN ARRAY['${L.GD_IN}','${L.GD_EP}'] ELSE ARRAY[${gdDot}] END)
               ELSE ARRAY[NULL::text] END) AS x(gd))
       SELECT s.phan_in_id, s.ma_dot_vai, s.so_luong_vai_ve AS sl, s.han_giao_hang, s.thu_tu, s.so_dot,
              s.gd, s.luong_sx, s.tinh_chat_in, s.in_kieng,
              ls.ma_lenh_san_xuat AS ma_lenh, cs.ma_chuyen, (${dotStageCase('s')}) AS stage
         FROM s
         LEFT JOIN lenh_san_xuat ls ON ls.id = s.lenh_id
         LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
        ORDER BY s.phan_in_id, s.thu_tu, (s.gd = '${L.GD_EP}')`.replace(/\s+/g, ' '),
      [ids]
    ),
    query(
      `WITH tp AS (
         SELECT DISTINCT ON (dv.phan_in_id, tm.id) dv.phan_in_id, tm.*
           FROM tem tm
           JOIN phieu_san_xuat ps ON ps.id = tm.phieu_san_xuat_id
           JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
           JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
           JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id AND dv.phan_in_id = ANY($1::uuid[])
          WHERE tm.trang_thai <> 'HUY')
       SELECT t.phan_in_id,
              COALESCE(SUM(t.so_luong) FILTER (WHERE t.trang_thai IN ('IN','DANG_PHOI')), 0)::int AS cho_kho_sl,
              count(*) FILTER (WHERE t.trang_thai IN ('IN','DANG_PHOI'))::int AS cho_kho_tem,
              COALESCE(SUM(${conKcs}) FILTER (WHERE t.trang_thai = 'DA_KHO' AND ${conKcs} > 0), 0)::int AS kcs_sl,
              count(*) FILTER (WHERE t.trang_thai = 'DA_KHO' AND ${conKcs} > 0)::int AS kcs_tem,
              COALESCE(SUM(${qa.CON_SUA}) FILTER (WHERE ${qa.CON_SUA} > 0), 0)::int AS sua_sl,
              count(*) FILTER (WHERE ${qa.CON_SUA} > 0)::int AS sua_tem,
              COALESCE(SUM(${qa.CON_OQC}) FILTER (WHERE ${qa.CON_OQC} > 0), 0)::int AS oqc_sl,
              count(*) FILTER (WHERE ${qa.CON_OQC} > 0)::int AS oqc_tem,
              COALESCE(SUM(${qa.CON_GIAO}) FILTER (WHERE ${qa.CON_GIAO} > 0), 0)::int AS cho_giao_sl,
              count(*) FILTER (WHERE ${qa.CON_GIAO} > 0)::int AS cho_giao_tem,
              COALESCE(SUM(t.sl_da_giao), 0)::int AS da_giao_sl
         FROM tp t GROUP BY t.phan_in_id`.replace(/\s+/g, ' '),
      [ids]
    ),
  ]);
  // Nhãn công đoạn của dòng (In / In kiếng / Ép / Logo — `nhanCongDoan`, PA ép theo tính chất in); phần in 1 công đoạn ⇒ null.
  const paEp = new Map();
  for (const d of dots.rows) {
    if (d.gd && !paEp.has(d.phan_in_id)) paEp.set(d.phan_in_id, await L.paCongDoanEp(d.tinh_chat_in).catch(() => null)); // eslint-disable-line no-await-in-loop
  }
  const dotTheo = new Map();
  dots.rows.forEach(({ luong_sx: luong, tinh_chat_in: _tc, gd, in_kieng: kiengDot, ...d }) => {
    if (!dotTheo.has(d.phan_in_id)) dotTheo.set(d.phan_in_id, []);
    dotTheo.get(d.phan_in_id).push({ ...d, cong_doan: gd ? L.nhanCongDoan(L.chuanLuong(luong), gd, paEp.get(d.phan_in_id), !!kiengDot) : null });
  });
  const temTheo = new Map(tems.rows.map((t) => [t.phan_in_id, t]));
  return {
    qua_nhieu: quaNhieu,
    ds: ds.map(({ chinh_xac: _, ...p }) => ({ ...p, dots: dotTheo.get(p.phan_in_id) || [], tem: temTheo.get(p.phan_in_id) || null })),
    tem_tim: temTim ? { ...temTim, pin_ids: undefined } : null,
  };
}

// 1 tem khớp CHÍNH XÁC mã (ứng viên `maTemUngVien`, nguyên văn trước) — sổ cái của RIÊNG tem đó tách theo trạm sau sản xuất
//   (tên trường trùng khối `tem` gộp theo phần in ở trên để FE dùng chung cách vẽ) + lệnh / chuyền của tem + phần in của lệnh.
//   Không khớp ⇒ null. Tra theo khóa `ma_tem` (index UNIQUE).
async function timTemSoDo(ma, qa) {
  const dsMa = maTemUngVien(ma);
  if (!dsMa.length) return null;
  const conKcs = qa.conKcsSql();
  const { rows } = await query(
    `SELECT t.ma_tem, t.trang_thai, t.so_luong, (t.tem_goc_id IS NOT NULL) AS la_tem_con, ls.ma_lenh_san_xuat AS ma_lenh,
            cs.ma_chuyen,
            (CASE WHEN t.trang_thai IN ('IN','DANG_PHOI') THEN t.so_luong ELSE 0 END)::int AS cho_kho_sl,
            (CASE WHEN t.trang_thai = 'DA_KHO' AND ${conKcs} > 0 THEN ${conKcs} ELSE 0 END)::int AS kcs_sl,
            GREATEST(${qa.CON_SUA}, 0)::int AS sua_sl, GREATEST(${qa.CON_OQC}, 0)::int AS oqc_sl,
            GREATEST(${qa.CON_GIAO}, 0)::int AS cho_giao_sl, COALESCE(t.sl_da_giao, 0)::int AS da_giao_sl,
            (SELECT array_agg(DISTINCT dv.phan_in_id) FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
              WHERE lsd.lenh_san_xuat_id = ls.id) AS pin_ids
       FROM tem t
       JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
       JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
       LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
      WHERE t.ma_tem = ANY($1::text[])
      ORDER BY array_position($1::text[], t.ma_tem) LIMIT 1`.replace(/\s+/g, ' '),
    [dsMa]
  );
  if (!rows[0]) return null;
  const r = rows[0];
  // Số tem ở mỗi trạm (0/1) — cùng tên trường khối `tem` gộp theo phần in.
  for (const k of ['cho_kho', 'kcs', 'sua', 'oqc', 'cho_giao']) r[`${k}_tem`] = r[`${k}_sl`] > 0 ? 1 : 0;
  r.ma_quet = ma;
  return r;
}

// SƠ ĐỒ DÒNG CHẢY (nút ở thanh đầu trang, 21/10/2026): owner trạm + checklist của workflow hiện hành, 1 lượt query,
//   kèm `ghi_chu` (phạm vi: "Khu máy", "Bàn, Robot"…) — trạm nào hiện, gom ra sao do FE (`constants/soDoDongChay.js`).
async function ownersSoDo() {
  const { rows } = await query(
    `SELECT 'tram' AS cap, tr.ma_tram AS ma, o.loai, o.ghi_chu, o.created_date,
            COALESCE(u.ho_ten, r.ten_role, pb.ten_phong_ban) AS ten
       FROM tram_owner o JOIN tram tr ON tr.id = o.tram_id
       JOIN workflow_version wv ON wv.id = tr.workflow_version_id AND wv.la_hien_hanh = true
       LEFT JOIN nguoi_dung u ON u.id = o.user_id LEFT JOIN vai_tro r ON r.id = o.role_id
       LEFT JOIN phong_ban pb ON pb.id = o.phong_ban_id
     UNION ALL
     SELECT 'checkpoint', cp.ma_checkpoint, o.loai, o.ghi_chu, o.created_date,
            COALESCE(u.ho_ten, r.ten_role, pb.ten_phong_ban)
       FROM checkpoint_owner o JOIN checkpoint cp ON cp.id = o.checkpoint_id
       JOIN tram tr ON tr.id = cp.tram_id
       JOIN workflow_version wv ON wv.id = tr.workflow_version_id AND wv.la_hien_hanh = true
       LEFT JOIN nguoi_dung u ON u.id = o.user_id LEFT JOIN vai_tro r ON r.id = o.role_id
       LEFT JOIN phong_ban pb ON pb.id = o.phong_ban_id
     ORDER BY 1, 2, 5`.replace(/\s+/g, ' ')
  );
  return rows;
}

// ============ SƠ ĐỒ RẼ NHÁNH: phần in → đợt vải → (gộp) đợt SX → tem → KCS/Sửa/OQC/Giao ============
// Trả cấu trúc đồ thị (không double-count): mỗi lệnh SX 1 lane, feeds = đợt vải nuôi lệnh (≥2 = gộp),
// tems = tem của lệnh + sổ cái số lượng để rẽ nhánh KCS→(Sửa)→OQC→Giao.
async function tinhTrangGraph(phanInId) {
  const info = (await query(
    `SELECT pi.id, pi.ma_phan, pi.mau_vai, pi.kich_vai, pi.kich_phim, pi.la_in_kieng,
            mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang
     FROM phan_in pi JOIN ma_hang mh ON mh.id = pi.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE pi.id = $1`.replace(/\s+/g, ' '),
    [phanInId]
  )).rows[0];
  if (!info) return null;

  const [dotVai, links, tems, readyCp, testCp, readyEv, giaoRec, kcsRec, traVeRec, traVeTruocSx, lenhHuyR, luotTem, sxTraVeKh, quanTriLui, readyDot] = await Promise.all([
    // `kt_can_kiem_tra` (ERP KTCankiemtra) + lúc lên READY + lúc release (lệnh sống sớm nhất) ⇒ suy đợt VÀO THẲNG
    //   Kế hoạch không qua KT ở JS (xem `vaoThang` bên dưới).
    query(
      `SELECT dv.id, dv.ma_dot_vai, dv.so_luong_vai_ve, dv.han_giao_hang, dv.trang_thai, dv.kt_can_kiem_tra,
              COALESCE(dv.tg_chuyen_ready, dv.created_date) AS tg_ready, ldv.ma_loai AS ma_loai_dot, ldv.ten_loai AS loai_dot,
              (SELECT min(ls.created_date) FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id
                WHERE lsd.dot_vai_ve_id=dv.id AND ls.trang_thai<>'HUY') AS tg_release,
              EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id
                      WHERE lsd.dot_vai_ve_id=dv.id AND ls.trang_thai<>'HUY') AS released
       FROM dot_vai_ve dv LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
       WHERE dv.phan_in_id = $1 AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY')
       ORDER BY dv.ma_dot_vai`.replace(/\s+/g, ' '),
      [phanInId]
    ),
    query(
      `SELECT ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.so_luong_release,
              ls.giai_doan, ls.ngay_ke_hoach, ls.created_date,
              r1u.ho_ten AS r1_nguoi,
              r2.nguoi AS r2_nguoi, r2.tg AS r2_tg,
              EXISTS (SELECT 1 FROM ket_qua_checkpoint kq JOIN checkpoint c ON c.id=kq.checkpoint_id
                      WHERE kq.lenh_san_xuat_id=ls.id AND c.ma_checkpoint='TEST_QA' AND kq.trang_thai='DAT') AS test_qa,
              EXISTS (SELECT 1 FROM ket_qua_checkpoint kq JOIN checkpoint c ON c.id=kq.checkpoint_id
                      WHERE kq.lenh_san_xuat_id=ls.id AND c.ma_checkpoint='TEST_CNSP' AND kq.trang_thai='DAT') AS test_cnsp,
              EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id=ls.id) AS co_phieu,
              (SELECT json_build_object('tg', ab.thoi_gian, 'nguoi', nbt.ho_ten, 'ly_do', ab.gia_tri_moi->>'ly_do')
                 FROM audit_log ab LEFT JOIN nguoi_dung nbt ON nbt.id = ab.nguoi_thuc_hien_id
                WHERE ab.ten_bang='lenh_san_xuat' AND ab.hanh_dong='RELEASE_2' AND ab.id_ban_ghi = ls.id::text
                  AND COALESCE(ab.gia_tri_moi->>'bo_test_run', ab.gia_tri_moi->>'bo_test_run_goc') = 'true'
                ORDER BY ab.thoi_gian DESC LIMIT 1) AS qa_bo_test,
              lsd.dot_vai_ve_id, lsd.so_luong AS sl_vao, dv.ma_dot_vai, dv.so_luong_vai_ve,
              (SELECT json_agg(json_build_object('lan', tr.lan_test, 'ket_qua', tr.ket_qua, 'tg', COALESCE(tr.tg_bd_test, tr.created_date),
                      'ghi_chu', tr.ghi_chu, 'nguoi', tu.ho_ten) ORDER BY tr.lan_test)
                 FROM test_run tr LEFT JOIN nguoi_dung tu ON tu.id = tr.created_by WHERE tr.lenh_san_xuat_id = ls.id) AS tests,
              (SELECT json_agg(json_build_object('hanh_dong', a.hanh_dong, 'tg', a.thoi_gian, 'nguoi', au.ho_ten,
                      'ly_do', a.gia_tri_moi->>'ly_do', 'bo_test_run', a.gia_tri_moi->>'bo_test_run',
                      'cong_vao_lenh', a.gia_tri_moi->>'cong_vao_lenh', 'dich', a.gia_tri_moi->>'dich') ORDER BY a.thoi_gian)
                 FROM audit_log a LEFT JOIN nguoi_dung au ON au.id = a.nguoi_thuc_hien_id
                WHERE a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = ls.id::text
                  AND a.hanh_dong IN ('RELEASE_2','TRA_VE_KY_THUAT_TEST_RUN','TRA_VE_KY_THUAT_RELEASE_2','TRA_VE_KE_HOACH_TEST_RUN',
                                      'XAC_NHAN_LAI_RELEASE_1','REPLAN','TRA_VE_KE_HOACH_SX','GOP_LENH_SX','DOI_CHUYEN',
                                      'QUAN_TRI_LUI_VE')) AS nhat_ky
       FROM lenh_sx_dot_vai lsd
       JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
       JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
       LEFT JOIN nguoi_dung r1u ON r1u.id = ls.created_by
       LEFT JOIN LATERAL (SELECT ru.ho_ten AS nguoi, al.thoi_gian AS tg FROM audit_log al LEFT JOIN nguoi_dung ru ON ru.id = al.nguoi_thuc_hien_id
                          WHERE al.ten_bang='lenh_san_xuat' AND al.hanh_dong='RELEASE_2' AND al.id_ban_ghi = ls.id::text ORDER BY al.thoi_gian DESC LIMIT 1) r2 ON true
       WHERE dv.phan_in_id = $1 AND ls.trang_thai <> 'HUY'
       ORDER BY ls.created_date, ls.ma_lenh_san_xuat`.replace(/\s+/g, ' '),
      [phanInId]
    ),
    // ⚠ 19/10/2026: lấy CẢ tem 17 (tem con, `tem_goc_id` ≠ NULL — mig 091) rồi gắn vào tem gốc ở JS (`tem_con`).
    //   Từ mig 091 hàng SỬA ĐẠT đi OQC / tích / giao trên CHÍNH dòng tem 17 (OQC ghi `nguon='KCS'` vào tem 17), còn
    //   `sl_oqc_dat_sua` / OQC `nguon='SUA'` của tem gốc đứng ở 0 ⇒ bản cũ (chỉ tem gốc) vẽ nhánh Sửa dừng ở OQC = 0
    //   (ca thật LM-2609-003-A01-F04-C01). `da_tich_giao` (mig 092) đọc qua to_jsonb ⇒ thiếu cột thì NULL, không lỗi.
    query(
      `SELECT DISTINCT ON (t.id) ps.lenh_san_xuat_id, t.id AS tem_id, t.tem_goc_id, ${kcsTachIdSql('t')} AS kcs_tach_id, t.ma_tem, t.so_luong, t.trang_thai,
              t.created_date AS tg_tao, (to_jsonb(t)->>'da_tich_giao')::boolean AS da_tich_giao,
              t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat, t.sl_sua_huy,
              t.sl_oqc_dat, t.sl_oqc_dat_sua, t.sl_da_giao, t.sl_da_giao_sua,
              cs.ten_chuyen,
              phoi.tg_bd_phoi, phoi.tg_kt_phoi,
              k.nguoi AS kcs_nguoi, k.tg AS kcs_tg,
              s.nguoi AS sua_nguoi, s.tg AS sua_tg,
              ok.nguoi AS oqc_kcs_nguoi, ok.tg AS oqc_kcs_tg, ok.boc_mau AS oqc_kcs_boc_mau, ok.boc_mau_dat AS oqc_kcs_boc_mau_dat,
              os.nguoi AS oqc_sua_nguoi, os.tg AS oqc_sua_tg, os.boc_mau AS oqc_sua_boc_mau, os.boc_mau_dat AS oqc_sua_boc_mau_dat
       FROM lenh_san_xuat ls
       JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
       JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id AND dv.phan_in_id = $1
       JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = ls.id
       JOIN tem t ON t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY'
       LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql({ ls: null })}
       LEFT JOIN LATERAL (SELECT txp.tg_bd_phoi, txp.tg_kt_phoi FROM tem_xe_phoi txp WHERE txp.tem_id=t.id ORDER BY txp.tg_bd_phoi DESC NULLS LAST LIMIT 1) phoi ON true
       LEFT JOIN LATERAL (SELECT ku.ho_ten AS nguoi, kk.created_date AS tg FROM kcs kk LEFT JOIN nguoi_dung ku ON ku.id=kk.created_by WHERE kk.tem_id=t.id ORDER BY kk.created_date DESC LIMIT 1) k ON true
       LEFT JOIN LATERAL (SELECT su.ho_ten AS nguoi, ss.created_date AS tg FROM sua ss LEFT JOIN nguoi_dung su ON su.id=ss.created_by WHERE ss.tem_id=t.id ORDER BY ss.created_date DESC LIMIT 1) s ON true
       LEFT JOIN LATERAL (SELECT ou.ho_ten AS nguoi, oo.created_date AS tg, oo.so_luong_kiem AS boc_mau, oo.so_luong_dat AS boc_mau_dat FROM oqc oo LEFT JOIN nguoi_dung ou ON ou.id=oo.created_by WHERE oo.tem_id=t.id AND COALESCE(oo.nguon,'KCS')<>'SUA' ORDER BY oo.created_date DESC LIMIT 1) ok ON true
       LEFT JOIN LATERAL (SELECT ou.ho_ten AS nguoi, oo.created_date AS tg, oo.so_luong_kiem AS boc_mau, oo.so_luong_dat AS boc_mau_dat FROM oqc oo LEFT JOIN nguoi_dung ou ON ou.id=oo.created_by WHERE oo.tem_id=t.id AND oo.nguon='SUA' ORDER BY oo.created_date DESC LIMIT 1) os ON true
       WHERE ls.trang_thai <> 'HUY'
       ORDER BY t.id, t.ma_tem`.replace(/\s+/g, ' '),
      [phanInId]
    ),
    query(
      `SELECT c.ma_checkpoint, c.ten_checkpoint, c.thu_tu, kq.trang_thai, u.ho_ten AS nguoi,
              COALESCE(kq.tg_xac_nhan, kq.created_date) AS tg
       FROM ket_qua_checkpoint kq JOIN checkpoint c ON c.id = kq.checkpoint_id
       LEFT JOIN nguoi_dung u ON u.id = kq.nguoi_xac_nhan_id
       WHERE kq.phan_in_id = $1 AND c.ma_checkpoint IN ('KHUON','FILM','MUC','QC_XAC_NHAN') AND kq.trang_thai = 'DAT'
       ORDER BY c.thu_tu`.replace(/\s+/g, ' '),
      [phanInId]
    ),
    query(
      `SELECT ls.id AS lenh_id, c.ma_checkpoint, u.ho_ten AS nguoi, COALESCE(kq.tg_xac_nhan, kq.created_date) AS tg
       FROM ket_qua_checkpoint kq JOIN checkpoint c ON c.id = kq.checkpoint_id
       JOIN lenh_san_xuat ls ON ls.id = kq.lenh_san_xuat_id
       JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
       JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id AND dv.phan_in_id = $1
       LEFT JOIN nguoi_dung u ON u.id = kq.nguoi_xac_nhan_id
       WHERE c.ma_checkpoint IN ('TEST_CNSP','TEST_QA') AND kq.trang_thai = 'DAT'`.replace(/\s+/g, ' '),
      [phanInId]
    ),
    // Mọi lần xác nhận READY (DAT) trong lịch sử — dựng READY RIÊNG cho từng CHU KỲ (phần in mở lại READY nhiều lần).
    query(
      `SELECT cp.ma_checkpoint, cp.thu_tu AS cp_thu_tu, lst.tg_thuc_hien AS tg, nd.ho_ten AS nguoi,
              (lst.nguoi_thuc_hien_id IS NULL) AS tu_dong
       FROM lich_su_trang_thai lst
       JOIN trang_thai tt ON tt.id = lst.trang_thai_moi_id AND tt.ma_trang_thai = 'DAT'
       JOIN ket_qua_checkpoint kq ON kq.id = lst.ket_qua_checkpoint_id AND kq.phan_in_id = $1
       JOIN checkpoint cp ON cp.id = kq.checkpoint_id
       JOIN tram t ON t.id = cp.tram_id
       JOIN workflow_version wv ON wv.id = t.workflow_version_id AND wv.la_hien_hanh = true
       LEFT JOIN nguoi_dung nd ON nd.id = lst.nguoi_thuc_hien_id
       WHERE t.ma_tram = 'READY'
       ORDER BY lst.tg_thuc_hien`.replace(/\s+/g, ' '),
      [phanInId]
    ),
    // Từng LẦN GIAO của tem (giao trước / giao sau) — để rẽ nhánh Giao theo từng phiếu.
    query(
      `SELECT ght.tem_id, ght.so_luong_giao, COALESCE(ght.nguon,'KCS') AS nguon,
              gh.created_date AS tg, gh.ma_phieu_giao, gu.ho_ten AS nguoi
       FROM giao_hang_tem ght
       JOIN giao_hang gh ON gh.id = ght.giao_hang_id
       LEFT JOIN nguoi_dung gu ON gu.id = gh.created_by
       WHERE ght.tem_id IN (
         SELECT t.id FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
         JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
         JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
         JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id AND dv.phan_in_id = $1)
       ORDER BY gh.created_date`.replace(/\s+/g, ' '),
      [phanInId]
    ),
    // Từng LẦN KIỂM KCS của tem (kiểm trước để giao trước) — để rẽ nhánh KCS con. Loại bản ghi đã hủy xác nhận.
    query(
      `SELECT k.id, k.tem_id, k.so_luong_kiem, k.so_luong_dat, k.so_luong_loi, k.so_luong_huy,
              k.created_date AS tg, ku.ho_ten AS nguoi
       FROM kcs k LEFT JOIN nguoi_dung ku ON ku.id = k.created_by
       WHERE k.tem_id IN (
         SELECT t.id FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
         JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
         JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
         JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id AND dv.phan_in_id = $1)
         AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang='kcs' AND a.hanh_dong='HUY_XAC_NHAN' AND a.id_ban_ghi = k.id::text)
       ORDER BY k.created_date`.replace(/\s+/g, ' '),
      [phanInId]
    ),
    // QC TRẢ VỀ theo tem (OQC→KCS = 'OQC' · OQC→Sửa = 'OQC_SUA') — để sơ đồ hiểu vì sao kiểm/sửa lại nhiều lần.
    query(
      `SELECT q.tem_id, q.loai, q.ly_do, q.checklist_list, q.da_xu_ly,
              q.created_date AS tg, u.ho_ten AS nguoi
       FROM qc_tra_ve q LEFT JOIN nguoi_dung u ON u.id = q.created_by
       WHERE q.tem_id IN (
         SELECT t.id FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
         JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
         JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
         JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id AND dv.phan_in_id = $1)
       ORDER BY q.created_date`.replace(/\s+/g, ' '),
      [phanInId]
    ),
    // TRẢ VỀ TRƯỚC SẢN XUẤT (19/10/2026) — mức phần in / đợt / lệnh: QC READY → KT (`READY`) · Release 1 → KT
    //   (`RELEASE1`) · Test Run không đạt → KT (`TEST_RUN_KT`; dòng `TEST_RUN` theo đợt luôn đi cặp — prod 254/254 —
    //   nên bỏ) · Test Run → Kế hoạch (`TEST_RUN_KH`, 1 dòng/đợt) · OQC hàng gia công → Kế hoạch (`OQC_GIA_CONG`) ·
    //   Trả về GN (`TRA_VE_GN` + audit `TRA_VE_GN` mang nguồn, `GN_XAC_NHAN_LAI` mang màn quay về).
    query(
      `SELECT q.id, q.loai, q.ly_do, q.checklist_list, q.da_xu_ly, q.created_date AS tg, u.ho_ten AS nguoi,
              q.lenh_san_xuat_id AS lenh_id, dv.ma_dot_vai,
              gn.gia_tri_moi->>'nguon_ten' AS gn_nguon, gn.gia_tri_moi->>'lenh_id' AS gn_lenh_id,
              xl.gia_tri_moi->'ve_man' AS gn_ve_man, xl.hanh_dong AS gn_xu_ly, xl.thoi_gian AS tg_xu_ly
       FROM qc_tra_ve q
       LEFT JOIN nguoi_dung u ON u.id = q.created_by
       LEFT JOIN dot_vai_ve dv ON dv.id = q.dot_vai_ve_id
       LEFT JOIN LATERAL (SELECT a.gia_tri_moi FROM audit_log a WHERE a.ten_bang='qc_tra_ve' AND a.id_ban_ghi=q.id::text
                          AND a.hanh_dong='TRA_VE_GN' ORDER BY a.thoi_gian LIMIT 1) gn ON q.loai='TRA_VE_GN'
       LEFT JOIN LATERAL (SELECT a.gia_tri_moi, a.hanh_dong, a.thoi_gian FROM audit_log a WHERE a.ten_bang='qc_tra_ve'
                          AND a.id_ban_ghi=q.id::text AND a.hanh_dong IN ('GN_XAC_NHAN_LAI','GN_HUY_DOT_VAI')
                          ORDER BY a.thoi_gian DESC LIMIT 1) xl ON q.loai='TRA_VE_GN'
       WHERE q.loai IN ('READY','RELEASE1','TEST_RUN_KT','TEST_RUN_KH','TRA_VE_GN','OQC_GIA_CONG')
         AND (q.phan_in_id = $1
              OR q.dot_vai_ve_id IN (SELECT d.id FROM dot_vai_ve d WHERE d.phan_in_id = $1)
              OR q.lenh_san_xuat_id IN (SELECT lsd.lenh_san_xuat_id FROM lenh_sx_dot_vai lsd
                                         JOIN dot_vai_ve d ON d.id = lsd.dot_vai_ve_id WHERE d.phan_in_id = $1))
       ORDER BY q.created_date`.replace(/\s+/g, ' '),
      [phanInId]
    ),
    // LỆNH ĐÃ HỦY (25/10/2026, người dùng: "hiện luôn những trạm ở giữa có xác nhận lần đầu nếu có trả về — không thấy
    //   giờ Release của lần 1, lần 2"): lệnh bị hủy khi trả về (Đổi PA in, Trả về KT ở Release 1/Sản xuất, hủy lệnh…)
    //   vẫn là 1 lượt đi qua Release 1 / Test Run của chu kỳ READY đó ⇒ đọc mốc Release 1 · từng lần test · Release 2 ·
    //   lúc hủy + lý do (audit mới nhất của lệnh có `ly_do`). Lệnh còn TEM SỐNG thì không vào nhánh này — lệnh từng in tem
    //   rồi bị Quản trị phần in lùi về READY / Release 1 (27/10/2026: tem đã hủy hết) thì vẫn hiện.
    query(
      `SELECT ls.id, ls.ma_lenh_san_xuat, ls.so_luong_release, ls.created_date, ls.updated_date AS tg_huy, r1u.ho_ten AS r1_nguoi,
              (SELECT json_agg(json_build_object('lan', tr.lan_test, 'ket_qua', tr.ket_qua, 'tg', COALESCE(tr.tg_bd_test, tr.created_date),
                      'ghi_chu', tr.ghi_chu, 'nguoi', tu.ho_ten) ORDER BY tr.lan_test)
                 FROM test_run tr LEFT JOIN nguoi_dung tu ON tu.id = tr.created_by WHERE tr.lenh_san_xuat_id = ls.id) AS tests,
              (SELECT json_build_object('tg', a.thoi_gian, 'nguoi', au.ho_ten) FROM audit_log a LEFT JOIN nguoi_dung au ON au.id = a.nguoi_thuc_hien_id
                WHERE a.ten_bang='lenh_san_xuat' AND a.id_ban_ghi=ls.id::text AND a.hanh_dong='RELEASE_2' ORDER BY a.thoi_gian LIMIT 1) AS r2,
              (SELECT json_build_object('hanh_dong', a.hanh_dong, 'ly_do', a.gia_tri_moi->>'ly_do', 'vao_lenh', a.gia_tri_moi->>'vao_lenh',
                      'dich', a.gia_tri_moi->>'dich', 'nguoi', au.ho_ten, 'tg', a.thoi_gian)
                 FROM audit_log a LEFT JOIN nguoi_dung au ON au.id = a.nguoi_thuc_hien_id
                WHERE a.ten_bang='lenh_san_xuat' AND a.id_ban_ghi=ls.id::text AND (a.gia_tri_moi ? 'ly_do' OR a.hanh_dong='GOP_VAO_LENH')
                ORDER BY a.thoi_gian DESC LIMIT 1) AS huy,
              (SELECT string_agg(DISTINCT dv.ma_dot_vai, ', ') FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
                WHERE lsd.lenh_san_xuat_id = ls.id AND dv.phan_in_id = $1) AS dot_vai
         FROM lenh_san_xuat ls
         LEFT JOIN nguoi_dung r1u ON r1u.id = ls.created_by
        WHERE ls.trang_thai = 'HUY'
          AND EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
                      WHERE lsd.lenh_san_xuat_id = ls.id AND dv.phan_in_id = $1)
          AND NOT EXISTS (SELECT 1 FROM phieu_san_xuat ps JOIN tem t ON t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY'
                          WHERE ps.lenh_san_xuat_id = ls.id)
        ORDER BY ls.created_date`.replace(/\s+/g, ' '),
      [phanInId]
    ).catch(() => ({ rows: [] })),
    // MỌI LƯỢT KCS / SỬA / OQC của tem (27/10/2026, người dùng: "thể hiện các xác nhận của lần trước trả về") — KỂ CẢ
    //   lượt đã HỦY XÁC NHẬN (vd OQC trả về KCS tự trừ / hủy lượt KCS cũ — `nguon` ở audit) và lượt OQC không đạt.
    //   Cây chính vẫn vẽ theo sổ cái như cũ; danh sách này hiện thành "Nhật ký tem" dưới ô KCS.
    query(
      `SELECT x.* FROM (
         SELECT 'KCS' AS buoc, k.tem_id, k.created_date AS tg, ku.ho_ten AS nguoi, k.so_luong_kiem AS sl, k.so_luong_dat AS dat,
                k.so_luong_loi AS loi, NULL::text AS ket_qua, NULL::text AS nguon,
                h.thoi_gian AS tg_huy, h.gia_tri_moi->>'nguon' AS huy_nguon, h.gia_tri_moi->>'ly_do' AS huy_ly_do
           FROM kcs k LEFT JOIN nguoi_dung ku ON ku.id = k.created_by
           LEFT JOIN LATERAL (SELECT a.thoi_gian, a.gia_tri_moi FROM audit_log a WHERE a.ten_bang='kcs' AND a.hanh_dong='HUY_XAC_NHAN'
                               AND a.id_ban_ghi = k.id::text ORDER BY a.thoi_gian DESC LIMIT 1) h ON true
         UNION ALL
         SELECT 'SUA', s.tem_id, s.created_date, su.ho_ten, s.so_luong_sua, s.so_luong_sua_dat, s.so_luong_sua_huy, NULL, NULL,
                h.thoi_gian, h.gia_tri_moi->>'nguon', h.gia_tri_moi->>'ly_do'
           FROM sua s LEFT JOIN nguoi_dung su ON su.id = s.created_by
           LEFT JOIN LATERAL (SELECT a.thoi_gian, a.gia_tri_moi FROM audit_log a WHERE a.ten_bang='sua' AND a.hanh_dong='HUY_XAC_NHAN'
                               AND a.id_ban_ghi = s.id::text ORDER BY a.thoi_gian DESC LIMIT 1) h ON true
         UNION ALL
         SELECT 'OQC', o.tem_id, o.created_date, ou.ho_ten, o.so_luong_kiem, o.so_luong_dat, o.so_luong_loi, o.ket_qua, o.nguon,
                h.thoi_gian, h.gia_tri_moi->>'nguon', h.gia_tri_moi->>'ly_do'
           FROM oqc o LEFT JOIN nguoi_dung ou ON ou.id = o.created_by
           LEFT JOIN LATERAL (SELECT a.thoi_gian, a.gia_tri_moi FROM audit_log a WHERE a.ten_bang='oqc' AND a.hanh_dong='HUY_XAC_NHAN'
                               AND a.id_ban_ghi = o.id::text ORDER BY a.thoi_gian DESC LIMIT 1) h ON true
       ) x
       WHERE x.tem_id IN (
         SELECT t.id FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
         JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
         JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
         JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id AND dv.phan_in_id = $1)
       ORDER BY x.tg`.replace(/\s+/g, ' '),
      [phanInId]
    ).catch(() => ({ rows: [] })),
    // SẢN XUẤT TRẢ VỀ KẾ HOẠCH khi đang chạy (22/10/2026, audit `TRA_VE_KE_HOACH_SX` của lệnh) — không ghi `qc_tra_ve`
    //   nên trước 27/10 sơ đồ không có. Lệnh có thể đã HỦY (trả trọn khi chưa in).
    query(
      `SELECT a.id::text AS id, a.thoi_gian AS tg, au.ho_ten AS nguoi, a.id_ban_ghi AS lenh_id,
              a.gia_tri_moi->>'ly_do' AS ly_do, (a.gia_tri_moi->>'tra_ve')::int AS sl_tra_ve, a.gia_tri_moi->>'cach' AS cach,
              a.gia_tri_moi->>'ma_lenh' AS ma_lenh
         FROM audit_log a LEFT JOIN nguoi_dung au ON au.id = a.nguoi_thuc_hien_id
        WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'TRA_VE_KE_HOACH_SX'
          AND a.id_ban_ghi IN (SELECT lsd.lenh_san_xuat_id::text FROM lenh_sx_dot_vai lsd
                                 JOIN dot_vai_ve d ON d.id = lsd.dot_vai_ve_id WHERE d.phan_in_id = $1)
        ORDER BY a.thoi_gian`.replace(/\s+/g, ' '),
      [phanInId]
    ).catch(() => ({ rows: [] })),
    // QUẢN TRỊ PHẦN IN LÙI VỀ TRẠM (27/10/2026, người dùng: "bấm lùi về trạm ở Quản trị phần in cũng phải thể hiện trong
    //   sơ đồ phần in"): `QUAN_TRI_LUI_VE` (theo lệnh, `phaninadmin.luiVe`) + `QUAN_TRI_DAT_GIAI_DOAN` (đợt chưa có lệnh,
    //   `datGiaiDoan`). Không ghi `qc_tra_ve` ⇒ đọc audit. Lệnh có thể đã HỦY (lùi về READY / Release 1).
    query(
      `SELECT a.id::text AS id, a.hanh_dong, a.thoi_gian AS tg, au.ho_ten AS nguoi, a.ten_bang, a.id_ban_ghi,
              a.gia_tri_moi->>'dich' AS dich, a.gia_tri_moi->>'ly_do' AS ly_do, a.gia_tri_moi->'da_xong' AS da_xong,
              (a.gia_tri_moi->>'so_buoc')::int AS so_buoc, a.gia_tri_moi->'loi'->>'message' AS loi,
              a.gia_tri_cu->>'lenh' AS ma_lenh, dv.ma_dot_vai
         FROM audit_log a LEFT JOIN nguoi_dung au ON au.id = a.nguoi_thuc_hien_id
         LEFT JOIN dot_vai_ve dv ON a.ten_bang = 'dot_vai_ve' AND dv.id::text = a.id_ban_ghi
        WHERE (a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'QUAN_TRI_LUI_VE'
               AND a.id_ban_ghi IN (SELECT lsd.lenh_san_xuat_id::text FROM lenh_sx_dot_vai lsd
                                      JOIN dot_vai_ve d ON d.id = lsd.dot_vai_ve_id WHERE d.phan_in_id = $1))
           OR (a.ten_bang = 'dot_vai_ve' AND a.hanh_dong = 'QUAN_TRI_DAT_GIAI_DOAN'
               AND a.id_ban_ghi IN (SELECT d.id::text FROM dot_vai_ve d WHERE d.phan_in_id = $1))
        ORDER BY a.thoi_gian`.replace(/\s+/g, ' '),
      [phanInId]
    ).catch(() => ({ rows: [] })),
    // XÁC NHẬN READY THEO ĐỢT (27/10/2026 — người dùng: "SD-2609-007-A02-F03-C01 đợt mới về READY làm lại mà sơ đồ chỉ thấy
    //   READY 1 lần"): phần in đã Ready từ đợt cũ thì xác nhận đợt MỚI chỉ ghi `ready_xac_nhan_dot`, KHÔNG ghi
    //   `lich_su_trang_thai` (đo prod 20 ngày tới 27/10: 2.155 lượt theo đợt, 0 lượt có lịch sử) ⇒ trộn vào dòng sự kiện READY.
    //   Bảng chỉ giữ lần xác nhận HIỆN TẠI (xác nhận lại ghi đè). Chỉ lượt của NGƯỜI (hệ thống tự xác nhận không dựng chu kỳ).
    query(
      `SELECT cp.ma_checkpoint, cp.thu_tu AS cp_thu_tu, COALESCE(r.tg_xac_nhan, r.updated_date) AS tg, u.ho_ten AS nguoi,
              false AS tu_dong, r.dot_vai_ve_id
         FROM ready_xac_nhan_dot r JOIN checkpoint cp ON cp.id = r.checkpoint_id
         JOIN dot_vai_ve dv ON dv.id = r.dot_vai_ve_id AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY')
         LEFT JOIN nguoi_dung u ON u.id = r.nguoi_xac_nhan_id
        WHERE r.phan_in_id = $1 AND r.trang_thai = 'DAT' AND r.nguoi_xac_nhan_id IS NOT NULL
          AND cp.ma_checkpoint IN ('KHUON','FILM','MUC','QC_XAC_NHAN')
        ORDER BY 3`.replace(/\s+/g, ' '),
      [phanInId]
    ).catch(() => ({ rows: [] })),
  ]);

  // Gom link theo lệnh → feeds[]; gom tem theo lệnh.
  const lenhMap = new Map();
  links.rows.forEach((r) => {
    let g = lenhMap.get(r.lenh_id);
    if (!g) {
      g = {
        id: r.lenh_id, ma_lenh_san_xuat: r.ma_lenh_san_xuat, trang_thai: r.trang_thai,
        so_luong_release: r.so_luong_release, giai_doan: r.giai_doan, ngay_ke_hoach: r.ngay_ke_hoach,
        created_date: r.created_date,
        test_qa: r.test_qa, test_cnsp: r.test_cnsp, co_phieu: r.co_phieu,
        qa_bo_test: r.qa_bo_test || null, // { tg, nguoi, ly_do } lượt QA bấm "Không test run" (27/10/2026 — trước đó bị bỏ rơi)
        r1: { nguoi: r.r1_nguoi, tg: r.created_date }, // Release 1 = tạo lệnh
        r2: (r.r2_nguoi || r.r2_tg) ? { nguoi: r.r2_nguoi, tg: r.r2_tg } : null, // Release 2 = audit RELEASE_2
        feeds: [], tems: [],
        tests: r.tests || [], nhat_ky: r.nhat_ky || [],
      };
      lenhMap.set(r.lenh_id, g);
    }
    g.feeds.push({ dot_vai_ve_id: r.dot_vai_ve_id, ma_dot_vai: r.ma_dot_vai, so_luong: r.sl_vao, so_luong_vai_ve: r.so_luong_vai_ve });
  });
  // "Không test run" của lệnh KHÁC đã CỘNG VÀO lệnh này (27/10/2026 — lệnh bỏ test thành HUY nên không có trên sơ đồ):
  //   1 câu cho cả phần in (khóa jsonb không có index — đặt trong subquery từng dòng là quét cả audit_log mỗi dòng).
  if (lenhMap.size) {
    try {
      const { rows } = await query(
        `SELECT a.gia_tri_moi->>'cong_vao_lenh_id' AS lenh_id, a.thoi_gian AS tg, nd.ho_ten AS nguoi,
                a.gia_tri_moi->>'ly_do' AS ly_do, x.ma_lenh_san_xuat AS tu_lenh
           FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
           LEFT JOIN lenh_san_xuat x ON x.id::text = a.id_ban_ghi
          WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'RELEASE_2'
            AND a.gia_tri_moi->>'cong_vao_lenh_id' = ANY($1::text[])`.replace(/\s+/g, ' '),
        [[...lenhMap.keys()].map(String)]);
      rows.forEach((r) => {
        const g = lenhMap.get(r.lenh_id);
        if (g) g.nhat_ky = [...g.nhat_ky, { hanh_dong: 'RELEASE_2', bo_test_run: 'true', tg: r.tg, nguoi: r.nguoi, ly_do: r.ly_do, tu_lenh: r.tu_lenh }];
      });
    } catch (e) { console.error('[so-do-phan-in] ✗ Không đọc được lượt Không test run cộng vào lệnh:', e.message); }
  }
  // Gom các lần giao + các lần kiểm KCS theo tem.
  const giaoByTem = new Map();
  giaoRec.rows.forEach((r) => { if (!giaoByTem.has(r.tem_id)) giaoByTem.set(r.tem_id, []); giaoByTem.get(r.tem_id).push(r); });
  const kcsByTem = new Map();
  kcsRec.rows.forEach((r) => { if (!kcsByTem.has(r.tem_id)) kcsByTem.set(r.tem_id, []); kcsByTem.get(r.tem_id).push(r); });
  const traVeByTem = new Map();
  traVeRec.rows.forEach((r) => { if (!traVeByTem.has(r.tem_id)) traVeByTem.set(r.tem_id, []); traVeByTem.get(r.tem_id).push(r); });
  const luotByTem = new Map();
  luotTem.rows.forEach((r) => { if (!luotByTem.has(r.tem_id)) luotByTem.set(r.tem_id, []); luotByTem.get(r.tem_id).push(r); });
  tems.rows.forEach((t) => {
    t.giao_records = giaoByTem.get(t.tem_id) || [];
    t.kcs_records = kcsByTem.get(t.tem_id) || [];
    t.tra_ve = traVeByTem.get(t.tem_id) || [];
    t.luot = luotByTem.get(t.tem_id) || [];
  });
  // Tem 17 (sửa đạt) gắn vào tem gốc theo thứ tự tạo (mỗi lượt sửa 1 tem) — FE vẽ OQC / chờ giao / giao của nhánh Sửa
  // từ đây. Tem con mồ côi (tem gốc đã hủy / không thuộc lệnh này) thì bỏ — không có chỗ để vẽ.
  const gocById = new Map(tems.rows.filter((t) => !t.tem_goc_id).map((t) => [t.tem_id, t]));
  tems.rows.filter((t) => t.tem_goc_id).sort((a, b) => new Date(a.tg_tao) - new Date(b.tg_tao)).forEach((c) => {
    const goc = gocById.get(c.tem_goc_id);
    if (goc) (goc.tem_con = goc.tem_con || []).push(c);
  });
  gocById.forEach((t) => { const g = lenhMap.get(t.lenh_san_xuat_id); if (g) g.tems.push(t); });

  // Test Run người/giờ theo lệnh (CNSP/QA).
  testCp.rows.forEach((r) => {
    const g = lenhMap.get(r.lenh_id); if (!g) return;
    g.test = g.test || {};
    if (r.ma_checkpoint === 'TEST_CNSP') g.test.cnsp = { nguoi: r.nguoi, tg: r.tg };
    if (r.ma_checkpoint === 'TEST_QA') g.test.qa = { nguoi: r.nguoi, tg: r.tg };
  });

  // ---- ĐỢT VÀO THẲNG KẾ HOẠCH, KHÔNG QUA KT (19/10/2026) ----
  // ERP `KTCankiemtra = 0` ⇒ `erpsync.simulateReadyDone` tự đặt READY + đi thẳng Release 1. Cờ ERP một mình KHÔNG đủ:
  // đo prod 19/10 có 817 đợt cờ 0, trong đó 231 đợt vẫn được NGƯỜI bấm QC READY sau khi đợt về (dữ liệu trước khi
  // luật đi thẳng chạy). ⇒ Đợt "vào thẳng" = cờ 0 VÀ không có lần QC_XAC_NHAN nào của NGƯỜI trong khoảng [lúc lên
  // READY, lúc release] (chưa release ⇒ tới bây giờ). Lệnh "vào thẳng" = MỌI đợt nuôi nó đều vào thẳng.
  // Dòng sự kiện READY = lịch sử (mức phần in) + xác nhận THEO ĐỢT không trùng lịch sử (cùng mục, lệch < 5 giây = cùng 1
  //   lần bấm — đợt đầu của phần in ghi cả hai nơi).
  const tMs = (x) => new Date(x).getTime();
  const evLs = readyEv.rows;
  const evDot = readyDot.rows.filter((d) => !evLs.some((e) => e.ma_checkpoint === d.ma_checkpoint && Math.abs(tMs(e.tg) - tMs(d.tg)) < 5000));
  const readyEvAll = [...evLs, ...evDot].sort((a, b) => tMs(a.tg) - tMs(b.tg) || (a.cp_thu_tu || 0) - (b.cp_thu_tu || 0));
  const qcNguoi = readyEvAll.filter((e) => e.ma_checkpoint === 'QC_XAC_NHAN' && !e.tu_dong)
    .map((e) => new Date(e.tg).getTime());
  const dotById = new Map(dotVai.rows.map((d) => [d.id, d]));
  dotVai.rows.forEach((d) => {
    const a = new Date(d.tg_ready).getTime();
    const b = d.tg_release ? new Date(d.tg_release).getTime() : Date.now();
    d.vao_thang = d.kt_can_kiem_tra === false && !qcNguoi.some((t) => t >= a && t <= b);
  });
  lenhMap.forEach((g) => {
    g.feeds.forEach((f) => {
      const d = dotById.get(f.dot_vai_ve_id);
      f.ma_loai_dot = d ? d.ma_loai_dot : null;
      f.loai_dot = d ? d.loai_dot : null;
    });
    g.vao_thang = g.feeds.length > 0 && g.feeds.every((f) => (dotById.get(f.dot_vai_ve_id) || {}).vao_thang);
  });

  const lenh = [...lenhMap.values()];
  const pending = dotVai.rows.filter((d) => !d.released);

  // ---- Nhóm đợt SX theo CHU KỲ READY (mỗi lần mở lại READY = 1 chu kỳ riêng, đợt SX bám chu kỳ của nó) ----
  // ⚠⚠ Chu kỳ dựng TỪ LỊCH SỬ READY (`lich_su_trang_thai`), KHÔNG gom từ LỆNH (bản cũ, sửa 07/08/2026):
  // chu kỳ ĐANG LÀM DỞ chưa release lệnh nào thì không có lệnh để gom ⇒ bản cũ **nuốt mất nhánh**, và
  // đợt vải chưa release của nó bị dán ngược vào chu kỳ TRƯỚC. Ca thật `KN-2607-004-A02-F01-C02`:
  // chu kỳ 1 (06/08) → LSX0357; job ERP mở lại READY 07/08 11:09 cho đợt vải mới (KTCankiemtra=1),
  // FILM xác nhận lại 11:18 → phải ra 2 nhánh nhưng sơ đồ chỉ vẽ 1.
  // ⚠⚠ MỐC CHIA CHU KỲ = mỗi lần **QC_XAC_NHAN** DAT (QC là bước ĐÓNG chu kỳ READY, xong mới release
  // được). KHÔNG chia theo "mục xác nhận LẶP LẠI": `lich_su_trang_thai` trạm READY chỉ có dòng **DAT**
  // (đo prod 07/08/2026: 3544/3544, việc HỦY chỉ sửa tại chỗ `ket_qua_checkpoint`, KHÔNG ghi lịch sử)
  // ⇒ không phân biệt được "xác nhận lại sau khi mở lại READY" với "QUÉT TRÙNG" — mà READY quét là
  // XÁC NHẬN NGAY nên quét trùng rất thường. Ca thật `GL-2606-006-A01-F01-C02`: 1 đợt vải, 0 lệnh,
  // FILM xác nhận 6 lần ⇒ luật "lặp" đẻ ra 6 chu kỳ (sai), luật QC cho 2 chu kỳ (đúng).
  // Dữ liệu prod ủng hộ: **0 ca QC nối ngay sau QC** ⇒ không sợ tách nhầm vì bấm QC 2 lần.
  // 19/10/2026: chỉ thao tác của NGƯỜI dựng chu kỳ — lượt hệ thống tự xác nhận (đợt vào thẳng) không phải 1 lần READY.
  // 27/10/2026: + mốc ĐỢT LÊN READY (đợt qua KT) — đợt về SAU khi chu kỳ trước đã QC đóng ⇒ MỞ chu kỳ mới ngay lúc đợt về
  //   (kể cả chưa ai xác nhận gì — vẽ READY lần N "chưa XN"). Đợt về lúc chu kỳ đang mở / trước chu kỳ đầu ⇒ bỏ qua mốc.
  const mocDot = dotVai.rows.filter((d) => !d.vao_thang && d.tg_ready).map((d) => ({ moc_dot: true, tg: d.tg_ready }));
  // 27/10/2026: lượt HỆ THỐNG tự xác nhận của đợt KHÔNG vào thẳng (về sau vẫn qua tay người — vd bị Release 1 trả về KT
  //   rồi QC xác nhận lại; ca thật SL-2609-001-A13-F01-C02) LÀ 1 lần READY ⇒ giữ lại (khớp lúc đợt lên READY ± 60 giây).
  //   Lượt tự xác nhận của đợt vào thẳng thật vẫn bỏ (đi nhánh "Vào thẳng").
  const tuDongCuaDotQuaKt = (e) => e.tu_dong
    && dotVai.rows.some((d) => !d.vao_thang && d.tg_ready && Math.abs(tMs(e.tg) - tMs(d.tg_ready)) < 60000);
  const readyEvents = [...readyEvAll.filter((e) => !e.tu_dong || tuDongCuaDotQuaKt(e)), ...mocDot]
    // Cùng mốc giờ (hệ thống tự xác nhận 4 mục 1 lượt): mốc đợt trước, rồi theo thứ tự mục — QC luôn cuối (QC đóng chu kỳ).
    .sort((a, b) => tMs(a.tg) - tMs(b.tg) || (a.moc_dot ? -1 : 0) - (b.moc_dot ? -1 : 0)
      || (a.cp_thu_tu || 0) - (b.cp_thu_tu || 0));
  const curChecklists = readyCp.rows.map((c) => ({ ma_checkpoint: c.ma_checkpoint, nguoi: c.nguoi, tg: c.tg }));
  const cycles = [];
  let dangMo = null;
  // QC vừa đóng chu kỳ (27/10/2026): QC bấm THEO ĐỢT rồi bấm cho CẢ phần in vài giây sau (2 nguồn khác nhau, ca thật
  //   GL-2609-001-A09-F01-C02 lệch 9 giây) là CÙNG 1 lần READY ⇒ QC nối ngay sau QC trong 30 phút, không có gì xen giữa,
  //   gộp vào chu kỳ vừa đóng thay vì đẻ chu kỳ mới.
  let qcVuaDong = null;
  readyEvents.forEach((e) => {
    if (e.moc_dot) {
      qcVuaDong = null;
      if (!dangMo && cycles.length) { dangMo = { seen: new Set(), items: [], start: e.tg, theoDot: true }; cycles.push(dangMo); }
      return;
    }
    if (!dangMo && e.ma_checkpoint === 'QC_XAC_NHAN' && qcVuaDong && tMs(e.tg) - tMs(qcVuaDong.tg) < 30 * 60000) {
      qcVuaDong.cy.items.push(e);
      qcVuaDong = { cy: qcVuaDong.cy, tg: e.tg };
      return;
    }
    qcVuaDong = null;
    if (!dangMo) { dangMo = { seen: new Set(), items: [], start: e.tg }; cycles.push(dangMo); }
    dangMo.seen.add(e.ma_checkpoint);
    dangMo.items.push(e);
    if (e.ma_checkpoint === 'QC_XAC_NHAN') { qcVuaDong = { cy: dangMo, tg: e.tg }; dangMo = null; } // QC đóng chu kỳ
  });
  // Chu kỳ đang làm lại mà CHƯA xác nhận lại mục nào (vừa bị hủy bớt, chưa có sự kiện DAT mới):
  // nhận biết bằng "DAT hiện tại là TẬP CON THỰC SỰ của chu kỳ cuối".
  // ⚠⚠ SO TẬP `ma_checkpoint`, TUYỆT ĐỐI KHÔNG SO TIMESTAMP giữa 2 nguồn: `ket_qua_checkpoint.tg_xac_nhan`
  // bị GHI ĐÈ mỗi lần xác nhận lại nên KHÔNG BAO GIỜ bằng `lich_su_trang_thai.tg_thuc_hien` (đo prod
  // 07/08/2026: 3193/3193 dòng lệch, trung vị 0,005s nhưng p90 ~16,8 GIỜ, max ~5,7 ngày) ⇒ so giờ sẽ
  // đẻ ra chu kỳ thừa cho MỌI phần in.
  const curSet = new Set(curChecklists.map((c) => c.ma_checkpoint));
  const lastCy = cycles[cycles.length - 1];
  if (lastCy && curSet.size < lastCy.seen.size && [...curSet].every((m) => lastCy.seen.has(m))) {
    cycles.push({ seen: curSet, items: null, start: null });
  }
  // 1 mục có thể được xác nhận NHIỀU LẦN trong cùng chu kỳ (quét trùng) → giữ lần MỚI NHẤT, không lặp dòng.
  const gomMuc = (items) => {
    const byCp = new Map();
    items.forEach((e) => byCp.set(e.ma_checkpoint, e));
    return [...byCp.values()].sort((a, b) => a.cp_thu_tu - b.cp_thu_tu)
      .map((e) => ({ ma_checkpoint: e.ma_checkpoint, nguoi: e.nguoi, tg: e.tg }));
  };
  // Mục chu kỳ không có thao tác của NGƯỜI mà hiện đang DAT do HỆ THỐNG (người NULL — đợt vào thẳng, rồi bị trả về
  //   chỉ hủy QC) ⇒ điền "tự động" để ô READY không ghi "chưa XN" sai (ca thật SC-2609-010-A10-F01-C06).
  const tuDongHienTai = curChecklists.filter((c) => !c.nguoi);
  const boSungTuDong = (ds) => {
    const co = new Set(ds.map((x) => x.ma_checkpoint));
    const thu = new Map(readyCp.rows.map((c) => [c.ma_checkpoint, c.thu_tu]));
    return [...ds, ...tuDongHienTai.filter((c) => !co.has(c.ma_checkpoint))]
      .sort((a, b) => (thu.get(a.ma_checkpoint) || 0) - (thu.get(b.ma_checkpoint) || 0));
  };
  // Chu kỳ mở bằng SỰ KIỆN (không phải đợt mới về) mà thiếu mục KT ⇒ mục đó GIỮ từ lần trước (trả về chỉ hủy QC — §5.2:
  //   Release 1 / Test Run / Xác nhận chạy trả về giữ Khuôn/Film/Mực) ⇒ hiện người/giờ cũ kèm cờ `giu`, không ghi "chưa XN"
  //   sai. Chu kỳ của ĐỢT MỚI thì thiếu là thiếu thật (đợt mới phải xác nhận lại).
  const MUC_KT = ['KHUON', 'FILM', 'MUC'];
  let truoc = null;
  let ready_cycles = cycles.map((c) => {
    let ds = c.items ? boSungTuDong(gomMuc(c.items)) : curChecklists;
    if (c.items && truoc && !c.theoDot) {
      const co = new Set(ds.map((x) => x.ma_checkpoint));
      const thu = new Map(readyCp.rows.map((x) => [x.ma_checkpoint, x.thu_tu]));
      ds = [...ds, ...truoc.filter((x) => MUC_KT.includes(x.ma_checkpoint) && !co.has(x.ma_checkpoint)).map((x) => ({ ...x, giu: true }))]
        .sort((a, b) => (thu.get(a.ma_checkpoint) || 0) - (thu.get(b.ma_checkpoint) || 0));
    }
    truoc = ds;
    return { checklists: ds, start: c.start, theo_dot: !!c.theoDot,
      tu_dong: !!(c.items && c.items.length && c.items.every((e) => e.tu_dong)), lenh: [], lenh_huy: [], pending: [] };
  });
  // Lệnh / đợt chờ VÀO THẲNG ⇒ nhánh riêng `vao_thang` (không treo dưới READY nào).
  const lenhQuaKt = lenh.filter((l) => !l.vao_thang);
  const pendingQuaKt = pending.filter((d) => !d.vao_thang);
  // Dữ liệu cũ thiếu lịch sử READY → 1 chu kỳ dựng từ trạng thái hiện tại (như trước) — chỉ khi CÓ thứ qua KT.
  if (ready_cycles.length === 0 && (lenhQuaKt.length || pendingQuaKt.length || !lenh.length)) {
    ready_cycles = [{ checklists: curChecklists, lenh: [], lenh_huy: [], pending: [] }];
  }
  // Lệnh thuộc chu kỳ CUỐI có mốc bắt đầu ≤ lúc tạo lệnh (lệnh tạo trước mọi mốc → chu kỳ đầu).
  const cyTai = (T) => {
    let idx = 0;
    ready_cycles.forEach((cy, i) => { if (cy.start && new Date(cy.start).getTime() <= T) idx = i; });
    return idx;
  };
  lenhQuaKt.forEach((l) => { ready_cycles[cyTai(new Date(l.created_date).getTime())].lenh.push(l); });
  // Lệnh đã hủy (25/10/2026) ⇒ gắn vào chu kỳ READY lúc tạo lệnh (`lenh_huy`) — FE vẽ các trạm Release 1 / Test Run /
  //   Release 2 đã đi qua trước khi bị trả về. Không có chu kỳ nào (dữ liệu cũ) ⇒ bỏ.
  if (ready_cycles.length) {
    lenhHuyR.rows.forEach((l) => {
      const cy = ready_cycles[cyTai(new Date(l.created_date).getTime())];
      if (cy) cy.lenh_huy.push({ ...l, tests: l.tests || [] });
    });
  }
  // Đợt vải CHƯA release: thuộc chu kỳ READY lúc ĐỢT LÊN READY (27/10/2026 — đợt mới về sau QC đã có chu kỳ riêng); chu kỳ
  //   cuối là chu kỳ "đang làm lại" chưa có mốc (start null) ⇒ mọi đợt chờ vào nó như cũ.
  if (ready_cycles.length) {
    const cuoi = ready_cycles[ready_cycles.length - 1];
    if (!cuoi.start) cuoi.pending = pendingQuaKt;
    else pendingQuaKt.forEach((d) => { ready_cycles[cyTai(tMs(d.tg_ready))].pending.push(d); });
  }
  const lenhThang = lenh.filter((l) => l.vao_thang);
  const pendingThang = pending.filter((d) => d.vao_thang);
  const vao_thang = (lenhThang.length || pendingThang.length) ? {
    lenh: lenhThang,
    pending: pendingThang,
    dots: dotVai.rows.filter((d) => d.vao_thang),
  } : null;

  // ---- TRẢ VỀ TRƯỚC SẢN XUẤT (19/10/2026): mỗi lần 1 mục, kèm ĐIỂM ĐI + ĐIỂM VỀ để FE vẽ mũi tên ----
  //   `o_lenh` = lệnh đang vẽ nơi bị trả về (null ⇒ đặt ở READY chu kỳ `o_cycle` — lúc đó đang ở chu kỳ nào);
  //   `t_cycle` = READY chu kỳ được làm lại (KT) — chu kỳ đầu tiên bắt đầu SAU lúc trả về, không có ⇒ chu kỳ chứa
  //   lệnh (lệnh giữ, chờ KT làm lại) / null. Về Kế hoạch / GN không có ô đích trong cây ⇒ `t_cycle` null.
  const KIEU_TRA_VE = { READY: 'KT', RELEASE1: 'KT', TEST_RUN_KT: 'KT', TEST_RUN_KH: 'KH', OQC_GIA_CONG: 'KH', TRA_VE_GN: 'GN' };
  // Chu kỳ "đang làm lại" chưa có sự kiện (start null) coi như bắt đầu sau mọi lần trả về.
  const cyBatDauSau = (T) => ready_cycles.findIndex((cy) => (cy.start ? new Date(cy.start).getTime() > T : true));
  const cyCuaLenh = (id) => ready_cycles.findIndex((cy) => cy.lenh.some((l) => l.id === id));
  const daCo = new Set();
  const tra_ve = [];
  traVeTruocSx.rows.forEach((r) => {
    const T = new Date(r.tg).getTime();
    const lenhId = r.lenh_id || r.gn_lenh_id || null;
    // `TEST_RUN_KH` ghi 1 dòng / đợt ⇒ gộp theo (loại, lệnh, phút).
    const khoa = `${r.loai}|${lenhId || ''}|${Math.floor(T / 60000)}`;
    if (daCo.has(khoa)) return;
    daCo.add(khoa);
    const kieu = KIEU_TRA_VE[r.loai];
    const oLenh = lenhId && lenhMap.has(lenhId) ? lenhId : null;
    // Trả về TRƯỚC lần READY đầu (vd đợt tự release rồi bị Release 1 trả về KT — lệnh đã hủy, không vẽ) ⇒ không
    //   thuộc chu kỳ nào: `o_cycle` null, FE đặt ở ô Phần in. Chu kỳ dựng từ trạng thái (không mốc) thì vẫn gắn vào nó.
    const oCycle = oLenh || !ready_cycles.length ? null
      : (ready_cycles.some((cy) => cy.start && new Date(cy.start).getTime() <= T) || !ready_cycles[0].start ? cyTai(T) : null);
    let tCycle = null;
    if (kieu === 'KT' && ready_cycles.length) {
      const sau = cyBatDauSau(T);
      if (sau >= 0) tCycle = sau;
      else if (oLenh && cyCuaLenh(oLenh) >= 0) tCycle = cyCuaLenh(oLenh);
    }
    tra_ve.push({
      id: r.id, loai: r.loai, kieu, ly_do: r.ly_do, checklist_list: r.checklist_list, da_xu_ly: r.da_xu_ly,
      nguoi: r.nguoi, tg: r.tg, ma_dot_vai: r.ma_dot_vai,
      gn_nguon: r.gn_nguon, gn_xu_ly: r.gn_xu_ly, tg_xu_ly: r.tg_xu_ly,
      // `ve_man` của audit GN_XAC_NHAN_LAI là MẢNG tên màn (`traVeGn.dsManQuayVe`); dòng cũ có thể là chuỗi.
      gn_ve_man: Array.isArray(r.gn_ve_man) ? r.gn_ve_man.join(', ') : (r.gn_ve_man || null),
      o_lenh: oLenh, o_cycle: oCycle, t_cycle: tCycle === oCycle ? null : tCycle,
    });
  });

  // Sản xuất trả về Kế hoạch (27/10/2026) — đặt ở lệnh đang vẽ (lệnh đã hủy ⇒ ô Phần in), không có ô đích.
  sxTraVeKh.rows.forEach((r) => {
    const oLenh = lenhMap.has(r.lenh_id) ? r.lenh_id : null;
    tra_ve.push({
      id: `sx-${r.id}`, loai: 'SX_KH', kieu: 'KH', ly_do: r.ly_do, nguoi: r.nguoi, tg: r.tg, da_xu_ly: true,
      sl_tra_ve: r.sl_tra_ve, cach: r.cach, ma_lenh: r.ma_lenh,
      o_lenh: oLenh, o_cycle: oLenh || !ready_cycles.length ? null : cyTai(new Date(r.tg).getTime()), t_cycle: null,
    });
  });
  // Quản trị phần in lùi về trạm (27/10/2026) — đặt ở lệnh đang vẽ (lệnh đã hủy / đợt chưa lệnh ⇒ READY của chu kỳ
  //   lúc đó, trước READY đầu ⇒ ô Phần in). Lùi về READY (KT / QA) ⇒ mũi tên tới READY được làm lại như trả về KT.
  quanTriLui.rows.forEach((r) => {
    const T = new Date(r.tg).getTime();
    const lenhId = r.ten_bang === 'lenh_san_xuat' ? r.id_ban_ghi : null;
    const oLenh = lenhId && lenhMap.has(lenhId) ? lenhId : null;
    const oCycle = oLenh || !ready_cycles.length ? null
      : (ready_cycles.some((cy) => cy.start && new Date(cy.start).getTime() <= T) || !ready_cycles[0].start ? cyTai(T) : null);
    const veReady = r.dich === 'READY_KT' || r.dich === 'READY_QA';
    let tCycle = null;
    if (veReady && ready_cycles.length) {
      const sau = cyBatDauSau(T);
      if (sau >= 0) tCycle = sau;
    }
    tra_ve.push({
      id: `qt-${r.id}`, loai: 'QUAN_TRI', kieu: veReady ? 'KT' : 'QT', dich: r.dich, ly_do: r.ly_do, nguoi: r.nguoi, tg: r.tg,
      da_xu_ly: true, ma_lenh: r.ma_lenh, ma_dot_vai: r.ma_dot_vai, so_buoc: r.so_buoc,
      da_xong: Array.isArray(r.da_xong) ? r.da_xong : [], loi: r.loi,
      o_lenh: oLenh, o_cycle: oCycle, t_cycle: tCycle === oCycle ? null : tCycle,
    });
  });
  tra_ve.sort((a, b) => new Date(a.tg) - new Date(b.tg));

  return { phan_in: info, ready_cycles, vao_thang, tra_ve, dot_vai: dotVai.rows };
}

// ============ LỊCH SỬ NGHẼN (suy từ lịch sử — không lưu bảng nghen) ============

// Lượt nghẽn CẤP CHECKPOINT (trạm): thời gian dừng mỗi lần rời trạm = tg_kt - tg_bd trong lich_su_luan_chuyen.
// Chỉ lấy lượt ĐÃ HOÀN TẤT (có tg_bd + tg_kt). SLA lấy từ tram (tu_tram_id). Lọc phần in active + đợt vải hợp lệ.
// Cửa sổ ngày VN áp trên tg_kt (thời điểm RA trạm). tram='' → mọi trạm.
async function nghenTramEpisodes({ from, to, tram = '' }) {
  const { rows } = await query(
    `SELECT dv.phan_in_id, dv.id AS dot_vai_ve_id, dv.ma_dot_vai,
            tr.ma_tram, tr.ten_tram, tr.thu_tu,
            CASE WHEN tr.ma_tram NOT IN ${TRAM_TRUOC_RELEASE} AND ${GIA_CONG_DOT('dv.id')} THEN 0
                 WHEN tr.ma_tram='CHO_KHO' THEN tr.thoi_gian_quy_dinh_phut + COALESCE(pi.thoi_gian_cho_kho_phut, 60)
                 ELSE ${slaPhutTheoMaSql('tr.ma_tram', 'ls.tg_bd', 'tr.thoi_gian_quy_dinh_phut')} END AS sla_phut, tr.canh_bao_truoc_phut,
            ls.tg_bd AS tg_vao, ls.tg_kt AS tg_ra,
            GREATEST(0, floor(EXTRACT(EPOCH FROM (ls.tg_kt - ls.tg_bd)) / 60))::int AS dwell_phut,
            pi.ma_phan, pi.mau_vai, pi.kich_vai, pi.kich_phim,
            mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang
     FROM lich_su_luan_chuyen ls
     JOIN tram tr ON tr.id = ls.tu_tram_id
     JOIN dot_vai_ve dv ON dv.id = ls.dot_vai_ve_id AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY')
     JOIN phan_in pi ON pi.id = dv.phan_in_id AND pi.dang_hoat_dong
     JOIN ma_hang mh ON mh.id = pi.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE ls.tg_bd IS NOT NULL AND ls.tg_kt IS NOT NULL AND (tr.thoi_gian_quy_dinh_phut > 0 OR tr.ma_tram = 'CHO_KHO')
       AND (ls.tg_kt AT TIME ZONE 'Asia/Ho_Chi_Minh')::date BETWEEN $1::date AND $2::date
       AND ($3 = '' OR tr.ma_tram = $3)
     ORDER BY ls.tg_kt DESC`.replace(/\s+/g, ' '),
    [from, to, tram]
  );
  return rows;
}

// Lượt nghẽn CẤP CHECKLIST (bước con): chỉ có tg_xac_nhan (không có tg_bat_dau) → suy start theo pha (khớp flowRows):
//  KHUON/FILM/MUC → start = lần vào READY (den_tram=READY, min tg_kt; fallback phan_in.created_date)
//  QC_XAC_NHAN    → start = max(tg_xac_nhan KHUON/FILM/MUC) của cùng phần in (kt_done)
//  TEST_CNSP/QA   → start = lần vào TEST_RUN của lệnh (den_tram=TEST_RUN, min tg_kt; fallback lenh.created_date)
// dwell clamp ≥ 0. SLA lấy từ checkpoint. Cửa sổ ngày VN áp trên tg_xac_nhan (thời điểm xác nhận = RA bước).
async function nghenChecklistEpisodes({ from, to }) {
  const { rows } = await query(
    `WITH re AS (
       SELECT ls.phan_in_id, min(ls.tg_kt) AS ready_tg FROM lich_su_luan_chuyen ls
       JOIN tram t ON t.id = ls.den_tram_id AND t.ma_tram = 'READY' GROUP BY ls.phan_in_id
     ),
     kt AS (
       SELECT kq.phan_in_id, max(kq.tg_xac_nhan) AS kt_tg FROM ket_qua_checkpoint kq
       JOIN checkpoint c ON c.id = kq.checkpoint_id
       WHERE c.ma_checkpoint IN ('KHUON','FILM','MUC') AND kq.trang_thai = 'DAT' GROUP BY kq.phan_in_id
     ),
     te AS (
       SELECT ls.lenh_san_xuat_id, min(ls.tg_kt) AS test_tg FROM lich_su_luan_chuyen ls
       JOIN tram t ON t.id = ls.den_tram_id AND t.ma_tram = 'TEST_RUN'
       WHERE ls.lenh_san_xuat_id IS NOT NULL GROUP BY ls.lenh_san_xuat_id
     )
     SELECT c.ma_checkpoint, c.ten_checkpoint, tr.ma_tram, tr.ten_tram, tr.thu_tu,
            c.thoi_gian_quy_dinh_phut AS sla_phut, c.canh_bao_truoc_phut,
            kq.tg_xac_nhan AS tg_ra, kq.phan_in_id, kq.dot_vai_ve_id, kq.lenh_san_xuat_id,
            CASE WHEN c.ma_checkpoint IN ('KHUON','FILM','MUC') THEN COALESCE(re.ready_tg, pi.created_date)
                 WHEN c.ma_checkpoint = 'QC_XAC_NHAN' THEN COALESCE(kt.kt_tg, re.ready_tg, pi.created_date)
                 ELSE COALESCE(te.test_tg, lsx.created_date) END AS tg_vao,
            GREATEST(0, floor(EXTRACT(EPOCH FROM (kq.tg_xac_nhan - CASE
              WHEN c.ma_checkpoint IN ('KHUON','FILM','MUC') THEN COALESCE(re.ready_tg, pi.created_date)
              WHEN c.ma_checkpoint = 'QC_XAC_NHAN' THEN COALESCE(kt.kt_tg, re.ready_tg, pi.created_date)
              ELSE COALESCE(te.test_tg, lsx.created_date) END)) / 60))::int AS dwell_phut,
            pi.ma_phan, pi.mau_vai, pi.kich_vai, pi.kich_phim,
            mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang
     FROM ket_qua_checkpoint kq
     JOIN checkpoint c ON c.id = kq.checkpoint_id
     JOIN tram tr ON tr.id = c.tram_id
     JOIN workflow_version wv ON wv.id = tr.workflow_version_id AND wv.la_hien_hanh = true
     JOIN phan_in pi ON pi.id = kq.phan_in_id AND pi.dang_hoat_dong
     JOIN ma_hang mh ON mh.id = pi.ma_hang_id
     JOIN don_hang dh ON dh.id = mh.don_hang_id
     JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     LEFT JOIN re ON re.phan_in_id = kq.phan_in_id
     LEFT JOIN kt ON kt.phan_in_id = kq.phan_in_id
     LEFT JOIN te ON te.lenh_san_xuat_id = kq.lenh_san_xuat_id
     LEFT JOIN lenh_san_xuat lsx ON lsx.id = kq.lenh_san_xuat_id
     WHERE kq.trang_thai = 'DAT' AND kq.tg_xac_nhan IS NOT NULL
       AND c.ma_checkpoint IN ('KHUON','FILM','MUC','QC_XAC_NHAN','TEST_CNSP','TEST_QA')
       AND c.thoi_gian_quy_dinh_phut > 0
       AND (kq.tg_xac_nhan AT TIME ZONE 'Asia/Ho_Chi_Minh')::date BETWEEN $1::date AND $2::date
     ORDER BY kq.tg_xac_nhan DESC`.replace(/\s+/g, ' '),
    [from, to]
  );
  return rows;
}

module.exports = {
  summary, activity, stageCounts, stageCountsCached, chartDetail, dieuPhoiExtra, flowRows, flowTimeline, tramOwnersActive, checkpointOwnersActive, ownersSoDo, timViTriPhanIn,
  tinhTrangActiveRows, tinhTrangPhanInList, resolveScanCode, tinhTrangDetail, tinhTrangGraph, confirmTodayGroups, confirmTodayDetail,
  nghenTramEpisodes, nghenChecklistEpisodes,
};
