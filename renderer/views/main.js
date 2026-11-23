import html from 'choo/html'
import { textField, numberField, selectField } from './components/fields'
import { menuView } from './components/menu'
import { renderLatest } from './latest-stats'
import { isSensorField, isBlowerField, blowerFieldId, TARGET_FIELD_PREFIX, CONTROL_FIELD_PREFIX, LID_ASSIST_FIELD_PREFIX, LID_PROBE_FIELD_PREFIX, CONTROL_MODES, CONTROL_MODE_LABELS, LID_ASSIST_MODES, LID_ASSIST_LABELS } from '../../field-names.mjs'

export function mainView (state, emit) {
  // The chart (canvas) is on this route: open the live chart stream (no-op if
  // already open)
  emit('chart:enable')

  const latestStats = renderLatest(state)
  const formState = state.formState
  const updateBanner = state.updateReady
    ? html`<div id="update">Update ready <button onclick=${onUpdateBtn}>Apply</button></div>`
    : ''

  const controlModeOptions = CONTROL_MODES.map((mode) => {
    return { value: mode, text: CONTROL_MODE_LABELS[mode] }
  })

  const assistOptions = LID_ASSIST_MODES.map((mode) => {
    return { value: mode, text: LID_ASSIST_LABELS[mode] }
  })

  // what the user has typed wins over what the session has stored, so a field
  // can be edited again before the page reloads
  function fieldValue (key, fallback) {
    const value = formState[key]
    if (value === undefined || value === null || value === '') {
      return fallback === null || fallback === undefined ? '' : `${fallback}`
    }
    return `${value}`
  }

  function fieldOnInput (key) {
    return function () {
      emit(state.events.FORMSTATE_FIELDUPDATE, key, this.value)
    }
  }

  const sensorFields = Object.keys(state.latest).filter(isSensorField)
  const blowerFields = Object.keys(state.latest).filter(isBlowerField)
  const sensorSettings = sensorFields.map((name) => {
    const targetKey = `${TARGET_FIELD_PREFIX}${name}`
    const controlKey = `${CONTROL_FIELD_PREFIX}${name}`

    return html`
      ${numberField(targetKey,
        `Target ${name}`,
        fieldValue(targetKey, state.targets[name]), {
        oninput: fieldOnInput(targetKey)
        })
      }
      ${selectField(controlKey,
        `Control ${name}`,
        controlModeOptions, {
        onchange: fieldOnInput(controlKey)
        }, [formState[controlKey] || state.control[name] || 'auto'])
      }
    `
  })

  // one lid switch per blower the session has: the assist is a blower fact,
  // because the stoker runs a blower while any probe set to it reads under its
  // target. The switch and its food reference sit together: the reference is
  // named by probe name and needs no blower assigned to that probe, the meat
  // probe usually reports none at all
  const lidSettings = blowerFields.map((field) => {
    const blowerId = blowerFieldId(field)
    const assistKey = `${LID_ASSIST_FIELD_PREFIX}${blowerId}`
    const probeKey = `${LID_PROBE_FIELD_PREFIX}${blowerId}`
    const name = state.blowerNames[blowerId] || blowerId

    return html`
      ${selectField(assistKey,
        `Lid hold ${name}`,
        assistOptions, {
        onchange: fieldOnInput(assistKey)
        }, [formState[assistKey] || state.assist[blowerId] || 'off'])
      }
      ${textField(probeKey,
        `Lid probe ${name}`,
        fieldValue(probeKey, state.lidProbe[blowerId]), {
        oninput: fieldOnInput(probeKey)
        })
      }
    `
  })

  return html`
<div>
  ${menuView(state, emit)}
  <div class="version">v${state.version}</div>
  ${updateBanner}
  <div class="errors">
    ${state.errors.map((error) => html`<div class="error">${error}</div>`)}
  </div>
    <div class="session-manager">
      <label for="session">Session</label>
      <select id="session" onchange=${onChangeSession}>
        ${state.sessions.map((session, i) =>
          html`<option value="${i}" ${state.sessions[i].id === state.sessionID ? 'selected' : ''}>${session.name}</option>`
          )}
      </select>
      <button class="pa4 black-80" onclick=${onAddSession}>Add session</button>
      <form class="pa4 black-80" onsubmit=${onSubmit} action="stoker-settings">
        <article class="cf">
          <div class="fl w-100 w-50-ns pa2">
            ${textField('stokerIP',
              'Stoker IP',
              formState.stokerIP, {
              oninput: stokerIPOnInput
              })
            }
            ${sensorSettings}
            ${lidSettings}
            <div class="measure">
              <input type="submit" value="Save Settings" class="b ph3 pv2 input-reset bn bg-green grow pointer f6 dib white">
            </div>
          </div>
        </article>
      </form>
      <div class="latest-stats">
        ${latestStats}
      </div>
    </div>
</div>`

  function stokerIPOnInput () {
    emit(state.events.FORMSTATE_FIELDUPDATE, 'stokerIP', this.value)
  }

  function onSubmit (e) {
    e.preventDefault()
    const form = this
    // `form.action` is the base-url-resolved action (no hash), so the base
    // path must be derived from the hash-stripped pathname — the hash route
    // (`#session-management`) must not leak into the computed action
    const location = window.location.href.replace(/#.*$/, '')
    const basePath = location.replace(/\/[^/]*$/, '/')
    const action = form.action.replace(basePath, '')
    emit(`form-submit:${action}`, new FormData(form))
  }

  function onChangeSession (e) {
    e.preventDefault()

    const session = state.sessions[Number(e.target.value)]
    if (session) emit('session:set', session)
  }

  // Opens the session management tab (hash route), where the create session
  // form lives
  function onAddSession () {
    window.location.hash = 'session-management'
  }

  async function onUpdateBtn () {
    try {
      const res = await window.bridge.rpc.applyUpdate({})
      if (!res.ok) throw new Error(res.error || 'applyUpdate failed')
      await window.bridge.appAfterUpdate()
    } catch (e) {
      console.error('update failed: ' + e.message)
    }
  }
}
