import { One } from 'one'
import { iOS } from 'one/ios'
import { useEffect, useState } from 'react'
import { APP_VERSION, conn } from '../lib/conn'
import { budgets, perf } from '../lib/perf'
import { stats } from '../lib/quotes'
import { useStore } from '../lib/store'
import { formRow, SettingsForm, Value } from './SettingsForm'

export function Diagnostics() {
  const c = useStore(conn)
  const p = useStore(perf)
  const b = budgets(p)
  const [message, setMessage] = useState('')
  const [stream, setStream] = useState({ ...stats })
  useEffect(() => {
    const timer = setInterval(() => setStream({ ...stats }), 1000)
    return () => clearInterval(timer)
  }, [])
  const groups = [
    { title: 'This iPhone', rows: [
      ['Device ID', c.device?.id ?? c.pairing?.deviceId ?? '–'],
      ['Tasty Desk', APP_VERSION],
      ['Server version', c.serverVersion ?? '–']
    ] },
    { title: 'Cold start', footer: `Measured from ${b.base === 'process' ? 'process' : 'JavaScript'} start.`, rows: [
      ['First content', `${b.firstContent ?? '–'} ms`, 'perf-first-content'],
      ['First live quote', `${b.firstLive ?? '–'} ms`, 'perf-first-live'],
      ['Back to live', `${b.resume ?? '–'} ms`, 'perf-resume'],
      ...(p.resumes.length > 1 ? [[`Last ${p.resumes.length} returns`, `${p.resumes.join(', ')} ms`]] : [])
    ] },
    { title: 'Quote stream', rows: [
      ['Updates', String(stream.updates)],
      ['Frames', String(stream.flushes)],
      ['Batches', String(stream.batches)]
    ] }
  ]
  const copy = async () => {
    const text = groups.map(({ title, rows, footer }) => [title, ...rows.map(([k, v]) => k + ': ' + v), footer].filter(Boolean).join('\n')).join('\n\n')
    const ok = await One.Clipboard.setString(text).catch(() => false)
    setMessage(ok ? 'Copied' : 'Could not copy diagnostics')
  }
  return (
    <SettingsForm testID="diagnostics">
      {groups.map(({ title, rows, footer }) => (
        <iOS.Section title={title} footer={footer} key={title}>
          {rows.map(([k, v, id]) => <Value key={k} label={k} value={v} testID={id} />)}
        </iOS.Section>
      ))}
      <iOS.Section footer={message}>
        <iOS.Button swiftStyle={formRow} label="Copy diagnostics" systemImage="doc.on.doc" testID="diagnostics-copy" onPress={() => void copy()} />
      </iOS.Section>
    </SettingsForm>
  )
}
