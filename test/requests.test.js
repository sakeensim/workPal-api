const { test } = require('node:test')
const assert = require('node:assert/strict')
const { getBangkokMonthRange, getBangkokDateString } = require('../utils/bangkok')

test('Bangkok midnight starts the new month and year, including leap years', () => {
  assert.equal(getBangkokDateString('2026-12-31T16:59:59Z'), '2026-12-31')
  assert.equal(getBangkokDateString('2026-12-31T17:00:00Z'), '2027-01-01')
  const range = getBangkokMonthRange('2028-02-12')
  assert.equal(range.start.toISOString(), '2028-01-31T17:00:00.000Z')
  assert.equal(range.end.toISOString(), '2028-02-29T16:59:59.999Z')
})

// Use a fresh, empty local test database with the Prisma schema already applied.
const url = process.env.TEST_DATABASE_URL
test('MySQL request and notification workflows', { skip: !url }, async t => {
  assert.match(url, /^mysql:\/\/[^/]+@(localhost|127\.0\.0\.1)(:\d+)?\/workpal_test(\?|$)/)
  process.env.DATABASE_URL = url
  const db = require('../configs/prisma')
  const time = require('../controllers/time-controller')
  const salary = require('../controllers/salary-controller')
  const admin = require('../controllers/admin-controller')
  const users = require('../controllers/user-controller')
  const notifications = require('../controllers/notification-controller')
  t.after(() => db.$disconnect())
  assert.equal(await db.employees.count(), 0, 'Use an empty database')
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T12:00:00+07:00') })
  const branch = await db.branch.create({ data: { name: 'Test', code: 'TEST', lat: 1, lng: 2 } })
  const position = await db.position.create({ data: {
    name: 'Staff', branchId: branch.id, maxDayOffPerMonth: 1, checkInTime: '08:00', checkOutTime: '16:00',
  } })
  const makeUser = (name, remainingDayOffs, role = 'USER', positionId = position.id) =>
    db.employees.create({ data: {
      firstname: name, lastname: 'Test', email: name + '@example.invalid',
      positionId, branchId: branch.id, role, remainingDayOffs, baseSalary: 1200, createdAt: new Date(),
    } })
  const manager = await makeUser('manager', 0, 'ADMIN')
  async function call(fn, user, body = {}, id, query = {}) {
    let status = 200
    const res = { status(n) { status = n; return this }, json(data) { this.body = data } }
    await fn({ user, body, params: { id }, headers: {}, query }, res, err => { throw err })
    assert.ok(res.body)
    return { status, ...res.body }
  }
  const leave = (user, date) => call(time.dayOff, user, { date })
  const balance = async user => (await db.employees.findUnique({ where: { id: user.id } })).remainingDayOffs
  const approve = id => call(admin.approveDayOffRequest, manager, {}, id)
  const advance = (user, amount) => call(salary.salaryAdvance, user, { amount, date: '2026-12-10' })
  const staff = await makeUser('staff', 2)

  await t.test('carryover works even after monthly quota, only pending reserves balance', async () => {
    await db.dayOff.create({ data: { employeesId: staff.id, status: 'APPROVED', date: new Date('2026-12-04') } })
    const first = await leave(staff, '2026-12-11')
    assert.equal(first.status, 200)
    assert.equal(first.quotaInfo.requestMonthQuotaRemainingAfterRequest, 1)
    assert.equal((await leave(staff, '2026-12-11')).status, 400)
    assert.equal((await call(users.getRequestSummary, staff)).availableDayOffs, 1)
    assert.equal(await balance(staff), 2)
    const results = await Promise.all([approve(first.data.id), approve(first.data.id)])
    assert.equal(results.filter(r => r.status === 200).length, 1)
    assert.equal(await balance(staff), 1)
    assert.equal(await db.notification.count({ where: {
      entityId: first.data.id, entity: 'DayOff', type: 'REQUEST_APPROVED',
    } }), 1)
    const pending = await Promise.all([leave(staff, '2026-12-12'), leave(staff, '2026-12-13')])
    assert.deepEqual(pending.map(r => r.status).sort(), [200, 400])
    assert.equal((await call(users.getRequestSummary, staff)).availableDayOffs, 0)
    const canceled = await call(time.deleteDayOff, staff, {}, pending.find(r => r.status === 200).data.id)
    assert.equal(canceled.data.refundedDayOff, false)
    assert.equal((await call(users.getRequestSummary, staff)).availableDayOffs, 1)
    const refund = () => call(time.deleteDayOff, staff, {}, first.data.id)
    assert.equal((await Promise.all([refund(), refund()])).filter(r => r.status === 200).length, 1)
    assert.equal(await balance(staff), 2)
  })
  await t.test('zero balance blocks this month but allows next month within quota', async () => {
    const user = await makeUser('future', 0)
    assert.equal((await leave(user, '2026-12-15')).status, 400)
    const next = await leave(user, '2027-01-01')
    assert.equal(next.quotaInfo.approveBy, 'REQUEST_MONTH_NORMAL_QUOTA')
    assert.equal((await approve(next.data.id)).status, 200)
    assert.equal(await balance(user), 0)
    assert.equal((await leave(user, '2027-01-02')).status, 400)
    await db.employees.update({ where: { id: user.id }, data: { remainingDayOffs: 1 } })
    const fallback = await leave(user, '2027-01-02')
    assert.equal(fallback.quotaInfo.approveBy, 'REMAINING_DAY_OFF_FALLBACK')
    assert.equal((await approve(fallback.data.id)).status, 200)
    assert.equal(await balance(user), 0)
  })
  await t.test('zero monthly allocation does not erase an existing balance', async () => {
    const pos = await db.position.create({ data: {
      name: 'Zero', branchId: branch.id, maxDayOffPerMonth: 0, checkInTime: '08:00', checkOutTime: '16:00',
    } })
    const user = await makeUser('zero', 1, 'USER', pos.id)
    assert.equal((await leave(user, '2026-12-09')).status, 400)
    assert.equal((await leave(user, '2026-12-10')).status, 200)
    assert.equal((await leave(user, '2027-01-10')).status, 400)
  })
  await t.test('limits, decimal precision, concurrent advances and duplicate approval', async () => {
    for (const value of [0, -1, '1e2', 1001, 1.234, true]) assert.equal((await advance(staff, value)).status, 400)
    const first = await advance(staff, '999.90')
    assert.equal(first.remainingAdvanceSalary, 200.1)
    const approveSalary = () => call(admin.approveSalaryRequest, manager, {}, first.data.id)
    const reviews = await Promise.all([approveSalary(), approveSalary()])
    assert.equal(reviews.filter(r => r.status === 200).length, 1)
    assert.equal(await db.notification.count({ where: {
      entityId: first.data.id, entity: 'AdvanceSalary', type: 'REQUEST_APPROVED',
    } }), 1)
    const results = await Promise.all([advance(staff, 200.1), advance(staff, 200.1)])
    assert.deepEqual(results.map(r => r.status).sort(), [200, 400])
    assert.equal((await call(users.getRequestSummary, staff)).availableAdvance, 0)
  })
  await t.test('batch read changes only this employee’s selected recipients', async () => {
    const list = async user => call(notifications.getMyNotifications, user)
    const mine = await list(staff)
    const other = await list(manager)
    assert.equal(mine.unreadCount, 2)
    const ids = [...mine.data, ...other.data].map(r => r.id)
    assert.equal((await call(notifications.markNotificationsAsRead, staff, { ids })).updatedCount, 2)
    assert.equal((await list(manager)).unreadCount, other.unreadCount)
    const count = await call(notifications.getMyNotifications, staff, {}, null, { countOnly: 'true' })
    assert.equal(count.unreadCount, 0)
    assert.equal(count.data, undefined)
  })

  const { previewMonthlyDayOff, repairMonthlyDayOff, resetMonthlyDayOff } = require('../services/monthly-day-off')
  const owner = await makeUser('owner', 0, 'OWNER')
  const role = await db.position.create({ data: {
    name: 'Floor', branchId: branch.id, maxDayOffPerMonth: 4, checkInTime: '08:00', checkOutTime: '16:00',
  } })
  const novemberHire = async name => {
    const person = await makeUser(name, 2, 'USER', role.id)
    return db.employees.update({ where: { id: person.id }, data: { createdAt: new Date('2026-11-14') } })
  }
  const preview = async person => (await previewMonthlyDayOff()).rows.find(row => row.id === person.id)
  const repair = (person, row, actor = owner) =>
    repairMonthlyDayOff(person.id, actor.id, row.period, row.version)
  const early = new Date('2026-11-25T12:00:00+07:00')
  const late = new Date('2026-12-02T12:00:00+07:00')
  await t.test('November hire with NULL marker gets missing December credit only once', async () => {
    const person = await novemberHire('november')
    const old = await db.employees.updateMany({
      where: { id: person.id, NOT: { lastDayOffResetMonth: 12, lastDayOffResetYear: 2026 } },
      data: { remainingDayOffs: { increment: 4 } },
    })
    assert.equal(old.count, 0)
    await db.dayOff.createMany({ data: [
      { employeesId: person.id, date: new Date('2026-11-30T17:00:00Z'), createdAt: early, updatedAt: early, status: 'APPROVED' },
      { employeesId: person.id, date: new Date('2026-12-03'), createdAt: early, updatedAt: late, status: 'APPROVED' },
      { employeesId: person.id, date: new Date('2026-12-14'), createdAt: late, updatedAt: late, status: 'PENDING' },
      { employeesId: person.id, date: new Date('2026-12-31T17:00:00Z'), createdAt: early, updatedAt: early, status: 'APPROVED' },
    ] })
    const row = await preview(person)
    assert.deepEqual([row.state, row.credit, row.booked, row.debited, row.pending, row.after], ['DUE', 3, 1, 1, 1, 5])
    assert.equal(await balance(person), 2)
    await assert.rejects(repair(person, row, manager), { statusCode: 403 })
    const results = await Promise.allSettled([repair(person, row), repair(person, row)])
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal(await balance(person), 5)
    assert.equal((await preview(person)).state, 'DONE')
    assert.equal(await db.auditLog.count({ where: { entity: 'MonthlyDayOff', targetEmployeeId: person.id, actorId: owner.id } }), 1)
    await assert.rejects(repair(person, row), { statusCode: 409 })
  })
  await t.test('stale previews and another month cannot authorize top-ups', async () => {
    const person = await novemberHire('stale')
    const row = await preview(person)
    await assert.rejects(repair(person, { ...row, period: '2026-11' }), { statusCode: 409 })
    await db.employees.update({ where: { id: person.id }, data: { remainingDayOffs: 1 } })
    await assert.rejects(repair(person, row), { statusCode: 409 })
    assert.equal(await balance(person), 1)
  })
  await t.test('pre-booking refunded in December is still counted at rollover', async () => {
    const person = await novemberHire('cancel')
    const leave = await db.dayOff.create({ data: {
      employeesId: person.id, date: new Date('2026-12-14'),
      createdAt: early, updatedAt: late, status: 'CANCELED',
    } })
    assert.equal((await preview(person)).state, 'CHECK_CANCEL')
    await db.auditLog.create({ data: {
      targetEmployeeId: person.id, entity: 'DayOff', entityId: leave.id, action: 'APPROVE_REQUEST', createdAt: early,
    } })
    assert.equal((await preview(person)).credit, 3)
  })
  await t.test('December hires and re-runs never receive a second starting balance', async () => {
    const result = await call(users.createUser, owner, {
      firstname: 'December', lastname: 'Test', email: 'december@example.invalid',
      branchId: branch.id, positionId: role.id,
    })
    const person = result.result
    assert.equal(person.lastDayOffResetMonth, 12)
    assert.equal(person.lastDayOffResetYear, 2026)
    assert.equal((await preview(person)).state, 'DONE')
    const legacy = await makeUser('legacy', 4, 'USER', role.id)
    await db.employees.update({ where: { id: legacy.id }, data: { createdAt: late } })
    assert.equal((await preview(legacy)).state, 'NEW')
    const missed = await novemberHire('first')
    await Promise.all([resetMonthlyDayOff(), resetMonthlyDayOff()])
    assert.equal(await balance(missed), 6)
    assert.equal(await balance(person), 4)
    assert.equal(await balance(legacy), 4)
    assert.equal(await resetMonthlyDayOff(), 0)
  })

  await t.test('first monthly credit works once and deducts pre-approved days', async () => {
    const { resetMonthlyDayOff } = require('../services/monthly-day-off')
    const newcomer = await makeUser('newcomer', 3)
    const booked = await makeUser('booked', 3)
    const firstOfMonth = new Date('2026-12-31T17:00:00.000Z')
    await db.dayOff.create({ data: {
      employeesId: booked.id, date: firstOfMonth, status: 'APPROVED', createdAt: late, updatedAt: late,
    } })
    await resetMonthlyDayOff(firstOfMonth)
    assert.equal(await balance(newcomer), 4)
    assert.equal(await balance(booked), 3)
    assert.equal(await resetMonthlyDayOff(firstOfMonth), 0)
    assert.equal(await balance(newcomer), 4)
  })

  const branches = require('../controllers/branch-controller')
  const positions = require('../controllers/position-controller')
  const move = (person, branchId) => call(users.updateUserBranch, owner, { branchId }, person.id)
  const assign = (person, positionId) => call(users.updateUserPosition, owner, { positionId }, person.id)
  const site = code => db.branch.create({ data: { code, name: code, lat: 1, lng: 2 } })
  const job = (branchId, name, quota) => db.position.create({ data: {
    branchId, name, maxDayOffPerMonth: quota, checkInTime: '08:00', checkOutTime: '16:00',
  } })
  const hired = async (name, days, pos) => {
    const person = await makeUser(name, days, 'USER', pos.id)
    return db.employees.update({ where: { id: person.id }, data: {
      branchId: pos.branchId, createdAt: early, lastDayOffResetMonth: 12, lastDayOffResetYear: 2026,
    } })
  }
  const checkBalance = async (person, branchId, positionId, remainingDayOffs) => {
    const saved = await db.employees.findUniqueOrThrow({ where: { id: person.id }, select: {
      branchId: true, positionId: true, remainingDayOffs: true, lastDayOffResetMonth: true, lastDayOffResetYear: true,
    } })
    assert.deepEqual(saved, { branchId, positionId, remainingDayOffs, lastDayOffResetMonth: 12, lastDayOffResetYear: 2026 })
    const history = await call(users.getUserHistory, person, {}, null, { view: 'dashboard' })
    assert.equal(history.profile.remainingDayOffs, remainingDayOffs)
    assert.equal(history.summary.remainingDayOffs, remainingDayOffs)
  }
  await t.test('same branch or position preserves assignments and creates no transfer entry', async () => {
    const person = await hired('unchanged', 5, role)
    const shift = await db.shift.create({ data: {
      name: 'Test', positionId: role.id, checkInTime: '08:00', checkOutTime: '16:00',
    } })
    await db.employeeShift.create({ data: { employeesId: person.id, shiftId: shift.id, date: new Date('2026-12-20') } })
    assert.equal((await move(person, String(branch.id))).status, 200)
    assert.equal((await assign(person, String(role.id))).status, 200)
    await checkBalance(person, branch.id, role.id, 5)
    assert.equal(await db.employeeShift.count({ where: { employeesId: person.id } }), 1)
    assert.equal(await db.auditLog.count({ where: { targetEmployeeId: person.id } }), 0)
  })
  await t.test('transfer carries the full balance, no duplicate credit, next month uses new position', async () => {
    const dest = await site('TRANSFER')
    const target = await job(dest.id, 'New', 2)
    const person = await hired('transfer', 9, role)
    assert.equal((await assign(person, target.id)).status, 400)
    await checkBalance(person, branch.id, role.id, 9)
    const changes = await Promise.all([move(person, dest.id), move(person, dest.id)])
    assert.ok(changes.every(r => r.status === 200 && r.result.remainingDayOffs === 9))
    await checkBalance(person, dest.id, null, 9)
    const logs = await db.auditLog.findMany({ where: { targetEmployeeId: person.id, action: 'CHANGE_BRANCH' } })
    assert.equal(logs.length, 1)
    assert.equal(logs[0].oldValue.remainingDayOffs, 9)
    assert.equal(logs[0].newValue.remainingDayOffs, 9)
    const dashboard = await call(admin.getEmployeesDashboard, owner, {}, null, { branchId: dest.id })
    assert.equal(dashboard[0].remainingDayOffs, 9)
    assert.equal((await leave(person, '2026-12-21')).status, 400)
    assert.equal((await assign(person, target.id)).data.remainingDayOffs, 9)
    await resetMonthlyDayOff()
    await checkBalance(person, dest.id, target.id, 9)
    assert.equal((await preview(person)).state, 'DONE')
    const jan = new Date('2027-01-01T00:00:00+07:00')
    await resetMonthlyDayOff(jan)
    await resetMonthlyDayOff(jan)
    assert.equal(await balance(person), 11)
  })
  await t.test('deleting a position keeps separate balances and unassigned staff can be reassigned', async () => {
    const old = await job(branch.id, 'To delete', 3)
    const a = await hired('delpos1', 6, old)
    const b = await hired('delpos2', 0, old)
    const result = await call(positions.deletePosition, owner, {}, old.id)
    assert.equal(result.affectedEmployeeCount, 2)
    await checkBalance(a, branch.id, null, 6)
    await checkBalance(b, branch.id, null, 0)
    assert.equal((await assign(a, old.id)).status, 404)
    assert.equal((await assign(a, role.id)).status, 200)
    await checkBalance(a, branch.id, role.id, 6)
    await assign(a, null)
    await checkBalance(a, branch.id, null, 6)
    await assign(a, position.id)
    await checkBalance(a, branch.id, position.id, 6)
    await assign(b, role.id)
    await checkBalance(b, branch.id, role.id, 0)
  })
  await t.test('deleting a branch preserves live, historical and unassigned balances through reassignment', async () => {
    const old = await site('DELETE')
    const oldJob = await job(old.id, 'Old job', 4)
    const a = await hired('delbranch1', 8, oldJob)
    const b = await hired('delbranch2', 1, oldJob)
    await assign(b, null)
    const result = await call(branches.deleteBranch, owner, {}, old.id)
    assert.equal(result.affectedEmployeeCount, 2)
    await checkBalance(a, null, null, 8)
    await checkBalance(b, null, null, 1)
    assert.equal((await move(a, old.id)).status, 404)
    assert.equal((await assign(a, role.id)).status, 400)
    const schedule = t.mock.method(require('node-cron'), 'schedule', () => {})
    const { createMonthlyHistorySnapshot } = require('../utils/history-snapshot-cron')
    schedule.mock.restore()
    await createMonthlyHistorySnapshot({ year: 2026, month: 12 })
    const stored = await call(users.getUserHistory, a)
    assert.equal(stored.summary.isSnapshot, true)
    assert.equal(stored.summary.remainingDayOffs, 8)
    await move(a, branch.id)
    await assign(a, role.id)
    await checkBalance(a, branch.id, role.id, 8)
    await move(a, null)
    await checkBalance(a, null, null, 8)
  })
})
