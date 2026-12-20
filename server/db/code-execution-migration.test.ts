import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'

it('0064 只启用此前通过高级 JSON 使用 Code Interpreter 的 Responses 模型', () => {
  const db = new Database(':memory:')
  try {
    db.exec(
      'create table models (kind text, capabilities text, hard_params text, default_code_execution integer default 0)',
    )
    const insert = db.prepare(
      `insert into models (kind, capabilities, hard_params) values (?, '{"vision":true}', ?)`,
    )
    const configured = JSON.stringify({
      tools: ['custom', { type: 'code_interpreter', container: { type: 'auto' } }],
    })
    insert.run('responses', configured)
    insert.run('responses', null)
    insert.run(
      'responses',
      JSON.stringify({
        tools: ['code_interpreter', { type: 'function', name: 'code_interpreter' }],
      }),
    )
    insert.run('chat', configured)
    db.exec(
      readFileSync(
        new URL('./migrations/0064_responses_code_interpreter.sql', import.meta.url),
        'utf8',
      ),
    )
    const rows = db.prepare('select * from models order by rowid').all() as {
      capabilities: string
      default_code_execution: number
    }[]
    expect(rows.map((row) => row.default_code_execution)).toEqual([1, 0, 0, 0])
    expect(JSON.parse(rows[0]!.capabilities)).toEqual({ vision: true, code_execution: true })
    expect(rows[0]).toMatchObject({ hard_params: configured })
  } finally {
    db.close()
  }
})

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
