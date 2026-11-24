import html from 'choo/html'
import { isSensorField, isBlowerField, blowerFieldId, LID_OPEN_FIELD } from '../../field-names.mjs'

function zeroPad (number) {
  const padding = number < 10 ? '0' : ''
  return padding + number
}

// Reads the stoker store's `latest` map (field name → datapoint) and
// `lastUpdate`. Sensors are the fields that are neither a blower flag nor the
// app's target series, and the target renders beside its sensor from the
// store's own `targets` map, never from the stoker's reported `ta`
export function renderLatest (state) {
  const latest = state.latest
  if (!latest) return ''

  const points = Object.values(latest)
  if (!points.length) return ''

  const time = state.lastUpdate ? new Date(state.lastUpdate) : null

  const sensorPoints = points.filter((p) => isSensorField(p.name))
  let sensorEls
  if (sensorPoints.length) {
    sensorEls = sensorPoints.map((p) => {
      const target = state.targets[p.name]
      return html`<tr>
        <td>${p.name}</td>
        <td>${p.tempCurrent}ºF</td>
        <td>${target === undefined || target === null ? '—' : `${target}ºF`}</td>
      </tr>`
    })
  } else {
    sensorEls = html`<tr><td colspan="3">No Sensors Found</td></tr>`
  }

  // the blower's own name only reaches here once the worker recorded the row for
  // it, so an unnamed blower is labelled by the id the chart knows it by
  const blowerPoints = points.filter((p) => isBlowerField(p.name))
  let blowerEls
  if (blowerPoints.length) {
    blowerEls = blowerPoints.map((p) => {
      const blowerId = blowerFieldId(p.name)
      const name = state.blowerNames[blowerId] || blowerId
      return html`<tr><td>${name}</td><td>${p.tempCurrent ? 'On' : 'Off'}</td><td></td></tr>`
    })
  } else {
    blowerEls = html`<tr><td colspan="3">No Blowers Found</td></tr>`
  }

  const timeCell = time
    ? time.getHours() + ':' + zeroPad(time.getMinutes()) + ':' + zeroPad(time.getSeconds())
    : '—'

  // the lid flag is its own row, not a sensor row: the widened `isSensorField`
  // keeps it out of the sensor list, and a session that never recorded one
  // shows no row at all — a closed reading it cannot prove is not shown either
  const lidPoint = latest[LID_OPEN_FIELD]
  const lidEl = lidPoint === undefined ? '' : html`<tr><td>Lid</td><td>${lidPoint.tempCurrent ? 'Open' : 'Closed'}</td><td></td></tr>`

  return html`
<table>
  <tr><td colspan=3>Last Update ${timeCell}</td></tr>
  <tr><td><b>Sensor</b></td><td><b>Temp</b></td><td><b>Target</b></td></tr>
  ${sensorEls}
  <tr><td colspan=3><b>Blowers</b></td></tr>
  ${blowerEls}
  ${lidEl}
</table>`
}
