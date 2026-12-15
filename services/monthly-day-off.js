const { createHash } = require('node:crypto')
const prisma = require('../configs/prisma')
const { getBangkokDateString, getBangkokMonthRange } = require('../utils/bangkok')
const { withEmployeeLock } = require('./employee-request')
const createError = require('../utils/createError')

function periodOf(now) {
  const key = getBangkokDateString(now).slice(0, 7)
  const [year, month] = key.split('-').map(Number)
  return { key, year, month, ...getBangkokMonthRange(now) }
}

const active = item => item?.isActive && !item.isDeleted
const changed = () => createError(409, 'ยอดหรือเดือนเปลี่ยนแล้ว กรุณาตรวจสอบใหม่')

// Reconstruct usage at midnight, even when a quota is being repaired later.
// Leave approved in the current month has already debited the live balance.
function evaluate(employee, period, approvals) {
  const e = employee
  const quota = e.position?.maxDayOffPerMonth ?? 0
  const lastYear = e.lastDayOffResetYear
  const lastMonth = e.lastDayOffResetMonth
  const last = lastYear && lastMonth ? [lastYear, String(lastMonth).padStart(2, '0')].join('-') : null
  let booked = 0
  let pending = 0
  let debited = 0
  let ambiguous = false
  for (const day of e.dayOff) {
    if (day.status === 'PENDING') { pending++; continue }
    if (day.status === 'APPROVED') {
      if (day.updatedAt < period.start) booked++
      else debited++
    }
    // A pre-booking canceled after rollover was already refunded by WorkPal.
    if (day.status === 'CANCELED' && day.createdAt < period.start && day.updatedAt >= period.start) {
      const approval = approvals.get(day.id)
      if (approval && approval < period.start) booked++
      else if (!approval) {
        const cancellation = e.auditLogsAsTarget.find(log =>
          log.action === 'CANCEL_DAY_OFF' && log.entityId === day.id)
        if (cancellation?.oldValue?.status !== 'PENDING') ambiguous = true
      }
    }
  }

  const recorded = e.auditLogsAsTarget.find(log =>
    log.entity === 'MonthlyDayOff' && log.newValue?.period === period.key)
  let state = 'DUE'
  if (last === period.key || recorded) state = 'DONE'
  else if (last > period.key || (lastYear == null) !== (lastMonth == null) ||
           (lastMonth != null && (lastMonth < 1 || lastMonth > 12))) state = 'INVALID_MARKER'
  else if (!active(e)) state = 'INACTIVE'
  else if (!active(e.branch) || !active(e.position) || e.position.branchId !== e.branchId) state = 'NO_POSITION'
  else if (e.createdAt >= period.start) state = 'NEW'
  else if (e.auditLogsAsTarget.some(log => ['CHANGE_BRANCH','CHANGE_POSITION'].includes(log.action))) state = 'TRANSFER'
  else if (quota <= 0) state = 'NO_QUOTA'
  else if (ambiguous) state = 'CHECK_CANCEL'

  const balance = e.remainingDayOffs
  const credit = state === 'DUE' ? Math.max(0, quota - booked) : 0
  const row = {
    id: e.id, name: [e.firstname, e.lastname].join(' '),
    branch: e.branch?.name, position: e.position?.name,
    branchId: e.branchId, positionId: e.positionId,
    joined: getBangkokDateString(e.createdAt), last, state, period: period.key,
    quota, booked, debited, pending, balance, credit, after: balance + credit,
  }
  // An old preview cannot authorize a write against changed data.
  row.version = createHash('sha256').update(JSON.stringify(row)).digest('hex')
  return row
}

