'use strict';

const express = require('express');
const auth = require('../../middlewares/auth');
const rbac = require('../../middlewares/rbac');
const asyncHandler = require('../../utils/asyncHandler');
const AppError = require('../../utils/AppError');
const { ok } = require('../../utils/response');
const { khoangNgayTuQuery } = require('../../utils/khoangNgay');
const svc = require('./baoCaoTongFinish');

// MODULE FINISH (mig 140) — Báo cáo tổng finish + điều phối chưa finish. Danh sách đã finish dùng lại API
//   `/api/quality/oqc/finish-list` (đã nhận `FINISH_VIEW`). Quyền gương FE `constants/modules.js`.
const router = express.Router();
router.use(auth);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idPhanIn = (req) => {
  const id = String(req.params.phanInId || '');
  if (!UUID_RE.test(id)) throw new AppError('Mã phần in không hợp lệ', { status: 400, errorCode: 'INVALID_ID' });
  return id;
};

// `lo` (17/12/2026) có mặt ⇒ trả THEO LƯỢT (`lo`, `coLo`, `stamp` — xem `baoCaoTongFinish.theoLo`); không ⇒ trả 1 lần như cũ.
const thamSoLo = (q) => ({ lo: Number(q.lo) || 0, coLo: Number(q.coLo) || undefined, stamp: q.stamp ? String(q.stamp).slice(0, 40) : null });
router.get('/bao-cao-tong', rbac('FINISH_VIEW'), asyncHandler(async (req, res) => {
  const { tu, den } = khoangNgayTuQuery(req.query, 93);
  if (req.query.lo !== undefined) return ok(res, await svc.baoCaoTongFinishLo(tu, den, thamSoLo(req.query)));
  return ok(res, await svc.baoCaoTongFinish(tu, den));
}));
// Báo cáo tổng DONE DELIVERY (11/12/2026 — trang đầu module DONE, `delivery/baoCaoTongDone.js`).
router.get('/done/bao-cao-tong', rbac('DONE_VIEW'), asyncHandler(async (req, res) => {
  const { tu, den } = khoangNgayTuQuery(req.query, 93);
  const done = require('../delivery/baoCaoTongDone');
  if (req.query.lo !== undefined) return ok(res, await done.baoCaoTongDoneLo(tu, den, thamSoLo(req.query)));
  return ok(res, await done.baoCaoTongDone(tu, den));
}));
router.get('/phan-in/:phanInId/dot-vai', rbac('FINISH_VIEW', 'DONE_VIEW'),
  asyncHandler(async (req, res) => ok(res, await svc.dotVaiPhanIn(idPhanIn(req)))));
// FINISH THEO ĐỢT VẢI (17/12/2026): modal chi tiết của 1 phần in (Danh sách đã finish) + Excel "theo đợt" của cả danh sách.
//   Route tĩnh `/theo-dot` đặt trước route tham số.
router.post('/theo-dot', rbac('FINISH_VIEW', 'PROD_RUN', 'PROD_MONITOR', 'OQC'), asyncHandler(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  if (!ids.length) return ok(res, []);
  if (ids.length > 6000 || ids.some((x) => !UUID_RE.test(x))) {
    throw new AppError('Danh sách phần in không hợp lệ', { status: 400, errorCode: 'INVALID_IDS' });
  }
  const ds = await require('./finishTheoDot').finishTheoDotNhieu(ids);
  // `gon` (Excel Danh sách finish theo phần): bỏ mảng dòng đợt — chỉ cần tổng + số theo phần.
  return ok(res, req.body?.gon ? ds.map(({ dot, ...r }) => r) : ds);
}));
// EXCEL DANH SÁCH FINISH THEO PHẦN (17/12/2026): số theo phần in của CẢ danh sách Đã / Chưa finish (cùng tham số
//   `/quality/oqc/finish-list`) — GET tham số ngắn thay vì POST cả nghìn mã (mạng xưởng rớt POST thân > ~1.300 byte).
//   FE lọc lại theo dòng đang xem. Danh sách ít dòng thì FE gọi `POST /theo-dot {ids, gon}`.
router.get('/theo-phan', rbac('FINISH_VIEW', 'PROD_RUN', 'PROD_MONITOR', 'OQC'), asyncHandler(async (req, res) => {
  const { tu, den } = khoangNgayTuQuery(req.query, 62);
  const heThong = ['1', 'true'].includes(String(req.query.heThong || '').trim());
  const cheDo = String(req.query.cheDo || '').toUpperCase() === 'CHUA' ? 'CHUA' : 'FINISH';
  const tatCa = cheDo === 'CHUA' && ['1', 'true'].includes(String(req.query.tatCa || '').trim());
  const ds = await require('../quality/finishPhanIn').danhSachFinishPhanIn(tu, den, heThong, cheDo, tatCa);
  const ids = (ds.items || []).map((r) => String(r.phan_in_id));
  const kq = await require('../../utils/cacheDoc').nhoDoc('finish-theo-phan', { tu: tatCa ? '' : tu, den, heThong, cheDo, tatCa },
    async () => (await require('./finishTheoDot').finishTheoDotNhieu(ids)).map(({ dot, ...r }) => r), 15000);
  return ok(res, kq);
}));
// MỤC TIÊU FINISH của ngày (21/12/2026 — sheet "Mục tiêu finish" của Excel Danh sách đã / chưa finish): dòng như danh sách +
//   số theo phần (`theo_phan`, cùng khuôn `/theo-phan`). `ngay` = ngày tiêu đề của màn (thiếu ⇒ hôm nay).
router.get('/muc-tieu', rbac('FINISH_VIEW', 'PROD_RUN', 'PROD_MONITOR', 'OQC'), asyncHandler(async (req, res) => {
  const { den } = khoangNgayTuQuery({ tuNgay: req.query.ngay, denNgay: req.query.ngay }, 1);
  const items = await require('../quality/finishPhanIn').mucTieuFinish(den);
  const ids = items.map((r) => String(r.phan_in_id));
  const theoPhan = ids.length ? (await require('./finishTheoDot').finishTheoDotNhieu(ids)).map(({ dot, ...r }) => r) : [];
  return ok(res, { ngay: den, items, theo_phan: theoPhan });
}));
// SỬA TRỄ HẠN (21/12/2026): tem đang sửa quá SLA trạm Sửa của phần in chưa finish — nút "Sửa trễ hạn (N)" ở Danh sách chưa finish.
router.get('/sua-tre-han', rbac('FINISH_VIEW', 'PROD_RUN', 'PROD_MONITOR', 'OQC'), asyncHandler(async (req, res) => (
  ok(res, { items: await require('../quality/finishPhanIn').suaTreHan() })
)));
router.get('/phan-in/:phanInId/theo-dot', rbac('FINISH_VIEW', 'PROD_RUN', 'PROD_MONITOR', 'OQC'),
  asyncHandler(async (req, res) => {
    const r = await require('./finishTheoDot').finishTheoDotPhanIn(idPhanIn(req));
    if (!r) throw new AppError('Không tìm thấy phần in', { status: 404, errorCode: 'NOT_FOUND' });
    return ok(res, r);
  }));
router.get('/dieu-phoi/:phanInId/lich-su', rbac('FINISH_VIEW'),
  asyncHandler(async (req, res) => ok(res, await svc.lichSuDieuPhoi(idPhanIn(req)))));
router.put('/dieu-phoi/:phanInId', rbac('FINISH_DIEU_PHOI'),
  asyncHandler(async (req, res) => ok(res, await svc.luuDieuPhoi(idPhanIn(req), req.body, req.user.id), 'Đã lưu điều phối')));

module.exports = router;
