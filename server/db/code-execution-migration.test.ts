import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'

it('0063 跳过历史模板里的字符串，只为已有沙箱工具的模型开启代码执行', () => {
  const db = new Database(':memory:')
  try {
    db.exec('create table models (kind text, capabilities text, hard_params text)')
    const insert = db.prepare("insert into models values (?, '{}', ?)")
    insert.run('gemini', JSON.stringify({ tools: ['google_search', { type: 'code_execution' }] }))
    insert.run('anthropic', JSON.stringify({ tools: ['code_execution_20260521'] }))
    insert.run('anthropic', JSON.stringify({ tools: [{ type: 'code_execution_20260521' }] }))
    db.exec(
      readFileSync(new URL('./migrations/0063_code_execution_toggle.sql', import.meta.url), 'utf8'),
    )
    expect(
      db.prepare('select default_code_execution from models order by rowid').pluck().all(),
    ).toEqual([1, 0, 1])
  } finally {
    db.close()
  }
})
