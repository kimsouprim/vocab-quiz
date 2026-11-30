import * as XLSX from 'xlsx'

export async function parseExcel(file) {
  const data = new Uint8Array(await file.arrayBuffer())
  const workbook = XLSX.read(data, { type: 'array' })
  const sheet = workbook.Sheets[workbook.SheetNames[0]]
  if (!sheet) return []
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' })

  const words = []
  for (let i = 1; i < rows.length; i++) { // 0번째 행(헤더) 건너뜀
    const row = rows[i]
    const word = String(row[0] ?? '').trim()
    const meaning = String(row[1] ?? '').trim()
    if (!word || !meaning) continue

    const examples = []
    for (let column = 2; column <= 6; column++) {
      const example = String(row[column] ?? '').trim()
      if (example) examples.push(example)
    }
    words.push({ word, meaning, examples })
  }
  return words
}
