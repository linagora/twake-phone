import { Alert, Button, FormControl, FormControlLabel, List, Radio, RadioGroup, Stack, Typography } from '@linagora/twake-mui'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { formatNumber, type DidRange, type HeldDid, type Trunk } from '@twake/telephony-client'
import { TargetList } from '../../admin/TargetList.js'
import { targetLabel, useTargets } from '../../admin/targets.js'
import { AddButton, useItemForm } from '../../admin/itemForm.js'
import { ConfirmDelete, NoteLine, ProblemSummary, ReadState, Section, SelectField, TextField, useFocusLater, useProblem, type Note } from '../../admin/ui.js'
import { DID_FIELDS, checkDid, didForm, didRefusal, emptyDid, readProblem, refusalStatus, type DidField, type DidForm, type Problem, type Problems } from '../../admin/validate.js'
import { EntityRow, Fact, Facts } from '../../ds/EntityRow/EntityRow.js'
import { Legend } from '../../ds/Legend/Legend.js'
import { useGateway } from '../../gateway.js'
import { useT } from '../../i18n/useT.js'

const statusOf = (err: unknown) => (err as { status?: unknown } | null)?.status

/**
 * The direct numbers (step 7, FR-D2): one number or a range of them, the trunk they come in by, and where their calls
 * ring (an extension or a group, or the extension the last digits name), with a fallback of their own if wanted.
 */
