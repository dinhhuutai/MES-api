'use strict';

const express = require('express');
const auth = require('../../middlewares/auth');
const rbac = require('../../middlewares/rbac');
const asyncHandler = require('../../utils/asyncHandler');
const { ok } = require('../../utils/response');
const { ngayHomNayVN } = require('../../utils/khoangNgay');
const svc = require('./baoCaoDieuPhoi');

// BÁO CÁO ĐIỀU PHỐI NHÀ MÁY (16/12/2026) — trang Kế hoạch › Báo cáo điều phối. Quyền gương FE `constants/modules.js`.
// ⚠ Route tĩnh (`/ly-do-open`) đặt TRƯỚC route tham số (`/:ngay`).
const router = express.Router();
router.use(auth);

const QUYEN = ['RELEASE1', 'RELEASE2'];

// `phan` = 'nhanh' | 'ton' (17/12/2026 — tải 2 phần, xem `baoCaoDieuPhoi.xem`).
router.get('/', rbac(...QUYEN), asyncHandler(async (req, res) => {
  const phan = ['nhanh', 'ton'].includes(req.query.phan) ? req.query.phan : null;
  return ok(res, await svc.xem(req.query.ngay || ngayHomNayVN(), phan));
}));
router.put('/ly-do-open', rbac(...QUYEN),
  asyncHandler(async (req, res) => ok(res, await svc.ganLyDoOpen(req.body, req.user.id), 'Đã lưu lý do OPEN')));
router.put('/:ngay', rbac(...QUYEN),
  asyncHandler(async (req, res) => ok(res, await svc.luu(req.params.ngay, req.body, req.user.id),
    req.body && req.body.chot ? 'Đã lưu & chốt số liệu' : 'Đã lưu báo cáo')));

module.exports = router;
