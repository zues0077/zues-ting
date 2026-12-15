const H = { Referer: 'https://m.lrts.me/', Origin: 'https://m.lrts.me', 'X-Requested-With': 'XMLHttpRequest' }
const urls = [
  'https://m.lrts.me/ajax/getBookInfo?bookId=24186919',
  'https://m.lrts.me/ajax/bookInfo?bookId=24186919',
  'https://www.lanrentingshu.com/api/book/detail?id=24186919&type=1',
]
for (const u of urls) {
  try {
    const r = await fetch(u, { headers: H })
    const t = await r.text()
    console.log(u, '->', r.status, t.slice(0, 220))
  } catch (e) { console.log(u, 'ERR', e.message) }
}
