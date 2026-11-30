import { useRef, useState, useEffect } from 'react'
import { useAuth } from '../contexts/AuthContext'
import { useData } from '../contexts/DataContext'
import { importWords } from '../firebase/wordService'
import { parseExcel } from '../utils/excelParser'
import { MacIcon, MacPageHeader } from '../components/MacUI'

// ── IndexedDB: FileSystemFileHandle 저장/불러오기 ──────────────────────────
const DB_NAME = 'vocab-quiz-fs'
const STORE = 'file-handles'
const KEY = 'excel-handle'
const FILE_TIMEOUT_MS = 15000

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
async function saveHandle(handle) {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(handle, KEY)
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
  })
}
async function loadHandle() {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly')
    const req = tx.objectStore(STORE).get(KEY)
    req.onsuccess = () => resolve(req.result ?? null)
    req.onerror = () => reject(req.error)
  })
}

async function removeHandle() {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).delete(KEY)
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
  })
}

function withTimeout(promise, ms, code) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function getImportErrorMessage(error) {
  if (error?.code === 'import/load-timeout') return '서버에서 기존 단어장을 불러오지 못했어요. 인터넷 연결을 확인해 주세요.'
  if (error?.code === 'import/save-timeout') return '서버 저장 응답이 늦어지고 있어요. 잠시 후 단어장을 새로고침해 확인해 주세요.'
  if (error?.code === 'import/file-timeout') return '엑셀 파일을 여는 데 시간이 너무 오래 걸렸어요. 파일을 다시 선택해 주세요.'
  if (error?.code === 'import/permission-denied') return '저장된 파일의 접근 권한이 만료됐어요. 파일을 다시 선택해 주세요.'
  if (error?.code === 'import/no-words') return '불러올 단어가 없어요. A열 영단어와 B열 뜻을 확인해 주세요.'
  if (error?.code === 'permission-denied') return 'Firebase 저장 권한이 없어요. 다시 로그인한 뒤 시도해 주세요.'
  if (error?.code === 'unavailable') return '서버에 연결할 수 없어요. 인터넷 연결을 확인해 주세요.'
  return '파일을 불러오지 못했어요. 파일을 다시 선택하거나 잠시 후 재시도해 주세요.'
}

const supportsFileAccess = typeof window !== 'undefined' && 'showOpenFilePicker' in window

