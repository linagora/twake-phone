import { Alert, Button, List, Stack, Typography } from '@linagora/twake-mui'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { RingGroup } from '@twake/telephony-client'
import { AddButton, useItemForm } from '../../admin/itemForm.js'
import { ConfirmDelete, NoteLine, ProblemSummary, ReadState, Section, TextField, useFocusLater, useProblem, type Note } from '../../admin/ui.js'
import { GROUP_FIELDS, checkGroup, emptyGroup, groupRefusal, readProblem, refusalOf, refusalStatus, type GroupField, type GroupForm, type Problem, type Problems } from '../../admin/validate.js'
import { EntityRow, Fact, Facts } from '../../ds/EntityRow/EntityRow.js'
import { useGateway } from '../../gateway.js'
import { useT } from '../../i18n/useT.js'

const statusOf = (err: unknown) => (err as { status?: unknown } | null)?.status

/**
 * The organisation's simultaneous ring groups (ADR 0014): a number of its own that rings its members at once, the
 * first to answer takes the call. Administrators only; checked here as the Gateway checks it (step 7, review 7 n°7),
 * each problem next to its field, the focus on the first one; the Gateway checks every field again and says whether
 * the number is free. "New group" never replaces one (409), a deletion is confirmed first, and a member nobody holds
 * now is shown as vacant.
 */
export const RingGroups = () => {
  const { t } = useT()
  const say = useProblem()
  const focusLater = useFocusLater()
  const { client } = useGateway()
  const [groups, setGroups] = useState<RingGroup[] | null>(null)
  const [unread, setUnread] = useState<Problem | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [form, setForm] = useState<GroupForm>(emptyGroup)
  // The number of the group being changed: its number is then not editable (another number is another group).
  const [editing, setEditing] = useState<string | null>(null)
  const [problems, setProblems] = useState<Problems<GroupField>>({})
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<Note>(null)
  const panel = useItemForm('group', form)

  const load = useCallback(() => {
    client.listGroups().then(
      r => {
        setGroups(r.items)
        setUnread(null)
      },
      (err: unknown) => {
        // 501: the platform has no groups; 404: the organisation has no telephony platform at all.
        if (statusOf(err) === 501 || statusOf(err) === 404) setUnavailable(true)
        else setUnread(readProblem(err))
      }
    )
  }, [client])
  useEffect(load, [load])
  const retry = () => {
    setUnread(null)
    load()
  }

  const set = (key: keyof GroupForm) => (value: string) => setForm(f => ({ ...f, [key]: value }))
  const close = (back = true) => {
    setEditing(null)
    setForm(emptyGroup())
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
    const checked = checkGroup(editing ? { ...form, number: editing } : form)
    setProblems(checked.problems)
    if (!checked.group) {
      focusLater(GROUP_FIELDS, checked.problems, 'group')
      return
    }
    setBusy(true)
    try {
      const saved = editing ? await client.setGroup(checked.group) : await client.createGroup(checked.group)
      setNote({
        kind: 'ok',
        text: t('admin.groupSaved', { number: saved.number })
      })
      close()
      load()
    } catch (err) {
      const refusal = groupRefusal(err)
      // Gone meanwhile (another administrator removed it): the list shown is read again.
      if (refusalStatus(err) === 404) load()
      if (refusal.field === 'form') setNote({ kind: 'error', text: say(refusal.problem)! })
      else {
        const next = { [refusal.field]: refusal.problem }
        setProblems(next)
        focusLater(GROUP_FIELDS, next, 'group')
      }
    } finally {
      setBusy(false)
    }
  }

  const edit = (g: RingGroup) => {
    setNote(null)
    setProblems({})
    setEditing(g.number)
    setForm({ number: g.number, name: g.name, members: g.members.join(', ') })
    panel.show('name')
  }

  const remove = async (g: RingGroup) => {
    setNote(null)
    setBusy(true)
    try {
      await client.deleteGroup(g.number)
      // The row goes, its buttons with it: the focus goes to what is said.
      setNote({
        kind: 'ok',
        text: t('admin.groupDeleted', { number: g.number }),
        focus: true
      })
      if (editing === g.number) close(false)
    } catch (err) {
      setNote({
        kind: 'error',
        text: say(refusalOf(err, () => undefined).problem)!,
        focus: true
      })
    } finally {
      setBusy(false)
      load()
    }
  }

  if (unavailable)
    return (
      <Section id="groups" title={t('admin.groups')}>
        <Alert severity="info" role="status">{t('admin.groupsUnavailable')}</Alert>
      </Section>
    )
  const count = Object.keys(problems).length
  return (
    <>
      <Section id="groups" title={t('admin.groups')}>
        <Typography component="p" className="u-mb-1">
          {t('admin.groupsHelp')}
        </Typography>
        <ReadState ready={groups !== null} problem={unread} onRetry={retry} />
        {groups === null ? null : groups.length ? (
          <List aria-label={t('admin.groupsList')}>
            {groups.map(g => (
              <EntityRow
                key={g.number}
                title={`${g.number} ${g.name}`}
                actions={
                  <>
                    <Button variant="outlined" onClick={() => edit(g)} disabled={busy} aria-label={t('admin.groupEdit', { number: g.number })}>
                      {t('admin.edit')}
                    </Button>
                    <ConfirmDelete label={t('admin.groupDelete', { number: g.number })} question={t('admin.groupDeleteConfirm', { number: g.number })} onConfirm={() => void remove(g)} disabled={busy} />
                  </>
                }
              >
                <Facts>
                  <Fact term={t('admin.groupMembers')} empty={!g.members.length}>
                    {g.members.length ? g.members.map(m => `${m}${g.vacant?.includes(m) ? ` ${t('admin.groupMemberVacant')}` : ''}`).join(', ') : t('admin.groupNoMembers')}
                  </Fact>
                </Facts>
              </EntityRow>
            ))}
          </List>
        ) : (
          <Typography component="p" variant="body2" color="textSecondary">
            {t('admin.groupsNone')}
          </Typography>
        )}
        {groups ? <AddButton form={panel} first="number" onAdd={() => setNote(null)} disabled={busy} /> : null}
      </Section>
      <Section id="group-form" ready={panel.open} title={editing ? t('admin.groupEdit', { number: editing }) : t('admin.groupNew')}>
        <form onSubmit={e => void save(e)} onKeyDown={panel.onEscape(busy, cancel)} noValidate aria-labelledby="group-form">
          <ProblemSummary count={count} />
          <TextField
            id="group-number"
            label={t('admin.groupNumber')}
            inputMode="numeric"
            value={editing ?? form.number}
            onChange={set('number')}
            error={say(problems.number)}
            required
            disabled={busy || editing !== null}
            maxLength={6}
          />
          <TextField id="group-name" label={t('admin.groupName')} value={form.name} onChange={set('name')} error={say(problems.name)} required disabled={busy} maxLength={64} />
          <TextField
            id="group-members"
            label={t('admin.groupMembers')}
            hint={t('admin.groupMembersHint')}
            value={form.members}
            onChange={set('members')}
            error={say(problems.members)}
            required
            disabled={busy}
          />
          <Stack direction="row" spacing={1} useFlexGap className="u-flex-wrap">
            <Button type="submit" disabled={busy} aria-busy={busy}>
              {t('admin.groupSave')}
            </Button>
            <Button variant="outlined" onClick={cancel} disabled={busy}>
              {t('admin.groupCancel')}
            </Button>
          </Stack>
        </form>
      </Section>
      <NoteLine note={note} />
    </>
  )
}
