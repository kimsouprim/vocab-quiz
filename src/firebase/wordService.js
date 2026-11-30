import {
  collection, doc, getDocs, setDoc, updateDoc,
  query, orderBy, writeBatch, getDoc,
} from 'firebase/firestore'
import { db } from './config'
import { normalizeWordKey } from '../utils/wordUtils'

const wordsCol = (uid) => collection(db, 'users', uid, 'words')
const wordDoc = (uid, wordId) => doc(db, 'users', uid, 'words', wordId)
const MAX_BATCH_WRITES = 350
const FIRESTORE_TIMEOUT_MS = 30000

function withTimeout(promise, ms, code) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function stableWordId(key) {
  return `word_${encodeURIComponent(key)}`
}

function examplesMatch(a = [], b = []) {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

async function commitOperations(uid, operations, onProgress) {
  const total = operations.length
  if (total === 0) {
    onProgress?.({ completed: 0, total: 0 })
    return
  }
  onProgress?.({ completed: 0, total })

  for (let start = 0; start < total; start += MAX_BATCH_WRITES) {
    const chunk = operations.slice(start, start + MAX_BATCH_WRITES)
    const batch = writeBatch(db)
    for (const operation of chunk) {
      const ref = wordDoc(uid, operation.id)
      if (operation.type === 'set') batch.set(ref, operation.data)
      if (operation.type === 'update') batch.update(ref, operation.data)
      if (operation.type === 'delete') batch.delete(ref)
    }
    await withTimeout(batch.commit(), FIRESTORE_TIMEOUT_MS, 'import/save-timeout')
    onProgress?.({ completed: Math.min(start + chunk.length, total), total })
  }
}

// existingWords: DataContext에서 받아서 재조회 생략 (없으면 직접 fetch)
export async function importWords(uid, rows, existingWords = null, onProgress = null) {
  const existing = existingWords ?? await withTimeout(
    getAllWords(uid),
    FIRESTORE_TIMEOUT_MS,
    'import/load-timeout',
  )
  const existingMap = {}
  for (const w of existing) {
    const key = normalizeWordKey(w.word)
    if (!existingMap[key] || w.status === 'digested') existingMap[key] = w
  }
  const canonicalIds = new Set(Object.values(existingMap).map((w) => w.id))
  const incomingMap = new Map()
  for (const row of rows) incomingMap.set(normalizeWordKey(row.word), row)
  const incomingRows = [...incomingMap.entries()]
  const incomingKeys = new Set(incomingMap.keys())

  let added = 0
  let updated = 0
  let unchanged = 0
  let removed = 0
  const resultWords = []
  const operations = []

  // 추가 또는 업데이트
  for (const [key, row] of incomingRows) {
    if (existingMap[key]) {
      const existing = existingMap[key]
      resultWords.push({ ...existing, examples: row.examples, meaning: row.meaning })
      if (existing.meaning !== row.meaning || !examplesMatch(existing.examples, row.examples)) {
        operations.push({
          type: 'update',
          id: existing.id,
          data: { examples: row.examples, meaning: row.meaning },
        })
        updated++
      } else {
        unchanged++
      }
    } else {
      const newWord = {
        word: row.word.trim(),
        meaning: row.meaning.trim(),
        examples: row.examples,
        incorrectCount: 0,
        status: 'untested',
        createdAt: new Date(),
      }
      const id = stableWordId(key)
      operations.push({ type: 'set', id, data: newWord })
      resultWords.push({ id, ...newWord })
      added++
    }
  }

  // Excel에 없는 단어 삭제
  for (const w of existing) {
    const key = normalizeWordKey(w.word)
    if (!incomingKeys.has(key) || !canonicalIds.has(w.id)) {
      operations.push({ type: 'delete', id: w.id })
      removed++
    }
  }

  await commitOperations(uid, operations, onProgress)
  return { added, updated, unchanged, removed, words: resultWords }
}

export async function getAllWords(uid) {
  const snap = await getDocs(query(wordsCol(uid), orderBy('createdAt', 'asc')))
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
}

export async function updateWordStatus(uid, wordId, status) {
  await updateDoc(wordDoc(uid, wordId), { status })
}

export async function incrementIncorrectCount(uid, wordId) {
  const snap = await getDoc(wordDoc(uid, wordId))
  const current = snap.data()?.incorrectCount ?? 0
  await updateDoc(wordDoc(uid, wordId), { incorrectCount: current + 1 })
}

export async function batchUpdateWords(uid, updates) {
  // updates: [{ id, status?, incorrectCount? }]
  const batch = writeBatch(db)
  for (const u of updates) {
    const ref = wordDoc(uid, u.id)
    const fields = {}
    if (u.status !== undefined) fields.status = u.status
    if (u.incorrectCount !== undefined) fields.incorrectCount = u.incorrectCount
    batch.update(ref, fields)
  }
  await batch.commit()
}