export const Numbers = () => {
  const { t } = useT()
  const say = useProblem()
  const focusLater = useFocusLater()
  const { client } = useGateway()
  const targets = useTargets(client)
  const [dids, setDids] = useState<DidRange[] | null>(null)
  const [unread, setUnread] = useState<Problem | null>(null)
  const [held, setHeld] = useState<HeldDid[]>([])
  const [trunks, setTrunks] = useState<Trunk[]>([])
  const [unavailable, setUnavailable] = useState(false)
  const [form, setForm] = useState<DidForm>(() => emptyDid())
  const [editing, setEditing] = useState<DidRange | null>(null)
  const [problems, setProblems] = useState<Problems<DidField>>({})
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<Note>(null)
  const panel = useItemForm('did', form)

  const load = useCallback(() => {
    Promise.all([client.listDids(), client.listTrunks()]).then(
      ([d, tr]) => {
        setDids(d.items)
        setTrunks(tr.items)
        setUnread(null)
        // A new range comes in by the first trunk, unless another one is chosen.
        setForm(f => (f.trunkId || !tr.items[0] ? f : { ...f, trunkId: tr.items[0].id }))
      },
      (err: unknown) => {
        if (statusOf(err) === 501 || statusOf(err) === 404) setUnavailable(true)
        else setUnread(readProblem(err))
      }
    )
    client.getTrunkStatus().then(
      s => setHeld(s.heldDids ?? []),
      () => setHeld([])
    )
  }, [client])
  useEffect(load, [load])
  const retry = () => {
    setUnread(null)
    load()
  }

  const set =
    <K extends keyof DidForm>(key: K) =>
    (value: DidForm[K]) =>
      setForm(f => ({ ...f, [key]: value }))
  const close = (back = true) => {
    setEditing(null)
    setForm(emptyDid(trunks[0]?.id ?? ''))
    setProblems({})
    panel.close(back)
  }
  const cancel = () => {
    setNote(null)
    close()
  }

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setNote(null)
    const checked = checkDid(form, {
      isNew: !editing,
      trunks,
      others: dids ?? []
    })
    setProblems(checked.problems)
    if (!checked.range) {
      focusLater(DID_FIELDS, checked.problems, 'did')
      return
    }
    setBusy(true)
    try {
      const saved = await client.setDid(checked.range)
      setNote({ kind: 'ok', text: t('admin.did.saved', { id: saved.id }) })
      close()
      load()
    } catch (err) {
      const refusal = didRefusal(err)
      // Gone meanwhile (another administrator removed it): the list shown is read again.
      if (refusalStatus(err) === 404) load()
      if (refusal.field === 'form') setNote({ kind: 'error', text: say(refusal.problem)! })
      else {
        const next = { [refusal.field]: refusal.problem }
        setProblems(next)
        focusLater(DID_FIELDS, next, 'did')
      }
    } finally {
      setBusy(false)
    }
  }

  const edit = (range: DidRange) => {
    setNote(null)
    setProblems({})
    setEditing(range)
    setForm(didForm(range))
    panel.show('trunkId')
  }

  const remove = async (range: DidRange) => {
    setNote(null)
    setBusy(true)
    try {
      await client.deleteDid(range.id)
      // The row goes, its buttons with it: the focus goes to what is said.
      setNote({
        kind: 'ok',
        text: t('admin.did.deleted', { id: range.id }),
        focus: true
      })
      if (editing?.id === range.id) close(false)
    } catch (err) {
      setNote({
        kind: 'error',
        text: say(didRefusal(err).problem)!,
        focus: true
      })
    } finally {
      setBusy(false)
      load()
    }
  }

  if (unavailable)
    return (
      <Section id="numbers" title={t('admin.nav.numbers')}>
        <Alert severity="info" role="status">{t('admin.trunk.unavailable')}</Alert>
      </Section>
    )

  const field = (key: DidField) => say(problems[key])
  const count = Object.keys(problems).length
  const numbers = (r: DidRange) => (r.first === r.last ? formatNumber(r.first) : t('admin.did.range', { first: formatNumber(r.first), last: formatNumber(r.last) }))
  const heldWords = (id: string) => {
    const code = held.find(h => h.id === id)?.code
    if (!code) return null
    const words = { NUMBERS_REFUSED: 'admin.did.refused', NUMBERS_WAITING: 'admin.did.waiting', TRUNK_FREED: 'admin.did.trunkFreed' } as const
    return (
      <Typography component="p" variant="body2" color={code === 'NUMBERS_WAITING' ? 'textSecondary' : 'error'}>
        {t(words[code])}
      </Typography>
    )
  }
  const trunkName = (id: string) => {
    const trunk = trunks.find(x => x.id === id)
    return trunk?.name ? `${trunk.name} (${id})` : id
  }
  return (
    <>
      <Section id="numbers" title={t('admin.nav.numbers')}>
        <Typography component="p" className="u-mb-1">
          {t('admin.did.help')}
        </Typography>
        <ReadState ready={dids !== null} problem={unread} onRetry={retry} />
        {dids === null ? null : dids.length ? (
          <List aria-label={t('admin.did.list')}>
            {dids.map(range => (
              <EntityRow
                key={range.id}
                title={numbers(range)}
                actions={
                  <>
                    <Button variant="outlined" onClick={() => edit(range)} disabled={busy} aria-label={t('admin.did.edit', { id: range.id })}>
                      {t('admin.edit')}
                    </Button>
                    <ConfirmDelete label={t('admin.did.delete', { id: range.id })} question={t('admin.did.deleteConfirm', { id: range.id })} onConfirm={() => void remove(range)} disabled={busy} />
                  </>
                }
              >
                <Facts>
                  <Fact term={t('admin.did.id')}>{range.id}</Fact>
                  <Fact term={t('admin.did.trunkId')}>{trunkName(range.trunkId)}</Fact>
                  <Fact term={t('admin.did.rings')}>{range.suffixDigits ? t('admin.did.ringsSuffix', { digits: range.suffixDigits }) : targetLabel(targets, range.target ?? '')}</Fact>
                  {range.fallbackTarget ? <Fact term={t('admin.did.fallbackTarget')}>{targetLabel(targets, range.fallbackTarget)}</Fact> : null}
                </Facts>
                {heldWords(range.id)}
              </EntityRow>
            ))}
          </List>
        ) : (
          <Typography component="p" variant="body2" color="textSecondary">
            {t('admin.did.none')}
          </Typography>
        )}
        {dids && trunks.length ? <AddButton form={panel} first="id" onAdd={() => setNote(null)} disabled={busy} /> : null}
      </Section>
      <Section id="did-form" ready={panel.open || (dids !== null && !trunks.length)} title={editing ? t('admin.did.edit', { id: editing.id }) : t('admin.did.new')}>
        {!trunks.length ? (
          <Alert severity="info" role="status">{t('admin.did.noTrunk')}</Alert>
        ) : (
          <form onSubmit={e => void save(e)} onKeyDown={panel.onEscape(busy, cancel)} noValidate aria-labelledby="did-form">
            <ProblemSummary count={count} />
            <TextField id="did-id" label={t('admin.did.id')} hint={t('admin.slugHint')} value={form.id} onChange={set('id')} error={field('id')} required disabled={busy || !!editing} maxLength={32} />
            <SelectField
              id="did-trunkId"
              label={t('admin.did.trunkId')}
              value={form.trunkId}
              onChange={set('trunkId')}
              options={trunks.map(x => ({
                value: x.id,
                label: trunkName(x.id)
              }))}
              error={field('trunkId')}
              disabled={busy}
            />
            <TextField
              id="did-first"
              label={t('admin.did.first')}
              hint={t('admin.did.firstHint')}
              type="tel"
              inputMode="tel"
              value={form.first}
              onChange={set('first')}
              error={field('first')}
              required
              disabled={busy}
              maxLength={24}
            />
            <TextField
              id="did-last"
              label={t('admin.did.last')}
              hint={t('admin.did.lastHint')}
              type="tel"
              inputMode="tel"
              value={form.last}
              onChange={set('last')}
              error={field('last')}
              disabled={busy}
              maxLength={24}
            />
            <FormControl component="fieldset" className="u-mb-1">
              <Legend>{t('admin.did.rings')}</Legend>
              <RadioGroup row name="did-mode" value={form.mode} onChange={(_, v) => set('mode')(v as DidForm['mode'])}>
                {(['target', 'suffix'] as const).map(m => (
                  <FormControlLabel key={m} value={m} control={<Radio disabled={busy} />} label={t(m === 'target' ? 'admin.did.modeTarget' : 'admin.did.modeSuffix')} />
                ))}
              </RadioGroup>
            </FormControl>
            {form.mode === 'target' ? (
              <TextField
                id="did-target"
                label={t('admin.did.target')}
                hint={t('admin.did.targetHint')}
                inputMode="numeric"
                value={form.target}
                onChange={set('target')}
                error={field('target')}
                required
                disabled={busy}
                maxLength={6}
                list="did-targets"
              />
            ) : (
              <TextField
                id="did-suffixDigits"
                label={t('admin.did.suffixDigits')}
                hint={t('admin.did.suffixDigitsHint')}
                inputMode="numeric"
                value={form.suffixDigits}
                onChange={set('suffixDigits')}
                error={field('suffixDigits')}
                required
                disabled={busy}
                maxLength={1}
              />
            )}
            <TextField
              id="did-fallbackTarget"
              label={t('admin.did.fallbackTarget')}
              hint={t('admin.did.fallbackTargetHint')}
              inputMode="numeric"
              value={form.fallbackTarget}
              onChange={set('fallbackTarget')}
              error={field('fallbackTarget')}
              disabled={busy}
              maxLength={6}
              list="did-targets"
            />
            <TargetList id="did-targets" targets={targets} />
            <Stack direction="row" spacing={1} useFlexGap className="u-flex-wrap">
              <Button type="submit" disabled={busy} aria-busy={busy}>
                {t('admin.did.save')}
              </Button>
              <Button variant="outlined" onClick={cancel} disabled={busy}>
                {t('admin.cancel')}
              </Button>
            </Stack>
          </form>
        )}
      </Section>
      <NoteLine note={note} />
    </>
  )
}