// ── 컴포넌트 ───────────────────────────────────────────────────────────────
export default function ImportPage() {
  const { user } = useAuth()
  const { setWords, refresh } = useData()
  const inputRef = useRef(null)
  const [status, setStatus] = useState(null) // null | 'loading' | result | 'error'
  const [savedHandle, setSavedHandle] = useState(null) // FileSystemFileHandle
  const [progressText, setProgressText] = useState('')
  const [errorMessage, setErrorMessage] = useState('')

  // 저장된 파일 핸들 복원
  useEffect(() => {
    if (!supportsFileAccess) return
    loadHandle().then(setSavedHandle).catch(() => {})
  }, [])

  function startLoading(message) {
    setStatus('loading')
    setProgressText(message)
    setErrorMessage('')
  }

  async function handleImportError(error) {
    console.error('[ImportPage] Excel import failed:', error)
    setStatus('error')
    setProgressText('')
    setErrorMessage(getImportErrorMessage(error))
    await refresh().catch(() => {})
  }

  // 공통: rows → Firestore 저장
  async function processFile(file) {
    setProgressText('엑셀 파일 읽는 중...')
    const rows = await withTimeout(parseExcel(file), FILE_TIMEOUT_MS, 'import/file-timeout')
    if (rows.length === 0) throw Object.assign(new Error('import/no-words'), { code: 'import/no-words' })

    setProgressText(`단어 ${rows.length}개 확인 · 서버 데이터 비교 중...`)
    const result = await importWords(user.uid, rows, null, ({ completed, total }) => {
      setProgressText(total === 0
        ? '변경 사항 확인 완료...'
        : `서버에 저장 중... ${completed}/${total}`)
    })
    setWords(result.words)
    setProgressText('')
    setStatus({
      added: result.added,
      updated: result.updated,
      unchanged: result.unchanged,
      removed: result.removed,
    })
  }

  // ① 기억된 파일로 바로 동기화
  async function handleQuickSync() {
    if (!savedHandle) return
    startLoading('저장된 파일 접근 권한 확인 중...')
    try {
      let permission = await withTimeout(
        savedHandle.queryPermission({ mode: 'read' }),
        FILE_TIMEOUT_MS,
        'import/file-timeout',
      )
      if (permission !== 'granted') {
        permission = await withTimeout(
          savedHandle.requestPermission({ mode: 'read' }),
          FILE_TIMEOUT_MS,
          'import/file-timeout',
        )
      }
      if (permission !== 'granted') {
        await removeHandle().catch(() => {})
        setSavedHandle(null)
        throw Object.assign(new Error('import/permission-denied'), { code: 'import/permission-denied' })
      }
      setProgressText('엑셀 파일 여는 중...')
      const file = await withTimeout(savedHandle.getFile(), FILE_TIMEOUT_MS, 'import/file-timeout')
      await processFile(file)
    } catch (error) {
      await handleImportError(error)
    }
  }

  // ② File System Access API로 파일 선택 후 기억
  async function handlePickAndRemember() {
    startLoading('엑셀 파일 선택 대기 중...')
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: 'Excel 파일', accept: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx', '.xls'] } }],
        multiple: false,
      })
      await saveHandle(handle).catch(() => {}) // 저장 실패해도 계속
      setSavedHandle(handle)
      setProgressText('엑셀 파일 여는 중...')
      const file = await withTimeout(handle.getFile(), FILE_TIMEOUT_MS, 'import/file-timeout')
      await processFile(file)
    } catch (e) {
      if (e?.name === 'AbortError') setStatus(null) // 취소
      else await handleImportError(e)
    }
  }

  // ③ 일반 파일 input (폴백: iPhone 등)
  async function handleFileInput(e) {
    const file = e.target.files?.[0]
    if (!file) return
    startLoading('엑셀 파일 읽는 중...')
    try {
      await processFile(file)
    } catch (error) {
      await handleImportError(error)
    }
    e.target.value = ''
  }

  return (
    <div className="mac-page">
      <MacPageHeader icon="import" title="Excel 불러오기" />

      {/* 파일 형식 안내 */}
      <div className="mac-panel mb-5 p-5">
        <h2 className="font-semibold text-gray-800 mb-3">Excel 파일 형식</h2>
        <div className="text-sm text-gray-600 space-y-1">
          <div className="flex gap-3"><span className="mac-badge font-mono text-gray-700">A열</span><span>영단어</span></div>
          <div className="flex gap-3"><span className="mac-badge font-mono text-gray-700">B열</span><span>한국어 뜻</span></div>
          <div className="flex gap-3"><span className="mac-badge font-mono text-gray-700">C~G열</span><span>예문 1~5 (선택)</span></div>
        </div>
        <p className="text-xs text-gray-400 mt-3">
          이미 있는 단어는 예문만 업데이트됩니다. 오답 횟수와 정답/오답 상태는 유지돼요.
        </p>
      </div>

      {supportsFileAccess ? (
        <>
          {/* 기억된 파일 있을 때: 바로 동기화 버튼 */}
          {savedHandle && (
            <button
              onClick={handleQuickSync}
              disabled={status === 'loading'}
              className="mac-button mac-button-primary mb-3 w-full px-4 py-3 text-base"
            >
              <MacIcon name="import" className="h-6 w-6" />
              {status === 'loading' ? '불러오는 중...' : '바로 동기화'}
            </button>
          )}

          {/* 파일 선택 (처음이거나 다른 파일로 바꿀 때) */}
          <button
            onClick={handlePickAndRemember}
            disabled={status === 'loading'}
            className={`mac-button w-full px-4 py-3 text-base ${savedHandle ? '' : 'mac-button-primary'}`}
          >
            {savedHandle ? '다른 파일 선택' : 'Excel 파일 선택 후 기억하기'}
          </button>

          {!savedHandle && (
            <p className="text-xs text-gray-400 text-center mt-2">
              한 번 선택하면 다음부터 ⚡ 바로 동기화 버튼으로 바로 업로드돼요.
            </p>
          )}
        </>
      ) : (
        // 폴백: 일반 파일 input (iPhone 등)
        <>
          <button
            onClick={() => inputRef.current?.click()}
            disabled={status === 'loading'}
            className="mac-button mac-button-primary w-full px-4 py-3 text-base"
          >
            {status === 'loading' ? '불러오는 중...' : 'Excel 파일 선택'}
          </button>
          <input ref={inputRef} type="file" accept=".xlsx,.xls" className="hidden" onChange={handleFileInput} />
        </>
      )}

      {status === 'loading' && (
        <div className="mac-panel mt-4 p-4" role="status" aria-live="polite">
          <p className="mb-3 text-center text-sm font-bold text-gray-700">{progressText}</p>
          <div className="mac-progress mx-auto" />
        </div>
      )}

      {/* 결과 메시지 */}
      {status && status !== 'loading' && (
        <div className={`mac-panel mt-4 p-4 text-sm font-medium ${
          status === 'error' ? 'bg-red-50 text-red-700' : 'bg-green-50 text-green-700'
        }`}>
          {status === 'error'
            ? errorMessage
            : `완료! 추가 ${status.added}개 · 업데이트 ${status.updated}개 · 변경 없음 ${status.unchanged}개 · 삭제 ${status.removed}개`}
        </div>
      )}
    </div>
  )
}
