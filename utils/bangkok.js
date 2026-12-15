const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Bangkok',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const getBangkokDateString = (date = new Date()) => formatter.format(new Date(date))

const getBangkokMonthRange = (date = new Date()) => {
  const monthKey = getBangkokDateString(date).slice(0, 7)
  const [year, month] = monthKey.split('-').map(Number)
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return {
    start: new Date(`${monthKey}-01T00:00:00.000+07:00`),
    end: new Date(`${monthKey}-${lastDay}T23:59:59.999+07:00`),
  }
}

module.exports = { getBangkokDateString, getBangkokMonthRange }