async function readRows(db, period, where) {
  const employees = await db.employees.findMany({
    where,
    select: {
      id: true, firstname: true, lastname: true, createdAt: true,
      isActive: true, isDeleted: true, branchId: true, positionId: true,
      lastDayOffResetMonth: true, lastDayOffResetYear: true, remainingDayOffs: true,
      position: { select: {
        name: true, branchId: true, isActive: true, isDeleted: true, maxDayOffPerMonth: true,
      } },
      branch: { select: { name: true, isActive: true, isDeleted: true } },
      dayOff: {
        where: { date: { gte: period.start, lte: period.end } },
        select: { id: true, status: true, createdAt: true, updatedAt: true },
      },
      auditLogsAsTarget: {
        where: {
          createdAt: { gte: period.start, lte: period.end },
          OR: [
            { entity: 'MonthlyDayOff' },
            { action: { in: ['CHANGE_BRANCH', 'CHANGE_POSITION', 'CANCEL_DAY_OFF'] } },
          ],
        },
        select: { action: true, entity: true, entityId: true, oldValue: true, newValue: true },
      },
    },
    orderBy: { id: 'asc' },
  })
  const canceled = employees.flatMap(e => e.dayOff.filter(d =>
    d.status === 'CANCELED' && d.createdAt < period.start && d.updatedAt >= period.start
  ).map(d => d.id))
  const logs = canceled.length ? await db.auditLog.findMany({
    where: { entity: 'DayOff', action: 'APPROVE_REQUEST', entityId: { in: canceled } },
    select: { entityId: true, createdAt: true },
  }) : []
  const approvals = new Map(logs.map(log => [log.entityId, log.createdAt]))
  return employees.map(e => evaluate(e, period, approvals))
}

async function previewMonthlyDayOff(now = new Date()) {
  const period = periodOf(now)
  const rows = await readRows(prisma, period, { isDeleted: false })
  return { period: period.key, rows }
}

async function allocate(id, period, manual = null) {
  return withEmployeeLock(id, async tx => {
    if (manual) {
      const actor = await tx.employees.findFirst({
        where: { id: manual.actorId, role: 'OWNER', isActive: true, isDeleted: false },
        select: { id: true },
      })
      if (!actor) throw createError(403, 'เฉพาะเจ้าของร้านที่ยังใช้งานอยู่')
      if (periodOf(new Date()).key !== period.key) throw changed()
    }
    const [row] = await readRows(tx, period, { id, isDeleted: false })
    if (!row || row.state !== 'DUE' || (manual && row.version !== manual.version)) {
      if (manual) throw changed()
      return null
    }
    const updated = await tx.employees.update({
      where: { id },
      data: {
        remainingDayOffs: { increment: row.credit },
        lastDayOffResetYear: period.year,
        lastDayOffResetMonth: period.month,
      },
      select: { remainingDayOffs: true },
    })
    await tx.auditLog.create({ data: {
      action: 'SYSTEM', entity: 'MonthlyDayOff', entityId: id, targetEmployeeId: id,
      branchId: row.branchId, actorId: manual?.actorId ?? null,
      oldValue: { remainingDayOffs: row.balance, last: row.last },
      newValue: {
        period: period.key, quota: row.quota, booked: row.booked,
        credit: row.credit, remainingDayOffs: updated.remainingDayOffs,
        source: manual ? 'OWNER_REPAIR' : 'SCHEDULED',
      },
      note: `เติมวันหยุด ${period.key} เพิ่ม ${row.credit} วัน ยอดใหม่ ${updated.remainingDayOffs} วัน`,
    } })
    return { id, credit: row.credit, balance: updated.remainingDayOffs, period: period.key }
  })
}

async function repairMonthlyDayOff(id, actorId, key, version) {
  const period = periodOf(new Date())
  if (key !== period.key || !version) throw changed()
  return allocate(id, period, { actorId, version })
}

async function resetMonthlyDayOff(now = new Date()) {
  const period = periodOf(now)
  const employees = await prisma.employees.findMany({
    where: {
      isActive: true, isDeleted: false, positionId: { not: null },
      createdAt: { lt: period.start },
      OR: [
        { lastDayOffResetYear: null }, { lastDayOffResetMonth: null },
        { lastDayOffResetYear: { lt: period.year } },
        { lastDayOffResetYear: period.year, lastDayOffResetMonth: { lt: period.month } },
      ],
    },
    select: { id: true },
  })
  let count = 0
  let failed = 0
  // Small, independent transactions prevent a single bad row rolling back the team.
  for (const { id } of employees) {
    try {
      if (await allocate(id, period)) count++
    } catch (error) {
      failed++
      console.error('Monthly day off failed', period.key, id, error.code || error.name)
    }
  }
  if (failed) throw new Error(`Monthly day off: ${count} recorded, ${failed} failed`)
  return count
}

module.exports = { resetMonthlyDayOff, previewMonthlyDayOff, repairMonthlyDayOff }
