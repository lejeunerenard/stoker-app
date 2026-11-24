import { TARGET_FIELD_PREFIX, LID_MODE_CONFIG_KEY, LID_AIR_CONFIG_PREFIX, BLOWER_MODE_CONFIG_PREFIX } from '../../field-names.mjs'

export function formStore (state, emitter) {
  // `target-` is a per-sensor field, the sensor name is the suffix, so it
  // cannot be declared up front like the static keys below
  const dynamicKeyPrefixes = [TARGET_FIELD_PREFIX, LID_AIR_CONFIG_PREFIX, BLOWER_MODE_CONFIG_PREFIX]

  state = Object.assign(state, {
    formState: {
      stokerIP: null,
      [LID_MODE_CONFIG_KEY]: null,
      // For the create-session form of the session management tab
      sessionName: ''
    }
  })

  state.events.FORMSTATE_FIELDUPDATE = 'form-state:field-update'
  state.events.FORMSTATE_CLEAR_DYNAMIC = 'form-state:clear-dynamic'

  emitter.on(state.events.FORMSTATE_CLEAR_DYNAMIC, () => {
    for (const key of Object.keys(state.formState)) {
      if (key.indexOf(LID_AIR_CONFIG_PREFIX) === 0 || key.indexOf(BLOWER_MODE_CONFIG_PREFIX) === 0) continue

      if (dynamicKeyPrefixes.some((prefix) => key.indexOf(prefix) === 0)) {
        delete state.formState[key]
      }
    }
  })

  emitter.on(state.events.FORMSTATE_FIELDUPDATE, (key, value) => {
    if (key in state.formState || dynamicKeyPrefixes.some((prefix) => key.indexOf(prefix) === 0)) {
      state.formState[key] = value
    } else {
      console.warn('cannot find key when updating form state', key)
    }
  })
}
